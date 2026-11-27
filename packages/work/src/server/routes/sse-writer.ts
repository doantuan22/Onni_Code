import type { SSEStreamingApi } from 'hono/streaming';

export const MAX_SSE_QUEUED_EVENTS = 1_000;
export const MAX_SSE_QUEUED_BYTES = 1_048_576;
type Frame = Omit<Parameters<SSEStreamingApi['writeSSE']>[0], 'data'> & { data: string };

/** Slow clients reconnect with Last-Event-ID; never discard a durable frame and continue (perf P2). */
export function createBoundedSseWriter(stream: Pick<SSEStreamingApi, 'writeSSE' | 'abort' | 'onAbort' | 'aborted'>) {
  const pending: Array<{ frame: Frame; bytes: number; resolve: () => void }> = [];
  let bytes = 0;
  let draining = false;
  let stopped = false;
  const clear = () => {
    stopped = true;
    for (const item of pending.splice(0)) item.resolve();
    bytes = 0;
  };
  stream.onAbort(clear);
  const drain = async () => {
    if (draining) return;
    draining = true;
    try {
      while (!stopped && pending.length > 0) {
        const item = pending[0]!;
        await stream.writeSSE(item.frame);
        if (stopped) break;
        pending.shift();
        bytes -= item.bytes;
        item.resolve();
      }
    } catch {
      clear();
      stream.abort();
    } finally {
      draining = false;
    }
  };
  return (frame: Frame): Promise<void> => {
    if (stopped || stream.aborted) return Promise.resolve();
    const size = Buffer.byteLength(JSON.stringify(frame), 'utf8');
    if (pending.length >= MAX_SSE_QUEUED_EVENTS || bytes + size > MAX_SSE_QUEUED_BYTES) {
      clear();
      stream.abort();
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      pending.push({ frame, bytes: size, resolve });
      bytes += size;
      void drain();
    });
  };
}
