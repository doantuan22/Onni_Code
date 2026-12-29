import {
  isOneAndOneRoster,
  type WorkerDecisionInput,
  type WorkerDecisionRecord,
  type WorkerDecisionResult,
} from '@onni/contract';
import { requireRootManager, requireSameTree, resolveRunRef } from '../../dispatch/access.ts';
import { isTerminalStatus } from '../../dispatch/engine.ts';
import { appendLedger, appendReportSection } from '../../dispatch/tree-fs.ts';
import { worktreeHeadShort } from '../../git-worktree.ts';
import { criterionLine, judgeCriteria, openCriteria, splitCriteria, uncheckedCriteria } from '../../orchestration/criteria.ts';
import { acceptBasis, autoReviewOrder, reviewAdvice, workerReportStatus } from '../../orchestration/gates.ts';
import type { RunRecord } from '../../runs/store.ts';
import type { VerifyContext } from './internal-types.ts';

type Denied = { denied: string; status: 403 | 404 | 409 };

// Concurrent accepts may arrive before dispatch returns a run id to mark.
const pendingReviews = new Map<string, number>();
const AUTO_REVIEW_LIMIT = 2;

export { acceptBasis, integrationGaps, workerReportStatus } from '../../orchestration/gates.ts';

/** `POST /runs/:id/worker-decision` — the root manager records accept / leave-out for one settled worker. */
export async function decideWorkerFor(
  context: VerifyContext,
  callerId: string,
  input: WorkerDecisionInput,
): Promise<WorkerDecisionResult | Denied> {
  const caller = context.store.getRun(callerId);
  const access = requireRootManager(caller, 'decide on a worker');
  if (!access.ok) return { denied: access.denied, status: access.status };
  if (!caller) return { denied: `no such run: ${callerId}`, status: 404 };
  if (caller.roster && isOneAndOneRoster(caller.roster)) {
    return { denied: 'One & One accepts with onni task pair accept, not decide', status: 409 };
  }
  const target = resolveRunRef(context.store.listRuns(), input.target);
  if (target === 'none') return { denied: `no such run: ${input.target}`, status: 404 };
  if (target === 'ambiguous') return { denied: `ambiguous id "${input.target}" — give more characters`, status: 409 };
  const sameTree = requireSameTree(caller, target);
  if (!sameTree.ok) return { denied: sameTree.denied, status: 409 };
  const id8 = target.id.slice(0, 8);
  if (target.id === caller.id || target.dispatch?.rootRunId !== caller.id) {
    return { denied: 'decide judges a worker of this task, not the manager itself', status: 409 };
  }
  if (!isTerminalStatus(target.status) || context.isActive(target.id)) {
    return { denied: `worker ${id8} is still ${target.status} — decide on it once it has settled`, status: 409 };
  }

  const at = new Date(context.verifyDeps.now()).toISOString();
  let record: WorkerDecisionRecord;
  if (input.decision === 'accept') {
    const status = workerReportStatus(target);
    if (status === 'failed' || status === 'blocked') {
      return {
        denied: `cannot accept ${id8}: its report is ${status}. Redirect it with a sharper order, give it to another worker, or leave it out.`,
        status: 409,
      };
    }
    const revision = target.dispatch.revision?.count;
    const head = target.worktreePath ? await worktreeHeadShort(target.worktreePath) : undefined;
    if (revision !== context.store.getRun(target.id)?.dispatch?.revision?.count) {
      return { denied: 'the worker was revised during this decision; review its new report', status: 409 };
    }
    const isReview = target.dispatch?.order?.kind === 'review';
    const basis = isReview ? { verified: 'manual' as const } : acceptBasis(target, head, input.manual === true);
    if ('refused' in basis) return { denied: basis.refused, status: 409 };
    const criteria = orderCriteria(target);
    let judged: WorkerDecisionRecord['criteria'];
    if (criteria.length) {
      const outcome = judgeCriteria(criteria, input.criteria ?? []);
      if ('refused' in outcome) return { denied: outcome.refused, status: 409 };
      judged = outcome.record.map((entry) => (entry.how ? { ...entry, how: context.store.redactRunText(target.id, entry.how).slice(0, 300) } : entry));
    }
    record = {
      decision: 'accept',
      note: context.store.redactRunText(target.id, input.note),
      at,
      verified: basis.verified,
      ...(head ? { headCommit: head.slice(0, 40) } : {}),
      ...(judged ? { criteria: judged } : {}),
    };
  } else {
    record = { decision: 'leave-out', note: context.store.redactRunText(target.id, input.note), at };
  }

  context.updateDispatch(target.id, (dispatch) => ({ ...dispatch, decision: record }));
  recordDecision(context, caller, target, record);
  // `@nhanh` drops the independent-review suggestion (docs/design/work-intensity-modes.md §5.4); verify stays first.
  const runs = record.verified === 'manual' && caller.intensity !== 'fast' ? context.store.listRuns() : undefined;
  let advice = runs && reviewAdvice(runs, target);
  // `@chuyensau`: a large diff accepted on the manager's own reading gets an independent review, once
  // (`reviewAdvice` is silent as soon as a review of the branch exists). A refusal leaves the advice.
  const order = advice && caller.intensity === 'deep' && caller.roster && context.dispatchReview ? autoReviewOrder(target, caller.roster) : undefined;
  const pending = pendingReviews.get(caller.id) ?? 0;
  const used = order && runs ? runs.filter(({ dispatch }) => dispatch?.rootRunId === caller.id && dispatch.autoReview).length : 0;
  if (order && context.dispatchReview && pending + used < AUTO_REVIEW_LIMIT) {
    pendingReviews.set(caller.id, pending + 1);
    try {
      const started = await context.dispatchReview(caller.id, order);
      if ('id' in started) {
        context.updateDispatch(started.id, (dispatch) => ({ ...dispatch, autoReview: true }));
        advice = `An independent review was started automatically (${started.id.slice(0, 8)}) because this large diff was accepted on your own reading. Read its report before you merge.`;
      }
    } finally {
      const remaining = pendingReviews.get(caller.id)! - 1;
      if (remaining) pendingReviews.set(caller.id, remaining);
      else pendingReviews.delete(caller.id);
    }
  }
  if (advice) context.store.appendEvent(caller.id, { type: 'note', stepId: context.currentStepId(caller.id), message: advice });
  return { targetId: target.id, decision: record.decision, at, ...(record.verified ? { verified: record.verified } : {}), ...(advice ? { advice } : {}) };
}

/** The criteria an accept must judge: those of an implement order; a review or investigation has its own answer. */
function orderCriteria(target: RunRecord): string[] {
  const order = target.dispatch?.order;
  if (!order || order.kind !== 'implement' || target.dispatch?.investigate) return [];
  return splitCriteria(order.successCriteria);
}

/** Records an accept the merge tool implies (it already checked a passing verify at the same head). */
export function recordImpliedAccept(
  context: Pick<VerifyContext, 'store' | 'dataDir' | 'currentStepId' | 'updateDispatch'>,
  caller: RunRecord,
  target: RunRecord,
  head: string | undefined,
): void {
  if (target.dispatch?.decision) return;
  const criteria = uncheckedCriteria(orderCriteria(target));
  const record: WorkerDecisionRecord = {
    ...(criteria.length ? { criteria } : {}),
    decision: 'accept',
    note: 'merged with onni task merge after a passing onni task verify',
    at: new Date().toISOString(),
    verified: 'passed',
    ...(head ? { headCommit: head.slice(0, 40) } : {}),
  };
  context.updateDispatch(target.id, (dispatch) => ({ ...dispatch, decision: record }));
  recordDecision(context, caller, target, record);
}

function recordDecision(
  context: Pick<VerifyContext, 'store' | 'dataDir' | 'currentStepId'>,
  caller: RunRecord,
  target: RunRecord,
  record: WorkerDecisionRecord,
): void {
  const id8 = target.id.slice(0, 8);
  const basis = record.verified ? ` (${record.verified === 'passed' ? 'verify passed' : 'manual review'})` : '';
  appendLedger(context.dataDir, caller.id, {
    type: 'decision',
    runId: caller.id,
    targetRunId: target.id,
    decision: record.decision,
    ...(record.verified ? { verified: record.verified } : {}),
  });
  context.store.appendEvent(caller.id, {
    type: 'note',
    stepId: context.currentStepId(caller.id),
    message: `${record.decision} ${id8} "${target.title}"${basis}: ${record.note}`,
  });
  context.store.appendEvent(target.id, { type: 'note', message: `manager decision: ${record.decision}${basis}` });
  const open = openCriteria(record.criteria);
  if (open) context.store.appendEvent(caller.id, { type: 'note', stepId: context.currentStepId(caller.id), message: `accepted ${id8} with criteria left open — ${open}`, tone: 'danger' });
  const criteria = (record.criteria ?? []).map((entry) => `\n- ${criterionLine(entry)}`).join('');
  appendReportSection(context.dataDir, caller.id, target.id, 'Manager decision', `- ${record.decision}${basis}, ${record.at}\n- ${record.note}${criteria}`);
}
