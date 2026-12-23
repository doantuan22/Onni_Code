import { StringDecoder } from 'node:string_decoder';

/**
 * Turn the byte chunks of ONE stream into text without splitting a multi-byte character that
 * straddles two chunks into two U+FFFD (`chunk.toString('utf8')` per chunk does exactly that).
 * One collector per stream: stdout and stderr each carry their own half-character.
 */
export function utf8Collector(onText: (text: string) => void): { write: (chunk: Buffer | string) => void; end: () => void } {
  const decoder = new StringDecoder('utf8');
  return {
    write: (chunk) => {
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      if (text) onText(text);
    },
    end: () => {
      const rest = decoder.end();
      if (rest) onText(rest);
    },
  };
}

/**
 * Slice `text` to at most `maxBytes` UTF-8 bytes without splitting a multi-byte codepoint.
 * When truncated and `suffix` fits, appends `suffix` within the byte budget.
 */
export function truncateUtf8Bytes(
  text: string,
  maxBytes: number,
  suffix = '',
): { text: string; truncated: boolean } {
  const limit = Math.max(0, Math.trunc(maxBytes));
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= limit) return { text, truncated: false };
  if (limit === 0) return { text: '', truncated: true };
  const suffixBuf = suffix ? Buffer.from(suffix, 'utf8') : Buffer.alloc(0);
  const useSuffix = suffixBuf.length > 0 && suffixBuf.length < limit;
  let bodyEnd = useSuffix ? limit - suffixBuf.length : limit;
  if (bodyEnd < buf.length && (buf[bodyEnd]! & 0xc0) === 0x80) {
    while (bodyEnd > 0 && (buf[bodyEnd - 1]! & 0xc0) === 0x80) bodyEnd -= 1;
    if (bodyEnd > 0) bodyEnd -= 1;
  }
  const head = buf.subarray(0, bodyEnd).toString('utf8');
  return { text: useSuffix ? `${head}${suffix}` : head, truncated: true };
}
