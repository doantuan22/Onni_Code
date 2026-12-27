import { Hono, type MiddlewareHandler } from 'hono';
import {
  heavyAcquireInputSchema,
  heavyFirstInputSchema,
  heavyHeartbeatInputSchema,
  heavyLeaseIdInputSchema,
  type HeavySlotEntry,
} from '@onni/contract';
import { requireRootManager, requireSameTree, resolveRunRef } from '../../dispatch/access.ts';
import { isTerminalStatus } from '../../dispatch/engine.ts';
import { resolveHeavyCommandDecision } from '../../dispatch/heavy-permission.ts';
import type { ProjectContext } from '../project-context.ts';
import { jsonZodValidator } from '../validators.ts';
import { HEAVY_QUEUE_RETAIN_MS, type HeavySlotLimiter, type HeavySlotWaiterInfo } from '../../workspace/heavy-slots.ts';

type ProjectApiEnv = { Variables: { project: ProjectContext } };

export interface HeavyRouteDeps {
  requireDispatch: MiddlewareHandler<ProjectApiEnv>;
  /** The engine-wide limiter for a project context; undefined on a server with no semaphore (stub tests). */
  limiterFor: (project: ProjectContext) => HeavySlotLimiter | undefined;
  /** A run's title from any open project, so the queue reads with worker names. */
  titleFor: (runId: string | undefined) => string;
}

const entry = (slot: { id: string; runId?: string; command: string; since: number; kind: 'cli' | 'engine' }, titleFor: (id: string | undefined) => string, retained?: boolean): HeavySlotEntry => ({
  id: slot.id,
  ...(slot.runId !== undefined ? { runId: slot.runId } : {}),
  title: titleFor(slot.runId),
  command: slot.command,
  since: slot.since,
  kind: slot.kind,
  ...(retained !== undefined ? { retained } : {}),
});

/**
 * Heavy-command slots (the `onni task heavy …` family): one engine-wide FIFO limiter shared by
 * every project. `acquire` long-polls until a slot is free (or the caller leaves — a CLI waiter
 * keeps its queue place for ~3 min); `heartbeat` keeps a CLI lease alive; `release` hands the slot
 * back at once; `status` and `first` are the manager's view and reorder control.
 */
export function createHeavyRoutes(deps: HeavyRouteDeps) {
  const heavyOf = (project: ProjectContext): HeavySlotLimiter | undefined =>
    deps.limiterFor(project) ?? (project.manager as { semaphore?: { heavy?: HeavySlotLimiter } } | undefined)?.semaphore?.heavy;

  return new Hono<ProjectApiEnv>()
    .use('/runs/:id/heavy', deps.requireDispatch)
    .use('/runs/:id/heavy/*', deps.requireDispatch)

    /** Ask for a slot for this run's command; the request stays open while the run waits in FIFO. */
    .post('/runs/:id/heavy/acquire', jsonZodValidator(heavyAcquireInputSchema), async (c) => {
      const project = c.get('project');
      const heavy = heavyOf(project);
      if (!heavy) return c.json({ error: 'heavy slots are unavailable' }, 409);
      const runId = c.req.param('id');
      const run = project.store.getRun(runId);
      if (!run) return c.json({ error: `no such run: ${runId}` }, 404);
      if (isTerminalStatus(run.status)) return c.json({ error: `run ${runId.slice(0, 8)} has ended` }, 409);
      const { command, waiterId } = c.req.valid('json');
      const decision = await resolveHeavyCommandDecision(run, command, { cwd: project.root });
      if (!decision.allowed) return c.json({ error: `heavy refused — ${decision.reason}` }, 403);
      if (c.req.raw.signal.aborted) return c.json({ granted: false, limit: heavy.limit() }, 202);
      const lease = await heavy.acquire({
        kind: 'cli',
        runId,
        command,
        ...(waiterId !== undefined ? { waiterId } : {}),
        signal: c.req.raw.signal,
        retainMs: HEAVY_QUEUE_RETAIN_MS,
      });
      if (!lease) return c.json({ granted: false, limit: heavy.limit() }, 202);
      return c.json({ granted: true, leaseId: lease.id, limit: heavy.limit() });
    })

    .post('/runs/:id/heavy/heartbeat', jsonZodValidator(heavyHeartbeatInputSchema), async (c) => {
      const project = c.get('project');
      const heavy = heavyOf(project);
      if (!heavy) return c.json({ ok: false });
      const runId = c.req.param('id');
      const { leaseId, command } = c.req.valid('json');
      // HTTP acts on CLI leases only: an engine lease belongs to this process's runner.
      if (heavy.kindOf(leaseId) === 'engine') {
        return c.json({ error: 'engine leases are not renewed over HTTP' }, 403);
      }
      const run = project.store.getRun(runId);
      if (!run || isTerminalStatus(run.status)) {
        heavy.releaseCli(leaseId, runId);
        return c.json({ ok: false, ended: true });
      }
      let restartAllowed = false;
      if (command && heavy.canRecover(leaseId, runId)) {
        const decision = await resolveHeavyCommandDecision(run, command, { cwd: project.root });
        const current = project.store.getRun(runId);
        if (!current || isTerminalStatus(current.status)) return c.json({ ok: false, ended: true });
        restartAllowed = decision.allowed;
      }
      const outcome = heavy.heartbeatLease(leaseId, { runId, restartAllowed, ...(command !== undefined ? { command } : {}) });
      if (outcome === 'engine') return c.json({ error: 'engine leases are not renewed over HTTP' }, 403);
      if (outcome === 'mismatch') return c.json({ ok: false });
      if (outcome === 'reattached') return c.json({ ok: true, reattached: true });
      return c.json({ ok: outcome === 'renewed' });
    })

    .post('/runs/:id/heavy/release', jsonZodValidator(heavyLeaseIdInputSchema), (c) => {
      const heavy = heavyOf(c.get('project'));
      if (!heavy) return c.json({ ok: false });
      const { leaseId } = c.req.valid('json');
      if (heavy.kindOf(leaseId) === 'engine') {
        return c.json({ error: 'engine leases are released by the engine' }, 403);
      }
      return c.json({ ok: heavy.releaseCli(leaseId, c.req.param('id')) });
    })

    /** The manager's queue view: the limit, every holder, and the queue with worker titles. */
    .get('/runs/:id/heavy/status', (c) => {
      const project = c.get('project');
      const heavy = heavyOf(project);
      if (!heavy) return c.json({ error: 'heavy slots are unavailable' }, 409);
      const runId = c.req.param('id');
      if (!project.store.getRun(runId)) return c.json({ error: `no such run: ${runId}` }, 404);
      const snapshot = heavy.snapshot();
      return c.json({
        limit: snapshot.limit,
        holders: snapshot.holders.map((slot) => entry(slot, deps.titleFor)),
        queue: snapshot.queue.map((slot: HeavySlotWaiterInfo) => entry(slot, deps.titleFor, slot.retained)),
      });
    })

    /** The root manager moves a waiting worker of its own tree to the front of the queue. */
    .post('/runs/:id/heavy/first', jsonZodValidator(heavyFirstInputSchema), (c) => {
      const project = c.get('project');
      const heavy = heavyOf(project);
      if (!heavy) return c.json({ error: 'heavy slots are unavailable' }, 409);
      const caller = project.store.getRun(c.req.param('id'));
      const access = requireRootManager(caller, 'reorder the heavy-command queue');
      if (!access.ok) return c.json({ error: access.denied }, access.status);
      const { target: ref } = c.req.valid('json');
      const target = resolveRunRef(project.store.listRuns(), ref);
      if (target === 'none') return c.json({ error: `no such run: ${ref}` }, 404);
      if (target === 'ambiguous') return c.json({ error: `ambiguous id "${ref}" — give more characters` }, 409);
      const sameTree = requireSameTree(caller!, target);
      if (!sameTree.ok) return c.json({ error: sameTree.denied }, sameTree.status);
      if (target.id === caller!.id) return c.json({ error: 'name a waiting worker, not the manager itself' }, 409);
      return c.json({ targetId: target.id, moved: heavy.promote(target.id) });
    });
}
