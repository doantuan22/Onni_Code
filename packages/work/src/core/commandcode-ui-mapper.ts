/**
 * Command Code CLI's ACP dialect — the per-runner mapper `AGENT_PROTOCOL.md` §9 step 4 asks for,
 * over the shared `acp-ui-mapper.ts`.
 *
 * Read off a live `command-code acp` (1.96.2) session on Windows 11 (`__fixtures__/commandcode/`
 * has the record). The wire is close to plain ACP:
 *  - a tool call carries no tool name: `title` is the CLI's own line (`Read: <path>`,
 *    `Write: <path>`, `Shell: <cmd>`, or the bare tool name), and `kind` is the ACP kind. The
 *    name is rebuilt from the title prefix so `toolDisplay` and the parity row see the same row
 *    every other backend has;
 *  - a sub-agent spawn is the `agent` tool (`rawInput: {description, prompt, subagent_type}`),
 *    reported as an ordinary `tool_call` with `kind: "other"` — the dialect maps it to the
 *    protocol's `task` kind so the Agents dock counts it;
 *  - diffs ride ACP `content: [{type: "diff", …}]`, tool results ride ACP `content` text, and the
 *    `session/prompt` answer carries the standard `usage` object — no off-schema hook needed;
 *  - `session/new` answers `modes`, `configOptions` and `models` (the picker's catalog);
 *  - a failure before a session resolves (no login) is the JSON-RPC error `-32000 "Not
 *    authenticated. Run \`cmd login\` in a terminal first."`.
 *
 * What the wire cannot carry in ACP mode: `plan.updated`. Command Code's own ACP bridge maps
 * `sessionUpdate: "plan"` only from the `todo_write` tool call, and `todo_write` sits in the
 * CLI's headless-withheld set (`cli.mjs`: `ux` includes `todo_write`, filtered into `Qe` for
 * headless/ACP runs — a live `search_tools select:todo_write` returned only `task_create`).
 * `task_create`/`task_update` are ordinary tool calls, so no plan update is ever produced.
 */
import {
  createAcpUiState,
  mapAcpFrame,
  type AcpDialect,
  type AcpUiMapperState,
  type AcpUiMapping,
} from './acp-ui-mapper.ts';
import type { ToolKind } from './ui-events.ts';

/** What a user needs in order to run Command Code. */
export const COMMANDCODE_AUTH_HINT =
  'Command Code needs a signed-in account — run `command-code login` (or `cmd login`) in a terminal.';

/** The run-time line for a rejected credential. "authentication failed" is what
 *  `isRuntimeProviderAuthFailure` keys on, so the server raises `provider-auth-required`. */
export const COMMANDCODE_AUTH_FAILURE_MESSAGE =
  'Command Code CLI authentication failed — run `command-code login` (or set COMMAND_CODE_API_KEY), then retry.';

/** What a turn that ended with no text and no tool call is reported as. */
export const COMMANDCODE_EMPTY_TURN_MESSAGE =
  'Command Code ended the turn without any output — check the selected model and your login, then retry.';

/** How an unauthenticated Command Code reads on the wire (`session/new`'s `-32000` and stderr). */
const AUTH_FAILURE_PATTERNS = [
  /not authenticated/i,
  /authentication required/i,
  /not (?:logged in|signed in)/i,
  /\bcmd login\b/i,
  /\bcommand-code login\b/i,
  /invalid api key|unauthorized|\b401\b/i,
] as const;

export function isCommandCodeAuthFailure(text: string): boolean {
  return AUTH_FAILURE_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * The CLI's title prefixes (`command-code` `toolTitleFor`) → the backend tool names the display
 * model and parity tests understand. Labels without a key render as the bare label.
 */
const TITLE_TO_TOOL: Readonly<Record<string, string>> = {
  Read: 'read',
  Write: 'write',
  Edit: 'edit',
  Shell: 'shell',
  Search: 'grep',
  Glob: 'glob',
  List: 'read_directory',
  Monitor: 'monitor_command',
  Kill: 'kill_shell',
  Fetch: 'web_fetch',
  Diagnostics: 'get_diagnostics',
  Command: 'run_command',
  Agent: 'agent',
  Question: 'ask_user_question',
  'Updating todos': 'todo_write',
};

/**
 * The tool's own name: the title prefix before `: ` mapped when it is one of the CLI's labels,
 * or the whole title when it is the CLI's bare tool name (`agent`, `search_tools`,
 * `task_create`, …). Falls back to the ACP kind, then `tool`.
 */
export function commandcodeToolName(update: Record<string, unknown>): string {
  const title = typeof update.title === 'string' ? update.title.trim() : '';
  if (title) {
    const colon = title.indexOf(': ');
    if (colon > 0) {
      const prefix = title.slice(0, colon).trim();
      const mapped = TITLE_TO_TOOL[prefix];
      if (mapped) {
        if (mapped === 'grep') {
          const input = isRecord(update.rawInput) ? update.rawInput : undefined;
          if (input && typeof input.url === 'string' && input.url) return 'web_fetch';
          if (input && typeof input.query === 'string' && input.query) return 'web_search';
        }
        return mapped;
      }
      if (/^[A-Za-z0-9_.-]+$/.test(prefix)) return prefix;
    }
    if (/^[A-Za-z0-9_.-]+$/.test(title)) return title;
  }
  return typeof update.kind === 'string' && update.kind ? update.kind : 'tool';
}

/** A kind ACP's `other` understates: the sub-agent spawn is `task`, a skill load is `skill`. */
export function commandcodeToolKind(name: string): ToolKind | undefined {
  if (name === 'agent' || name === 'task') return 'task';
  if (name === 'activate_skill' || name === 'skill') return 'skill';
  return undefined;
}

/**
 * The wire titles `agent` as the bare tool name; build the protocol's `Agent: <description>`
 * line from the call's own input. Other tools keep the CLI's title (`Read: <path>`, …).
 * Absent input (a later update frame) returns undefined so the mapper keeps the previous title.
 */
export function commandcodeToolTitle(update: Record<string, unknown>, name: string): string | undefined {
  if (name !== 'agent' && name !== 'task') return undefined;
  const input = isRecord(update.rawInput) ? update.rawInput : undefined;
  const label =
    typeof input?.description === 'string' && input.description.trim()
      ? input.description.trim()
      : typeof input?.subagent_type === 'string' && input.subagent_type.trim()
        ? input.subagent_type.trim()
        : undefined;
  return label ? `Agent: ${label}` : undefined;
}

export const commandcodeDialect: AcpDialect = {
  backend: 'commandcode',
  toolNameOf: commandcodeToolName,
  toolKindOf: (name) => commandcodeToolKind(name),
  toolTitleOf: commandcodeToolTitle,
  errorMessage: (error) => {
    const text = `${typeof error.message === 'string' ? error.message : ''} ${JSON.stringify(error.data ?? '')}`;
    return isCommandCodeAuthFailure(text) ? COMMANDCODE_AUTH_FAILURE_MESSAGE : undefined;
  },
};

export type CommandCodeUiMapperState = AcpUiMapperState;

export function createCommandCodeUiState(): CommandCodeUiMapperState {
  return createAcpUiState();
}

export function mapCommandCodeFrame(frame: unknown, state: CommandCodeUiMapperState): AcpUiMapping {
  return mapAcpFrame(frame, state, commandcodeDialect);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
