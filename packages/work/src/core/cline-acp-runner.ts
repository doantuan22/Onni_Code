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
  CLINE_AUTH_FAILURE_MESSAGE,
  CLINE_EMPTY_TURN_MESSAGE,
  clineDialect,
  createClineUiState,
  isClineAuthFailure,
} from './cline-ui-mapper.ts';

const DEFAULT_TIMEOUT_MS = DEFAULT_ACP_TIMEOUT_MS;

export interface ClineAcpRunnerOptions {
  /** Override the binary; defaults to `cline` on PATH (`ONNI_CLINE_BIN`). */
  bin?: string;
  /** Inactivity timeout for a run (ms); per-spec `timeoutMs` still wins. */
  timeoutMs?: number;
}

/**
 * Cline CLI over the Agent Client Protocol: one long-lived `cline --acp` child and one ACP
 * session per onni session. Follow-ups are further `session/prompt` calls on the same process;
 * Continue resumes with `session/load`.
 *
 * The wire was read off `cline` 3.0.74 (`__fixtures__/cline/README.md` is the record). Cline has
 * no permission flag for ACP: it asks `session/request_permission` for edits and commands even
 * with its own auto-approve setting on, so every request is auto-approved with a note — otherwise
 * a run would park on a question nothing in the cockpit can answer. That makes this a full-shell
 * backend, like Codex and Copilot: it is not a sandbox, and a roster may use it as a worker only.
 */
export class ClineAcpRunner implements AgentRunner {
  readonly backend = 'cline' as const;
  private readonly bin: string;
  private readonly timeoutMs: number;
  private lastSession: AgentSession | null = null;

  constructor(opts: ClineAcpRunnerOptions = {}) {
    this.bin =
      opts.bin ?? process.env.ONNI_CLINE_BIN ?? (process.env.ONNI_DRY_RUN === '1' ? mockClinePath() : 'cline');
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  run(spec: AgentRunSpec, onEvent?: (event: AgentEvent) => void): Promise<AgentRunResult> {
    return this.startSession(spec, onEvent, { autoEndAfterFirstTurn: true }).result;
  }

  async interrupt(): Promise<void> {
    this.lastSession?.interrupt();
  }

  startSession(spec: AgentRunSpec, onEvent?: (event: AgentEvent) => void, opts: SessionOptions = {}): AgentSession {
    const session = new AcpSession(clineProfile, this.bin, this.backend, spec, spec.timeoutMs ?? this.timeoutMs, onEvent, opts);
    this.lastSession = session;
    return session;
  }
}

/**
 * The CLI flags for one run: only `--acp`, which starts the ACP server on stdio (`cline --help`,
 * 3.0.74). Everything else is deliberately left to Cline's own settings or to the ACP session:
 *
 * - the model goes through `session/set_model` after `session/new` (verified on the wire), not
 *   `-m`, which is only meaningful together with `-P <provider>` and would let a model id from
 *   the wrong provider silently select nothing;
 * - `--worktree` and `--zen` are NOT passed: onni owns the one worktree per task, and Cline's
 *   background hub would outlive the run;
 * - there is no flag for extra directories, so `spec.additionalDirectories` is not forwarded.
 *
 * `spec.allowedTools` / `spec.bashAllowlist` are not translated either: Cline has no deny list
 * onni could pass, and a partial mapping would look like a sandbox while behaving like none.
 */
export function buildClineArgs(): string[] {
  return ['--acp'];
}

/** The per-run environment: `buildChildEnv`'s least-privilege set for this backend — Cline's own
 *  `CLINE_` family plus the provider keys its model ids can name (`BACKEND_ALLOW_PREFIXES`). */
export function buildClineEnv(backend: AgentBackend, extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  return buildChildEnv({ backend, extraEnv });
}

/**
 * A onni-authored line for an exit outside a prompt.
 *
 * Cline's exit codes are **not documented and were not verified**, so this reports the code and
 * the tail of stderr rather than inventing meanings. The one case worth translating is an authentication failure, because that
 * wording is what raises `provider-auth-required`.
 */
export function clineExitMessage(exitCode: number | null, stderr: string, midTurn = false): string {
  if (isClineAuthFailure(stderr)) return CLINE_AUTH_FAILURE_MESSAGE;
  const detail = stderr.trim().split('\n').slice(-3).join(' | ');
  // Mid-turn, a bare "exited with code 0" reads as success; it is a dropped prompt (telemetry 2e3b122d).
  const head = midTurn
    ? `Cline CLI quit mid-turn without answering the prompt (exit code ${exitCode})`
    : `Cline CLI exited with code ${exitCode}`;
  return `${head}${detail ? ` — ${truncate(detail, 400)}` : ''}`;
}

/** What is specific to Cline; the session lifecycle is shared (`acp-session.ts`). */
const clineProfile: AcpProfile = {
  name: 'Cline',
  cliName: 'Cline CLI',
  dialect: clineDialect,
  createUiState: createClineUiState,
  build: (spec, backend) => ({ args: buildClineArgs(), env: buildClineEnv(backend, spec.env) }),
  missingBinMessage: (bin) => `\`${bin}\` not found on PATH — install Cline CLI (npm i -g cline) and run \`cline auth\``,
  isAuthFailure: isClineAuthFailure,
  authFailureMessage: CLINE_AUTH_FAILURE_MESSAGE,
  exitMessage: clineExitMessage,
  emptyTurnMessage: CLINE_EMPTY_TURN_MESSAGE,
  mcp: 'acp',
  setModel: 'new-and-resume',
};

/** Path to the bundled mock (`scripts/mock-cline-acp.mjs`), for ONNI_DRY_RUN=1. */
function mockClinePath(): string {
  // Resolved like `mockPiPath`: `new URL().pathname` yields `/C:/…` on Windows, which spawn rejects.
  const here = dirname(fileURLToPath(import.meta.url));
  // here = <pkg>/dist/core (built) or <pkg>/src/core (tsx dev).
  return resolvePath(here, '..', '..', 'scripts', 'mock-cline-acp.mjs');
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}
