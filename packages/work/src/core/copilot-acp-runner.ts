import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { statSync } from 'node:fs';
import {
  type AgentBackend,
  type AgentEvent,
  type AgentRunResult,
  type AgentRunSpec,
  type AgentRunner,
  type AgentSession,
  type SessionOptions,
} from './agent-runner.ts';
import { buildChildEnv } from './agent-env.ts';
import { AcpSession, DEFAULT_ACP_TIMEOUT_MS, type AcpProfile } from './acp-session.ts';
import {
  COPILOT_AUTH_FAILURE_MESSAGE,
  copilotDialect,
  createCopilotUiState,
  isCopilotAuthFailure,
} from './copilot-ui-mapper.ts';

const DEFAULT_TIMEOUT_MS = DEFAULT_ACP_TIMEOUT_MS;

export interface CopilotAcpRunnerOptions {
  /** Override the binary; defaults to `copilot` on PATH (`ONNI_COPILOT_BIN`). */
  bin?: string;
  /** Inactivity timeout for a run (ms); per-spec `timeoutMs` still wins. */
  timeoutMs?: number;
}

/**
 * GitHub Copilot CLI over the Agent Client Protocol (#582, spec
 * `2026-09-19-runner-seam-native-backends` Phase 3): one long-lived `copilot --acp` child and one
 * ACP session per onni session. Follow-ups are further `session/prompt` calls on the same
 * process; Continue resumes with `session/load`.
 *
 * The wire was verified against `@github/copilot` 1.0.88 — the record is
 * `.ai/runs/2026-09-27-copilot-cli-runner/copilot-acp-notes.md` and the fixtures are
 * `__fixtures__/copilot/`. Permissions are `auto` only (spec Q15): the child starts with
 * `--allow-all-tools`, and a `session/request_permission` that still arrives is auto-approved with
 * a note, so no request can park a run nothing is able to wake.
 */
export class CopilotAcpRunner implements AgentRunner {
  readonly backend = 'copilot' as const;
  private readonly bin: string;
  private readonly timeoutMs: number;
  private lastSession: AgentSession | null = null;

  constructor(opts: CopilotAcpRunnerOptions = {}) {
    this.bin =
      opts.bin ?? process.env.ONNI_COPILOT_BIN ?? (process.env.ONNI_DRY_RUN === '1' ? mockCopilotPath() : 'copilot');
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  run(spec: AgentRunSpec, onEvent?: (event: AgentEvent) => void): Promise<AgentRunResult> {
    return this.startSession(spec, onEvent, { autoEndAfterFirstTurn: true }).result;
  }

  async interrupt(): Promise<void> {
    this.lastSession?.interrupt();
  }

  startSession(spec: AgentRunSpec, onEvent?: (event: AgentEvent) => void, opts: SessionOptions = {}): AgentSession {
    const session = new AcpSession(copilotProfile, this.bin, this.backend, spec, spec.timeoutMs ?? this.timeoutMs, onEvent, opts);
    this.lastSession = session;
    return session;
  }
}

/**
 * The CLI flags for one run. Every one is from `copilot --help` on 1.0.88 (see the notes):
 *
 * - `--acp` starts the ACP server on stdio. There is **no `--stdio` flag** — the spec's
 *   `copilot --acp --stdio` was wrong, and passing it makes the CLI exit on an unknown option.
 * - `--allow-all-tools` is the `auto` permission mode (Q15). The **flag**, deliberately, not
 *   `COPILOT_ALLOW_ALL=true`: set to exactly `"true"` that variable *also* trusts the working
 *   directory, which loads its skills, plugins, MCP servers and hooks — including hooks that run
 *   shell commands. A onni worktree is a checkout of someone else's branch; that is not a trust
 *   decision this runner gets to make.
 * - `--no-auto-update` because a CLI that swaps itself out mid-task is not reproducible, and the
 *   download is not something a run should pay for.
 * - `--add-dir` carries `AgentRunSpec.additionalDirectories`; the session cwd is the spawn cwd.
 *
 * `spec.allowedTools` / `spec.bashAllowlist` are NOT translated to `--allow-tool` / `--deny-tool`.
 * Permission modes are out of scope for this phase (Q15), and a partial mapping would look like a
 * sandbox while behaving like `--allow-all-tools`, which is worse than the honest version.
 */
export function buildCopilotArgs(spec: Pick<AgentRunSpec, 'model' | 'additionalDirectories'>): string[] {
  const args = ['--acp', '--allow-all-tools', '--no-auto-update'];
  if (spec.model) args.push('--model', spec.model);
  // Copilot refuses to start on an `--add-dir` that does not exist (telemetry 3db0206b); Claude
  // tolerates one, so a missing runs dir or TMPDIR is skipped here rather than fatal.
  for (const dir of spec.additionalDirectories ?? []) if (isDirectory(dir)) args.push('--add-dir', dir);
  return args;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The per-run environment: `buildChildEnv`'s least-privilege set for this backend. Copilot's own
 *  `COPILOT_` family and the shared `gh` names are what `agent-env.ts` already allows it. */
export function buildCopilotEnv(backend: AgentBackend, extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  return buildChildEnv({ backend, extraEnv });
}

/**
 * A onni-authored line for an exit outside a prompt.
 *
 * Copilot's exit codes are **not documented and were not verified**, so — unlike the Gemini
 * runner, which can name 41/52/55 — this reports the code and the tail of stderr rather than
 * inventing meanings. The one case worth translating is an authentication failure, because that
 * wording is what raises `provider-auth-required`.
 */
export function copilotExitMessage(exitCode: number | null, stderr: string, midTurn = false): string {
  if (isCopilotAuthFailure(stderr)) return COPILOT_AUTH_FAILURE_MESSAGE;
  const detail = stderr.trim().split('\n').slice(-3).join(' | ');
  // Mid-turn, a bare "exited with code 0" reads as success; it is a dropped prompt (telemetry 2e3b122d).
  const head = midTurn
    ? `Copilot CLI quit mid-turn without answering the prompt (exit code ${exitCode})`
    : `Copilot CLI exited with code ${exitCode}`;
  return `${head}${detail ? ` — ${truncate(detail, 400)}` : ''}`;
}

/** What is specific to Copilot; the session lifecycle is shared (`acp-session.ts`). */
const copilotProfile: AcpProfile = {
  name: 'Copilot',
  cliName: 'Copilot CLI',
  dialect: copilotDialect,
  createUiState: createCopilotUiState,
  build: (spec, backend) => ({ args: buildCopilotArgs(spec), env: buildCopilotEnv(backend, spec.env) }),
  missingBinMessage: (bin) => `\`${bin}\` not found on PATH — install GitHub Copilot CLI (npm i -g @github/copilot) and run \`copilot login\``,
  isAuthFailure: isCopilotAuthFailure,
  authFailureMessage: COPILOT_AUTH_FAILURE_MESSAGE,
  exitMessage: copilotExitMessage,
  mcp: 'acp',
  setModel: 'resume',
  preferAllowAlways: true,
};

/** Path to the bundled mock (`scripts/mock-copilot-acp.mjs`), for ONNI_DRY_RUN=1. */
function mockCopilotPath(): string {
  // Resolved like `mockPiPath`: `new URL().pathname` yields `/C:/…` on Windows, which spawn rejects.
  const here = dirname(fileURLToPath(import.meta.url));
  // here = <pkg>/dist/core (built) or <pkg>/src/core (tsx dev).
  return resolvePath(here, '..', '..', 'scripts', 'mock-copilot-acp.mjs');
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}
