import { describe, expect, it, vi } from 'vitest';
import { createBoundedSseWriter, MAX_SSE_QUEUED_BYTES, MAX_SSE_QUEUED_EVENTS } from './sse-writer.ts';

function slowStream() {
  const abortListeners: Array<() => void> = [];
  const releases: Array<() => void> = [];
  const stream = {
    aborted: false,
    writeSSE: vi.fn(() => new Promise<void>(resolve => releases.push(resolve))),
    onAbort: (listener: () => void) => { abortListeners.push(listener); },
    abort: vi.fn(() => {
      stream.aborted = true;
      for (const listener of abortListeners) listener();
    }),
  };
  return { stream, releases };
}

describe('bounded SSE writer', () => {
  it('closes a slow connection at the event limit, detaches producers and settles pending writes', async () => {
    const { stream, releases } = slowStream();
    const write = createBoundedSseWriter(stream);
    const detach = vi.fn();
    stream.onAbort(detach);
    const pending = Array.from({ length: MAX_SSE_QUEUED_EVENTS }, (_, seq) =>
      write({ id: String(seq), event: 'run-event', data: '{}' }));
    expect(stream.writeSSE).toHaveBeenCalledTimes(1);
    expect(stream.aborted).toBe(false);
    await write({ id: '1000', data: '{}' });
    await Promise.all(pending);
    expect(stream.abort).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledTimes(1);
    releases.shift()!();
    await write({ data: 'after disconnect' });
    expect(stream.writeSSE).toHaveBeenCalledTimes(1);
  });

  it('bounds UTF-8 bytes even below the event limit', async () => {
    const { stream, releases } = slowStream();
    const write = createBoundedSseWriter(stream);
    const first = write({ data: 'a' });
    await write({ data: '😀'.repeat(MAX_SSE_QUEUED_BYTES / 4) });
    await first;
    expect(stream.aborted).toBe(true);
    expect(stream.writeSSE).toHaveBeenCalledTimes(1);
    releases.shift()!();
  });

  it('serializes writes and preserves durable event IDs for resume', async () => {
    const { stream, releases } = slowStream();
    const write = createBoundedSseWriter(stream);
    const first = write({ id: '41', data: 'one' });
    const second = write({ id: '42', data: 'two' });
    expect(stream.writeSSE).toHaveBeenCalledTimes(1);
    releases.shift()!();
    await first;
    expect(stream.writeSSE).toHaveBeenNthCalledWith(2, { id: '42', data: 'two' });
    releases.shift()!();
    await second;
    expect(stream.aborted).toBe(false);
  });
});
