import type { RunEvent } from '@onni/contract';

/** A corrupt or enormous transcript record must not make every reader allocate without bound. */
export const MAX_RUN_EVENT_LINE_BYTES = 256 * 1024;

export interface BoundedNdjsonLine {
  /** Complete bytes for an ordinary line, or a bounded prefix when `oversized` is true. */
  line: Buffer;
  oversized: boolean;
  /** Actual number of bytes in the line, excluding its optional LF. */
  byteLength: number;
  terminated: boolean;
}

/** Read line-by-line while retaining at most one bounded prefix for an oversized record. */
export async function* readBoundedNdjsonLines(
  input: AsyncIterable<Buffer>,
  maxLineBytes = MAX_RUN_EVENT_LINE_BYTES,
): AsyncGenerator<BoundedNdjsonLine> {
  let carry: Buffer = Buffer.alloc(0);
  let carryBytes = 0;
  let oversized = false;

  const append = (left: Buffer, right: Buffer): Buffer => {
    if (left.length === 0) return Buffer.from(right.subarray(0, maxLineBytes));
    if (right.length === 0) return left;
    return Buffer.concat([left, right], Math.min(maxLineBytes, left.length + right.length));
  };

  for await (const chunk of input) {
    let start = 0;
    for (let newline = chunk.indexOf(0x0a); newline !== -1; newline = chunk.indexOf(0x0a, start)) {
      const part = chunk.subarray(start, newline);
      const lineBytes = carryBytes + part.length;
      const lineOversized = oversized || lineBytes > maxLineBytes;
      const line = lineOversized ? append(carry, part) : Buffer.concat([carry, part], lineBytes);
      yield { line, oversized: lineOversized, byteLength: lineBytes, terminated: true };
      carry = Buffer.alloc(0);
      carryBytes = 0;
      oversized = false;
      start = newline + 1;
    }

    const part = chunk.subarray(start);
    if (part.length === 0) continue;
    carryBytes += part.length;
    if (!oversized && carryBytes > maxLineBytes) oversized = true;
    carry = append(carry, part);
  }

  if (carryBytes > 0 || oversized) {
    yield { line: carry, oversized: oversized || carryBytes > maxLineBytes, byteLength: carryBytes, terminated: false };
  }
}

/** A compact placeholder keeps the gap visible without parsing or retaining the oversized JSON. */
export function truncatedRunEvent(prefix: Uint8Array): RunEvent {
  // Copy only the small header window; callers may pass a view into a multi-megabyte file buffer.
  const header = Buffer.from(prefix.subarray(0, 4_096)).toString('utf8');
  const seqMatch = /"seq"\s*:\s*(\d+)/.exec(header);
  const tsMatch = /"ts"\s*:\s*("(?:\\.|[^"\\])*")/.exec(header);
  let ts = '1970-01-01T00:00:00.000Z';
  if (tsMatch) {
    try {
      const parsed = JSON.parse(tsMatch[1]!) as unknown;
      if (typeof parsed === 'string') ts = parsed;
    } catch { /* Use the stable fallback. */ }
  }
  const parsedSeq = seqMatch === null ? 0 : Number(seqMatch[1]);
  return {
    seq: Number.isSafeInteger(parsedSeq) && parsedSeq >= 0 ? parsedSeq : 0,
    ts,
    type: 'history-truncated',
    truncated: true,
  };
}
