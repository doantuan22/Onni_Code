import { randomUUID } from 'node:crypto';
import { availableParallelism } from 'node:os';

/**
 * Machine-wide "heavy slot" limiter: the single gate in front of CPU-hungry commands run by
 * workers (`onni task heavy -- <command>`) and the checks the engine runs itself (`onni task
 * verify`, workflow check steps, landing checks). It lives in memory next to `WorkspaceSemaphore`
 * and is owned by the cockpit engine, so every project shares ONE cap. An engine restart starts
 * empty: nothing is persisted, and a lease is only a fact about a running process.
 *
 * Rules:
 * - FIFO queue. Engine checks are placed ahead of waiting worker commands, FIFO among themselves.
 * - A CLI lease is kept alive by heartbeats; missing one for ~30 s frees the slot (a dead CLI).
 * - A CLI waiter that gives up (the agent's shell timeout) keeps its queue place for ~3 min, so a
 *   retry from the same run + command resumes its position instead of going to the back.
 * - `releaseRun(runId)` drops every lease and waiter of a run that ended or was cancelled.
 */

export const HEAVY_PARALLEL_MIN = 1;
export const HEAVY_PARALLEL_MAX = 16;
/** A CLI lease with no heartbeat for this long is expired. */
export const HEAVY_LEASE_TTL_MS = 30_000;
/** How long a CLI waiter that left keeps its queue place. */
export const HEAVY_QUEUE_RETAIN_MS = 3 * 60_000;

export type HeavySlotKind = 'cli' | 'engine';

export interface HeavySlotRequest {
  kind: HeavySlotKind;
  command: string;
  runId?: string;
  /** Aborts the wait (never a granted lease). A CLI wait keeps a retained queue entry. */
  signal?: AbortSignal;
  /** Overrides how long an aborted CLI waiter keeps its place (0 drops it). */
  retainMs?: number;
}

export interface HeavySlotLeaseInfo {
  id: string;
  runId?: string;
  command: string;
  since: number;
  kind: HeavySlotKind;
}

export interface HeavySlotLease {
  readonly id: string;
  readonly runId?: string;
  readonly command: string;
  readonly since: number;
  readonly kind: HeavySlotKind;
  heartbeat(): boolean;
  release(): boolean;
}

export interface HeavySlotWaiterInfo {
  id: string;
  runId?: string;
  command: string;
  since: number;
  kind: HeavySlotKind;
  /** True when the CLI left the wait and this entry only keeps its queue place. */
  retained: boolean;
}

export interface HeavySlotSnapshot {
  limit: number;
  holders: HeavySlotLeaseInfo[];
  queue: HeavySlotWaiterInfo[];
}

export function clampHeavyParallel(value: number): number {
  if (!Number.isFinite(value)) return HEAVY_PARALLEL_MIN;
  return Math.min(HEAVY_PARALLEL_MAX, Math.max(HEAVY_PARALLEL_MIN, Math.floor(value)));
}

/** The default when `resources.heavyParallel` is unset: clamp(floor(cores / 6), 1, 4). */
export function autoHeavyParallel(cores: number = availableParallelism()): number {
  const count = Number.isFinite(cores) && cores > 0 ? cores : 1;
  return Math.min(4, clampHeavyParallel(Math.floor(count / 6)));
}

export interface HeavySlotLimiterOptions {
  /** Fixed limit; absent/null means auto from the machine's core count. */
  limit?: number | null;
  ttlMs?: number;
  retainMs?: number;
  now?: () => number;
}

interface LeaseRecord {
  id: string;
  runId?: string;
  command: string;
  since: number;
  kind: HeavySlotKind;
  heartbeatAt: number;
}

interface Waiter {
  id: string;
  runId?: string;
  command: string;
  since: number;
  kind: HeavySlotKind;
  resolve: (lease: HeavySlotLease | null) => void;
  live: boolean;
  retainedUntil?: number;
  cleanup?: () => void;
}

export class HeavySlotLimiter {
  private limitValue: number;
  private readonly leases = new Map<string, LeaseRecord>();
  private waiters: Waiter[] = [];
  private timer: NodeJS.Timeout | undefined;
  private readonly ttlMs: number;
  private readonly retainMs: number;
  private readonly now: () => number;

  constructor(options: HeavySlotLimiterOptions = {}) {
    this.limitValue = options.limit === undefined || options.limit === null
      ? autoHeavyParallel()
      : clampHeavyParallel(options.limit);
    this.ttlMs = options.ttlMs ?? HEAVY_LEASE_TTL_MS;
    this.retainMs = options.retainMs ?? HEAVY_QUEUE_RETAIN_MS;
    this.now = options.now ?? Date.now;
  }

  limit(): number {
    return this.limitValue;
  }

  setLimit(limit: number | null | undefined): void {
    const next = limit === undefined || limit === null ? autoHeavyParallel() : clampHeavyParallel(limit);
    if (next === this.limitValue) return;
    this.limitValue = next;
    this.pump();
  }

  acquire(request: HeavySlotRequest): Promise<HeavySlotLease | null> {
    const { signal } = request;
    if (signal?.aborted) return Promise.resolve(null);
    this.expireStale();
    const retained = request.kind === 'cli'
      ? this.waiters.find((w) => !w.live && w.kind === 'cli' && w.runId !== undefined && w.runId === request.runId && w.command === request.command)
      : undefined;
    const waiter: Waiter = retained ?? {
      id: randomUUID(),
      ...(request.runId !== undefined ? { runId: request.runId } : {}),
      command: request.command,
      since: this.now(),
      kind: request.kind,
      resolve: () => {},
      live: false,
    };
    waiter.live = true;
    waiter.retainedUntil = undefined;
    const promise = new Promise<HeavySlotLease | null>((resolve) => {
      waiter.resolve = resolve;
    });
    if (!retained) {
      if (waiter.kind === 'engine') {
        // Engine checks jump ahead of waiting worker commands, FIFO among themselves.
        const firstCli = this.waiters.findIndex((w) => w.kind === 'cli');
        if (firstCli < 0) this.waiters.push(waiter);
        else this.waiters.splice(firstCli, 0, waiter);
      } else {
        this.waiters.push(waiter);
      }
    }
    if (signal) {
      const onAbort = () => this.abandon(waiter, request.retainMs ?? (request.kind === 'cli' ? this.retainMs : 0));
      signal.addEventListener('abort', onAbort, { once: true });
      waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
    }
    this.pump();
    return promise;
  }

  private abandon(waiter: Waiter, retainMs: number): void {
    if (!waiter.live) return;
    waiter.live = false;
    waiter.cleanup?.();
    waiter.cleanup = undefined;
    const resolve = waiter.resolve;
    waiter.resolve = () => {};
    if (retainMs > 0 && waiter.kind === 'cli') waiter.retainedUntil = this.now() + retainMs;
    else this.waiters = this.waiters.filter((entry) => entry !== waiter);
    this.armSweep();
    resolve(null);
  }

  /** A lease's owner is still alive. `runId` (when given) must match the lease. */
  heartbeat(leaseId: string, runId?: string): boolean {
    const lease = this.leases.get(leaseId);
    if (!lease || (runId !== undefined && lease.runId !== runId)) return false;
    if (this.now() - lease.heartbeatAt > this.ttlMs) {
      this.expireStale();
      this.pump();
      return false;
    }
    lease.heartbeatAt = this.now();
    return true;
  }

  /** The command finished (or the waiter/lease was released). `runId` (when given) must match. */
  release(leaseId: string, runId?: string): boolean {
    const lease = this.leases.get(leaseId);
    if (!lease || (runId !== undefined && lease.runId !== runId)) return false;
    this.leases.delete(leaseId);
    this.pump();
    return true;
  }

  /** A run ended or was cancelled: every lease and queue entry it holds is freed. */
  releaseRun(runId: string): void {
    let changed = false;
    for (const [id, lease] of this.leases) {
      if (lease.runId !== runId) continue;
      this.leases.delete(id);
      changed = true;
    }
    const kept: Waiter[] = [];
    for (const waiter of this.waiters) {
      if (waiter.runId !== runId) {
        kept.push(waiter);
        continue;
      }
      changed = true;
      if (waiter.live) {
        waiter.live = false;
        waiter.cleanup?.();
        waiter.cleanup = undefined;
        const resolve = waiter.resolve;
        waiter.resolve = () => {};
        resolve(null);
      }
    }
    this.waiters = kept;
    if (changed) this.pump();
  }

  /** Move a run's waiting worker commands to the front of the queue (ahead of other workers). */
  promote(runId: string): number {
    const matching = this.waiters.filter((w) => w.runId === runId && w.kind === 'cli');
    if (matching.length === 0) return 0;
    const rest = this.waiters.filter((w) => !(w.runId === runId && w.kind === 'cli'));
    const firstCli = rest.findIndex((w) => w.kind === 'cli');
    rest.splice(firstCli < 0 ? rest.length : firstCli, 0, ...matching);
    this.waiters = rest;
    this.pump();
    return matching.length;
  }

  snapshot(): HeavySlotSnapshot {
    this.expireStale();
    return {
      limit: this.limitValue,
      holders: [...this.leases.values()]
        .sort((a, b) => a.since - b.since)
        .map(({ id, runId, command, since, kind }) => ({
          id,
          ...(runId !== undefined ? { runId } : {}),
          command,
          since,
          kind,
        })),
      queue: this.waiters.map(({ id, runId, command, since, kind, live }) => ({
        id,
        ...(runId !== undefined ? { runId } : {}),
        command,
        since,
        kind,
        retained: !live,
      })),
    };
  }

  /** Expire dead leases / retained entries, then grant whatever slots are free. */
  private sweep(): void {
    this.pump();
  }

  private expireStale(): void {
    const now = this.now();
    for (const [id, lease] of this.leases) {
      if (now - lease.heartbeatAt > this.ttlMs) this.leases.delete(id);
    }
    this.waiters = this.waiters.filter((w) => w.live || w.retainedUntil === undefined || w.retainedUntil > now);
  }

  private grant(waiter: Waiter): HeavySlotLease {
    const id = waiter.id;
    const since = this.now();
    this.leases.set(id, {
      id,
      ...(waiter.runId !== undefined ? { runId: waiter.runId } : {}),
      command: waiter.command,
      since,
      kind: waiter.kind,
      heartbeatAt: since,
    });
    return {
      id,
      ...(waiter.runId !== undefined ? { runId: waiter.runId } : {}),
      command: waiter.command,
      since,
      kind: waiter.kind,
      heartbeat: () => this.heartbeat(id),
      release: () => this.release(id),
    };
  }

  private pump(): void {
    this.expireStale();
    while (this.leases.size < this.limitValue) {
      const index = this.waiters.findIndex((w) => w.live);
      if (index < 0) break;
      const waiter = this.waiters.splice(index, 1)[0]!;
      waiter.live = false;
      waiter.cleanup?.();
      waiter.cleanup = undefined;
      waiter.resolve(this.grant(waiter));
    }
    this.armSweep();
  }

  private armSweep(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.waiters.length === 0) return;
    const now = this.now();
    let at = Infinity;
    for (const lease of this.leases.values()) at = Math.min(at, lease.heartbeatAt + this.ttlMs + 1);
    for (const waiter of this.waiters) {
      if (!waiter.live && waiter.retainedUntil !== undefined) at = Math.min(at, waiter.retainedUntil);
    }
    if (!Number.isFinite(at)) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.sweep();
    }, Math.max(1, at - now));
    this.timer.unref?.();
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
