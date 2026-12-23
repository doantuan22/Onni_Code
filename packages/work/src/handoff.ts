import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Per-task handoff journal (spec 007): `.ai/onni/runs/<runId>.handoff.md`,
 * next to the run's NDJSON events and outside the task worktree — it survives
 * worktree removal. Onni seeds the skeleton and appends heartbeats; the agent
 * (told via ONNI_HANDOFF_FILE + the system-prompt fragment below) keeps the
 * "Progress log" and "Resume notes" sections up to date. Everything here is
 * best-effort: the handoff is a journal, never a reason to fail a run.
 */

export function handoffPath(dataDir: string, runId: string): string {
  return join(dataDir, 'runs', `${runId}.handoff.md`);
}

export interface HandoffSeed {
  id: string;
  title: string;
  workflow: string;
  task: string;
  branch?: string;
  worktreePath?: string;
}

/** Maximum number of engine heartbeat entries retained in a Progress log. */
export const MAX_HANDOFF_HEARTBEATS = 100;

interface ParsedHeartbeat {
  raw: string;
  timestamp: string;
  note: string;
  count: number;
  coalesced: boolean;
}

const HEARTBEAT_RE = /^(?:- )?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{3})?)?Z) — ((?:turn complete|step "|picked from).*)$/;
const COUNT_SUFFIX_RE = / \(×(\d+)\)$/;

function parseHeartbeat(line: string): ParsedHeartbeat | undefined {
  const match = HEARTBEAT_RE.exec(line);
  if (!match) return undefined;
  const timestamp = match[1];
  const rawNote = match[2];
  if (!timestamp || !rawNote) return undefined;
  const timestampParts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{3})?)?Z$/.exec(
    timestamp,
  );
  if (!timestampParts) return undefined;
  const parsedDate = new Date(timestamp);
  if (
    !Number.isFinite(parsedDate.getTime()) ||
    parsedDate.getUTCFullYear() !== Number(timestampParts[1]) ||
    parsedDate.getUTCMonth() + 1 !== Number(timestampParts[2]) ||
    parsedDate.getUTCDate() !== Number(timestampParts[3]) ||
    parsedDate.getUTCHours() !== Number(timestampParts[4]) ||
    parsedDate.getUTCMinutes() !== Number(timestampParts[5]) ||
    parsedDate.getUTCSeconds() !== Number(timestampParts[6] ?? 0)
  ) {
    return undefined;
  }
  const countMatch = COUNT_SUFFIX_RE.exec(rawNote);
  const count = countMatch ? Number(countMatch[1]) : 1;
  if (!Number.isSafeInteger(count) || count < 1) return undefined;
  return {
    raw: line,
    timestamp,
    note: countMatch ? rawNote.slice(0, countMatch.index) : rawNote,
    count,
    coalesced: false,
  };
}

function formatHeartbeat(heartbeat: ParsedHeartbeat): string {
  return `- ${heartbeat.timestamp} — ${heartbeat.note}${heartbeat.count > 1 ? ` (×${heartbeat.count})` : ''}`;
}

function boundProgressLog(text: string): string {
  const marker = '## Progress log\n';
  const markerIndex = text.indexOf(marker);
  if (markerIndex < 0) return text;

  const sectionStart = markerIndex + marker.length;
  const remainder = text.slice(sectionStart);
  const boundaryOffset = remainder.search(/^## /m);
  const sectionEnd = boundaryOffset < 0 ? text.length : sectionStart + boundaryOffset;
  const lines = text.slice(sectionStart, sectionEnd).split('\n');
  const coalesced: Array<string | ParsedHeartbeat> = [];
  let previousHeartbeat: ParsedHeartbeat | undefined;

  for (const line of lines) {
    const heartbeat = parseHeartbeat(line);
    if (!heartbeat) {
      coalesced.push(line);
      previousHeartbeat = undefined;
      continue;
    }
    if (
      previousHeartbeat &&
      previousHeartbeat.note === heartbeat.note &&
      previousHeartbeat.count <= Number.MAX_SAFE_INTEGER - heartbeat.count
    ) {
      previousHeartbeat.count += heartbeat.count;
      previousHeartbeat.coalesced = true;
      coalesced[coalesced.length - 1] = previousHeartbeat;
    } else {
      coalesced.push(heartbeat);
      previousHeartbeat = heartbeat;
    }
  }

  const eligible = coalesced.reduce<number[]>((indices, entry, index) => {
    if (typeof entry !== 'string') indices.push(index);
    return indices;
  }, []);
  const overflow = new Set(eligible.slice(MAX_HANDOFF_HEARTBEATS));
  const bounded = coalesced
    .filter((_, index) => !overflow.has(index))
    .map((entry) =>
      typeof entry === 'string' ? entry : entry.coalesced ? formatHeartbeat(entry) : entry.raw,
    )
    .join('\n');
  return `${text.slice(0, sectionStart)}${bounded}${text.slice(sectionEnd)}`;
}

/** Create the handoff skeleton. Idempotent — an existing file (resume,
 *  continuation) is never overwritten. Returns the file path. */
export function seedHandoffFile(dataDir: string, run: HandoffSeed): string {
  const file = handoffPath(dataDir, run.id);
  if (existsSync(file)) return file;
  const header =
    `# Handoff — ${run.title}\n\n` +
    `**Task id:** ${run.id}\n` +
    `**Workflow:** ${run.workflow}\n` +
    (run.branch ? `**Branch:** ${run.branch}\n` : '') +
    (run.worktreePath ? `**Worktree:** ${run.worktreePath}\n` : '') +
    `\n## Goal\n\n${run.task.trim() || '(given as attachments only)'}\n\n` +
    `## Progress log\n\n` +
    `## Resume notes\n`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, header, 'utf8');
  } catch {
    // best effort — a read-only data dir must not break the run
  }
  return file;
}

/**
 * Onni's own heartbeat (the janitor pattern): insert `- <ISO ts> — <note>`
 * right under the `## Progress log` header (newest at the top), so the file
 * stays current even when the agent forgets to write. Missing header →
 * append at the end of the file; missing file → no-op.
 */
export function appendHandoffHeartbeat(dataDir: string, runId: string, note: string): void {
  const file = handoffPath(dataDir, runId);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return; // not seeded — nothing to heartbeat
  }
  const line = `- ${new Date().toISOString()} — ${note}\n`;
  const marker = '## Progress log\n';
  const idx = text.indexOf(marker);
  const next =
    idx >= 0
      ? `${text.slice(0, idx + marker.length)}\n${line}${text.slice(idx + marker.length).replace(/^\n+/, '')}`
      : `${text}${text.endsWith('\n') || text === '' ? '' : '\n'}${line}`;
  try {
    writeFileSync(file, boundProgressLog(next), 'utf8');
  } catch {
    // best effort
  }
}

/** Full handoff markdown, or '' when the file doesn't exist (yet). */
export function readHandoff(dataDir: string, runId: string): string {
  try {
    return readFileSync(handoffPath(dataDir, runId), 'utf8');
  } catch {
    return '';
  }
}

export function deleteHandoff(dataDir: string, runId: string): void {
  try {
    rmSync(handoffPath(dataDir, runId), { force: true });
  } catch {
    // best effort
  }
}

export type HandoffRole = 'default' | 'roster-worker';

export interface HandoffInstructionsOptions {
  role?: HandoffRole;
  hasAttachments?: boolean;
}

const HANDOFF_JOURNAL = `## Handoff (onni)

ONNI_HANDOFF_FILE (env) is this task's rolling handoff file:
1. Start by reading it — "Resume notes" from an earlier session is your starting context.
2. After each milestone (passing tests, commit, PR, scope decision), prepend one terse timestamped line under "## Progress log".
3. Before finishing or pausing, update "## Resume notes" with what's done, what's next, and any blockers (leave empty only when truly complete).`;

const DONE_MARKER_DEFAULT = `Task completion marker: when the goal is fully achieved and you have nothing to ask the user, end your final message with a line containing exactly ONNI:DONE (never while unfinished or unverified). If waiting on the user, end normally without it.`;

const DONE_MARKER_WORKER = `Task completion marker: when your assignment is finished and verified, end your final message with a line containing exactly ONNI:DONE (never while unfinished or unverified).`;

const MONITORING_MARKER = `Still-working marker: if you end a turn while working on your own downstream work (dispatched tasks/sub-agents or a monitored command) and are not waiting on the user, end with a line containing exactly ONNI:MONITORING. Dispatching a sub-agent is exactly this case, whether it finishes in-turn or runs in the background and sends a completion notification later — an unmarked turn-end looks like waiting on the user. Example (marker on the very last line):

    Dispatched 3 sub-agents to investigate the failing migration; I'll continue as soon as they report.
    ONNI:MONITORING

Never combine ONNI:MONITORING with ONNI:DONE. The park is bounded: onni wakes you on any configured re-check cadence (handing off after the re-check cap unless a child is still in flight) or after 4× the waiting idle timeout (default 60 min); an unanswered hand-off fails (or parks at waiting if idle timeout is off), so re-emit ONNI:MONITORING on re-checks while downstream work stays pending.`;

const ASK_MARKER_DEFAULT = `Structured question marker: when blocked on a genuine user decision (prefer sensible defaults), end your turn with ONE single-line ONNI:ASK <json> at the very end: {"questions":[{"header":"≤12-char label","question":"clear question ending in ?","multiSelect":false,"options":[{"label":"short choice","description":"trade-off"}]}]}. Use only those keys (plus optional non-empty "id" ≤64 chars): 1–20 unique questions (1–400 chars), header 1–12 chars, 2–10 unique option labels per question (1–60 chars, description ≤280 chars), valid JSON with no trailing commas and all braces closed (invalid JSON renders raw). The card already adds "Other…" and "Need more info" — never add either as an option yourself. Act on custom user text; if the user picks "Need more info", explain the context, trade-offs, and impact of each option, then ask it again with ONNI:ASK (never guess). Put all open user decisions in ONE card, and never combine ONNI:ASK with ONNI:DONE or ONNI:MONITORING.`;

const ASK_MARKER_WORKER = `Structured question / Guard marker: when blocked by the Guard (irreversible, financial, or outside-scope action), end your turn with a single-line ONNI:ASK {"questions":[{"header":"≤12 chars","question":"…?","options":[{"label":"…","description":"…"},{"label":"…"}]}]} (valid one-line JSON: 1–20 questions, 2–10 options, never combined with ONNI:DONE) or bare ONNI:ASK, and stop.`;

const TASK_REF_MARKERS = `Task reference markers: once you know this task's subject PR/issue (named or newly opened), emit ONNI:PR=<number> and/or ONNI:ISSUE=<number> on its own line (unindented, not in a code fence); re-emit if the subject changes, and declare only this task's own subject. You may also emit ONNI:TITLE=<terse gerund phrase, max 40 chars, e.g. "implementing comment threads">. Put these above any ONNI:DONE / ONNI:MONITORING line — those two always come last.`;

const PASTED_ATTACHMENTS_NOTE = `## Pasted attachments
User-attached screenshots and files (PDF, text, archives — any type) are saved as real files whose absolute paths appear in the message. Read or use the file at its path (saving, uploading, attaching); an inline image copy is for viewing only, and a non-image attachment exists ONLY as the file at that path.`;

/**
 * Role-scoped system-prompt instructions for the handoff journal, control markers,
 * and pasted attachments (spec 007). Appended to every agent step.
 */
export function handoffInstructions(options: HandoffInstructionsOptions = {}): string {
  const role = options.role ?? 'default';
  const sections =
    role === 'roster-worker'
      ? [HANDOFF_JOURNAL, DONE_MARKER_WORKER, ASK_MARKER_WORKER]
      : [HANDOFF_JOURNAL, DONE_MARKER_DEFAULT, MONITORING_MARKER, ASK_MARKER_DEFAULT, TASK_REF_MARKERS];
  if (options.hasAttachments) sections.push(PASTED_ATTACHMENTS_NOTE);
  return sections.join('\n\n');
}

/**
 * Full handoff contract (plain/manager role, attachments note included). Kept for
 * callers and tests that inspect the complete default contract directly.
 */
export const HANDOFF_INSTRUCTIONS = handoffInstructions({ role: 'default', hasAttachments: true });
