import { createReadStream, type Stats } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { z } from 'zod';
import { MAX_RUN_EVENT_LINE_BYTES, readBoundedNdjsonLines, truncatedRunEvent } from './ndjson.ts';

import {
  RUN_HISTORY_PAGE_ITEMS,
  type RunEvent,
  type RunHistoryContext,
  type RunHistoryEvent,
  type RunHistoryPage,
} from '@onni/contract';

const READ_CHUNK_BYTES = 64 * 1024;
const MAX_CURSOR_BYTES = 2_048;

const pageCursorSchema = z.object({
  v: z.literal(1),
  kind: z.literal('page'),
  direction: z.enum(['older', 'newer']),
  fileSize: z.number().int().nonnegative(),
  boundarySeq: z.number().int().nonnegative(),
  beforeOffset: z.number().int().nonnegative().optional(),
  turnOffset: z.number().int().nonnegative().optional(),
  turnEndOffset: z.number().int().nonnegative().optional(),
}).refine(({ beforeOffset, turnOffset, turnEndOffset, fileSize }) =>
  [beforeOffset, turnOffset, turnEndOffset].every(offset => offset === undefined || offset <= fileSize));

const liveCursorSchema = z.object({
  v: z.literal(1),
  kind: z.literal('live'),
  offset: z.number().int().nonnegative(),
  boundarySeq: z.number().int().nonnegative(),
});

export class HistoryCursorError extends Error {
  readonly status: 400 | 409;

  constructor(status: 400 | 409, message: string) {
    super(message);
    this.name = 'HistoryCursorError';
    this.status = status;
  }
}

function encodeCursor(value: z.infer<typeof pageCursorSchema> | z.infer<typeof liveCursorSchema>): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): unknown {
  if (cursor.length === 0 || cursor.length > MAX_CURSOR_BYTES) {
    throw new HistoryCursorError(400, 'invalid history cursor');
  }
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
  } catch {
    throw new HistoryCursorError(400, 'invalid history cursor');
  }
}

export function decodePageCursor(cursor: string): z.infer<typeof pageCursorSchema> {
  const parsed = pageCursorSchema.safeParse(decodeCursor(cursor));
  if (!parsed.success) throw new HistoryCursorError(400, 'invalid history cursor');
  return parsed.data;
}

export function decodeLiveCursor(cursor: string): z.infer<typeof liveCursorSchema> {
  const parsed = liveCursorSchema.safeParse(decodeCursor(cursor));
  if (!parsed.success) throw new HistoryCursorError(400, 'invalid live cursor');
  return parsed.data;
}

function parseLine(line: string | Buffer, oversized = false): RunHistoryEvent | null {
  const bytes = Buffer.isBuffer(line) ? line : Buffer.from(line, 'utf8');
  if (oversized || bytes.length > MAX_RUN_EVENT_LINE_BYTES) {
    return truncatedRunEvent(bytes) as RunHistoryEvent;
  }
  try {
    const value = JSON.parse(bytes.toString('utf8')) as Partial<RunHistoryEvent>;
    return typeof value.seq === 'number' && typeof value.type === 'string' && typeof value.ts === 'string'
      ? (value as RunHistoryEvent)
      : null;
  } catch {
    return null;
  }
}

/**
 * Split a chunk read from right to left without decoding the unfinished record at its left edge.
 * NDJSON separators are single-byte ASCII, so complete records can be decoded safely after the
 * first LF while the raw prefix waits for the preceding byte chunk.
 */
function completeReverseLines(
  chunk: Buffer,
  suffix: Buffer,
  suffixBytes = suffix.length,
): { prefix: Buffer; prefixBytes: number; lines: Buffer[]; offsets: number[]; lengths: number[]; oversized: boolean[] } {
  const combined = suffix.length === 0 ? chunk : Buffer.concat([chunk, suffix]);
  const firstNewline = combined.indexOf(0x0a);
  if (firstNewline === -1) {
    return {
      prefix: Buffer.from(combined.subarray(0, MAX_RUN_EVENT_LINE_BYTES)),
      prefixBytes: chunk.length + suffixBytes,
      lines: [], offsets: [], lengths: [], oversized: [],
    };
  }
  const lines: Buffer[] = [];
  const offsets: number[] = [];
  const lengths: number[] = [];
  const oversized: boolean[] = [];
  let start = firstNewline + 1;
  for (;;) {
    const newline = combined.indexOf(0x0a, start);
    offsets.push(start);
    const storedLength = (newline === -1 ? combined.length : newline) - start;
    const hiddenSuffixBytes = newline === -1 ? Math.max(0, suffixBytes - suffix.length) : 0;
    const lineBytes = storedLength + hiddenSuffixBytes;
    lengths.push(lineBytes);
    oversized.push(lineBytes > MAX_RUN_EVENT_LINE_BYTES);
    const line = combined.subarray(start, newline === -1 ? combined.length : newline);
    lines.push(lineBytes > MAX_RUN_EVENT_LINE_BYTES
      ? Buffer.from(line.subarray(0, MAX_RUN_EVENT_LINE_BYTES))
      : Buffer.from(line));
    if (newline === -1) break;
    start = newline + 1;
  }
  return {
    prefix: Buffer.from(combined.subarray(0, Math.min(firstNewline, MAX_RUN_EVENT_LINE_BYTES))),
    prefixBytes: firstNewline,
    lines,
    offsets,
    lengths,
    oversized,
  };
}

interface CanonicalItem {
  key: string;
  firstSeq: number;
  lastSeq: number;
}

interface HistoryScan {
  events: RunHistoryEvent[];
  offsets: Map<number, number>;
  lengths: Map<number, number>;
  canonical?: CanonicalItem[];
  fileSize: number;
  fileHighWater: number;
  reachedStart: boolean;
  reachedEnd: boolean;
  bytesRead: number;
  endOffset?: number;
}

// Spec 2026-07-28: project identity/text evidence, keeping large tool outputs on disk until selected.
function projectionEvent(event: RunHistoryEvent): RunHistoryEvent {
  const { seq, ts, type, stepId, id, toolCallId, status } = event;
  const result: RunHistoryEvent = { seq, ts, type, stepId, id, toolCallId, status };
  if (type === 'text') result.text = event.text;
  if (event.truncated === true) result.truncated = true;
  const item = event.item;
  if (type.startsWith('item.') && typeof item === 'object' && item !== null && !Array.isArray(item)) {
    const { id, kind, text } = item as { id?: unknown; kind?: unknown; text?: unknown };
    result.item = { id, kind, ...(kind === 'message' && typeof text === 'string' ? { text } : {}) };
  }
  return result;
}

const HISTORY_CACHE_ENTRIES = 32;
const HISTORY_CACHE_BYTES = 8 * 1024 * 1024;
/** Each retained offset/length pair costs about 128 bytes across two Maps and their numeric entries. */
export const MAX_HISTORY_METADATA_PAIRS = 16_384;
const HISTORY_METADATA_PAIR_BYTES = 96;
const historyCache = new Map<string, { identity: string; scan: HistoryScan; bytes: number }>();
let historyCacheBytes = 0;

/** Test seam: offset projections are disposable and subject to a process-wide byte/LRU budget. */
export function __clearHistoryCacheForTests(): void {
  historyCache.clear();
  historyCacheBytes = 0;
}

function removeHistoryCache(filePath: string): void {
  const entry = historyCache.get(filePath);
  if (!entry) return;
  historyCache.delete(filePath);
  historyCacheBytes -= entry.bytes;
}

function cacheHistoryScan(filePath: string, identity: string, scan: HistoryScan): void {
  removeHistoryCache(filePath);
  let bytes = scan.offsets.size * HISTORY_METADATA_PAIR_BYTES + filePath.length * 2 +
    (scan.canonical ?? []).reduce((bytes, item) => bytes + item.key.length * 2 + 64, 0);
  for (const event of scan.events) {
    bytes += Buffer.byteLength(JSON.stringify(event)) * 2;
    if (bytes > HISTORY_CACHE_BYTES) return;
  }
  if (bytes > HISTORY_CACHE_BYTES) return;
  historyCache.set(filePath, { identity, scan: { ...scan, bytesRead: 0 }, bytes });
  historyCacheBytes += bytes;
  while (historyCache.size > HISTORY_CACHE_ENTRIES || historyCacheBytes > HISTORY_CACHE_BYTES) {
    const oldest = historyCache.keys().next().value;
    if (oldest === undefined) break;
    removeHistoryCache(oldest);
  }
}

function rememberMetadataPair(offsets: Map<number, number>, lengths: Map<number, number>, seq: number, offset: number, length: number): boolean {
  if (!offsets.has(seq) && offsets.size >= MAX_HISTORY_METADATA_PAIRS) return false;
  offsets.set(seq, offset);
  lengths.set(seq, length);
  return true;
}

function metadataTruncationMarker(event: RunHistoryEvent): RunHistoryEvent {
  return { seq: event.seq, ts: event.ts, type: 'history-truncated', truncated: true };
}

function cachedHistoryScan(
  filePath: string,
  identity: string,
  cursor: z.infer<typeof pageCursorSchema> | undefined,
): HistoryScan | undefined {
  const entry = historyCache.get(filePath);
  if (!entry) return undefined;
  if (entry.identity !== identity) {
    removeHistoryCache(filePath);
    return undefined;
  }
  const { scan } = entry;
  const forward = cursor?.direction === 'newer';
  const boundary = cursor?.boundarySeq ?? Number.MAX_SAFE_INTEGER;
  if (forward ? boundary < (scan.events[0]?.seq ?? 0)
    : cursor ? boundary > (scan.events.at(-1)?.seq ?? 0) : !scan.reachedEnd) return undefined;
  const canonical = (scan.canonical ?? canonicalSessionItems(scan.events))
    .filter(item => forward ? item.firstSeq > boundary : item.firstSeq < boundary);
  if (canonical.length < RUN_HISTORY_PAGE_ITEMS + 1 && !(forward ? scan.reachedEnd : scan.reachedStart)) return undefined;
  historyCache.delete(filePath);
  historyCache.set(filePath, entry);
  return { ...scan, canonical, bytesRead: 0 };
}

const STANDALONE_TYPES = new Set([
  'user-message',
  'note',
  'lifecycle',
  'error',
  'session.error',
  'image',
  'check-output',
  'ask.requested',
  'provider-auth-required',
  'history-truncated',
]);

function stringField(event: RunEvent, key: string): string | undefined {
  const value = event[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * Classify the source events into the same protocol-level item units the cockpit renders.
 *
 * Projection always operates on complete collected turns. A v2-covered turn suppresses its v1
 * tool twins; lifecycle snapshots sharing a step/item identity collapse to one item.
 */
export function canonicalSessionItems(events: readonly RunEvent[]): CanonicalItem[] {
  const items = new Map<string, CanonicalItem>();
  let turn = 0;
  let turnHasV2 = false;
  const v1Tools: Array<{ key: string; call: RunEvent; result?: RunEvent }> = [];
  const v1Texts: RunEvent[] = [];
  const v2Texts: string[] = [];

  const upsert = (key: string, event: RunEvent) => {
    const existing = items.get(key);
    if (existing) {
      existing.firstSeq = Math.min(existing.firstSeq, event.seq);
      existing.lastSeq = Math.max(existing.lastSeq, event.seq);
    } else {
      items.set(key, { key, firstSeq: event.seq, lastSeq: event.seq });
    }
  };

  const flushTurn = () => {
    if (!turnHasV2) {
      for (const { key, call, result } of v1Tools) {
        upsert(key, call);
        if (result) upsert(key, result);
      }
      for (const event of v1Texts) upsert(`v1-text:${turn}:${event.seq}`, event);
    } else if (v2Texts.length > 0) {
      const normalize = (text: string) =>
        text
          .replace(/\s*ONNI:DONE\s*$/, '')
          .replace(/\s*ONNI:MONITORING\s*$/, '')
          .replace(/\s*ONNI:ASK[ \t]+\{[\s\S]*\}\s*$/, '')
          .split('\n')
          .filter((line) => !/^ONNI:(?:PR=\d+|ISSUE=\d+|TITLE=.+)\s*$/.test(line))
          .join('\n')
          .replace(/\s+/g, '');
      const v2Normalized = new Set(v2Texts.map(normalize));
      v2Normalized.add(normalize(v2Texts.join('')));
      for (let index = 0; index < v1Texts.length;) {
        const event = v1Texts[index]!;
        const text = stringField(event, 'text') ?? '';
        if (v2Normalized.has(normalize(text))) {
          index += 1;
          continue;
        }
        let matchedEnd = -1;
        let combined = text;
        for (let end = index + 1; end < v1Texts.length; end += 1) {
          combined += stringField(v1Texts[end]!, 'text') ?? '';
          if (v2Normalized.has(normalize(combined))) {
            matchedEnd = end;
            break;
          }
        }
        if (matchedEnd >= index + 1) {
          index = matchedEnd + 1;
          continue;
        }
        upsert(`v1-text:${turn}:${event.seq}`, event);
        index += 1;
      }
    } else {
      for (const event of v1Texts) upsert(`v1-text:${turn}:${event.seq}`, event);
    }
    v1Tools.length = 0;
    v1Texts.length = 0;
    v2Texts.length = 0;
    turnHasV2 = false;
  };

  for (const event of events) {
    if (event.type === 'user-message' || event.type === 'turn.started') {
      flushTurn();
      turn += 1;
    }
    if (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed') {
      const raw = event.item;
      if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
        const id = (raw as { id?: unknown }).id;
        if (typeof id === 'string' && id !== '') {
          turnHasV2 = true;
          upsert(`v2:${event.stepId ?? ''}:${id}`, event);
          const item = raw as { kind?: unknown; text?: unknown };
          if (item.kind === 'message' && typeof item.text === 'string') v2Texts.push(item.text);
        }
      }
      continue;
    }
    if (event.type === 'tool-call') {
      const id = stringField(event, 'id') ?? `seq:${event.seq}`;
      v1Tools.push({ key: `v1-tool:${turn}:${id}`, call: event });
      continue;
    }
    if (event.type === 'tool-result') {
      const id = stringField(event, 'toolCallId');
      const tool = id === undefined ? undefined : v1Tools.find(({ call }) => call.id === id);
      if (tool) tool.result = event;
      continue;
    }
    if (event.type === 'text') {
      v1Texts.push(event);
      continue;
    }
    if (event.type === 'step-end' && event.status === 'failed') {
      upsert(`standalone:${event.seq}`, event);
      continue;
    }
    if (STANDALONE_TYPES.has(event.type)) upsert(`standalone:${event.seq}`, event);
  }
  flushTurn();
  return [...items.values()].sort((a, b) => a.firstSeq - b.firstSeq);
}

async function reverseEventsUntil(
  filePath: string,
  beforeSeq: number,
  wantedItems: number,
  beforeOffset?: number,
  signal?: AbortSignal,
): Promise<HistoryScan> {
  let fileSize = 0;
  try {
    fileSize = (await stat(filePath)).size;
  } catch {
    return { events: [], offsets: new Map(), lengths: new Map(), fileSize: 0, fileHighWater: 0, reachedStart: true, reachedEnd: true, bytesRead: 0 };
  }
  if (fileSize === 0) return { events: [], offsets: new Map(), lengths: new Map(), fileSize, fileHighWater: 0, reachedStart: true, reachedEnd: true, bytesRead: 0 };

  const handle = await open(filePath, 'r');
  // Spec 2026-07-28: offsets skip the newer archive; the preceding turn still folds in full.
  let position = beforeOffset ?? fileSize;
  let suffix: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let suffixBytes = 0;
  const reversed: RunHistoryEvent[] = [];
  const pendingTurn: RunHistoryEvent[] = [];
  const canonicalItems = new Map<string, CanonicalItem>();
  const offsets = new Map<number, number>();
  const lengths = new Map<number, number>();
  let foldedTurns = 0;
  let reachedStart = false;
  let totalBytesRead = 0;
  let fileHighWater = 0;
  let canonical: CanonicalItem[] | undefined;
  let metadataTruncated = false;
  const mergeTurn = (events: RunHistoryEvent[]) => {
    const turnItems = canonicalSessionItems(events);
    for (const item of turnItems) {
      // Tool/text fallback keys are turn-local; v2 and standalone keys remain global.
      const key = item.key.startsWith('v1-') ? `${item.key}:reverse:${foldedTurns}` : item.key;
      const existing = canonicalItems.get(key);
      if (existing) {
        existing.firstSeq = Math.min(existing.firstSeq, item.firstSeq);
        existing.lastSeq = Math.max(existing.lastSeq, item.lastSeq);
      } else canonicalItems.set(key, { ...item, key });
    }
    foldedTurns += 1;
  };
  try {
    while (position > 0 && !metadataTruncated) {
      signal?.throwIfAborted();
      const length = Math.min(READ_CHUNK_BYTES, position);
      position -= length;
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      signal?.throwIfAborted();
      totalBytesRead += bytesRead;
      const split = completeReverseLines(buffer.subarray(0, bytesRead), suffix, suffixBytes);
      suffix = split.prefix;
      suffixBytes = split.prefixBytes;
      const { lines } = split;
      let foundBoundary = false;
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const parsed = parseLine(lines[index]!, split.oversized[index]);
        const event = parsed === null ? null : projectionEvent(parsed);
        if (event) {
          fileHighWater = Math.max(fileHighWater, event.seq);
          if (!rememberMetadataPair(offsets, lengths, event.seq, position + split.offsets[index]!, split.lengths[index]!)) {
            const marker = metadataTruncationMarker(event);
            canonicalItems.set(`standalone:${marker.seq}:metadata-budget`, { key: `standalone:${marker.seq}:metadata-budget`, firstSeq: marker.seq, lastSeq: marker.seq });
            reversed.push(marker);
            metadataTruncated = true;
            break;
          }
          reversed.push(event);
          if (event.type === 'user-message' || event.type === 'turn.started') {
            mergeTurn([event, ...pendingTurn.reverse()]);
            pendingTurn.length = 0;
            foundBoundary = true;
          } else pendingTurn.push(event);
        }
      }
      if (foundBoundary && [...canonicalItems.values()].filter(item => item.firstSeq < beforeSeq).length >= wantedItems + 1) break;
    }
    if (position === 0 && !metadataTruncated) {
      reachedStart = true;
      const parsed = parseLine(suffix, suffixBytes > MAX_RUN_EVENT_LINE_BYTES);
      const event = parsed === null ? null : projectionEvent(parsed);
      if (event) {
        fileHighWater = Math.max(fileHighWater, event.seq);
        if (!rememberMetadataPair(offsets, lengths, event.seq, 0, suffixBytes)) {
          const marker = metadataTruncationMarker(event);
          canonicalItems.set(`standalone:${marker.seq}:metadata-budget`, { key: `standalone:${marker.seq}:metadata-budget`, firstSeq: marker.seq, lastSeq: marker.seq });
          reversed.push(marker);
          metadataTruncated = true;
        }
        if (!metadataTruncated) {
        reversed.push(event);
        pendingTurn.push(event);
        }
      }
    } else if (metadataTruncated) {
      // Keep the bounded recent projection from a huge turn and mark its older omitted tail.
      mergeTurn(pendingTurn.reverse());
      pendingTurn.length = 0;
    } else {
      for (const event of pendingTurn) {
        offsets.delete(event.seq);
        lengths.delete(event.seq);
      }
      reversed.length -= pendingTurn.length;
      pendingTurn.length = 0;
    }
    mergeTurn(pendingTurn.reverse());
    canonical = [...canonicalItems.values()].sort((a, b) => a.firstSeq - b.firstSeq);
  } finally {
    await handle.close();
  }
  return {
    events: reversed.reverse(),
    fileSize,
    fileHighWater,
    reachedStart,
    reachedEnd: beforeOffset === undefined || beforeOffset === fileSize,
    bytesRead: totalBytesRead,
    endOffset: beforeOffset ?? fileSize,
    offsets,
    lengths,
    ...(canonical === undefined ? {} : { canonical }),
  };
}

async function readFileTail(filePath: string, signal?: AbortSignal): Promise<{ fileSize: number; fileHighWater: number; bytesRead: number }> {
  let fileSize = 0;
  try {
    fileSize = (await stat(filePath)).size;
  } catch {
    return { fileSize: 0, fileHighWater: 0, bytesRead: 0 };
  }
  if (fileSize === 0) return { fileSize, fileHighWater: 0, bytesRead: 0 };
  const handle = await open(filePath, 'r');
  let position = fileSize;
  let suffix: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let suffixBytes = 0;
  let totalBytesRead = 0;
  try {
    while (position > 0) {
      signal?.throwIfAborted();
      const length = Math.min(READ_CHUNK_BYTES, position);
      position -= length;
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      signal?.throwIfAborted();
      totalBytesRead += bytesRead;
      const split = completeReverseLines(buffer.subarray(0, bytesRead), suffix, suffixBytes);
      suffix = split.prefix;
      suffixBytes = split.prefixBytes;
      const { lines } = split;
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const event = parseLine(lines[index]!, split.oversized[index]);
        if (event) return { fileSize, fileHighWater: event.seq, bytesRead: totalBytesRead };
      }
    }
    return {
      fileSize,
      fileHighWater: parseLine(suffix, suffixBytes > MAX_RUN_EVENT_LINE_BYTES)?.seq ?? 0,
      bytesRead: totalBytesRead,
    };
  } finally {
    await handle.close();
  }
}

async function forwardEventsUntil(
  filePath: string,
  afterSeq: number,
  wantedItems: number,
  start = 0,
  signal?: AbortSignal,
): Promise<HistoryScan> {
  const events: RunHistoryEvent[] = [];
  const offsets = new Map<number, number>();
  const lengths = new Map<number, number>();
  let canonical: CanonicalItem[] = [];
  let reachedEnd = true;
  let metadataTruncated = false;
  let input: ReturnType<typeof createReadStream> | undefined;
  let offset = start;
  let fileSize = 0;
  const accept = (line: Buffer, oversized: boolean, byteLength: number): boolean => {
    const parsed = parseLine(line, oversized);
    if (!parsed) return false;
    const event = projectionEvent(parsed);
    if (!rememberMetadataPair(offsets, lengths, event.seq, offset, byteLength)) {
      const marker = metadataTruncationMarker(event);
      events.push(marker);
      canonical = canonicalSessionItems(events);
      canonical.push({ key: `standalone:${marker.seq}:metadata-budget`, firstSeq: marker.seq, lastSeq: marker.seq });
      metadataTruncated = true;
      return true;
    }
    if (event.type === 'turn.started' || event.type === 'user-message') {
      canonical = canonicalSessionItems(events);
      if (canonical.filter(item => item.firstSeq > afterSeq).length >= wantedItems + 1) return true;
    }
    events.push(event);
    return false;
  };
  try {
    fileSize = (await stat(filePath)).size;
    input = createReadStream(filePath, { start, signal });
    scan: for await (const { line, oversized, byteLength, terminated } of readBoundedNdjsonLines(input as AsyncIterable<Buffer>)) {
      signal?.throwIfAborted();
      if (accept(line, oversized, byteLength)) {
        if (metadataTruncated) offset += byteLength + (terminated ? 1 : 0);
        reachedEnd = false;
        break scan;
      }
      offset += byteLength + (terminated ? 1 : 0);
    }
    canonical = canonicalSessionItems(events);
    signal?.throwIfAborted();
  } catch {
    signal?.throwIfAborted();
    return { events: [], offsets, lengths, fileSize, fileHighWater: 0, reachedStart: start === 0, reachedEnd: true, bytesRead: input?.bytesRead ?? 0 };
  } finally {
    input?.destroy();
  }
  return { events, offsets, lengths, canonical, fileSize, fileHighWater: 0, reachedStart: start === 0, reachedEnd, endOffset: reachedEnd ? fileSize : offset, bytesRead: input?.bytesRead ?? 0 };
}

async function hydrateHistoryPage(
  filePath: string,
  events: RunHistoryEvent[],
  scan: HistoryScan,
  signal?: AbortSignal,
): Promise<{ events: RunHistoryEvent[]; bytesRead: number }> {
  if (events.length === 0) return { events: [], bytesRead: 0 };
  const ranges: Array<{ start: number; end: number }> = [];
  for (const event of events) {
    if (event.type === 'history-truncated') continue;
    const start = scan.offsets.get(event.seq);
    const length = scan.lengths.get(event.seq);
    if (start === undefined || length === undefined) throw new Error('missing history projection offset');
    const end = start + length;
    const previous = ranges.at(-1);
    if (previous && start >= previous.start && start <= previous.end + 1) previous.end = Math.max(previous.end, end);
    else ranges.push({ start, end });
  }
  const handle = await open(filePath, 'r');
  const hydrated = new Map<number, RunHistoryEvent>();
  let bytesRead = 0;
  try {
    for (const { start, end } of ranges) {
      const buffer = Buffer.alloc(end - start);
      let consumed = 0;
      while (consumed < buffer.length) {
        signal?.throwIfAborted();
        const read = await handle.read(buffer, consumed, buffer.length - consumed, start + consumed);
        if (read.bytesRead === 0) throw new HistoryCursorError(409, 'history changed while reading — reload the newest page');
        bytesRead += read.bytesRead;
        consumed += read.bytesRead;
      }
      for (const line of buffer.toString('utf8').split('\n')) {
        const event = parseLine(line);
        if (event) hydrated.set(event.seq, event);
      }
    }
    signal?.throwIfAborted();
  } finally {
    await handle.close();
  }
  return { events: events.map(event => {
    if (event.type === 'history-truncated') return event;
    const raw = hydrated.get(event.seq);
    if (!raw) throw new HistoryCursorError(409, 'history changed while reading — reload the newest page');
    return raw;
  }), bytesRead };
}

function pageEventSlice(events: RunHistoryEvent[], selected: CanonicalItem[]): RunHistoryEvent[] {
  if (selected.length === 0) return [];
  // Spec 2026-07-28: persisted v2 records are full snapshots; first/latest preserve ordering/state.
  const kept = new Set(selected.flatMap(item => [item.firstSeq, item.lastSeq]));
  let boundary: RunHistoryEvent | undefined;
  let session: RunHistoryEvent | undefined;
  let selectedInTurn = false;
  let completion: number | undefined;
  for (const event of events) {
    if (event.type === 'user-message' || event.type === 'turn.started') {
      boundary = event;
      selectedInTurn = false;
      completion = undefined;
    }
    if (event.type === 'session.started') session = event;
    if (kept.has(event.seq)) {
      selectedInTurn = true;
      if (boundary?.type === 'turn.started') kept.add(boundary.seq);
      if (session) kept.add(session.seq);
    }
    if (event.type === 'turn.completed' && selectedInTurn) {
      if (completion !== undefined) kept.delete(completion);
      kept.add(event.seq);
      completion = event.seq;
    }
  }
  return events.filter(event => kept.has(event.seq));
}

function turnOffsets(scan: HistoryScan, seq: number): { start: number; end: number } {
  let start = 0;
  let end = scan.endOffset ?? scan.fileSize;
  for (const event of scan.events) {
    if (event.type !== 'turn.started' && event.type !== 'user-message') continue;
    const offset = scan.offsets.get(event.seq);
    if (offset === undefined) continue;
    if (event.seq <= seq) start = offset;
    else {
      end = offset;
      break;
    }
  }
  return { start, end };
}

export interface HistoryReadInstrumentation {
  fileSize: number;
  bytesRead: number;
  /** Raw page payloads; the disposable projection retains only classification evidence/offsets. */
  retainedEvents: number;
  /** Offset/length pairs retained by this scan, when available. */
  retainedMetadataPairs?: number;
}

export async function readRunHistoryPage(
  filePath: string,
  cursor?: string,
  onRead?: (instrumentation: HistoryReadInstrumentation) => void,
  signal?: AbortSignal,
): Promise<RunHistoryPage> {
  signal?.throwIfAborted();
  const decoded = cursor === undefined ? undefined : decodePageCursor(cursor);
  const current = await stat(filePath).catch(() => undefined);
  const currentSize = current?.size ?? 0;
  const identity = current ? `${current.ino}:${current.size}:${current.mtimeMs}:${current.ctimeMs}` : '';
  signal?.throwIfAborted();
  if (decoded && decoded.fileSize > currentSize) {
    throw new HistoryCursorError(409, 'history cursor is no longer valid — reload the newest page');
  }
  const highWaterRead = await readFileTail(filePath, signal);
  const cached = cachedHistoryScan(filePath, identity, decoded);
  const forward = decoded?.direction === 'newer'
    ? cached ?? await forwardEventsUntil(filePath, decoded.boundarySeq, RUN_HISTORY_PAGE_ITEMS, decoded.turnOffset, signal)
    : undefined;
  const reverse = forward === undefined
    ? cached ?? await reverseEventsUntil(
        filePath,
        decoded?.boundarySeq ?? Number.MAX_SAFE_INTEGER,
        RUN_HISTORY_PAGE_ITEMS,
        decoded?.turnEndOffset ?? decoded?.beforeOffset,
        signal,
      )
    : undefined;
  signal?.throwIfAborted();
  const scan = (forward ?? reverse)!;
  if (!cached && current && scan.fileSize === currentSize && (scan.events.length > 0 || scan.fileSize === 0)) {
    cacheHistoryScan(filePath, identity, scan);
  }
  const scannedEvents = forward?.events ?? reverse?.events ?? [];
  const canonical = (forward?.canonical ?? reverse?.canonical ?? canonicalSessionItems(scannedEvents))
    .filter(item => decoded === undefined || (forward ? item.firstSeq > decoded.boundarySeq : item.firstSeq < decoded.boundarySeq));
  const selected = forward
    ? canonical.slice(0, RUN_HISTORY_PAGE_ITEMS)
    : canonical.slice(-RUN_HISTORY_PAGE_ITEMS);
  const hasOlder = forward
    ? decoded!.boundarySeq > 0
    : canonical.length > selected.length || !(reverse?.reachedStart ?? true);
  const hasNewer = forward
    ? canonical.length > selected.length || !forward.reachedEnd
    : decoded !== undefined && selected.length > 0;
  const projectedEvents = pageEventSlice(scannedEvents, selected);
  const { events, bytesRead: pageBytesRead } = await hydrateHistoryPage(filePath, projectedEvents, scan, signal);
  const asOfSeq = highWaterRead.fileHighWater;
  const oldest = selected[0];
  const newest = selected.at(-1);
  onRead?.({
    fileSize: highWaterRead.fileSize,
    bytesRead: scan.bytesRead + highWaterRead.bytesRead + pageBytesRead,
    retainedEvents: events.length,
    retainedMetadataPairs: scan.offsets.size,
  });
  return {
    events,
    itemCount: selected.length,
    ...(hasOlder && oldest
      ? {
          olderCursor: encodeCursor({
            v: 1,
            kind: 'page',
            direction: 'older',
            fileSize: highWaterRead.fileSize,
            boundarySeq: oldest.firstSeq,
            turnEndOffset: turnOffsets(scan, oldest.firstSeq).end,
            ...(scan.offsets.has(oldest.firstSeq)
              ? { beforeOffset: scan.offsets.get(oldest.firstSeq)! }
              : {}),
          }),
        }
      : {}),
    ...(hasNewer && newest
      ? {
          newerCursor: encodeCursor({
            v: 1,
            kind: 'page',
            direction: 'newer',
            fileSize: highWaterRead.fileSize,
            boundarySeq: newest.firstSeq,
            turnOffset: turnOffsets(scan, newest.firstSeq).start,
          }),
        }
      : {}),
    liveCursor: encodeCursor({ v: 1, kind: 'live', offset: highWaterRead.fileSize, boundarySeq: asOfSeq }),
    asOfSeq,
    hasOlder,
  };
}

interface ContextItem {
  id: string;
  parentId?: string;
  turn: number;
  first: RunHistoryEvent;
  latest: RunHistoryEvent;
  status?: string;
}

const isSettledContextStatus = (status: string | undefined) =>
  status !== undefined && status !== 'pending' && status !== 'running';

interface ContextFold {
  latestPlan?: RunHistoryEvent;
  asOfSeq: number;
  turn: number;
  boundaries: RunHistoryEvent[];
  roots: Map<string, ContextItem>;
  children: Map<string, ContextItem>;
  rootsByTurn: Map<number, Set<string>>;
}

function createContextFold(): ContextFold {
  return { asOfSeq: 0, turn: 0, boundaries: [], roots: new Map(), children: new Map(), rootsByTurn: new Map() };
}

function pruneSettledHistory(fold: ContextFold): void {
  const { roots, children, rootsByTurn, boundaries } = fold;
  const rootTurns = [...rootsByTurn.keys()].sort((a, b) => a - b);
  const latestRootTurn = rootTurns.at(-1);
  if (latestRootTurn === undefined) {
    // No fan-out bounds carry-over, so the only episode is the current turn. Without this a run
    // that never opens a subagent retains every turn boundary — and every orphan child — for as
    // long as the fold is cached, which is the process lifetime. Children are already absent from
    // the emitted context with no retained root, so only the boundary window is observable.
    let turnStart = -1;
    for (let index = boundaries.length - 1; index >= 0; index -= 1) {
      const boundary = boundaries[index];
      if (boundary === undefined) break;
      if (boundary.type === 'user-message' || boundary.type === 'turn.started') {
        turnStart = index;
        break;
      }
    }
    if (turnStart > 0) boundaries.splice(0, turnStart);
    children.clear();
    return;
  }
  let pruneThrough: number | undefined;
  for (let index = rootTurns.length - 2; index >= 0; index -= 1) {
    const candidate = rootTurns[index]!;
    const ids = rootsByTurn.get(candidate)!;
    if ([...ids].every((id) => isSettledContextStatus(roots.get(id)?.status))) {
      pruneThrough = candidate;
      break;
    }
  }
  const latestIds = rootsByTurn.get(latestRootTurn)!;
  if (
    fold.turn > latestRootTurn &&
    [...latestIds].every((id) => isSettledContextStatus(roots.get(id)?.status))
  ) {
    pruneThrough = latestRootTurn;
  }
  if (pruneThrough === undefined) return;
  for (const [candidateTurn, ids] of rootsByTurn) {
    if (candidateTurn > pruneThrough) continue;
    for (const id of ids) roots.delete(id);
    rootsByTurn.delete(candidateTurn);
  }
  const retainedRootIds = new Set([...roots.values()].map(({ id }) => id));
  for (const [key, item] of children) {
    if (item.parentId === undefined || !retainedRootIds.has(item.parentId)) children.delete(key);
  }
  const earliest = Math.min(...[...roots.values()].map(({ first }) => first.seq), Number.MAX_SAFE_INTEGER);
  const firstRetained = boundaries.findIndex(({ seq }) => seq >= earliest);
  if (firstRetained === -1) boundaries.length = 0;
  else if (firstRetained > 0) boundaries.splice(0, firstRetained);
}

function foldContextEvent(fold: ContextFold, event: RunHistoryEvent): void {
  fold.asOfSeq = Math.max(fold.asOfSeq, event.seq);
  if (event.type === 'plan.updated' || (event.type === 'tool-call' && stringField(event, 'tool') === 'TodoWrite')) {
    fold.latestPlan = event;
    return;
  }
  if (event.type === 'user-message' || event.type === 'turn.started') {
    fold.turn += 1;
    fold.boundaries.push(event);
    pruneSettledHistory(fold);
    return;
  }
  if (
    event.type === 'turn.completed' ||
    event.type === 'session.ended' ||
    event.type === 'session.error'
  ) {
    fold.boundaries.push(event);
    return;
  }
  if (event.type !== 'item.started' && event.type !== 'item.updated' && event.type !== 'item.completed') return;
  const raw = event.item;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return;
  const item = raw as {
    id?: unknown;
    kind?: unknown;
    toolKind?: unknown;
    parentItemId?: unknown;
    status?: unknown;
  };
  if (item.kind !== 'tool' || typeof item.id !== 'string' || item.id === '') return;
  const parentId = typeof item.parentItemId === 'string' ? item.parentItemId : undefined;
  const isRoot = item.toolKind === 'task' && parentId === undefined;
  if (!isRoot && parentId === undefined) return;
  const key = `${event.stepId ?? ''}:${item.id}`;
  const collection = isRoot ? fold.roots : fold.children;
  const existing = collection.get(key);
  const next: ContextItem = existing
    ? { ...existing, latest: event, status: typeof item.status === 'string' ? item.status : existing.status }
    : {
        id: item.id,
        ...(parentId === undefined ? {} : { parentId }),
        turn: fold.turn,
        first: event,
        latest: event,
        ...(typeof item.status === 'string' ? { status: item.status } : {}),
      };
  collection.set(key, next);
  if (isRoot && !existing) {
    const ids = fold.rootsByTurn.get(fold.turn);
    if (ids) ids.add(key);
    else fold.rootsByTurn.set(fold.turn, new Set([key]));
  }
  pruneSettledHistory(fold);
}

/** Idempotent on the fold, so a cached fold can keep folding appended lines after this ran. */
function finishContextFold(fold: ContextFold): RunHistoryContext {
  pruneSettledHistory(fold);
  const retainedRootIds = new Set([...fold.roots.values()].map(({ id }) => id));
  const relevantChildren = [...fold.children.values()].filter(
    ({ parentId }) => parentId !== undefined && retainedRootIds.has(parentId),
  );
  const contextEvents = new Map<number, RunHistoryEvent>();
  if (fold.latestPlan) contextEvents.set(fold.latestPlan.seq, fold.latestPlan);
  for (const event of fold.boundaries) contextEvents.set(event.seq, event);
  for (const item of [...fold.roots.values(), ...relevantChildren]) {
    contextEvents.set(item.first.seq, item.first);
    contextEvents.set(item.latest.seq, item.latest);
  }
  return { contextEvents: [...contextEvents.values()].sort((a, b) => a.seq - b.seq), asOfSeq: fold.asOfSeq };
}

/**
 * Parse every complete line from `start` to EOF. `end` is the offset just past the last line that
 * was consumed, so a record still being appended is left for the next read instead of being lost.
 */
async function foldLinesFrom(
  filePath: string,
  start: number,
  onEvent: (event: RunHistoryEvent) => void,
): Promise<{ end: number; bytesRead: number }> {
  const input = createReadStream(filePath, { start });
  let consumed = start;
  try {
    for await (const { line, oversized, byteLength, terminated } of readBoundedNdjsonLines(input as AsyncIterable<Buffer>)) {
      const event = parseLine(line, oversized);
      if (event) onEvent(event);
      if (terminated) consumed += byteLength + 1;
      else if (event) consumed += byteLength;
    }
  } finally {
    input.destroy();
  }
  return { end: consumed, bytesRead: input.bytesRead };
}

const CONTEXT_CACHE_ENTRIES = 32;
const CONTEXT_CACHE_BYTES = 8 * 1024 * 1024;
const CONTEXT_PROBE_BYTES = 64;

interface ContextCacheEntry {
  ino: number;
  size: number;
  mtimeMs: number;
  end: number;
  probe: Buffer;
  fold: ContextFold;
  result: RunHistoryContext;
  cacheBytes: number;
}

const contextCache = new Map<string, ContextCacheEntry>();
const contextReads = new Map<string, Promise<RunHistoryContext>>();
let contextCacheBytes = 0;

function removeContextCacheEntry(filePath: string): void {
  const entry = contextCache.get(filePath);
  if (!entry) return;
  contextCache.delete(filePath);
  contextCacheBytes -= entry.cacheBytes;
}

function estimateContextCacheBytes(
  filePath: string,
  probe: Buffer,
  fold: ContextFold,
  result: RunHistoryContext,
): number {
  const retainedEvents = new Set<RunHistoryEvent>([
    ...fold.boundaries,
    ...[...fold.roots.values()].flatMap(({ first, latest }) => [first, latest]),
    ...[...fold.children.values()].flatMap(({ first, latest }) => [first, latest]),
    ...result.contextEvents,
  ]);
  if (fold.latestPlan) retainedEvents.add(fold.latestPlan);
  let eventBytes = 0;
  for (const event of retainedEvents) eventBytes += Buffer.byteLength(JSON.stringify(event), 'utf8');
  const collectionEntries = fold.roots.size + fold.children.size + fold.rootsByTurn.size + fold.boundaries.length;
  return eventBytes + Buffer.byteLength(filePath, 'utf8') * 2 + probe.length + collectionEntries * 128 + 1_024;
}

/** Test seam: the fold cache is module-global, so a suite asserting hits or eviction starts clean. */
export function __clearContextCacheForTests(): void {
  contextCache.clear();
  contextCacheBytes = 0;
  contextReads.clear();
}

async function readProbe(filePath: string, end: number): Promise<Buffer> {
  const length = Math.min(CONTEXT_PROBE_BYTES, end);
  if (length === 0) return Buffer.alloc(0);
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, end - length);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function deriveCachedContext(
  filePath: string,
  onRead?: (instrumentation: HistoryReadInstrumentation) => void,
): Promise<RunHistoryContext> {
  let current: Stats;
  try {
    current = await stat(filePath);
  } catch {
    removeContextCacheEntry(filePath);
    onRead?.({ fileSize: 0, bytesRead: 0, retainedEvents: 0 });
    return { contextEvents: [], asOfSeq: 0 };
  }
  const cached = contextCache.get(filePath);
  if (cached) {
    contextCache.delete(filePath);
    contextCache.set(filePath, cached);
  }
  if (cached && cached.ino === current.ino && cached.size === current.size && cached.mtimeMs === current.mtimeMs) {
    onRead?.({ fileSize: current.size, bytesRead: 0, retainedEvents: cached.result.contextEvents.length });
    return { ...cached.result, contextEvents: [...cached.result.contextEvents] };
  }
  try {
    let resumeProbeBytes = 0;
    let resumable = false;
    if (cached !== undefined && cached.ino === current.ino && current.size >= cached.end) {
      const probe = await readProbe(filePath, cached.end);
      resumeProbeBytes = probe.length;
      resumable = probe.equals(cached.probe);
    }
    const fold = resumable && cached !== undefined ? cached.fold : createContextFold();
    const start = resumable && cached !== undefined ? cached.end : 0;
    const { end, bytesRead } = await foldLinesFrom(filePath, start, (event) => foldContextEvent(fold, event));
    const result = finishContextFold(fold);
    // A line appended between the stat and the fold puts `end` past `size`: the next call misses the
    // cheap hit and resumes through the probe, which is still correct.
    const tailProbe = await readProbe(filePath, end);
    const entry: ContextCacheEntry = {
      ino: current.ino,
      size: current.size,
      mtimeMs: current.mtimeMs,
      end,
      probe: tailProbe,
      fold,
      result,
      cacheBytes: estimateContextCacheBytes(filePath, tailProbe, fold, result),
    };
    removeContextCacheEntry(filePath);
    if (entry.cacheBytes <= CONTEXT_CACHE_BYTES) {
      contextCache.set(filePath, entry);
      contextCacheBytes += entry.cacheBytes;
    }
    while (contextCache.size > CONTEXT_CACHE_ENTRIES || contextCacheBytes > CONTEXT_CACHE_BYTES) {
      const oldest = contextCache.keys().next().value;
      if (oldest === undefined) break;
      removeContextCacheEntry(oldest);
    }
    onRead?.({
      fileSize: current.size,
      bytesRead: bytesRead + resumeProbeBytes + tailProbe.length,
      retainedEvents: result.contextEvents.length,
    });
    return { ...result, contextEvents: [...result.contextEvents] };
  } catch {
    removeContextCacheEntry(filePath);
    return { contextEvents: [], asOfSeq: 0 };
  }
}

/**
 * The latest Plan snapshot plus only the selector-equivalent agent episode. The forward fold is
 * kept per file and resumed from where it stopped, so reopening a task reads only what was
 * appended since; reads of one file are serialized because they share that fold.
 */
export function deriveRunContextEvents(
  filePath: string,
  onRead?: (instrumentation: HistoryReadInstrumentation) => void,
): Promise<RunHistoryContext> {
  const previous = contextReads.get(filePath);
  const next = (previous ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => deriveCachedContext(filePath, onRead));
  contextReads.set(filePath, next);
  next
    .finally(() => {
      if (contextReads.get(filePath) === next) contextReads.delete(filePath);
    })
    .catch(() => undefined);
  return next;
}

/** Every persisted event in file order, read incrementally so a long transcript never blocks the loop. */
export async function* streamRunEvents(filePath: string): AsyncGenerator<RunHistoryEvent> {
  let input: ReturnType<typeof createReadStream> | undefined;
  try {
    input = createReadStream(filePath);
    for await (const { line, oversized } of readBoundedNdjsonLines(input)) {
      const event = parseLine(line, oversized);
      if (event) yield event;
    }
  } catch {
    return;
  } finally {
    input?.destroy();
  }
}

export async function* readEventsAfterLiveCursor(
  filePath: string,
  cursor: string,
  signal?: AbortSignal,
): AsyncGenerator<RunHistoryEvent> {
  const decoded = decodeLiveCursor(cursor);
  let fileSize = 0;
  try {
    fileSize = (await stat(filePath)).size;
  } catch {
    if (decoded.offset === 0) return;
    throw new HistoryCursorError(409, 'history cursor is no longer valid — reload the newest page');
  }
  if (decoded.offset > fileSize) {
    throw new HistoryCursorError(409, 'history cursor is no longer valid — reload the newest page');
  }
  if (decoded.offset === fileSize || signal?.aborted) return;
  const input = createReadStream(filePath, { start: decoded.offset });
  const abort = () => input.destroy();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    for await (const { line, oversized } of readBoundedNdjsonLines(input)) {
      if (signal?.aborted) return;
      const event = parseLine(line, oversized);
      if (event) yield event;
    }
  } finally {
    signal?.removeEventListener('abort', abort);
    input.destroy();
  }
}

export async function validateLiveCursor(filePath: string, cursor: string): Promise<void> {
  const decoded = decodeLiveCursor(cursor);
  let fileSize = 0;
  try {
    fileSize = (await stat(filePath)).size;
  } catch {
    if (decoded.offset === 0) return;
    throw new HistoryCursorError(409, 'history cursor is no longer valid — reload the newest page');
  }
  if (decoded.offset > fileSize) {
    throw new HistoryCursorError(409, 'history cursor is no longer valid — reload the newest page');
  }
}
