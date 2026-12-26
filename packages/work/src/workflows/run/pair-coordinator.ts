import type { PairState } from '@onni/contract';
import { PairStore, PairStoreError } from '../../dispatch/pair-store.ts';
import { isTransientLockError, retryTransientLock } from '../../git-repository-lock.ts';
import { assertPairOrderVerified } from '../../dispatch/pair-verification.ts';
import { pairHasNoOrder, pairIdleGate } from '../../orchestration/gates.ts';
import type { RunStore } from '../../runs/store.ts';
import type { PastedContent } from './preparation.ts';
import type { PairWorkerTurnResult } from './internal-types.ts';
import { endsWithAsk, endsWithMonitoringMarker } from './turn-markers.ts';
import {
  checkpointPair,
  inspectPairDiff,
  isPairMember,
  pairChangedPathsSync,
  isPairRoot,
  mirrorPairState,
  validatePairWorkspace,
} from './pair-runtime.ts';

export interface PairDeliveryContext {
  store: RunStore;
  active: { has(runId: string): boolean };
  deliverMessage(runId: string, content: PastedContent[], userAuthored: boolean): boolean;
  deferMessage(runId: string, content: PastedContent[]): boolean;
  continueRun(runId: string, options: { text: string; resumeWaitingPair?: boolean }, deferForCapacity?: boolean): { ok: boolean; error?: string };
}

export interface PairCoordinatorContext extends PairDeliveryContext {
  dataDir: string;
  repoRoot: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A One & One worker owns one order per turn. `ONNI:DONE` is the handoff contract. Antigravity is
 * the exception: it ends with plain text and often no completion marker, so only its non-empty turn
 * that does not END on an ask or monitoring uses the fallback (a mid-turn mention does not block). Do not infer completion for other backends, whose
 * ordinary turn boundaries can be progress updates rather than a finished order.
 */
export function isPairWorkerHandoffTurn(
  run: { runner?: string; dispatch?: { pairMember?: unknown } } | null | undefined,
  turnText: string,
  endsWithDone: boolean,
): boolean {
  if (!isPairMember(run)) return false;
  if (endsWithDone) return true;
  return run?.runner === 'antigravity'
    && turnText.trim() !== ''
    && !endsWithMonitoringMarker(turnText)
    && !endsWithAsk(turnText);
}

function canReportOrder(pairs: PairStore, pairId: string, workerRunId: string, orderId: string): boolean {
  const state = pairs.readState(pairId);
  const order = state?.currentOrderId === orderId ? pairs.getOrder(pairId, orderId) : null;
  return Boolean(
    state
    && state.phase !== 'stopped'
    && state.phase !== 'complete'
    && state.workerRunId === workerRunId
    && order?.status === 'working',
  );
}

export function stopPair(context: Pick<PairCoordinatorContext, 'store' | 'dataDir'>, pairId: string, error: string): PairState | null {
  const pairs = new PairStore(context.dataDir);
  const state = pairs.readState(pairId);
  if (!state) return null;
  if (state.phase === 'complete' || state.phase === 'stopped') {
    mirrorPairState(context.store, state);
    clearPairStopRequest(context.store, state.managerRunId);
    return state;
  }
  let stopped: PairState;
  try {
    stopped = pairs.transition(pairId, 'stopped', 'manager');
  } catch (cause) {
    if (isTransientLockError(cause)) throw cause;
    stopped = pairs.updateState(pairId, { phase: 'stopped', activeRole: 'manager' });
  }
  mirrorPairState(context.store, stopped);
  clearPairStopRequest(context.store, stopped.managerRunId);
  context.store.appendEvent(state.managerRunId, {
    type: 'note',
    message: `One & One stopped — ${error}`,
    tone: 'danger',
  });
  return stopped;
}

function clearPairStopRequest(store: RunStore, managerRunId: string): void {
  const manager = store.getRun(managerRunId);
  if (!manager?.dispatch?.pairStopRequested) return;
  const dispatch = { ...manager.dispatch };
  delete dispatch.pairStopRequested;
  store.updateRun(managerRunId, { dispatch });
}

/**
 * A run whose pair is still open. Inactivity must never end such a run as `failed`: that would
 * stop the whole pair and cancel the peer, so the user could not keep chatting with the manager.
 */
export function isLivePairParticipant(context: Pick<PairCoordinatorContext, 'store' | 'dataDir'>, runId: string): boolean {
  const pairId = pairIdForRun(context, runId);
  if (!pairId) return false;
  const run = context.store.getRun(runId);
  const phase = isPairRoot(run) ? run?.dispatch?.pair?.phase : new PairStore(context.dataDir).readState(pairId)?.phase;
  return phase !== undefined && phase !== 'stopped' && phase !== 'complete';
}

function pairIdForRun(context: Pick<PairCoordinatorContext, 'store'>, runId: string): string | undefined {
  const dispatch = context.store.getRun(runId)?.dispatch;
  return dispatch?.pair?.pairId ?? dispatch?.pairMember?.pairId;
}

export function stopPairForCancellation(
  context: Pick<PairCoordinatorContext, 'store' | 'dataDir'>,
  runId: string,
): PairState | null {
  const pairId = pairIdForRun(context, runId);
  if (!pairId) return null;
  const state = new PairStore(context.dataDir).readState(pairId);
  if (!state || state.phase === 'complete') return null;
  if (state.phase === 'stopped') return state;
  try {
    return stopPair(context, pairId, `run ${runId} was cancelled`);
  } catch (error) {
    if (!isTransientLockError(error)) throw error;
    const manager = context.store.getRun(state.managerRunId);
    if (manager && !manager.dispatch?.pairStopRequested) {
      context.store.updateRun(manager.id, { dispatch: { ...(manager.dispatch ?? { rootRunId: manager.id }), pairStopRequested: true } });
      context.store.appendEvent(manager.id, {
        type: 'note',
        message: 'One & One stop-all is pending — the shared repository lease will be released before the pair is stopped',
        tone: 'danger',
      });
    }
    return state;
  }
}

export function stopTerminalPair(
  context: Pick<PairCoordinatorContext, 'store' | 'dataDir'>,
  runId: string,
  resuming: boolean,
): PairState | null {
  const run = context.store.getRun(runId);
  if (!run || (run.status !== 'failed' && run.status !== 'cancelled') || resuming) return null;
  // A failed manager is Continue-able like any manager: leave the pair open for it.
  // The same holds for a manager the user stopped: only the explicit end of the pair stops it.
  if (isPairRoot(run)) return null;
  // A worker that ended is reported to the manager (`relayPairWorkerFailure`), never a reason to
  // stop the pair: only the explicit stop-all ends it.
  return null;
}

const WORKER_ENDED_MARKER = 'WORKER ENDED EARLY';
export const PAIR_WORKER_HANDOFF_INCOMPLETE_ERROR =
  'One & One worker stopped before its current order was checkpointed and reported';

/**
 * A failed worker is a failed order, not a failed pair. Record it as the order's report and hand
 * it to the manager, which keeps its session so the user can keep chatting and the manager can
 * issue a revised order (that resumes this same worker). Returns false when the pair cannot take
 * the report (stopped, manager gone, no live order) so the caller falls back to stopping it.
 */
const RELAY_RETRY_DELAYS_MS = [1_000, 3_000, 10_000] as const;

/** The relay is idempotent, so a lock hiccup is retried in the background rather than left to the user. */
function scheduleRelayRetry(context: PairDeliveryContext & { dataDir: string }, runId: string, attempt: number): void {
  const delay = RELAY_RETRY_DELAYS_MS[attempt];
  if (delay === undefined) return;
  const timer = setTimeout(() => {
    try {
      relayPairWorkerFailure(context, runId, attempt + 1);
    } catch { /* the store may be gone; the saved note already told the manager */ }
  }, delay);
  timer.unref?.();
}

export function relayPairWorkerFailure(context: PairDeliveryContext & { dataDir: string }, runId: string, retryAttempt = 0): boolean {
  const run = context.store.getRun(runId);
  const pairId = run?.dispatch?.pairMember?.pairId;
  if (!run || (run.status !== 'failed' && run.status !== 'cancelled') || !pairId) return false;
  const pairs = new PairStore(context.dataDir);
  const state = pairs.readState(pairId);
  if (!state || state.phase === 'stopped' || state.phase === 'complete') return false;
  // A worker the manager already replaced is history; its end must not touch the pair.
  if (state.workerRunId !== runId) return true;
  // A manager the user stopped still owns the pair: the report is saved for its next turn.
  const manager = context.store.getRun(state.managerRunId);
  if (!manager || manager.dispatch?.pairStopRequested) return false;
  const order = state.currentOrderId ? pairs.getOrder(pairId, state.currentOrderId) : null;
  if (!order) {
    context.store.appendEvent(state.managerRunId, { type: 'note', message: `One & One worker ${runId.slice(0, 8)} ended (${run.status}) with no order in flight — the pair stays open`, tone: 'danger' });
    return true;
  }
  // Idempotent: the cancel path and the teardown both ask, and the second must not stop the pair.
  if (order?.status === 'reported' && order.report?.startsWith(WORKER_ENDED_MARKER)) return true;
  if (order.status !== 'queued' && order.status !== 'working') {
    context.store.appendEvent(state.managerRunId, { type: 'note', message: `One & One worker ${runId.slice(0, 8)} ended (${run.status}) after its order was already reported — the pair stays open`, tone: 'danger' });
    return true;
  }
  const stopped = run.status === 'cancelled';
  const reason = context.store.redactRunText(runId, run.error ?? (stopped ? 'the worker was stopped by the user' : 'the worker run failed')).slice(0, 2_000);
  try {
    if (order.status === 'queued') pairs.markOrderWorking(pairId, order.id);
    pairs.reportOrder(pairId, order.id, `${WORKER_ENDED_MARKER} (${stopped ? 'stopped' : 'failed'}) before finishing this order: ${reason}`, { reportOutcome: 'failed' });
    const next = mirrorPairState(context.store, pairs.readState(pairId)!);
    context.store.appendEvent(runId, { type: 'note', message: 'One & One worker failed — reported to the manager; the pair stays open', tone: 'danger' });
    context.store.appendEvent(next.managerRunId, { type: 'note', message: `One & One worker failed on order ${order.id.slice(0, 8)} — the manager decides how to continue`, tone: 'danger' });
    // The report is saved in the pair state either way; a delivery hiccup must not stop the pair.
    try {
      deliverPendingPairReport(context, pairId);
    } catch { /* the saved report is still readable with `onni task pair show` */ }
    return true;
  } catch (error) {
    // The pair state could not be updated (e.g. the repository lease is still held); the manager
    // must still be told the worker ended, so record a note that survives the failed mutation.
    context.store.appendEvent(state.managerRunId, {
      type: 'note',
      message: `One & One worker ${runId.slice(0, 8)} ended (${run.status}) but the pair could not record it — ${errorText(error)}`,
      tone: 'danger',
    });
    if (isTransientLockError(error)) scheduleRelayRetry(context, runId, retryAttempt);
    return false;
  }
}

export function pairPeerRunId(state: PairState, runId: string): string | undefined {
  return runId === state.managerRunId ? state.workerRunId : state.managerRunId;
}

export function deliverPairPeerText(context: PairDeliveryContext, peerRunId: string, text: string, failureMessage: string): boolean {
  const blocks: PastedContent[] = [{ type: 'text', text }];
  if (context.deliverMessage(peerRunId, blocks, false)) return true;
  if (context.deferMessage(peerRunId, blocks)) return true;
  const peer = context.store.getRun(peerRunId);
  if (peer && peer.status !== 'cancelled' && peer.status !== 'failed' && !context.active.has(peerRunId)) {
    const resumed = context.continueRun(peerRunId, { text, resumeWaitingPair: true }, true);
    if (resumed.ok) return true;
  }
  context.store.appendEvent(peerRunId, {
    type: 'note',
    message: failureMessage,
    tone: 'danger',
  });
  return false;
}

/** Spec 2026-11-26: persist before sending; acceptance or revision acknowledges this order. */
export function deliverPendingPairReport(context: PairDeliveryContext & { dataDir: string }, pairId: string, now = Date.now(), summary?: { nameStatus: string; stat: string }): void {
  const pairs = new PairStore(context.dataDir);
  const state = pairs.readState(pairId);
  const order = state?.currentOrderId ? pairs.getOrder(pairId, state.currentOrderId) : null;
  if (!state || state.phase !== 'manager_review' || order?.status !== 'reported' || !order.report) return;
  const manager = context.store.getRun(state.managerRunId);
  if (!manager || manager.status === 'failed' || manager.status === 'cancelled' || manager.dispatch?.pairStopRequested) return;
  const delivery = order.delivery ?? { attempts: 0 };
  if (delivery.attempts >= 6 || (delivery.nextAttemptAt && Date.parse(delivery.nextAttemptAt) > now)) return;
  if (delivery.deliveredAt && context.active.has(state.managerRunId)) return;
  const attempts = delivery.attempts + 1;
  const delay = [1_000, 3_000, 10_000, 30_000, 60_000, 60_000][attempts - 1] ?? 60_000;
  const pending = { ...delivery, attempts, nextAttemptAt: new Date(now + delay).toISOString() };
  pairs.updateReportDelivery(pairId, order.id, pending);
  const failed = order.reportOutcome === 'failed' || order.report.startsWith(WORKER_ENDED_MARKER);
  const text = [
    `One & One ${failed ? 'WORKER FAILED' : 'worker report'} — order ${order.id} (revision ${order.revision})`,
    `Checkpoint: ${order.checkpointSha ?? state.lastCheckpointSha ?? 'HEAD'}`,
    `Baseline: ${state.workspace.baselineSha}`,
    '', order.report, '',
    ...(summary ? ['Changed files:', summary.nameStatus.slice(0, 4_000) || '(no changed files)', 'Diff stat:', summary.stat.slice(0, 4_000) || '(empty)', ''] : []),
    `Inspect the actual diff read-only with: git diff ${state.workspace.baselineSha}..HEAD`,
    ...(failed ? [
      'The worker did not finish. Partial edits or earlier checkpoints may remain: inspect git status and git diff read-only.',
      'Do not accept this order. Issue a new order with onni task create (Onni starts a fresh worker session), or tell the user and wait.',
    ] : [
      'Run onni task verify for this worker, review the actual diff, then revise or accept with ONNI:PAIR:ACCEPT.',
      'If no checks exist, use onni task pair accept --order <id> --note "<manual review evidence>". Do not mutate Git HEAD or the index.',
    ]),
  ].join('\n').slice(0, 30_000);
  const sent = deliverPairPeerText(context, state.managerRunId, text, 'One & One worker report is saved, but the manager could not be resumed automatically');
  if (sent) pairs.updateReportDelivery(pairId, order.id, { ...pending, deliveredAt: new Date(now).toISOString(), nextAttemptAt: new Date(now + 60_000).toISOString() });
  if (!sent && attempts === 6) context.store.appendEvent(state.managerRunId, {
    type: 'note', message: 'One & One report delivery retry limit reached — the saved report needs a user continuation', tone: 'danger',
  });
}

export async function handlePairWorkerTurn(
  context: PairCoordinatorContext,
  runId: string,
  turnText: string,
  excludedPaths: readonly string[],
): Promise<PairWorkerTurnResult> {
  const worker = context.store.getRun(runId);
  const membership = worker?.dispatch?.pairMember;
  if (!membership) return { handled: false, ok: true };
  const pairs = new PairStore(context.dataDir);
  const state = pairs.readState(membership.pairId);
  const order = state?.currentOrderId ? pairs.getOrder(membership.pairId, state.currentOrderId) : null;
  if (!state || !order || state.workerRunId !== runId || order.status !== 'working') {
    // The worker run fails and `relayPairWorkerFailure` tells the manager; the pair stays open.
    return { handled: true, ok: false, error: 'One & One worker has no current working order to report' };
  }

  const checkpoint = await checkpointPair(state.workspace.repoRoot, pairs, membership.pairId, `worker order ${order.revision}`, excludedPaths);
  // A failed handoff fails the worker run, not the pair: `relayPairWorkerFailure` hands the
  // failure to the manager, who may start a new worker.
  if (!checkpoint.ok) return { handled: true, ok: false, error: checkpoint.error ?? 'worker checkpoint failed' };
  if (!canReportOrder(pairs, membership.pairId, runId, order.id)) {
    return { handled: true, ok: false, error: 'One & One pair stopped before the worker report could be recorded' };
  }
  const diff = await inspectPairDiff(state.workspace.repoRoot, pairs, membership.pairId, { includePatch: false });
  if (!diff.ok) return { handled: true, ok: false, error: diff.error ?? 'worker diff inspection failed' };
  if (!canReportOrder(pairs, membership.pairId, runId, order.id)) {
    return { handled: true, ok: false, error: 'One & One pair stopped before the worker report could be recorded' };
  }

  const report = context.store.redactRunText(runId, turnText).trim().slice(0, 20_000)
    || 'Worker completed the order without a written report.';
  try {
    // Self-heal a lock hiccup instead of failing the worker: re-check first, since a lease lost
    // after the write leaves the report already recorded.
    await retryTransientLock(() => {
      // PairStore also repairs its phase when this exact report already reached orders.json.
      pairs.reportOrder(membership.pairId, order.id, report, { reportOutcome: 'completed', ...(checkpoint.sha ? { checkpointSha: checkpoint.sha } : {}) });
    });
    const next = mirrorPairState(context.store, pairs.readState(membership.pairId)!);
    context.store.appendEvent(runId, {
      type: 'note',
      message: `One & One order ${order.id.slice(0, 8)} checkpointed at ${checkpoint.sha?.slice(0, 8) ?? 'HEAD'} and handed to the manager`,
    });
    context.store.appendEvent(next.managerRunId, {
      type: 'note',
      message: `One & One worker reported order ${order.id.slice(0, 8)} (revision ${order.revision})`,
    });
    if (process.env.ONNI_DRY_RUN === '1' && checkpoint.sha) pairs.recordVerification(membership.pairId, order.id, {
      state: 'unavailable', reasonCode: 'dry-run', checkpointSha: checkpoint.sha, at: new Date().toISOString(),
    });
    deliverPendingPairReport(context, membership.pairId, Date.now(), diff);
    return { handled: true, ok: true };
  } catch (error) {
    return { handled: true, ok: false, error: errorText(error) };
  }
}

export async function preparePairContinuation(
  context: Pick<PairCoordinatorContext, 'store' | 'dataDir' | 'repoRoot'>,
  runId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const run = context.store.getRun(runId);
  const pairMember = isPairMember(run);
  const pairRoot = isPairRoot(run);
  if (!pairMember && !pairRoot) return { ok: true };
  if (run?.dispatch?.pairStopRequested) return { ok: false, error: 'One & One stop-all is pending' };
  const pairId = pairMember ? run?.dispatch?.pairMember?.pairId : run?.dispatch?.pair?.pairId;
  if (!pairId) return { ok: false, error: 'One & One membership is missing' };
  const pairs = new PairStore(context.dataDir);
  const state = pairs.readState(pairId);
  if (!state) return { ok: false, error: 'One & One pair state is missing' };
  if (context.store.getRun(state.managerRunId)?.dispatch?.pairStopRequested) return { ok: false, error: 'One & One stop-all is pending' };
  if (state.phase === 'stopped') return { ok: false, error: 'One & One pair is stopped' };
  // A finished pair's manager is reopened by the user's next message (below); its worker is not.
  if (state.phase === 'complete' && pairMember) return { ok: false, error: 'One & One pair is already complete' };
  const valid = await validatePairWorkspace(context.repoRoot, pairs, pairId);
  if (!valid.ok) return valid;
  const current = pairs.readState(pairId);
  if (!current) return { ok: false, error: 'One & One pair state is missing' };
  if (current.phase === 'stopped' || (current.phase === 'complete' && pairMember)) {
    return { ok: false, error: `One & One pair is ${current.phase}` };
  }
  if (pairMember) {
    if (current.workerRunId !== runId || !['worker_queued', 'worker_working'].includes(current.phase)) {
      return { ok: false, error: 'One & One worker may resume only its current queued or working order' };
    }
    const order = current.currentOrderId ? pairs.getOrder(pairId, current.currentOrderId) : null;
    if (!order || !['queued', 'working'].includes(order.status)) {
      return { ok: false, error: 'One & One worker has no resumable order' };
    }
    try {
      if (order.status === 'queued') pairs.markOrderWorking(pairId, order.id);
      mirrorPairState(context.store, pairs.readState(pairId)!);
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  } else if (current.phase === 'user_wait' || current.phase === 'complete') {
    // A parked pair manager resumes for the user's next instruction: open a fresh task scope
    // (its own diff baseline and order revision counter) while keeping both runs' context.
    try {
      const opened = pairs.openNextTask(pairId);
      mirrorPairState(context.store, opened);
      const dispatch = context.store.getRun(runId)?.dispatch;
      if (dispatch?.research) context.store.updateRun(runId, { dispatch: { ...dispatch, research: undefined } });
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  } else if (['worker_queued', 'worker_working'].includes(current.phase)) {
    return { ok: false, error: 'The One & One manager must wait for the worker report before continuing' };
  }
  return { ok: true };
}

export async function finalizePairManager(
  context: Pick<PairCoordinatorContext, 'store' | 'dataDir' | 'repoRoot'>,
  runId: string,
  excludedPaths: readonly string[],
): Promise<{ ok: true; state: PairState } | { ok: false; error: string }> {
  const run = context.store.getRun(runId);
  const pairId = run?.dispatch?.pair?.pairId;
  if (!pairId || !isPairRoot(run)) return { ok: false, error: 'One & One manager state is missing' };
  if (run.dispatch?.pairStopRequested) return { ok: false, error: 'One & One stop-all is pending' };
  const pairs = new PairStore(context.dataDir);
  const state = pairs.readState(pairId);
  if (!state) return { ok: false, error: 'One & One pair state is missing' };
  if (state.phase === 'complete') return { ok: true, state };
  const order = state.currentOrderId ? pairs.getOrder(pairId, state.currentOrderId) : null;
  if (!order || order.status !== 'accepted' || !['final_check', 'transitioning'].includes(state.phase)) {
    return { ok: false, error: 'One & One cannot complete until the manager accepts the reported order and finishes final checks' };
  }
  try {
    assertPairOrderVerified(state, order);
    if (state.phase === 'final_check') pairs.transition(pairId, 'transitioning', 'manager');
    const checkpoint = await checkpointPair(context.repoRoot, pairs, pairId, 'manager final check', excludedPaths);
    if (!checkpoint.ok) return { ok: false, error: checkpoint.error ?? 'One & One final checkpoint failed' };
    const current = pairs.readState(pairId);
    const currentOrder = current?.currentOrderId ? pairs.getOrder(pairId, current.currentOrderId) : null;
    if (!current || current.phase === 'stopped' || current.phase === 'complete') {
      return { ok: false, error: `One & One pair is ${current?.phase ?? 'missing'}` };
    }
    if (currentOrder?.status !== 'accepted' || !['final_check', 'transitioning'].includes(current.phase)) {
      return { ok: false, error: 'One & One final checks were superseded before completion' };
    }
    assertPairOrderVerified(current, currentOrder);
    const completed = pairs.transition(pairId, 'complete', 'manager', { completedAt: new Date().toISOString() });
    return { ok: true, state: mirrorPairState(context.store, completed) };
  } catch (error) {
    return { ok: false, error: error instanceof PairStoreError ? error.message : errorText(error) };
  }
}

/**
 * End one task of a long-lived pair: the same final checkpoint as `finalizePairManager`, but the
 * pair parks at `user_wait` instead of `complete` so the manager keeps its context and the user
 * can hand it the next instruction. Only the explicit finish marker closes the pair.
 */
export async function parkPairManager(
  context: Pick<PairCoordinatorContext, 'store' | 'dataDir' | 'repoRoot'>,
  runId: string,
  excludedPaths: readonly string[],
  checkResearch = true,
): Promise<{ ok: true; state: PairState } | { ok: false; error: string }> {
  const run = context.store.getRun(runId);
  const pairId = run?.dispatch?.pair?.pairId;
  if (!pairId || !isPairRoot(run)) return { ok: false, error: 'One & One manager state is missing' };
  if (run.dispatch?.pairStopRequested) return { ok: false, error: 'One & One stop-all is pending' };
  const pairs = new PairStore(context.dataDir);
  const state = pairs.readState(pairId);
  if (!state) return { ok: false, error: 'One & One pair state is missing' };
  if (state.phase === 'user_wait') return { ok: true, state };
  // A task that never had an order and changed nothing has nothing to accept (E1).
  if (pairHasNoOrder(state)) return parkIdlePair(context, pairs, pairId, excludedPaths, checkResearch);
  const order = state.currentOrderId ? pairs.getOrder(pairId, state.currentOrderId) : null;
  if (!order || order.status !== 'accepted' || !['final_check', 'transitioning'].includes(state.phase)) {
    return { ok: false, error: 'One & One cannot park until the manager accepts the reported order and finishes final checks' };
  }
  try {
    assertPairOrderVerified(state, order);
    if (state.phase === 'final_check') pairs.transition(pairId, 'transitioning', 'manager');
    const checkpoint = await checkpointPair(context.repoRoot, pairs, pairId, 'manager final check', excludedPaths);
    if (!checkpoint.ok) return { ok: false, error: checkpoint.error ?? 'One & One final checkpoint failed' };
    const current = pairs.readState(pairId);
    const currentOrder = current?.currentOrderId ? pairs.getOrder(pairId, current.currentOrderId) : null;
    if (!current || current.phase === 'stopped' || current.phase === 'complete') {
      return { ok: false, error: `One & One pair is ${current?.phase ?? 'missing'}` };
    }
    if (currentOrder?.status !== 'accepted' || !['final_check', 'transitioning'].includes(current.phase)) {
      return { ok: false, error: 'One & One final checks were superseded before parking' };
    }
    assertPairOrderVerified(current, currentOrder);
    const parked = pairs.transition(pairId, 'user_wait', 'manager');
    return { ok: true, state: mirrorPairState(context.store, parked) };
  } catch (error) {
    return { ok: false, error: error instanceof PairStoreError ? error.message : errorText(error) };
  }
}

/** Park an order-less task: the checkout is validated and must be clean, so no checkpoint is taken. */
async function parkIdlePair(
  context: Pick<PairCoordinatorContext, 'store' | 'repoRoot'>,
  pairs: PairStore,
  pairId: string,
  excludedPaths: readonly string[],
  checkResearch: boolean,
): Promise<{ ok: true; state: PairState } | { ok: false; error: string }> {
  const valid = await validatePairWorkspace(context.repoRoot, pairs, pairId);
  if (!valid.ok) return valid;
  const current = pairs.readState(pairId);
  if (!current || !pairHasNoOrder(current)) return { ok: false, error: 'One & One state changed before parking' };
  const verdict = pairIdleGate(pairChangedPathsSync(current.workspace.repoRoot, excludedPaths),
    checkResearch ? context.store.getRun(current.managerRunId) : undefined);
  if (!verdict.allow) return { ok: false, error: verdict.message };
  try {
    return { ok: true, state: mirrorPairState(context.store, pairs.transition(pairId, 'user_wait', 'manager')) };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

/**
 * Close a long-lived pair for good. From an accepted order in final checks this is the same
 * final checkpoint as `finalizePairManager`; from an idle park (`planning`/`user_wait`) there is
 * no order to accept, so it only checkpoints any coordination edits and completes. A pair with an
 * order still in flight refuses to finish.
 */
export async function finishPairManager(
  context: Pick<PairCoordinatorContext, 'store' | 'dataDir' | 'repoRoot'>,
  runId: string,
  excludedPaths: readonly string[],
): Promise<{ ok: true; state: PairState } | { ok: false; error: string }> {
  const run = context.store.getRun(runId);
  const pairId = run?.dispatch?.pair?.pairId;
  if (!pairId || !isPairRoot(run)) return { ok: false, error: 'One & One manager state is missing' };
  if (run.dispatch?.pairStopRequested) return { ok: false, error: 'One & One stop-all is pending' };
  const pairs = new PairStore(context.dataDir);
  const state = pairs.readState(pairId);
  if (!state) return { ok: false, error: 'One & One pair state is missing' };
  if (state.phase === 'complete') return { ok: true, state };
  const order = state.currentOrderId ? pairs.getOrder(pairId, state.currentOrderId) : null;
  if (order?.status === 'accepted' && ['final_check', 'transitioning'].includes(state.phase)) {
    return finalizePairManager(context, runId, excludedPaths);
  }
  if (state.phase !== 'planning' && state.phase !== 'user_wait') {
    return { ok: false, error: 'One & One cannot finish while an order is still in flight' };
  }
  try {
    pairs.transition(pairId, 'transitioning', 'manager');
    const checkpoint = await checkpointPair(context.repoRoot, pairs, pairId, 'manager finish', excludedPaths);
    if (!checkpoint.ok) return { ok: false, error: checkpoint.error ?? 'One & One final checkpoint failed' };
    const current = pairs.readState(pairId);
    if (!current || current.phase === 'stopped' || current.phase === 'complete') {
      return { ok: false, error: `One & One pair is ${current?.phase ?? 'missing'}` };
    }
    const completed = pairs.transition(pairId, 'complete', 'manager', { completedAt: new Date().toISOString() });
    return { ok: true, state: mirrorPairState(context.store, completed) };
  } catch (error) {
    return { ok: false, error: error instanceof PairStoreError ? error.message : errorText(error) };
  }
}
