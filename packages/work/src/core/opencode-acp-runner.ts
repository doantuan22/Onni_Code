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
import { opencodeConfigContent } from './private-mcp.ts';
import { AcpSession, DEFAULT_ACP_TIMEOUT_MS, type AcpProfile } from './acp-session.ts';
import {
  OPENCODE_AUTH_FAILURE_MESSAGE,
  createOpencodeUiState,
  isOpencodeAuthFailure,
  opencodeDialect,
} from './opencode-ui-mapper.ts';

const DEFAULT_TIMEOUT_MS = DEFAULT_ACP_TIMEOUT_MS;

export interface OpencodeAcpRunnerOptions {
  /** Override the binary; defaults to `opencode` on PATH (`ONNI_OPENCODE_BIN`). */
  bin?: string;
  /** Inactivity timeout for a run (ms); per-spec `timeoutMs` still wins. */
  timeoutMs?: number;
}

/**
 * OpenCode over the Agent Client Protocol: one long-lived `opencode acp` child and one ACP session
 * per onni session. Follow-ups are further `session/prompt` calls on the same process; Continue
 * resumes with `session/load`.
 *
 * This replaces the 1.x HTTP server API (`opencode serve` + SSE), which changed shape going 1.x →
 * 2.x. ACP is the version-stable seam OpenCode ships for editors, so a future 3.x keeps working as
 * long as it speaks the protocol.
 *
 * The wire was captured live against OpenCode 2.3.0 (`opencode acp` probe, recorded 2026-11-17 —
 * see `opencode-ui-mapper.ts` and `__fixtures__/opencode/README.md`). Two things OpenCode does not
 * speak in ACP, so the runner falls back to the version-stable config file:
 *
 * - `session/set_model` answers `-32601`, so the model goes through `OPENCODE_CONFIG_CONTENT`
 *   (`{model: "provider/model"}`), which the probe proved wins;
 * - private MCP servers go through `OPENCODE_CONFIG_CONTENT`'s `mcp` key (the path the 1.x runner
 *   used), not ACP `mcpServers` — OpenCode advertises `mcpCapabilities` but the config file is the
 *   one channel proven on both major versions.
 *
 * OpenCode has no permission flag for ACP, so a `session/request_permission` is auto-approved with
 * a note (`allow_once` first, so no standing rule is written) — otherwise a run would park on a
 * question nothing in the cockpit can answer. That makes this a full-shell backend, like Codex and
 * Copilot: it is not a sandbox, and a roster may use it as a worker only.
 */
export class OpencodeAcpRunner implements AgentRunner {
  readonly backend = 'opencode' as const;
  private readonly bin: string;
  private readonly timeoutMs: number;
  private lastSession: AgentSession | null = null;

  constructor(opts: OpencodeAcpRunnerOptions = {}) {
    this.bin =
      opts.bin ?? process.env.ONNI_OPENCODE_BIN ?? (process.env.ONNI_DRY_RUN === '1' ? mockOpencodePath() : 'opencode');
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  run(spec: AgentRunSpec, onEvent?: (event: AgentEvent) => void): Promise<AgentRunResult> {
    return this.startSession(spec, onEvent, { autoEndAfterFirstTurn: true }).result;
  }

  async interrupt(): Promise<void> {
    this.lastSession?.interrupt();
  }

  startSession(spec: AgentRunSpec, onEvent?: (event: AgentEvent) => void, opts: SessionOptions = {}): AgentSession {
    const session = new AcpSession(opencodeProfile, this.bin, this.backend, spec, spec.timeoutMs ?? this.timeoutMs, onEvent, opts);
    this.lastSession = session;
    return session;
  }
}

/**
 * The CLI arguments for one run: only `acp`, which starts the ACP server on stdio (`opencode --help`,
 * 2.3.0). Everything else is left to the ACP session or to `OPENCODE_CONFIG_CONTENT`:
 *
 * - the model goes through `OPENCODE_CONFIG_CONTENT`, not a flag — `session/set_model` answers
 *   `-32601` on 2.3.0, and the config file is the version-stable channel;
 * - private MCP servers go through `OPENCODE_CONFIG_CONTENT` (see `buildOpencodeEnv`);
 * - there is no flag for extra directories, so `spec.additionalDirectories` is not forwarded.
 */
export function buildOpencodeArgs(): string[] {
  return ['acp'];
}

/** Merge `patch` into an `OPENCODE_CONFIG_CONTENT` JSON value, tolerating an unparseable existing
 *  value (the patch still applies) — the same tolerance `opencodeConfigContent` has. */
function mergeOpencodeConfig(existing: string | undefined, patch: Record<string, unknown>): string {
  let base: Record<string, unknown> = {};
  if (existing) {
    try {
      const parsed: unknown = JSON.parse(existing);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed as Record<string, unknown>;
    } catch {
      // an unparseable host value cannot be merged into; the patch still applies
    }
  }
  return JSON.stringify({ ...base, ...patch });
}

/**
 * The per-run environment: `buildChildEnv`'s least-privilege set for this backend, plus the
 * `OPENCODE_CONFIG_CONTENT` carrying the model and the private MCP servers. OpenCode loads that
 * config after its own project config, so both win on a clash.
 */
export function buildOpencodeEnv(spec: AgentRunSpec): NodeJS.ProcessEnv {
  const env = buildChildEnv({ backend: 'opencode', extraEnv: spec.env });
  let config = env.OPENCODE_CONFIG_CONTENT;
  if (spec.mcpServers?.length) config = opencodeConfigContent(spec.mcpServers, config);
  if (spec.model) config = mergeOpencodeConfig(config, { model: spec.model });
  env.OPENCODE_CONFIG_CONTENT = config;
  return env;
}

/**
 * A onni-authored line for an exit outside a prompt.
 *
 * OpenCode's exit codes are **not documented and were not verified**, so this reports the code and
 * the tail of stderr rather than inventing meanings. The one case worth translating is an
 * authentication failure, because that wording is what raises `provider-auth-required`.
 */
export function opencodeExitMessage(exitCode: number | null, stderr: string, midTurn = false): string {
  if (isOpencodeAuthFailure(stderr)) return OPENCODE_AUTH_FAILURE_MESSAGE;
  const detail = stderr.trim().split('\n').slice(-3).join(' | ');
  // Mid-turn, a bare "exited with code 0" reads as success; it is a dropped prompt (telemetry 2e3b122d).
  const head = midTurn
    ? `OpenCode quit mid-turn without answering the prompt (exit code ${exitCode})`
    : `OpenCode exited with code ${exitCode}`;
  return `${head}${detail ? ` — ${truncate(detail, 400)}` : ''}`;
}

/** What is specific to OpenCode; the session lifecycle is shared (`acp-session.ts`). */
const opencodeProfile: AcpProfile = {
  name: 'OpenCode',
  cliName: 'OpenCode',
  dialect: opencodeDialect,
  createUiState: createOpencodeUiState,
  build: (spec, backend) => ({ args: buildOpencodeArgs(), env: buildOpencodeEnv(spec) }),
  missingBinMessage: (bin) => `\`${bin}\` not found on PATH — install OpenCode and run \`opencode auth login\``,
  isAuthFailure: isOpencodeAuthFailure,
  authFailureMessage: OPENCODE_AUTH_FAILURE_MESSAGE,
  exitMessage: opencodeExitMessage,
  mcp: 'config',
  setModel: 'never',
};

/** Path to the bundled mock (`scripts/mock-opencode-acp.mjs`), for ONNI_DRY_RUN=1. */
function mockOpencodePath(): string {
  // Resolved like `mockPiPath`: `new URL().pathname` yields `/C:/…` on Windows, which spawn rejects.
  const here = dirname(fileURLToPath(import.meta.url));
  // here = <pkg>/dist/core (built) or <pkg>/src/core (tsx dev).
  return resolvePath(here, '..', '..', 'scripts', 'mock-opencode-acp.mjs');
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}
