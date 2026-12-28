import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  isOneAndOneRoster, rosterWorkerKey, WORKER_REVISION_MAX, workerReviseInputSchema,
  type WorkerReviseInput, type WorkerReviseResult,
} from '@onni/contract';
import { requireRootManager, resolveRunRef } from '../../dispatch/access.ts';
import { childrenOf, inFlightChildren, MAX_CHILDREN_IN_FLIGHT, remainingBudgetUsd } from '../../dispatch/engine.ts';
import { appendLedger, archiveRevisionReport, writeOrder } from '../../dispatch/tree-fs.ts';
import type { RunRecord } from '../../runs/store.ts';
import { evaluateLimits } from '../limits.ts';
import { workerEntryFull } from './dispatch.ts';
import { managerAskPending } from './messages.ts';
import type { DispatchContext, RevisedDispatch } from './internal-types.ts';

interface RevisionOps {
  busy(id: string): boolean;
  queue(id: string, text: string, dispatch: RevisedDispatch): { ok: boolean; error?: string };
}
type Denied = { denied: string; status: 403 | 404 | 409 };
const refuse = (denied: string): Denied => ({ denied, status: 409 });

/** Check the actual checkout, including merges done directly with git rather than the manager tool. */
export async function revisionCheckout(worker: RunRecord, managerBranch?: string) {
  const cwd = worker.worktreePath;
  if (!cwd || !worker.branch || !existsSync(join(cwd, '.git'))) return undefined;
  try {
    const { stdout } = await promisify(execFile)('git', [
      'branch', '--contains', 'HEAD', '--format=%(HEAD)%(refname)', '--list', '--', worker.branch, ...(managerBranch ? [managerBranch] : []),
    ], { cwd, timeout: 3_000, windowsHide: true });
    const refs = stdout.split(/\r?\n/);
    if (!refs.includes(`*refs/heads/${worker.branch}`)) return undefined;
    return { cwd, branch: worker.branch, managerBranch, merged: refs.includes(` refs/heads/${managerBranch}`) };
  } catch {
    return undefined;
  }
}

export async function reviseFor(
  ctx: DispatchContext, callerId: string, input: WorkerReviseInput, ops: RevisionOps,
): Promise<WorkerReviseResult | Denied> {
  if (!ctx.dispatchEnabled()) return refuse('dispatch is disabled');
  const caller = ctx.store.getRun(callerId);
  const access = requireRootManager(caller, 'revise a worker');
  if (!access.ok) return { denied: access.denied, status: access.status };
  if (!caller?.roster || caller.dispatch?.rootRunId !== callerId || isOneAndOneRoster(caller.roster)) {
    return refuse('revise requires a roster root; One & One revises with task create');
  }
  const found = resolveRunRef(ctx.store.listRuns(), input.target);
  if (found === 'none') return { denied: 'no such worker', status: 404 };
  if (found === 'ambiguous') return refuse('ambiguous worker id');
  if (found.id === callerId || found.dispatch?.parentRunId !== callerId || found.dispatch.rootRunId !== callerId) {
    return refuse('revise requires a direct worker of this manager');
  }
  const tree = await revisionCheckout(found, caller.branch);

  // No await between re-reading live ownership/caps and reserving the slot and budget as queued.
  const root = ctx.store.getRun(callerId);
  const target = ctx.store.getRun(found.id);
  const d = target?.dispatch;
  const live = ctx.active.get(callerId);
  if (!root?.roster || !live || live.cancelled || root.archived || !['running', 'waiting'].includes(root.status)
      || root.dispatch?.rootRunId !== callerId || root.dispatch.parentRunId || isOneAndOneRoster(root.roster)) {
    return refuse('only the live roster root can revise a worker');
  }
  if (!target || !d || d.parentRunId !== callerId || d.rootRunId !== callerId || d.pairMember || d.redirectedTo) {
    return refuse('worker has no current direct order');
  }
  if (target.purge) {
    return refuse('worker was purged after its changes were merged and cannot be revised');
  }
  if (!d.order) {
    return refuse('worker has no current direct order');
  }
  const entry = root.roster.workers.find((w) => rosterWorkerKey(w) === d.workerKey);
  if (!entry || entry.runner !== target.runner || (entry.model && entry.model !== target.model)) {
    return refuse('worker entry is no longer on the roster');
  }
  if (managerAskPending(target) || d.softAsk || managerAskPending(root) || root.dispatch.softAsk) {
    return refuse('resolve the pending Guard/ask first');
  }
  if (target.autoResumeAt) return refuse('worker has a scheduled automatic retry');
  if (target.archived || !['done', 'review'].includes(target.status) || ops.busy(target.id)) {
    return refuse('worker must be settled (done or review), with no pending work, verify or merge');
  }
  const revision = (d.revision?.count ?? 0) + 1;
  if (revision > WORKER_REVISION_MAX) return refuse(`worker revision cap is ${WORKER_REVISION_MAX}`);
  if (!tree || tree.cwd !== target.worktreePath || tree.branch !== target.branch || tree.managerBranch !== root.branch
      || target.worktree === false || target.worktreeReclaimedAt || target.branchCleanup?.status === 'deleted') {
    return refuse('worker needs its original worktree and checked-out branch');
  }
  if (d.decision?.decision === 'accept' && (!root.branch || tree.merged)) {
    return refuse('accepted worker is already merged or cannot be proven unmerged');
  }
  if (target.runner === 'cursor') return refuse('Cursor cannot resume its session');
  if (!target.steps.some((step) => step.sessionId?.trim())) return refuse('worker has no session to resume');
  const runs = ctx.store.listRuns();
  const children = childrenOf(runs, callerId);
  if (children.some((r) => r.dispatch?.after?.includes(target.id) && (r.status !== 'queued' || r.startedAt || ctx.starting.has(r.id) || ctx.active.has(r.id)))) {
    return refuse('a dependent has already started from this worker');
  }
  if (target.limitHit || root.limitHit || evaluateLimits(target, runs)) return refuse('worker or tree limit reached');
  const remaining = remainingBudgetUsd(root, children.filter((r) => r.id !== target.id));
  if (d.overBudget || root.dispatch.overBudget || (d.budgetUsd !== undefined && (target.costUsd ?? 0) >= d.budgetUsd)
      || (remaining !== undefined && (d.budgetUsd === undefined || d.budgetUsd > remaining))) {
    return refuse('insufficient budget to reserve the worker ceiling again');
  }
  const safety = ctx.semaphore.safety();
  const cap = root.dispatch.intent?.inFlight ?? (safety.dispatchUnlimitedConcurrent ? Infinity : safety.dispatchMaxConcurrent ?? MAX_CHILDREN_IN_FLIGHT);
  if (inFlightChildren(runs, callerId).length >= cap || workerEntryFull(ctx, target)) {
    return refuse('worker or tree concurrency cap reached');
  }
  const parsed = workerReviseInputSchema.safeParse({
    target: input.target, instruction: ctx.store.redactRunText(target.id, input.instruction),
    scope: input.scope && ctx.store.redactRunText(target.id, input.scope),
    successCriteria: input.successCriteria && ctx.store.redactRunText(target.id, input.successCriteria),
  });
  if (!parsed.success) return refuse('invalid revision instruction, scope or success criteria');
  const { instruction, scope = d.order.scope, successCriteria = d.order.successCriteria } = parsed.data;
  const text = [
    `Manager revision ${revision}: ${instruction}`,
    scope && `Scope: ${scope}`, successCriteria && `Success criteria: ${successCriteria}`,
    'This revision supersedes the earlier scope and criteria. Report again when settled.',
  ].filter(Boolean).join('\n');
  const queued = ops.queue(target.id, text, {
    ...d, scope, order: { ...d.order, scope, successCriteria },
    revision: { count: revision, previousReport: d.report },
    report: undefined, verify: undefined, decision: undefined,
  });
  if (!queued.ok) return refuse(queued.error ?? 'could not queue revision');
  ctx.updateDispatch(callerId, (dispatch) => ({
    ...dispatch, pendingReports: dispatch.pendingReports?.filter((report) => report.fromRunId !== target.id),
  }));
  live.dispatchedThisTurn = true;
  appendLedger(ctx.dataDir, callerId, { type: 'revise', runId: target.id, parentRunId: callerId, revision });
  ctx.store.appendEvent(callerId, { type: 'note', message: `queued revision ${revision} for ${target.id}` });
  try {
    archiveRevisionReport(ctx.dataDir, callerId, target.id, revision);
    writeOrder(ctx.dataDir, callerId, target.id, {
      title: d.order.title, kind: d.investigate ? 'investigate' : d.order.kind, parentRunId: callerId,
      text: `${target.task}\n\n## Current revision\n\n${text}`,
    });
  } catch {
    // The record and queued prompt remain authoritative if the file channel is unavailable.
  }
  void ctx.pump();
  return { targetId: target.id, revision };
}
