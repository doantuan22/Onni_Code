/**
 * `onni task peek` — what a manager sees of a worker without opening its worktree (plan v2 §7).
 * Everything here is pure: the engine supplies the events, the read-only git result and the
 * redaction callback; this file decides the lines, their caps and their order.
 */
import {
  PEEK_TAIL_MAX_CHARS_PER_ENTRY,
  PEEK_TAIL_MAX_CHARS_PER_LINE,
  PEEK_TAIL_MAX_LINES,
  PEEK_TRANSCRIPT_ENTRY_MAX_BYTES,
  PEEK_TRANSCRIPT_PAGE_MAX_BYTES,
  type DispatchPeek,
  type DispatchPeekEntry,
} from '@onni/contract';
import { truncateUtf8Bytes } from '../core/utf8-chunks.ts';
import type { RunEvent } from '../runs/store.ts';

/** The only event fields a tail may show: free text a model or the engine wrote for a human. */
const TAIL_FIELDS = ['text', 'message', 'name', 'title'] as const;

/** Terminal in the dispatch sense: a worker here will produce no more transcript. */
const SETTLED = new Set(['done', 'review', 'failed', 'cancelled']);

export interface PeekTailOptions {
  maxLines?: number;
  maxCharsPerLine?: number;
  /** Total characters for this entry's tail (the `--all` budget divides this by worker count). */
  maxChars?: number;
  redact?: (line: string) => string;
}

/**
 * The newest lines of a transcript, oldest first. One line per event, from the whitelist above —
 * never raw JSON, never tool output. `truncated` is true when something was dropped for a cap, so
 * the reader knows the tail is not the whole story.
 */
export function peekTail(
  events: readonly RunEvent[],
  opts: PeekTailOptions = {},
): { lines: string[]; truncated: boolean } {
  const maxLines = opts.maxLines ?? PEEK_TAIL_MAX_LINES;
  const maxCharsPerLine = opts.maxCharsPerLine ?? PEEK_TAIL_MAX_CHARS_PER_LINE;
  const maxChars = opts.maxChars ?? PEEK_TAIL_MAX_CHARS_PER_ENTRY;
  const redact = opts.redact ?? ((line: string) => line);
  const kept: string[] = [];
  let used = 0;
  let truncated = false;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const line = lineOf(events[index], maxCharsPerLine, redact);
    if (line === undefined) continue;
    if (kept.length >= maxLines || used + line.length + 1 > maxChars) {
      truncated = true;
      break;
    }
    kept.push(line);
    used += line.length + 1;
  }
  return { lines: kept.reverse(), truncated };
}

function lineOf(event: RunEvent | undefined, maxChars: number, redact: (line: string) => string): string | undefined {
  if (!event) return undefined;
  for (const field of TAIL_FIELDS) {
    const value = event[field];
    if (typeof value !== 'string') continue;
    const compact = value.replace(/\s+/g, ' ').trim();
    if (!compact) continue;
    return redact(compact).slice(0, maxChars);
  }
  return undefined;
}

/**
 * Minutes since the newest event. Named for what it measures — silence in the transcript — not
 * "stuck": a worker running one long tool is quiet and perfectly healthy.
 */
export function quietMinutesOf(events: readonly RunEvent[], now = Date.now()): number | null {
  const newest = events.at(-1)?.ts;
  if (!newest) return null;
  const then = Date.parse(newest);
  if (!Number.isFinite(then)) return null;
  return Math.max(0, Math.floor((now - then) / 60_000));
}

/**
 * Which workers a compact `peek` lists, and how many it hides. Live work first (that is what a
 * manager is peeking AT); settled workers only fill the remaining room, oldest first, so the
 * order is stable between calls.
 */
export function orderPeekCandidates<T extends { status: string; createdAt: string }>(
  runs: readonly T[],
  max: number,
): { chosen: T[]; omitted: number } {
  const byAge = (a: T, b: T) => a.createdAt.localeCompare(b.createdAt);
  const live = runs.filter((run) => !SETTLED.has(run.status)).sort(byAge);
  const settled = runs.filter((run) => SETTLED.has(run.status)).sort(byAge);
  const ordered = [...live, ...settled];
  return { chosen: ordered.slice(0, max), omitted: Math.max(0, ordered.length - max) };
}

export interface PeekTranscriptOptions {
  page?: number;
  maxBytes?: number;
  maxEntryBytes?: number;
  redact?: (text: string) => string;
}

export interface PeekTranscriptResult {
  page: number;
  totalPages: number;
  hasMore: boolean;
  bytes: number;
  maxBytes: number;
  text: string;
}

export type TranscriptSearchKind = 'message' | 'tool' | 'error';

export interface SearchTranscriptOptions {
  targetId: string;
  query?: string;
  kinds?: readonly TranscriptSearchKind[];
  cursor?: number;
  maxBytes?: number;
  maxEntryBytes?: number;
  redact?: (text: string) => string;
}

export interface TranscriptSearchMatch {
  seq: number;
  kind: TranscriptSearchKind;
  snippet: string;
}

export interface SearchTranscriptResult {
  targetId: string;
  matches: TranscriptSearchMatch[];
  next_cursor: number | null;
  total_events: number;
}

function stringField(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function formatToolInput(input: unknown): string {
  if (input === undefined || input === null) return '';
  if (typeof input === 'string') return input.replace(/\s+/g, ' ').trim();
  try {
    const serialized = JSON.stringify(input);
    return serialized && serialized !== '{}' ? serialized : '';
  } catch {
    return '';
  }
}

function normalizeTextForDedup(text: string): string {
  return text.replace(/\s+/g, '');
}

function pushV2ItemEntries(item: Record<string, unknown>, out: string[], results: string[]): void {
  const kind = stringField(item, 'kind');
  if (kind === 'message') {
    const role = item.role === 'user' ? 'user' : 'assistant';
    const text = stringField(item, 'text')?.trim();
    if (text) out.push(`[${role}] ${text}`);
    return;
  }
  if (kind !== 'tool') return;
  const name = stringField(item, 'name')?.trim() || 'tool';
  const status = stringField(item, 'status')?.trim();
  const title = stringField(item, 'title')?.replace(/\s+/g, ' ').trim();
  const inputSummary = formatToolInput(item.input);
  const detail = title && inputSummary && !title.includes(inputSummary)
    ? `${title} — ${inputSummary}`
    : title || inputSummary || '(no input)';
  out.push(`[tool ${name}${status ? ` (${status})` : ''}] ${detail}`);
  const err = stringField(item, 'error')?.trim();
  if (err) results.push(`[tool-error ${name}] ${err}`);
  const output = stringField(item, 'output')?.trim();
  const exit = typeof item.exitCode === 'number' ? ` exit=${item.exitCode}` : '';
  if (output) results.push(`[tool-result ${name}${exit}] ${output}`);
  else if (exit && !err) results.push(`[tool-result ${name}${exit}]`);
}

function toolKey(event: RunEvent, id: string): string {
  return JSON.stringify([event.stepId ?? '', id]);
}

type TurnEntry =
  | { kind: 'v2'; lines: string[] }
  | { kind: 'text'; text: string; continuation: boolean }
  | { kind: 'tool-call'; key?: string; tool: string; input: unknown }
  | { kind: 'tool-result'; key?: string; result: string; isError: boolean };

/**
 * Turn persisted run events (v1 and/or v2) into chronological transcript entries covering messages,
 * tool calls/results and errors, suppressing v1 twins when v2 covers the same turn.
 */
export function extractTranscriptEntries(events: readonly RunEvent[]): string[] {
  const entries: string[] = [];
  const toolNames = new Map<string, string>();
  const v2Items = new Map<string, { item: Record<string, unknown>; first: string[]; last: string[] }>();
  const v2MessageTexts: string[] = [];
  const turn: TurnEntry[] = [];
  let lastError: string | undefined;

  const pushError = (message: string | undefined) => {
    const trimmed = message?.trim();
    if (!trimmed || trimmed === lastError) return;
    lastError = trimmed;
    entries.push(`[error] ${trimmed}`);
  };

  const flushV1Texts = (blocks: Array<{ text: string; continuation: boolean }>, skipNormalized: Set<string> | null) => {
    let grouped = '';
    const emit = () => {
      const trimmed = grouped.trim();
      grouped = '';
      if (!trimmed) return;
      if (skipNormalized && skipNormalized.has(normalizeTextForDedup(trimmed))) return;
      entries.push(`[assistant] ${trimmed}`);
    };
    for (const block of blocks) {
      if (!block.text.trim() && !grouped) continue;
      if (!grouped) grouped = block.text;
      else if (block.continuation) grouped += block.text;
      else {
        emit();
        grouped = block.text;
      }
    }
    emit();
  };

  const flushTurn = () => {
    for (const [key, { item, first, last }] of v2Items) {
      pushV2ItemEntries(item, first, last);
      if (item.kind === 'tool') toolNames.set(key, stringField(item, 'name') ?? 'tool');
    }

    const v1Texts: Array<{ text: string; continuation: boolean }> = [];
    const flushTextsNow = () => {
      if (v1Texts.length === 0) return;
      const skip = v2MessageTexts.length > 0
        ? new Set([
            ...v2MessageTexts.map(normalizeTextForDedup),
            normalizeTextForDedup(v2MessageTexts.join('')),
          ])
        : null;
      flushV1Texts(v1Texts, skip);
      v1Texts.length = 0;
    };

    for (const entry of turn) {
      if (entry.kind === 'text') {
        v1Texts.push({ text: entry.text, continuation: entry.continuation });
        continue;
      }
      if (entry.kind === 'v2') {
        if (entry.lines.length) {
          flushTextsNow();
          entries.push(...entry.lines);
          entry.lines.length = 0;
        }
        continue;
      }
      const twin = entry.key ? v2Items.get(entry.key) : undefined;
      if (twin?.item.kind === 'tool') {
        if (entry.kind === 'tool-call') {
          // A completion-only v2 snapshot may arrive after the v1 result.
          const call = twin.first.shift();
          if (call) {
            flushTextsNow();
            entries.push(call);
          }
          continue;
        }
        if (stringField(twin.item, 'output')?.trim() || stringField(twin.item, 'error')?.trim()) continue;
      }
      flushTextsNow();
      if (entry.kind === 'tool-call') {
        if (entry.key) toolNames.set(entry.key, entry.tool);
        const inputSummary = formatToolInput(entry.input);
        entries.push(`[tool ${entry.tool}] ${inputSummary || '(no input)'}`);
      } else {
        const toolName = entry.key ? toolNames.get(entry.key) : undefined;
        const prefix = entry.isError ? 'tool-error' : 'tool-result';
        entries.push(`[${prefix}${toolName ? ` ${toolName}` : ''}] ${entry.result.trim() || '(empty)'}`);
      }
    }
    flushTextsNow();

    v2Items.clear();
    v2MessageTexts.length = 0;
    turn.length = 0;
  };

  for (const event of events) {
    if (event.type === 'user-message') {
      flushTurn();
      const text = stringField(event, 'text')?.trim();
      if (text) entries.push(`[user] ${text}`);
      continue;
    }
    if (event.type === 'turn.started') {
      flushTurn();
      continue;
    }
    if (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed') {
      const raw = event.item;
      if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
        const item = raw as Record<string, unknown>;
        const id = stringField(item, 'id');
        if (id) {
          // Render the latest snapshot at the call and result positions, not ahead of v1 events.
          const key = toolKey(event, id);
          const lines: string[] = [];
          turn.push({ kind: 'v2', lines });
          v2Items.set(key, { item, first: v2Items.get(key)?.first ?? lines, last: lines });
          if (item.kind === 'message' && typeof item.text === 'string') v2MessageTexts.push(item.text);
        }
      }
      continue;
    }
    if (event.type === 'text' && typeof event.text === 'string') {
      turn.push({ kind: 'text', text: event.text, continuation: event.continuation === true });
      continue;
    }
    if (event.type === 'tool-call') {
      const id = stringField(event, 'id');
      turn.push({
        kind: 'tool-call',
        ...(id ? { key: toolKey(event, id) } : {}),
        tool: stringField(event, 'tool') ?? 'tool',
        input: event.input,
      });
      continue;
    }
    if (event.type === 'tool-result') {
      const id = stringField(event, 'toolCallId');
      turn.push({
        kind: 'tool-result',
        ...(id ? { key: toolKey(event, id) } : {}),
        result: typeof event.result === 'string' ? event.result : formatToolInput(event.result),
        isError: event.isError === true,
      });
      continue;
    }
    if (event.type === 'error' || event.type === 'session.error') {
      flushTurn();
      pushError(stringField(event, 'message'));
    }
  }
  flushTurn();
  return entries;
}

/**
 * Redacted, byte-bounded paginated transcript for `onni task peek <worker> --transcript [--page N]`.
 * Redacts each entry before byte truncation so secrets cannot leak across a cut boundary.
 */
export function peekTranscript(
  events: readonly RunEvent[],
  opts: PeekTranscriptOptions = {},
): PeekTranscriptResult {
  const maxBytes = Math.max(1, Math.trunc(opts.maxBytes ?? PEEK_TRANSCRIPT_PAGE_MAX_BYTES));
  const entryCap = Math.min(maxBytes, Math.max(1, Math.trunc(opts.maxEntryBytes ?? PEEK_TRANSCRIPT_ENTRY_MAX_BYTES)));
  const page = Math.max(1, Math.trunc(opts.page ?? 1));
  const redact = opts.redact ?? ((text: string) => text);

  const pages: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;

  for (const raw of extractTranscriptEntries(events)) {
    const safe = redact(raw).trim();
    if (!safe) continue;
    const bounded = truncateUtf8Bytes(safe, entryCap, '… (truncated)').text;
    if (!bounded) continue;
    const entryBytes = Buffer.byteLength(bounded, 'utf8');
    const sepBytes = current.length > 0 ? 1 : 0;
    if (current.length > 0 && currentBytes + sepBytes + entryBytes > maxBytes) {
      pages.push(current);
      current = [bounded];
      currentBytes = entryBytes;
    } else {
      current.push(bounded);
      currentBytes += sepBytes + entryBytes;
    }
  }
  if (current.length > 0) pages.push(current);

  const totalPages = pages.length;
  const text = (pages[page - 1] ?? []).join('\n');
  return {
    page,
    totalPages,
    hasMore: page < totalPages,
    bytes: Buffer.byteLength(text, 'utf8'),
    maxBytes,
    text,
  };
}

function classifyTranscriptEntry(entry: string): TranscriptSearchKind {
  if (entry.startsWith('[error]') || entry.startsWith('[tool-error]') || entry.startsWith('[tool-error ')) {
    return 'error';
  }
  if (entry.startsWith('[tool ') || entry.startsWith('[tool-result]') || entry.startsWith('[tool-result ')) {
    return 'tool';
  }
  return 'message';
}

function excerptAroundMatch(safe: string, matchPos: number, entryCap: number): string {
  const suffix = '… (truncated)';
  if (Buffer.byteLength(safe, 'utf8') <= entryCap) return safe;
  // Keep the leading prefix when the match is already inside the head slice.
  const head = truncateUtf8Bytes(safe, entryCap, suffix).text;
  if (head.toLowerCase().includes(safe.slice(matchPos, matchPos + 1).toLowerCase()) && matchPos + 1 < head.length - suffix.length) {
    return head;
  }
  const lead = Math.max(0, matchPos - Math.floor(entryCap / 4));
  const window = lead > 0 ? `… ${safe.slice(lead)}` : safe;
  return truncateUtf8Bytes(window, entryCap, suffix).text;
}

/**
 * Search normalized transcript entries (from `extractTranscriptEntries`) with a literal
 * case-insensitive substring and/or kind filter (`message` | `tool` | `error`). Redacts before
 * matching or slicing, indexes by normalized entry index, and bounds serialized output to
 * `maxBytes` (at most `PEEK_TRANSCRIPT_PAGE_MAX_BYTES`).
 */
export function searchTranscript(
  events: readonly RunEvent[],
  opts: SearchTranscriptOptions,
): SearchTranscriptResult {
  const entries = extractTranscriptEntries(events);
  const totalEvents = entries.length;
  const start = Math.max(0, Math.trunc(opts.cursor ?? 0));
  const maxBytes = Math.min(PEEK_TRANSCRIPT_PAGE_MAX_BYTES, Math.max(1, Math.trunc(opts.maxBytes ?? PEEK_TRANSCRIPT_PAGE_MAX_BYTES)));
  const entryCap = Math.min(maxBytes, Math.max(1, Math.trunc(opts.maxEntryBytes ?? PEEK_TRANSCRIPT_ENTRY_MAX_BYTES)));
  const redact = opts.redact ?? ((text: string) => text);
  const needle = opts.query !== undefined && opts.query.length > 0 ? opts.query.toLowerCase() : undefined;
  const kindSet = opts.kinds?.length ? new Set<TranscriptSearchKind>(opts.kinds) : undefined;

  const matches: TranscriptSearchMatch[] = [];
  let nextCursor: number | null = null;
  // A later match may have a wider index; the last page serializes null (four bytes).
  const cursorBudget = totalEvents >= 10_000 ? totalEvents : null;

  for (let index = start; index < entries.length; index += 1) {
    const raw = entries[index]!;
    const kind = classifyTranscriptEntry(raw);
    if (kindSet && !kindSet.has(kind)) continue;

    const safe = redact(raw).trim();
    if (!safe) continue;

    let snippet: string;
    if (needle !== undefined) {
      const matchPos = safe.toLowerCase().indexOf(needle);
      if (matchPos < 0) continue;
      snippet = excerptAroundMatch(safe, matchPos, entryCap);
    } else {
      snippet = truncateUtf8Bytes(safe, entryCap, '… (truncated)').text;
    }
    if (!snippet) continue;

    const candidate: TranscriptSearchMatch = { seq: index, kind, snippet };
    const projectedBytes = Buffer.byteLength(
      JSON.stringify({
        targetId: opts.targetId,
        matches: [...matches, candidate],
        next_cursor: cursorBudget,
        total_events: totalEvents,
      }),
      'utf8',
    );
    if (projectedBytes > maxBytes) {
      if (matches.length > 0) {
        nextCursor = index;
        break;
      }
      const overhead = Buffer.byteLength(
        JSON.stringify({
          targetId: opts.targetId,
          matches: [{ seq: index, kind, snippet: '' }],
          next_cursor: cursorBudget,
          total_events: totalEvents,
        }),
        'utf8',
      );
      let remaining = maxBytes - overhead;
      let prefix = '';
      for (const char of snippet) {
        remaining -= Buffer.byteLength(JSON.stringify(char)) - 2;
        if (remaining < 0) break;
        prefix += char;
      }
      if (!prefix) throw new RangeError('max_bytes is too small for a transcript match');
      candidate.snippet = prefix;
    }
    matches.push(candidate);
  }

  const page = {
    targetId: opts.targetId,
    matches,
    next_cursor: nextCursor,
    total_events: totalEvents,
  };
  if (!matches.length && Buffer.byteLength(JSON.stringify(page)) > maxBytes) {
    throw new RangeError('max_bytes is too small for a transcript page');
  }
  return page;
}

/** Last redacted assistant message from normalized transcript entries (covers v1 and v2). */
export function lastAssistantTranscriptMessage(events: readonly RunEvent[]): string | undefined {
  const entries = extractTranscriptEntries(events);
  const prefix = '[assistant] ';
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.startsWith(prefix)) {
      const text = entry.slice(prefix.length).trim();
      if (text) return text;
    }
  }
  return undefined;
}

/** The human-readable answer `onni task peek` prints. Compact entries stay within ten lines. */
export function formatPeek(peek: DispatchPeek): string {
  if (peek.transcript) {
    const t = peek.transcript;
    const id8 = t.targetId.slice(0, 8);
    if (t.totalPages === 0) return `transcript ${id8}: no messages or tool calls yet`;
    if (t.page > t.totalPages) return `transcript ${id8} (page ${t.page}/${t.totalPages}): no entries on this page`;
    const lines = [`transcript ${id8} (page ${t.page}/${t.totalPages}, ${t.bytes}/${t.maxBytes} bytes)`];
    if (t.text) lines.push(t.text);
    if (t.hasMore) lines.push(`(more transcript pages — pass --page ${t.page + 1})`);
    return lines.join('\n');
  }
  if (peek.diff) {
    const d = peek.diff;
    const id8 = d.targetId.slice(0, 8);
    const scope = d.path ? ` (${d.path})` : '';
    if (d.state === 'unavailable') return `diff ${id8}${scope}: unavailable — ${d.reason ?? 'the worktree is gone or unreadable'}`;
    if (d.state === 'timeout') return `diff ${id8}${scope}: timed out`;
    if (!d.diff) return `diff ${id8}${scope}: no tracked changes`;
    const lines = [`diff ${id8}${scope} (${d.bytes}/${d.maxBytes} bytes)`, d.diff];
    if (d.truncated) lines.push('… (diff truncated)');
    return lines.join('\n');
  }
  if (peek.workers.length === 0) return 'no workers in this tree yet';
  const blocks = peek.workers.map(formatEntry);
  if (peek.workersOmitted > 0) {
    blocks.push(`(+${peek.workersOmitted} more worker${peek.workersOmitted === 1 ? '' : 's'} not shown — peek one by id)`);
  }
  return blocks.join('\n\n');
}

function formatEntry(entry: DispatchPeekEntry): string {
  const lines = [`${entry.id.slice(0, 8)}  ${entry.status}${entry.activity ? ` (${entry.activity})` : ''} — ${entry.title}`];
  const facts: string[] = [];
  if (entry.runner) facts.push(entry.model ? `${entry.runner} (${entry.model})` : entry.runner);
  if (entry.costUsd !== undefined) facts.push(`$${entry.costUsd.toFixed(2)}`);
  if (entry.tokensUsed > 0) facts.push(`${entry.tokensUsed.toLocaleString('en-US')} tokens`);
  if (entry.quietMinutes !== null) facts.push(`no new activity for ${entry.quietMinutes}m`);
  if (facts.length > 0) lines.push(`  ${facts.join(' · ')}`);
  if (entry.currentStep) lines.push(`  step: ${entry.currentStep.name} (${entry.currentStep.status})`);
  if (entry.branch) lines.push(`  branch ${entry.branch}${entry.baseBranch ? ` from ${entry.baseBranch}` : ''}`);
  if (entry.lastManagerDelivery) {
    const delivery = entry.lastManagerDelivery;
    lines.push(`  manager delivery: ${delivery.state} (${delivery.capability})${delivery.reasonCode ? ` — ${delivery.reasonCode}` : ''} [${delivery.deliveryId.slice(0, 8)}]`);
  }
  lines.push(`  ${filesLine(entry)}`);
  if (entry.tail.length > 0) {
    lines.push('  recent:');
    for (const line of entry.tail) lines.push(`  | ${line}`);
    if (entry.tailTruncated) lines.push('  | … truncated');
  }
  return lines.join('\n');
}

function filesLine(entry: DispatchPeekEntry): string {
  if (entry.filesState === 'unavailable') return 'files: unavailable — the worktree is gone or unreadable; this is NOT "nothing changed"';
  if (entry.filesState === 'timeout') return 'files: timed out — unknown, not "nothing changed"';
  if (entry.files.length === 0 && entry.filesOmitted === 0) return 'files: nothing changed yet';
  const omitted = entry.filesOmitted > 0 ? ` (+${entry.filesOmitted} more)` : '';
  return `files (${entry.files.length + entry.filesOmitted}): ${entry.files.join(', ')}${omitted}`;
}
