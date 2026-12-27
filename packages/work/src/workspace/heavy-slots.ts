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
 *   Engine leases are held by this process and never expire — their runner releases them in
 *   finally (a verify/check/landing command may legitimately run for minutes).
 * - A CLI waiter that gives up (the agent's shell timeout) keeps its queue place for ~3 min, so a
 *   retry from the same run + command resumes its position instead of going to the back.
 * - `releaseRun(runId)` frees every CLI lease and waiter of a run that ended or was cancelled
 *   (engine waits abort too); an engine lease still running is left for its finally to release.
 */

export const HEAVY_PARALLEL_MIN = 1;
export const HEAVY_PARALLEL_MAX = 16;
/** A CLI lease with no heartbeat for this long is expired. */
export const HEAVY_LEASE_TTL_MS = 30_000;
const RESTART_GRACE_MS = 120_000;
const MAX_TOMBSTONES = 4096;
const LEASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** How long a CLI waiter that left keeps its queue place. */
export const HEAVY_QUEUE_RETAIN_MS = 3 * 60_000;

export type HeavySlotKind = 'cli' | 'engine';

export interface HeavySlotRequest {
  kind: HeavySlotKind;
  command: string;
  runId?: string;
  /** One CLI invocation's random id. A live waiter is adopted only by the same id. */
  waiterId?: string;
  /** Aborts the wait (never a granted lease). A CLI wait keeps a retained queue entry. */
  signal?: AbortSignal;
  /** Overrides how long an aborted CLI waiter keeps its place (0 drops it). */
  retainMs?: number;
}

export type HeavyHeartbeatOutcome = 'renewed' | 'reattached' | 'missing' | 'engine' | 'mismatch';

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
  waiterId?: string;
  resolve: (lease: HeavySlotLease | null) => void;
  live: boolean;
  retainedUntil?: number;
  cleanup?: () => void;
}

export class HeavySlotLimiter {
  private limitValue: number;
  private readonly leases = new Map<string, LeaseRecord>();
  private readonly expired = new Map<string, LeaseRecord>();
  // While restart recovery is possible, exclude every locally allocated id (including
  // waiters and engine leases) and any release that beat its first recovery request.
  private readonly localIds = new Set<string>();
  private readonly recoveries = new Map<string, number>();
  private readonly recoveryUntil: number;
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
    this.recoveryUntil = this.now() + RESTART_GRACE_MS;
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
    // A CLI invocation polls in chunks: a live waiter is adopted only by the same random waiter id,
    // so two identical commands of one run keep independent FIFO places. A retained (not live)
    // entry may still be adopted by run + command — that is a fresh retry after exit 75.
    let existing: Waiter | undefined;
    if (request.kind === 'cli' && request.runId !== undefined) {
      const same = (w: Waiter) => w.kind === 'cli' && w.runId === request.runId && w.command === request.command;
      existing = (request.waiterId !== undefined
        ? this.waiters.find((w) => same(w) && w.live && w.waiterId === request.waiterId)
        : undefined) ?? this.waiters.find((w) => same(w) && !w.live);
    }
    let waiter: Waiter;
    if (existing) {
      existing.cleanup?.();
      existing.cleanup = undefined;
      if (existing.live) {
        const prior = existing.resolve;
        existing.resolve = () => {};
        prior(null);
      }
      existing.live = true;
      existing.retainedUntil = undefined;
      if (request.waiterId !== undefined) existing.waiterId = request.waiterId;
      waiter = existing;
    } else {
      waiter = {
        id: randomUUID(),
        ...(request.runId !== undefined ? { runId: request.runId } : {}),
        command: request.command,
        since: this.now(),
        kind: request.kind,
        ...(request.waiterId !== undefined ? { waiterId: request.waiterId } : {}),
        resolve: () => {},
        live: false,
      };
    }
    if (!existing) this.excludeRecovery(waiter.id);
    waiter.live = true;
    waiter.retainedUntil = undefined;
    const promise = new Promise<HeavySlotLease | null>((resolve) => {
      waiter.resolve = resolve;
    });
    if (!existing) {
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

  /** The kind of a current lease (for HTTP routes that must only touch CLI leases). */
  kindOf(leaseId: string): HeavySlotKind | undefined {
    return this.leases.get(leaseId)?.kind;
  }

  /** A lease's owner is still alive. `runId` (when given) must match the lease. */
  heartbeat(leaseId: string, runId?: string): boolean {
    const lease = this.leases.get(leaseId);
    if (!lease || (runId !== undefined && lease.runId !== runId)) return false;
    if (lease.kind === 'cli' && this.now() - lease.heartbeatAt > this.ttlMs) {
      this.expireStale();
      this.pump();
      return false;
    }
    lease.heartbeatAt = this.now();
    return true;
  }

  private excludeRecovery(id: string): void {
    if (this.now() < this.recoveryUntil && this.localIds.size < MAX_TOMBSTONES) this.localIds.add(id);
  }

  canRecover(id: string, runId: string): boolean {
    // Fail closed on overflow rather than evicting a released id during grace.
    return this.now() < this.recoveryUntil && this.localIds.size < MAX_TOMBSTONES &&
      LEASE_UUID.test(id) && !this.localIds.has(id) && (this.recoveries.get(runId) ?? 0) < 2;
  }

  /** Only the HTTP route after a fresh permission check may recover an unknown pre-restart id. */
  heartbeatLease(leaseId: string, opts: { runId: string; command?: string; restartAllowed?: boolean }): HeavyHeartbeatOutcome {
    const { runId, command } = opts;
    const active = this.leases.get(leaseId);
    const known = active ?? this.expired.get(leaseId);
    const now = this.now();
    if (known) {
      if (known.kind !== 'cli') return 'engine';
      if (known.runId !== runId || known.command !== command) return 'mismatch';
      if (active && now - active.heartbeatAt <= this.ttlMs) {
        active.heartbeatAt = now;
        return 'renewed';
      }
      this.expired.delete(leaseId);
    } else {
      if (!command || !opts.restartAllowed || !this.canRecover(leaseId, runId)) return 'missing';
      this.excludeRecovery(leaseId);
      this.recoveries.set(runId, (this.recoveries.get(runId) ?? 0) + 1);
      console.info('[heavy] recovered after restart', JSON.stringify({ runId, command }));
    }
    this.leases.set(leaseId, { id: leaseId, runId, command, since: now, kind: 'cli', heartbeatAt: now });
    this.armSweep();
    return 'reattached';
  }

  /** The command finished (or the waiter/lease was released). `runId` (when given) must match. */
  release(leaseId: string, runId?: string): boolean {
    const lease = this.leases.get(leaseId) ?? this.expired.get(leaseId);
    if (!lease || (runId !== undefined && lease.runId !== runId)) return false;
    this.expired.delete(leaseId);
    this.leases.delete(leaseId);
    this.pump();
    return true;
  }

  /** HTTP release: acts on CLI leases only; an engine lease is released by its own `finally`. */
  releaseCli(leaseId: string, runId?: string): boolean {
    if (this.kindOf(leaseId) === 'engine') return false;
    if (LEASE_UUID.test(leaseId)) this.excludeRecovery(leaseId);
    return this.release(leaseId, runId);
  }

  /** A run ended or was cancelled: its CLI leases and every waiter it holds are freed.
   *  An engine lease is owned by this process and released in its own `finally`; freeing it here
   *  would let a landing check or verify that is still running over-admit a second engine check. */
  releaseRun(runId: string): void {
    let changed = false;
    for (const [id, lease] of this.expired) {
      if (lease.runId === runId) this.expired.delete(id);
    }
    for (const [id, lease] of this.leases) {
      if (lease.runId !== runId || lease.kind !== 'cli') continue;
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
      // Only CLI leases are heartbeat-backed; engine leases belong to this process and are
      // released in finally, however long the check runs.
      if (lease.kind === 'cli' && now - lease.heartbeatAt > this.ttlMs) {
        this.leases.delete(id);
        if (this.expired.size >= MAX_TOMBSTONES) this.expired.delete(this.expired.keys().next().value!);
        this.expired.set(id, lease);
      }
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
    for (const lease of this.leases.values()) {
      if (lease.kind === 'cli') at = Math.min(at, lease.heartbeatAt + this.ttlMs + 1);
    }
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
