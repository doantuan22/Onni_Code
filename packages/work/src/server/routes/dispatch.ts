import { randomUUID } from 'node:crypto';
import { Hono, type MiddlewareHandler } from 'hono';
import {
  ASSIST_WAIT_MAX_SECONDS,
  VERIFY_POLL_WAIT_MS,
  assistAnswerInputSchema,
  assistExtendInputSchema,
  assistCreateInputSchema,
  dispatchInputSchema,
  dispatchManagerCancelInputSchema,
  dispatchManagerMessageInputSchema,
  dispatchManagerRedirectInputSchema,
  dispatchPeekQuerySchema,
  dispatchReportSchema,
  dispatchVerifyInputSchema,
  dispatchVerifyPollInputSchema,
  workerReviseInputSchema,
  managerAskInputSchema,
  managerRosterUpdateInputSchema,
  mergeInputSchema,
  pairAcceptInputSchema,
  pairDecisionInputSchema,
  pairMessageInputSchema,
  pairProposalInputSchema,
  treePlanPatchSchema,
  treePlanPutSchema,
  workerDecisionInputSchema,
  type DispatchVerifyResult,
  type MergeResult,
} from '@onni/contract';
import type { ProjectContext } from '../project-context.ts';
import { jsonZodValidator, queryZodValidator } from '../validators.ts';
import { z } from 'zod';
import type { ProviderId } from '../../core/provider-auth.ts';
import type { ProviderAccountScope } from '../provider-action-gate.ts';
import { requireRootManager } from '../../dispatch/access.ts';

type ProjectApiEnv = { Variables: { project: ProjectContext } };

// ---- chained family: dispatch (project-scoped) ----
// A task dispatching other tasks (spec 2026-09-10-dispatch). Both routes are what the `onni task`
// CLI calls from inside a running agent, with ONNI_API_URL / ONNI_PROJECT_ID / ONNI_TASK_ID from
// its environment; nothing stops a human or a script from calling them too.
export function createDispatchRoutes(deps: {
  requireDispatch: MiddlewareHandler<ProjectApiEnv>;
  providerActionError: (required: readonly ProviderId[], scope?: ProviderAccountScope) => Promise<string | null>;
}) {
  type VerifyOutcome = DispatchVerifyResult | { denied: string; status: 400 | 403 | 404 | 409 };
  interface VerifyJob { callerId: string; promise: Promise<VerifyOutcome> }
  // Unlike MCP's target/revision cache, each CLI invocation explicitly starts fresh.
  const verifyJobs = new WeakMap<object, Map<string, VerifyJob>>();
  const waitOutcome = (promise: Promise<VerifyOutcome>, ms: number): Promise<VerifyOutcome | null> =>
    new Promise((resolve) => {
      let settled = false;
      const finish = (value: VerifyOutcome | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), ms);
      timer.unref?.();
      void promise.then((value) => finish(value));
    });
  return new Hono<ProjectApiEnv>()
    .use('/runs/:id/dispatch', deps.requireDispatch)
    .use('/runs/:id/report', deps.requireDispatch)
    .use('/runs/:id/merge', deps.requireDispatch)
    .use('/runs/:id/budget', deps.requireDispatch)
    .use('/runs/:id/peek', deps.requireDispatch)
    .use('/runs/:id/verify', deps.requireDispatch)
    .use('/runs/:id/verify/poll', deps.requireDispatch)
    .use('/runs/:id/worker-decision', deps.requireDispatch)
    .use('/runs/:id/worker-revise', deps.requireDispatch)
    .use('/runs/:id/conflicts', deps.requireDispatch)
    .use('/runs/:id/worker-message', deps.requireDispatch)
    .use('/runs/:id/worker-cancel', deps.requireDispatch)
    .use('/runs/:id/worker-redirect', deps.requireDispatch)
    .use('/runs/:id/ask', deps.requireDispatch)
    .use('/runs/:id/solo', deps.requireDispatch)
    .use('/runs/:id/assist', deps.requireDispatch)
    .use('/runs/:id/assist/*', deps.requireDispatch)
    .use('/runs/:id/plan', deps.requireDispatch)
    .use('/runs/:id/plan/parts/:partId', deps.requireDispatch)
    .use('/runs/:id/roster', deps.requireDispatch)
    .use('/runs/:id/pair', deps.requireDispatch)
    .use('/runs/:id/pair/*', deps.requireDispatch)

    /** Create ONE child of run `:id`. Refusals (cap, budget, settled parent) are 409 with the
     *  reason — the same text the parent's transcript notes. */
    .post('/runs/:id/dispatch', jsonZodValidator(dispatchInputSchema), async (c) => {
      const { manager } = c.get('project');
      const outcome = await manager.dispatchFromAgent(c.req.param('id'), c.req.valid('json'));
      if ('refused' in outcome) return c.json({ error: outcome.refused }, 409);
      return c.json(outcome, 201);
    })

    /** Root managers can adjust worker entries only; the manager identity and safety settings stay fixed. */
    .patch('/runs/:id/roster', jsonZodValidator(managerRosterUpdateInputSchema), async (c) => {
      const project = c.get('project');
      const runId = c.req.param('id');
      const access = requireRootManager(project.store.getRun(runId), 'update the worker roster');
      if (!access.ok) return c.json({ error: access.denied }, access.status);
      const input = c.req.valid('json');
      const unavailable = await deps.providerActionError(
        [...new Set(input.workers.map((worker) => worker.runner))],
        { repoRoot: project.root },
      );
      if (unavailable) return c.json({ error: unavailable }, 409);
      const outcome = project.manager.updateRosterFromManager(runId, input);
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json({ roster: outcome.roster });
    })
    .get('/runs/:id/roster', (c) => {
      const project = c.get('project');
      const run = project.store.getRun(c.req.param('id'));
      const access = requireRootManager(run, 'read the worker roster');
      if (!access.ok) return c.json({ error: access.denied }, access.status);
      return c.json({ roster: run!.roster! });
    })

    /** Root-manager controls for a direct worker. Guard questions remain for the user to answer. */
    .post('/runs/:id/worker-message', jsonZodValidator(dispatchManagerMessageInputSchema), (c) => {
      const { manager } = c.get('project');
      const outcome = manager.messageFor(c.req.param('id'), c.req.valid('json'));
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })
    .post('/runs/:id/worker-cancel', jsonZodValidator(dispatchManagerCancelInputSchema), (c) => {
      const { manager } = c.get('project');
      const outcome = manager.cancelFor(c.req.param('id'), c.req.valid('json'));
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })
    .post('/runs/:id/worker-redirect', jsonZodValidator(dispatchManagerRedirectInputSchema), async (c) => {
      const { manager } = c.get('project');
      const outcome = await manager.redirectFor(c.req.param('id'), c.req.valid('json'));
      if ('denied' in outcome) {
        switch (outcome.status) {
          case 400: return c.json({ error: outcome.denied }, 400);
          case 403: return c.json({ error: outcome.denied }, 403);
          case 404: return c.json({ error: outcome.denied }, 404);
          case 409: return c.json({ error: outcome.denied }, 409);
        }
      }
      if ('error' in outcome) return c.json(outcome, 409);
      return c.json(outcome, 200);
    })

    /** Manager assist (opt-in `ONNI_MANAGER_ASSIST=1`, else 409). A worker asks (`POST`, `GET :requestId`
     *  long-polls); the root manager lists, answers, or approves the RECORDED command. Never a Guard answer. */
    .post('/runs/:id/assist', jsonZodValidator(assistCreateInputSchema), (c) => {
      const { manager } = c.get('project');
      const outcome = manager.assistCreateFor(c.req.param('id'), c.req.valid('json'));
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })
    .get('/runs/:id/assist', (c) => {
      const { manager } = c.get('project');
      const outcome = manager.assistListFor(c.req.param('id'));
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })
    .get('/runs/:id/assist/:requestId', queryZodValidator(z.object({
      waitSeconds: z.coerce.number().int().min(0).max(ASSIST_WAIT_MAX_SECONDS).optional(),
    }), { message: `waitSeconds must be 0-${ASSIST_WAIT_MAX_SECONDS}` }), async (c) => {
      const { manager } = c.get('project');
      const { waitSeconds } = c.req.valid('query');
      const outcome = await manager.assistWaitFor(c.req.param('id'), c.req.param('requestId'), waitSeconds ?? 0, c.req.raw.signal);
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })
    .post('/runs/:id/assist/:requestId/answer', jsonZodValidator(assistAnswerInputSchema), (c) => {
      const { manager } = c.get('project');
      const outcome = manager.assistAnswerFor(c.req.param('id'), c.req.param('requestId'), c.req.valid('json'));
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })
    .post('/runs/:id/assist/:requestId/extend', jsonZodValidator(assistExtendInputSchema), (c) => {
      const { manager } = c.get('project');
      const outcome = manager.assistExtendFor(c.req.param('id'), c.req.param('requestId'), c.req.valid('json'));
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })
    .post('/runs/:id/assist/:requestId/approve', async (c) => {
      const { manager } = c.get('project');
      const outcome = await manager.assistApproveFor(c.req.param('id'), c.req.param('requestId'));
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })

    /** The manager's merge tool. The permission is checked in `mergeFromAgent`; a denial is 409
     *  with the reason, a conflict is a 200 `{ outcome: 'conflict' }` (the merge stays in progress). */
    .post('/runs/:id/merge', jsonZodValidator(mergeInputSchema), async (c) => {
      const { manager } = c.get('project');
      const outcome = await manager.mergeFromAgent(c.req.param('id'), c.req.valid('json'));
      if ('denied' in outcome) return c.json({ error: outcome.denied }, 409);
      return c.json(outcome as MergeResult, 200); // `refused` is already a `denied` above
    })

    /** Record run `:id`'s own report. 404 when the run is not in a dispatch tree. */
    .post('/runs/:id/report', jsonZodValidator(dispatchReportSchema), (c) => {
      const { manager } = c.get('project');
      const recorded = manager.recordReport(c.req.param('id'), c.req.valid('json'));
      if (!recorded) return c.json({ error: 'run is not part of a dispatch tree' }, 404);
      if (typeof recorded === 'object') return c.json({ error: recorded.denied }, 409);
      return c.json({ ok: true as const });
    })

    /** One & One state is authoritative in the pair store; either peer may read its own pair. */
    .get('/runs/:id/pair', async (c) => {
      const outcome = await c.get('project').manager.pairSnapshotFor(c.req.param('id'));
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })
    .post('/runs/:id/pair/messages', jsonZodValidator(pairMessageInputSchema), async (c) => {
      const outcome = await c.get('project').manager.pairMessageFor(c.req.param('id'), c.req.valid('json'));
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })
    .post('/runs/:id/pair/proposals', jsonZodValidator(pairProposalInputSchema), async (c) => {
      const outcome = await c.get('project').manager.pairProposalFor(c.req.param('id'), c.req.valid('json'));
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })
    .post('/runs/:id/pair/decisions', jsonZodValidator(pairDecisionInputSchema), async (c) => {
      const outcome = await c.get('project').manager.pairDecisionFor(c.req.param('id'), c.req.valid('json'));
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })
    .post('/runs/:id/pair/accept', jsonZodValidator(pairAcceptInputSchema), async (c) => {
      const outcome = await c.get('project').manager.pairAcceptFor(c.req.param('id'), c.req.valid('json'));
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })

    /** `onni task ask` (plan v2 §9): a root manager asks WITHOUT parking. 409 for a non-root
     *  caller, a second open question, or a task that is no longer live. */
    .post('/runs/:id/ask', jsonZodValidator(managerAskInputSchema), (c) => {
      const { manager } = c.get('project');
      const outcome = manager.askUser(c.req.param('id'), c.req.valid('json'));
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })
    .post('/runs/:id/solo', jsonZodValidator(z.object({ reason: z.string().trim().min(1).max(1000) }).strict()), c => {
      const outcome = c.get('project').manager.askSolo(c.req.param('id'), c.req.valid('json').reason);
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json({ asked: true });
    })

    /** What is left of the tree's ceilings (`onni task budget`, plan v2 §6.2). Any run in the
     *  tree may ask; the arithmetic is the ROOT's, resolved inside the manager. */
    .get('/runs/:id/budget', (c) => {
      const { manager } = c.get('project');
      const budget = manager.dispatchBudgetFor(c.req.param('id'));
      return budget ? c.json(budget) : c.json({ error: 'no such run' }, 404);
    })

    /** The tree plan (`onni task plan`, plan v2 §10). Root manager only; a corrupt file reads as
     *  an empty plan, never a failed request. */
    .get('/runs/:id/plan', async (c) => {
      const { manager } = c.get('project');
      const outcome = await manager.readTreePlan(c.req.param('id'));
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })

    /** `PUT /runs/:id/plan` — replace every part. A stale `revision` is 409 with the current plan. */
    .put('/runs/:id/plan', jsonZodValidator(treePlanPutSchema), async (c) => {
      const { manager } = c.get('project');
      const outcome = await manager.writeTreePlan(c.req.param('id'), c.req.valid('json'));
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })

    /** `PATCH /runs/:id/plan/parts/:partId` — one part, read-modify-write inside the tree lock. */
    .patch('/runs/:id/plan/parts/:partId', jsonZodValidator(treePlanPatchSchema), async (c) => {
      const { manager } = c.get('project');
      const outcome = await manager.patchTreePlanPart(c.req.param('id'), c.req.param('partId'), c.req.valid('json'));
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })

    /** What a manager sees of its workers (`onni task peek`, plan v2 §7). Read-only. Access is
     *  checked in `peekFor`: 404 unknown run, 403 a worker asking, 409 a run of another tree or ambiguous id. */
    .get('/runs/:id/peek', queryZodValidator(dispatchPeekQuerySchema), async (c) => {
      const { manager } = c.get('project');
      const { target, all, tail, transcript, page, diff, path } = c.req.valid('query');
      const outcome = await manager.peekFor(c.req.param('id'), {
        ...(target !== undefined ? { target } : {}),
        ...(all !== undefined ? { all: true } : {}),
        ...(tail !== undefined ? { tail } : {}),
        ...(transcript !== undefined ? { transcript: true } : {}),
        ...(page !== undefined ? { page } : {}),
        ...(diff !== undefined ? { diff: true } : {}),
        ...(path !== undefined ? { path } : {}),
      });
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })

    /** `onni task verify` (wave A1): the root manager has onni run the repo's checks inside a SETTLED
     *  worker's worktree. 4xx: 403 non-root, 404 unknown, 409 other tree / not settled / cap / busy,
     *  400 unknown `only` entry. A check that cannot run is a 200 with state 'unavailable'. */
    .post('/runs/:id/verify', jsonZodValidator(dispatchVerifyInputSchema), async (c) => {
      const { manager } = c.get('project');
      const outcome = await manager.verifyFor(c.req.param('id'), c.req.valid('json'), c.req.raw.signal);
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })

    /** `onni task verify` with start + poll: each request waits at most VERIFY_POLL_WAIT_MS and
     *  answers `{ state: 'running' }` while the job continues server-side; polling again joins it. */
    .post('/runs/:id/verify/poll', jsonZodValidator(dispatchVerifyPollInputSchema), async (c) => {
      const { manager } = c.get('project');
      const callerId = c.req.param('id');
      const input = c.req.valid('json');
      const jobId = 'jobId' in input ? input.jobId : randomUUID();
      let jobs = verifyJobs.get(manager);
      if (!jobs) {
        jobs = new Map();
        verifyJobs.set(manager, jobs);
      }
      let job = jobs.get(jobId);
      if ('jobId' in input) {
        if (!job || job.callerId !== callerId) return c.json({ error: 'unknown or expired verify job' }, 410);
      } else {
        const promise = Promise.resolve()
          .then(() => manager.verifyFor(callerId, input))
          .catch((error: unknown): VerifyOutcome => ({
            denied: `verify failed — ${error instanceof Error ? error.message : String(error)}`,
            status: 409,
          }));
        job = { callerId, promise };
        jobs.set(jobId, job);
        void promise.then((outcome) => {
          // Start retention at actual completion, independent of client disconnects.
          if ('denied' in outcome) jobs.delete(jobId);
          else setTimeout(() => jobs.delete(jobId), 120_000).unref();
        });
      }
      const outcome = await waitOutcome(job.promise, VERIFY_POLL_WAIT_MS);
      if (!outcome) return c.json({ state: 'running' as const, jobId });
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json({ ...outcome, jobId });
    })

    .post('/runs/:id/worker-revise', jsonZodValidator(workerReviseInputSchema), async (c) => {
      const { manager } = c.get('project');
      const outcome = await manager.reviseFor(c.req.param('id'), c.req.valid('json'));
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    })

    /** `onni task decide`: the root manager's accept / leave-out on one settled worker. An accept needs a
     *  passing verify at the worker's head, or `manual`. 403 non-root, 404 unknown, 409 state or refusal. */
    .post('/runs/:id/worker-decision', jsonZodValidator(workerDecisionInputSchema), async (c) => {
      const { manager } = c.get('project');
      const outcome = await manager.decideWorkerFor(c.req.param('id'), c.req.valid('json'));
      if ('denied' in outcome) {
        switch (outcome.status) {
          case 403: return c.json({ error: outcome.denied }, 403);
          case 404: return c.json({ error: outcome.denied }, 404);
          default: return c.json({ error: outcome.denied }, 409);
        }
      }
      return c.json(outcome);
    })

    /** Read-only overlap and trial-merge report. Access is checked by the manager; the result is advisory. */
    .get('/runs/:id/conflicts', queryZodValidator(z.object({
      target: z.string().trim().min(1).max(200).optional(),
    })), async (c) => {
      const { manager } = c.get('project');
      const { target } = c.req.valid('query');
      const outcome = await manager.conflictsFor(c.req.param('id'), target !== undefined ? { target } : {});
      if ('denied' in outcome) return c.json({ error: outcome.denied }, outcome.status);
      return c.json(outcome);
    });
}
