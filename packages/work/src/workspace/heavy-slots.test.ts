import { afterEach, describe, expect, it } from 'vitest';
import {
  HEAVY_LEASE_TTL_MS,
  HEAVY_QUEUE_RETAIN_MS,
  HeavySlotLimiter,
  autoHeavyParallel,
  clampHeavyParallel,
} from './heavy-slots.ts';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met');
    await wait(5);
  }
}

describe('heavy slot defaults', () => {
  it('derives the auto limit from the core count, clamped to 1-4', () => {
    expect(autoHeavyParallel(1)).toBe(1);
    expect(autoHeavyParallel(5)).toBe(1);
    expect(autoHeavyParallel(6)).toBe(1);
    expect(autoHeavyParallel(12)).toBe(2);
    expect(autoHeavyParallel(24)).toBe(4);
    expect(autoHeavyParallel(64)).toBe(4);
    expect(clampHeavyParallel(0)).toBe(1);
    expect(clampHeavyParallel(99)).toBe(16);
    expect(new HeavySlotLimiter({ limit: null }).limit()).toBe(autoHeavyParallel());
    expect(new HeavySlotLimiter({ limit: 3 }).limit()).toBe(3);
  });

  it('constant defaults: 30 s lease TTL and ~3 min queue retention', () => {
    expect(HEAVY_LEASE_TTL_MS).toBe(30_000);
    expect(HEAVY_QUEUE_RETAIN_MS).toBe(180_000);
  });
});

describe('HeavySlotLimiter', () => {
  const limiters: HeavySlotLimiter[] = [];
  const make = (options: ConstructorParameters<typeof HeavySlotLimiter>[0] = {}): HeavySlotLimiter => {
    const limiter = new HeavySlotLimiter(options);
    limiters.push(limiter);
    return limiter;
  };
  afterEach(() => {
    for (const limiter of limiters.splice(0)) {
      for (const holder of limiter.snapshot().holders) limiter.release(holder.id);
      limiter.dispose();
    }
  });

  it('never grants more than the limit, queues FIFO, and hands a released slot to the next waiter', async () => {
    const limiter = make({ limit: 1 });
    const first = await limiter.acquire({ kind: 'cli', runId: 'r1', command: 'npm test' });
    expect(first?.id).toBeTruthy();
    expect(limiter.snapshot()).toMatchObject({
      limit: 1,
      holders: [{ runId: 'r1', command: 'npm test', kind: 'cli' }],
      queue: [],
    });

    const order: string[] = [];
    const second = limiter.acquire({ kind: 'cli', runId: 'r2', command: 'npm run build' }).then((lease) => {
      order.push('r2');
      return lease;
    });
    const third = limiter.acquire({ kind: 'cli', runId: 'r3', command: 'npm run lint' }).then((lease) => {
      order.push('r3');
      return lease;
    });
    await until(() => limiter.snapshot().queue.length === 2);
    expect(limiter.snapshot().queue.map((slot) => slot.runId)).toEqual(['r2', 'r3']);

    expect(first!.release()).toBe(true);
    const secondLease = await second;
    expect(order).toEqual(['r2']);
    expect(limiter.snapshot().holders.map((slot) => slot.runId)).toEqual(['r2']);
    expect(secondLease?.release()).toBe(true);
    const thirdLease = await third;
    expect(order).toEqual(['r2', 'r3']);
    expect(limiter.snapshot().holders.map((slot) => slot.runId)).toEqual(['r3']);
    expect(thirdLease?.release()).toBe(true);
    expect(limiter.snapshot()).toMatchObject({ holders: [], queue: [] });
  });

  it('puts engine checks ahead of waiting worker commands, FIFO among themselves', async () => {
    const limiter = make({ limit: 1 });
    const held = await limiter.acquire({ kind: 'cli', runId: 'holder', command: 'npm test' });
    const order: string[] = [];
    const cliA = limiter.acquire({ kind: 'cli', runId: 'cli-a', command: 'npm test' }).then((l) => { order.push('cli-a'); return l; });
    const engineA = limiter.acquire({ kind: 'engine', runId: 'm1', command: 'verify w1' }).then((l) => { order.push('engine-a'); return l; });
    const cliB = limiter.acquire({ kind: 'cli', runId: 'cli-b', command: 'npm test' }).then((l) => { order.push('cli-b'); return l; });
    const engineB = limiter.acquire({ kind: 'engine', runId: 'm2', command: 'verify w2' }).then((l) => { order.push('engine-b'); return l; });
    await until(() => limiter.snapshot().queue.length === 4);
    expect(limiter.snapshot().queue.map((slot) => slot.kind)).toEqual(['engine', 'engine', 'cli', 'cli']);

    held!.release();
    const a = await engineA;
    expect(order).toEqual(['engine-a']);
    a!.release();
    const b = await engineB;
    b!.release();
    const c = await cliA;
    c!.release();
    const d = await cliB;
    d!.release();
    expect(order).toEqual(['engine-a', 'engine-b', 'cli-a', 'cli-b']);
  });

  it('expires a CLI lease when its heartbeat is missing for the TTL and wakes the queue', async () => {
    const limiter = make({ limit: 1, ttlMs: 80 });
    const stale = (await limiter.acquire({ kind: 'cli', runId: 'dead', command: 'npm test' }))!;
    let granted: unknown;
    const waiting = limiter.acquire({ kind: 'cli', runId: 'next', command: 'npm test' }).then((lease) => {
      granted = lease;
      return lease;
    });
    await until(() => limiter.snapshot().queue.length === 1);
    await until(() => granted !== undefined, 1_500);
    const nextLease = await waiting;
    expect(stale.heartbeat()).toBe(false);
    expect(limiter.snapshot().holders.map((slot) => slot.runId)).toEqual(['next']);
    expect((await limiter.snapshot()).holders.length).toBe(1);
    nextLease!.release();
  });

  it('keeps a CLI lease alive while heartbeats arrive', async () => {
    const limiter = make({ limit: 1, ttlMs: 120 });
    const lease = (await limiter.acquire({ kind: 'cli', runId: 'alive', command: 'npm test' }))!;
    let nextGranted = false;
    const waiting = limiter.acquire({ kind: 'cli', runId: 'next', command: 'npm test' }).then((l) => {
      nextGranted = true;
      return l;
    });
    for (let i = 0; i < 5; i += 1) {
      await wait(40);
      expect(lease.heartbeat()).toBe(true);
    }
    expect(nextGranted).toBe(false);
    expect(limiter.snapshot().holders.map((slot) => slot.runId)).toEqual(['alive']);
    await until(() => nextGranted, 1_500);
    const next = await waiting;
    next!.release();
  });

  it('releases every lease and queue entry of a run that ended, and wakes the next waiter', async () => {
    const limiter = make({ limit: 1 });
    const lease = (await limiter.acquire({ kind: 'cli', runId: 'ended', command: 'npm test' }))!;
    const dropped = limiter.acquire({ kind: 'cli', runId: 'ended', command: 'npm run build' });
    const next = limiter.acquire({ kind: 'cli', runId: 'alive', command: 'npm test' });
    await until(() => limiter.snapshot().queue.length === 2);
    limiter.releaseRun('ended');
    expect(await dropped).toBeNull();
    expect(lease.release()).toBe(false);
    const nextLease = await next;
    expect(nextLease?.runId).toBe('alive');
    nextLease!.release();
  });

  it('an engine lease outlives the CLI heartbeat TTL and still blocks the next waiter', async () => {
    let now = 1_000;
    const limiter = make({ limit: 1, ttlMs: 50, now: () => now });
    const engine = (await limiter.acquire({ kind: 'engine', runId: 'm', command: 'verify w' }))!;
    let granted: unknown;
    const waiting = limiter.acquire({ kind: 'cli', runId: 'w', command: 'npm test' }).then((lease) => {
      granted = lease;
      return lease;
    });
    await until(() => limiter.snapshot().queue.length === 1);
    // Ten minutes pass without any heartbeat; an engine lease must not expire like a dead CLI.
    now += 10 * 60_000;
    await wait(90);
    expect(granted).toBeUndefined();
    expect(limiter.snapshot().holders.map((slot) => [slot.kind, slot.runId])).toEqual([['engine', 'm']]);
    expect(limiter.snapshot().queue.map((slot) => slot.runId)).toEqual(['w']);
    expect(limiter.heartbeat(engine.id)).toBe(true);
    expect(engine.release()).toBe(true);
    const next = await waiting;
    expect(next?.runId).toBe('w');
    next!.release();
  });

  it('releaseRun frees CLI leases and aborts waits, but leaves a running engine lease to its finally', async () => {
    const limiter = make({ limit: 1 });
    const engine = (await limiter.acquire({ kind: 'engine', runId: 'run', command: 'verify w' }))!;
    const engineWait = limiter.acquire({ kind: 'engine', runId: 'run', command: 'landing checks' });
    const cliWait = limiter.acquire({ kind: 'cli', runId: 'other', command: 'npm test' });
    await until(() => limiter.snapshot().queue.length === 2);
    limiter.releaseRun('run');
    expect(await engineWait).toBeNull();
    // The running engine check still holds its slot until it releases it itself.
    expect(limiter.snapshot().holders.map((slot) => [slot.kind, slot.runId])).toEqual([['engine', 'run']]);
    expect(limiter.snapshot().queue.map((slot) => slot.runId)).toEqual(['other']);
    expect(engine.release()).toBe(true);
    const cli = await cliWait;
    expect(cli?.runId).toBe('other');
    cli!.release();
  });

  it('releaseRun frees a CLI lease and a retained CLI place of the run', async () => {
    const limiter = make({ limit: 1, retainMs: 60_000 });
    const cli = (await limiter.acquire({ kind: 'cli', runId: 'run', command: 'npm test' }))!;
    const abort = new AbortController();
    const abandoned = limiter.acquire({ kind: 'cli', runId: 'run', command: 'npm run build', signal: abort.signal });
    await until(() => limiter.snapshot().queue.length === 1);
    abort.abort();
    await abandoned;
    expect(limiter.snapshot().queue).toHaveLength(1);
    const next = limiter.acquire({ kind: 'cli', runId: 'next', command: 'npm test' });
    limiter.releaseRun('run');
    expect(cli.release()).toBe(false);
    const nextLease = await next;
    expect(nextLease?.runId).toBe('next');
    expect(limiter.snapshot().queue).toEqual([]);
    expect(limiter.snapshot().holders.map((slot) => slot.runId)).toEqual(['next']);
    nextLease!.release();
  });

  it('adopts a live previous CLI waiter only for the same waiter id, and never doubles it', async () => {
    const limiter = make({ limit: 1 });
    const held = (await limiter.acquire({ kind: 'cli', runId: 'holder', command: 'x' }))!;
    const abortFirst = new AbortController();
    const firstPoll = limiter.acquire({ kind: 'cli', runId: 'w', command: 'npm test', waiterId: 'inv-a', signal: abortFirst.signal });
    await until(() => limiter.snapshot().queue.length === 1);
    const entryId = limiter.snapshot().queue[0]!.id;
    // The same invocation's next chunk arrives before the old socket is noticed: same entry/place.
    const retry = limiter.acquire({ kind: 'cli', runId: 'w', command: 'npm test', waiterId: 'inv-a' });
    expect(await firstPoll).toBeNull();
    expect(limiter.snapshot().queue.map((slot) => [slot.id, slot.retained])).toEqual([[entryId, false]]);
    abortFirst.abort();
    expect(limiter.snapshot().queue.map((slot) => [slot.id, slot.retained])).toEqual([[entryId, false]]);
    held.release();
    const lease = await retry;
    expect(lease?.runId).toBe('w');
    lease!.release();
  });

  it('keeps two identical live commands of one run as independent waiters', async () => {
    const limiter = make({ limit: 2 });
    const held = (await limiter.acquire({ kind: 'cli', runId: 'holder-a', command: 'x' }))!;
    const heldB = (await limiter.acquire({ kind: 'cli', runId: 'holder-b', command: 'x' }))!;
    const abortA = new AbortController();
    const abortB = new AbortController();
    const first = limiter.acquire({ kind: 'cli', runId: 'w', command: 'npm test', waiterId: 'inv-1', signal: abortA.signal });
    const second = limiter.acquire({ kind: 'cli', runId: 'w', command: 'npm test', waiterId: 'inv-2', signal: abortB.signal });
    await until(() => limiter.snapshot().queue.length === 2);
    const ids = limiter.snapshot().queue.map((slot) => slot.id);
    expect(new Set(ids).size).toBe(2);
    expect(limiter.snapshot().queue.map((slot) => slot.retained)).toEqual([false, false]);
    // Each invocation re-polls with its own id: neither displaces the other.
    const retryA = limiter.acquire({ kind: 'cli', runId: 'w', command: 'npm test', waiterId: 'inv-1' });
    expect(await first).toBeNull();
    expect(limiter.snapshot().queue.map((slot) => [slot.id, slot.retained])).toEqual([[ids[0], false], [ids[1], false]]);
    expect(limiter.snapshot().queue.map((slot) => slot.id)).toEqual(ids);
    held.release();
    heldB.release();
    const [leaseA, leaseB] = await Promise.all([retryA, second]);
    expect(leaseA?.id).toBe(ids[0]);
    expect(leaseB?.id).toBe(ids[1]);
    leaseA!.release();
    leaseB!.release();
  });

  it('re-registers an expired CLI lease as a counted holder on heartbeat and grants nothing until it drains', async () => {
    let now = 1_000;
    const limiter = make({ limit: 1, ttlMs: 50, now: () => now });
    const lease = (await limiter.acquire({ kind: 'cli', runId: 'live', command: 'npm test' }))!;
    expect(lease.id).toBeTruthy();
    // The machine slept past the lease TTL; the CLI's next heartbeat carries the command.
    now += 120_000;
    expect(limiter.snapshot().holders).toHaveLength(0);
    expect(limiter.heartbeatLease(lease.id, { runId: 'other', command: 'npm test' })).toBe('mismatch');
    expect(limiter.heartbeatLease(lease.id, { runId: 'live', command: 'npm build' })).toBe('mismatch');
    expect(limiter.heartbeatLease(lease.id, { runId: 'live', command: 'npm test' })).toBe('reattached');
    expect(limiter.snapshot().holders).toEqual([
      expect.objectContaining({ id: lease.id, runId: 'live', command: 'npm test', kind: 'cli' }),
    ]);
    // A new waiter cannot be admitted while the re-registered holder is counted.
    let nextGranted: unknown;
    const next = limiter.acquire({ kind: 'cli', runId: 'next', command: 'npm test' }).then((granted) => {
      nextGranted = granted;
      return granted;
    });
    await until(() => limiter.snapshot().queue.length === 1);
    expect(nextGranted).toBeUndefined();
    // Release through the CLI route frees it, then the queued waiter gets the slot.
    expect(limiter.releaseCli(lease.id, 'live')).toBe(true);
    const nextLease = await next;
    expect(nextLease?.runId).toBe('next');
    nextLease!.release();
  });

  it('rejects unknown ids after grace and never renews/releases engine leases over the CLI path', async () => {
    let now = 0;
    const restarted = make({ now: () => now });
    now += 120_001;
    expect(restarted.heartbeatLease(crypto.randomUUID(), { runId: 'live', command: 'npm run build', restartAllowed: true })).toBe('missing');

    const limiter = make({ limit: 1 });
    const engine = (await limiter.acquire({ kind: 'engine', runId: 'm', command: 'verify w' }))!;
    expect(limiter.heartbeatLease(engine.id, { runId: 'm', command: 'verify w' })).toBe('engine');
    expect(limiter.releaseCli(engine.id, 'm')).toBe(false);
    expect(limiter.snapshot().holders).toEqual([expect.objectContaining({ id: engine.id, kind: 'engine' })]);
    expect(engine.release()).toBe(true);
  });

  it('keeps an abandoned CLI waiter in its queue place for the retention window and lets a retry adopt it', async () => {
    let now = 10_000;
    const limiter = make({ limit: 1, now: () => now, retainMs: 5_000 });
    const held = (await limiter.acquire({ kind: 'cli', runId: 'holder', command: 'npm test' }))!;
    const abort = new AbortController();
    const first = limiter.acquire({ kind: 'cli', runId: 'retry', command: 'npm test', signal: abort.signal });
    await until(() => limiter.snapshot().queue.length === 1);
    abort.abort();
    expect(await first).toBeNull();
    const retained = limiter.snapshot().queue;
    expect(retained).toHaveLength(1);
    expect(retained[0]).toMatchObject({ runId: 'retry', retained: true, since: 10_000 });

    // Another worker joins behind the retained entry.
    const other = limiter.acquire({ kind: 'cli', runId: 'other', command: 'npm test' });
    await until(() => limiter.snapshot().queue.length === 2);
    expect(limiter.snapshot().queue.map((slot) => slot.runId)).toEqual(['retry', 'other']);

    // The retry adopts the SAME entry (same id and position) instead of going to the back, even
    // though it is a fresh CLI invocation with a new random waiter id.
    const retry = limiter.acquire({ kind: 'cli', runId: 'retry', command: 'npm test', waiterId: 'fresh-invocation' });
    await until(() => limiter.snapshot().queue.length === 2);
    expect(limiter.snapshot().queue.map((slot) => [slot.id, slot.retained])).toEqual([[retained[0]!.id, false], [expect.any(String), false]]);

    held.release();
    const retryLease = await retry;
    expect(retryLease?.runId).toBe('retry');
    expect(limiter.snapshot().queue.map((slot) => slot.runId)).toEqual(['other']);
    retryLease!.release();
    (await other)!.release();

    // Past the retention window a retained entry is dropped, not offered a slot.
    const holder2 = (await limiter.acquire({ kind: 'cli', runId: 'h', command: 'x' }))!;
    const abort2 = new AbortController();
    const abandoned = limiter.acquire({ kind: 'cli', runId: 'gone', command: 'x', signal: abort2.signal });
    await until(() => limiter.snapshot().queue.length === 1);
    abort2.abort();
    await abandoned;
    now += 5_001;
    expect(limiter.snapshot().queue).toEqual([]);
    holder2.release();
  });

  it('promote moves one run’s waiting commands ahead of other workers but behind engine checks', async () => {
    const limiter = make({ limit: 1 });
    const held = (await limiter.acquire({ kind: 'cli', runId: 'holder', command: 'x' }))!;
    const order: string[] = [];
    const a = limiter.acquire({ kind: 'cli', runId: 'a', command: 'x' }).then((lease) => { order.push('a:x'); return lease; });
    const engine = limiter.acquire({ kind: 'engine', runId: 'm', command: 'verify' }).then((lease) => { order.push('engine'); return lease; });
    const b = limiter.acquire({ kind: 'cli', runId: 'b', command: 'x' }).then((lease) => { order.push('b'); return lease; });
    const c = limiter.acquire({ kind: 'cli', runId: 'a', command: 'y' }).then((lease) => { order.push('a:y'); return lease; });
    await until(() => limiter.snapshot().queue.length === 4);
    expect(limiter.snapshot().queue.map((slot) => slot.runId)).toEqual(['m', 'a', 'b', 'a']);
    expect(limiter.promote('a')).toBe(2);
    expect(limiter.snapshot().queue.map((slot) => [slot.runId, slot.command])).toEqual([['m', 'verify'], ['a', 'x'], ['a', 'y'], ['b', 'x']]);
    expect(limiter.promote('nobody')).toBe(0);
    held.release();
    (await engine)!.release();
    (await a)!.release();
    (await c)!.release();
    (await b)!.release();
    expect(order).toEqual(['engine', 'a:x', 'a:y', 'b']);
  });

  it('setLimit raises capacity and immediately grants queued work', async () => {
    const limiter = make({ limit: 1 });
    const held = (await limiter.acquire({ kind: 'cli', runId: 'h', command: 'x' }))!;
    const waiting = limiter.acquire({ kind: 'cli', runId: 'w', command: 'x' });
    await until(() => limiter.snapshot().queue.length === 1);
    limiter.setLimit(2);
    const lease = await waiting;
    expect(limiter.snapshot().holders).toHaveLength(2);
    lease!.release();
    held.release();
    expect(limiter.snapshot().holders).toEqual([]);
  });

  it('rejects already-aborted waits without queueing, and heartbeat/release are owner-checked', async () => {
    const limiter = make({ limit: 1 });
    const abort = new AbortController();
    abort.abort();
    expect(await limiter.acquire({ kind: 'cli', runId: 'r', command: 'x', signal: abort.signal })).toBeNull();
    expect(limiter.snapshot().queue).toEqual([]);
    const lease = (await limiter.acquire({ kind: 'cli', runId: 'r', command: 'x' }))!;
    expect(limiter.heartbeat(lease.id, 'someone-else')).toBe(false);
    expect(limiter.release(lease.id, 'someone-else')).toBe(false);
    expect(limiter.heartbeat(lease.id, 'r')).toBe(true);
    expect(limiter.release(lease.id, 'r')).toBe(true);
  });
});
