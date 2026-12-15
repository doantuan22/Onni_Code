import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  COMMANDCODE_AUTH_FAILURE_MESSAGE,
  COMMANDCODE_EMPTY_TURN_MESSAGE,
  commandcodeDialect,
  createCommandCodeUiState,
  isCommandCodeAuthFailure,
} from './commandcode-ui-mapper.ts';

const DEFAULT_TIMEOUT_MS = DEFAULT_ACP_TIMEOUT_MS;

export interface CommandCodeAcpRunnerOptions {
  /** Override the binary; defaults to `command-code` on PATH (`ONNI_COMMANDCODE_BIN`). */
  bin?: string;
  /** Inactivity timeout for a run (ms); per-spec `timeoutMs` still wins. */
  timeoutMs?: number;
}

/**
 * Command Code CLI over the Agent Client Protocol: one long-lived `command-code acp` child and
 * one ACP session per onni session. Follow-ups are further `session/prompt` calls on the same
 * process; Continue resumes with `session/load`.
 *
 * The wire was recorded live from `command-code` 1.96.2 (`__fixtures__/commandcode/README.md` is
 * the record). The session is switched into the CLI's `bypass` mode after `session/new|load` —
 * the same "approve everything" posture Onni runs every ACP backend in — and any
 * `session/request_permission` that still arrives is auto-approved with a note by `AcpSession`.
 * It is a full-shell backend: not a sandbox, and a roster may use it as a worker only.
 *
 * `--no-auto-update` keeps a run — and the catalog probe — on the binary the user installed: a
 * CLI that swaps itself out mid-task is not reproducible and the download is not a run's bill.
 */
export class CommandCodeAcpRunner implements AgentRunner {
  readonly backend = 'commandcode' as const;
  private readonly bin: string;
  private readonly timeoutMs: number;
  private lastSession: AgentSession | null = null;

  constructor(opts: CommandCodeAcpRunnerOptions = {}) {
    this.bin =
      opts.bin ??
      (process.env.ONNI_COMMANDCODE_BIN?.trim() ||
        (process.env.ONNI_DRY_RUN === '1' ? mockCommandCodePath() : 'command-code'));
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  run(spec: AgentRunSpec, onEvent?: (event: AgentEvent) => void): Promise<AgentRunResult> {
    return this.startSession(spec, onEvent, { autoEndAfterFirstTurn: true }).result;
  }

  async interrupt(): Promise<void> {
    this.lastSession?.interrupt();
  }

  startSession(spec: AgentRunSpec, onEvent?: (event: AgentEvent) => void, opts: SessionOptions = {}): AgentSession {
    const session = new AcpSession(commandcodeProfile, this.bin, this.backend, spec, spec.timeoutMs ?? this.timeoutMs, onEvent, opts);
    this.lastSession = session;
    return session;
  }
}

/** The CLI flags for one run: `--no-auto-update` (global flag) and the `acp` subcommand. */
export function buildCommandCodeArgs(): string[] {
  return ['--no-auto-update', 'acp'];
}

/** The per-run environment: `buildChildEnv`'s least-privilege set for this backend — the
 *  `COMMAND_CODE_` family (API key) plus the shared `gh` names; the login file lives under HOME. */
export function buildCommandCodeEnv(backend: AgentBackend, extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  return buildChildEnv({ backend, extraEnv });
}

/**
 * A onni-authored line for an exit outside a prompt. Command Code's exit codes are documented in
 * its CLI reference, but the ACP server keeps running between turns, so only an authentication
 * failure is translated — everything else reports the code and the tail of stderr.
 */
export function commandcodeExitMessage(exitCode: number | null, stderr: string, midTurn = false): string {
  if (isCommandCodeAuthFailure(stderr)) return COMMANDCODE_AUTH_FAILURE_MESSAGE;
  const detail = stderr.trim().split('\n').slice(-3).join(' | ');
  const head = midTurn
    ? `Command Code CLI quit mid-turn without answering the prompt (exit code ${exitCode})`
    : `Command Code CLI exited with code ${exitCode}`;
  return `${head}${detail ? ` — ${truncate(detail, 400)}` : ''}`;
}

/** What is specific to Command Code; the session lifecycle is shared (`acp-session.ts`). */
const commandcodeProfile: AcpProfile = {
  name: 'Command Code',
  cliName: 'Command Code CLI',
  dialect: commandcodeDialect,
  createUiState: createCommandCodeUiState,
  build: (spec, backend) => ({ args: buildCommandCodeArgs(), env: buildCommandCodeEnv(backend, spec.env) }),
  missingBinMessage: (bin) =>
    `\`${bin}\` not found on PATH — install Command Code (npm i -g command-code) and run \`command-code login\``,
  isAuthFailure: isCommandCodeAuthFailure,
  authFailureMessage: COMMANDCODE_AUTH_FAILURE_MESSAGE,
  exitMessage: commandcodeExitMessage,
  emptyTurnMessage: COMMANDCODE_EMPTY_TURN_MESSAGE,
  mcp: 'acp',
  setModel: 'new-and-resume',
  initialMode: 'bypass',
};

/** Path to the bundled mock (`scripts/mock-commandcode-acp.mjs`), for ONNI_DRY_RUN=1. */
function mockCommandCodePath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // here = <pkg>/dist/core (built) or <pkg>/src/core (tsx dev).
  return resolvePath(here, '..', '..', 'scripts', 'mock-commandcode-acp.mjs');
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}
