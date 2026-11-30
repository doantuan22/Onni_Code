import {
  isOneAndOneRoster,
  type WorkerDecisionInput,
  type WorkerDecisionRecord,
  type WorkerDecisionResult,
} from '@onni/contract';
import { requireRootManager, requireSameTree, resolveRunRef } from '../../dispatch/access.ts';
import { isTerminalStatus, sameHead, statusToReportStatus } from '../../dispatch/engine.ts';
import { appendLedger, appendReportSection } from '../../dispatch/tree-fs.ts';
import { worktreeHeadShort } from '../../git-worktree.ts';
import type { RunRecord } from '../../runs/store.ts';
import type { VerifyContext } from './internal-types.ts';

type Denied = { denied: string; status: 403 | 404 | 409 };

/** The report status a manager judges: the worker's own claim, else what its run status means. */
export function workerReportStatus(run: Pick<RunRecord, 'status' | 'dispatch'>): string {
  return run.dispatch?.report?.status ?? statusToReportStatus(run.status);
}

/**
 * What an accept rests on: a passing verify at the worker's CURRENT head, else the manager's own
 * `--manual` review. A failed or stale verify, or none at all, is refused without `--manual`.
 */
export function acceptBasis(
  worker: Pick<RunRecord, 'dispatch'>,
  head: string | undefined,
  manual: boolean,
): { verified: 'passed' | 'manual' } | { refused: string } {
  const last = worker.dispatch?.verify?.last;
  if (last?.state === 'passed' && sameHead(last.headCommit, head)) return { verified: 'passed' };
  if (manual) return { verified: 'manual' };
  const why = !last
    ? 'it has not been verified'
    : last.state === 'failed' && sameHead(last.headCommit, head)
      ? 'its last onni task verify FAILED'
      : 'its last onni task verify is stale (the branch moved since)';
  return {
    refused: `cannot accept: ${why}. Run onni task verify <id> (add --baseline when the base already fails). If verify is unavailable or every failure pre-exists on the base, accept with --manual and say in --note what you checked against the order's success criteria.`,
  };
}

/** Workers of a root that still need the manager: running ones, and settled ones nobody decided on. */
export function integrationGaps(
  runs: readonly Pick<RunRecord, 'id' | 'title' | 'status' | 'dispatch' | 'diffStat'>[],
  rootId: string,
  isLive: (runId: string) => boolean,
): { live: string[]; undecided: string[] } {
  const live: string[] = [];
  const undecided: string[] = [];
  for (const run of runs) {
    if (run.id === rootId || run.dispatch?.rootRunId !== rootId) continue;
    const label = `${run.id.slice(0, 8)} "${run.title}"`;
    if (!isTerminalStatus(run.status) || isLive(run.id)) {
      live.push(label);
      continue;
    }
    // Review workers produce a verdict, not code; a redirected run was superseded by its successor.
    if (run.dispatch.order?.kind === 'review' || run.dispatch.redirectedTo || run.dispatch.decision) continue;
    // A recorded empty diff (a read-only investigation) has nothing to integrate.
    if (run.diffStat && run.diffStat.files === 0) continue;
    const status = workerReportStatus(run);
    if (status === 'done' || status === 'partial') undecided.push(`${label} (${status})`);
  }
  return { live, undecided };
}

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
        denied: `cannot accept ${id8}: its report is ${status}. Redirect it with a sharper order, do the part yourself, or leave it out.`,
        status: 409,
      };
    }
    const head = target.worktreePath ? await worktreeHeadShort(target.worktreePath) : undefined;
    const isReview = target.dispatch?.order?.kind === 'review';
    const basis = isReview ? { verified: 'manual' as const } : acceptBasis(target, head, input.manual === true);
    if ('refused' in basis) return { denied: basis.refused, status: 409 };
    record = {
      decision: 'accept',
      note: context.store.redactRunText(target.id, input.note),
      at,
      verified: basis.verified,
      ...(head ? { headCommit: head.slice(0, 40) } : {}),
    };
  } else {
    record = { decision: 'leave-out', note: context.store.redactRunText(target.id, input.note), at };
  }

  context.updateDispatch(target.id, (dispatch) => ({ ...dispatch, decision: record }));
  recordDecision(context, caller, target, record);
  return { targetId: target.id, decision: record.decision, at, ...(record.verified ? { verified: record.verified } : {}) };
}

/** Records an accept the merge tool implies (it already checked a passing verify at the same head). */
export function recordImpliedAccept(
  context: Pick<VerifyContext, 'store' | 'dataDir' | 'currentStepId' | 'updateDispatch'>,
  caller: RunRecord,
  target: RunRecord,
  head: string | undefined,
): void {
  if (target.dispatch?.decision) return;
  const record: WorkerDecisionRecord = {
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
  appendReportSection(context.dataDir, caller.id, target.id, 'Manager decision', `- ${record.decision}${basis}, ${record.at}\n- ${record.note}`);
}
