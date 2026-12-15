import { resolveAntigravityBin } from '../core/antigravity-bin.ts';
import { resolveCommandCodeBin } from '../core/commandcode-bin.ts';
import { resolveCursorAgentBin } from '../core/cursor-bin.ts';

/**
 * The session id shape every backend actually mints: UUIDs (claude/codex) and
 * the CLIs' own slug-ish ids. No character here is special to bash, AppleScript
 * OR cmd.exe, and a leading `-` is refused so the id can never be read as an
 * option by the CLI it is passed to (same dash-guard as `isSafeGitRef`, #431).
 * Bounded, like every other input that reaches a spawned process.
 */
const SAFE_SESSION_ID = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,199}$/;

/** True for session ids safe to splice into the take-over command (see above). */
export function isSafeSessionId(sessionId: string): boolean {
  return SAFE_SESSION_ID.test(sessionId);
}

/** Only plain executable paths can cross both bash and cmd.exe safely. Refuse shell
 * operators, expansions, controls and a trailing backslash (which can escape the closing
 * quote). Paths with spaces remain supported, including Windows install directories. */
export function quoteResumeBin(bin: string): string | null {
  if (!bin.trim() || !/^[a-zA-Z0-9_./:\\ -]+$/.test(bin) || bin.endsWith('\\')) return null;
  return /[\s\\]/.test(bin) ? `"${bin}"` : bin;
}

/**
 * The CLI command that reopens a run's session for interactive take-over, per
 * backend. Legacy/undefined records default to Claude. Returns null when the id
 * is not a shape we recognise, or when a runner's overridable binary cannot be
 * embedded safely (see {@link quoteResumeBin}) — callers degrade (no take-over)
 * rather than splice either one into a shell.
 *
 * Validate, don't quote (#431): the session id is the only variable spliced
 * into the command string, and `openInTerminal` runs that string through bash
 * on darwin/linux but through `cmd /K` on win32. cmd.exe does not treat `'` as
 * a quote character, so POSIX-quoting the id handed Windows users a literal
 * `claude --resume '9f8e…'` and Claude answered "no conversation found".
 * Constraining the charset to one with no metacharacter in ANY of those shells
 * needs no quoting at all and fails closed on an unexpected id — a stronger
 * guarantee than escaping, and platform-independent. Ids are UUID/CLI-minted
 * today; this keeps a future source safe.
 */
export function resumeCommand(runner: string | undefined, sessionId: string): string | null {
  if (!isSafeSessionId(sessionId)) return null;
  switch (runner) {
    case 'codex':
      return `codex resume ${sessionId}`;
    case 'opencode':
      return `opencode --session ${sessionId}`;
    case 'cursor': {
      const bin = quoteResumeBin(resolveCursorAgentBin());
      return bin === null ? null : `${bin} --resume ${sessionId}`;
    }
    case 'antigravity': {
      // `--conversation` reopens that conversation interactively (`agy --help`); the id is agy's own.
      const bin = quoteResumeBin(resolveAntigravityBin());
      return bin === null ? null : `${bin} --conversation ${sessionId}`;
    }
    case 'copilot':
      // `--resume <id>` takes a session id, a task id or an id prefix (`copilot --help`, 1.0.88).
      return `copilot --resume ${sessionId}`;
    case 'cline':
      // `--id <session-id>` resumes a session; `--tui` makes it interactive (`cline --help`, 3.0.74).
      return `cline --tui --id ${sessionId}`;
    case 'commandcode': {
      // `--resume <id>` opens a persisted session interactively (command-code 1.96.2 docs).
      const bin = quoteResumeBin(resolveCommandCodeBin());
      return bin === null ? null : `${bin} --resume ${sessionId}`;
    }
    default:
      return `claude --resume ${sessionId}`;
  }
}
