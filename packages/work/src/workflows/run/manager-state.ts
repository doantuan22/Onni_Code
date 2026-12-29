import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  MANAGER_ASK_RECORD_QUESTION_MAX_CHARS,
  PENDING_ASK_MAX_QUESTIONS,
  isOneAndOneRoster,
  rosterWorkerKey,
  type ManagerAskInput,
  type ManagerAskResponse,
  type ManagerMemoryAdd,
  type ManagerMemoryPut,
  type ManagerMemoryRead,
  type TreePlan,
  type TreePlanPart,
  type TreePlanPatch,
  type TreePlanPut,
  type AttentionRequest,
} from '@onni/contract';
import type { AskRequest } from '../../core/ask.ts';
import { parseAskMarker } from '../../core/ask.ts';
import { AcpSession } from '../../core/acp-session.ts';
import { remindLiveChat } from './messages.ts';
import { endsWithAsk } from './turn-markers.ts';
import type { MergeInput } from '@onni/contract';
import { autosaveCommit, worktreeHeadShort } from '../../git-worktree.ts';
import type { UiEventSink } from '../../runs/ui-event-sink.ts';
import type { RunRecord } from '../../runs/store.ts';
import { appendLedger, findPlanCycle, inboxDigest, inboxName, listInbox, patchPlanPart, readPlan, taskPaths, writeInboxMessage, writePlan } from '../../dispatch/tree-fs.ts';
import { requireRootManager, treeRootOf } from '../../dispatch/access.ts';
import { listAssist } from '../../dispatch/assist.ts';
import { isTerminalStatus, pendingReportsBlock, workerStatusBoard } from '../../dispatch/engine.ts';
import { unansweredIds } from '../../orchestration/exchange.ts';
import { appendManagerMemory, readManagerMemory as readMemory, sanitizeMemoryEntry, writeManagerMemory as writeMemory, type MemoryWriteResult } from '../../dispatch/memory.ts';
import { SOFT_ASK_EXPIRED_NUDGE } from '../manager-worker.ts';
import { ALLOW_SOLO, HAND_OVER, PENDING_MERGE, soloEligible } from '../../orchestration/solo-gate.ts';
import { advanceSolo, checkManagerComplexity, inspectSolo, seedSolo } from './solo.ts';
import { PairStore } from '../../dispatch/pair-store.ts';
import { mirrorPairState, pairChangedPathsSync } from './pair-runtime.ts';
import { ownedCheckExclusions } from './check-steps.ts';
import { acceptBasis, integrationDoneGate, integrationGaps, openCriteriaSummary, pairDoneGate, pairHasNoOrder, pairIdleGate } from '../../orchestration/gates.ts';
import { runManagerMerge, type MergeOutcome } from '../manager-merge.ts';
import { recordImpliedAccept } from './worker-decision.ts';
import { compactBriefEnabled } from '../../orchestration/mode.ts';
import { mergePlaybook, reportPlaybook } from '../../orchestration/playbooks.ts';
import type { PastedContent } from './preparation.ts';
import type { DispatchTurnResult, ManagerStateActive, ManagerStateContext, ManagerStateTurnContext } from './internal-types.ts';

export function readManagerMemory(dataDir: string): Promise<ManagerMemoryRead> {
  return readMemory(dataDir);
}

export function writeManagerMemory(dataDir: string, input: ManagerMemoryPut): Promise<MemoryWriteResult> {
  return writeMemory(dataDir, input);
}

export async function addManagerMemory(
  context: ManagerStateContext,
  runId: string,
  input: ManagerMemoryAdd,
): Promise<ManagerMemoryRead | { denied: string; status: 400 | 403 | 404 | 409 }> {
  const run = context.store.getRun(runId);
  const access = requireRootManager(run, 'write project memory');
  if (!access.ok) return { denied: access.denied, status: access.status };
  if (!run) return { denied: `no such run: ${runId}`, status: 404 };
  const outcome = await appendManagerMemory(context.dataDir, input.entry, runId, (text) => context.store.redactRunText(runId, text));
  if (!outcome.ok) return { denied: outcome.error, status: outcome.status };
  appendLedger(context.dataDir, runId, {
    type: 'memory-add',
    runId,
    entry: outcome.entry,
    bytes: outcome.memory.bytes,
  });
  context.store.appendEvent(runId, {
    type: 'note',
    stepId: context.active.get(runId)?.currentStepId,
    message: `project memory: added one lesson (${outcome.memory.bytes}/${outcome.memory.maxBytes} bytes)`,
  });
  return outcome.memory;
}

export async function readTreePlan(
  context: ManagerStateContext,
  runId: string,
): Promise<TreePlan | { denied: string; status: 403 | 404 | 409 }> {
  const run = context.store.getRun(runId);
  const access = requireRootManager(run, 'read the tree plan');
  if (!access.ok) return { denied: access.denied, status: access.status };
  const read = await readPlan(context.dataDir, run!.id);
  if (read.corrupt) {
    context.store.appendEvent(runId, {
      type: 'note',
      stepId: context.active.get(runId)?.currentStepId,
      tone: 'danger',
      message: 'the tree plan could not be read and is being treated as empty — rewrite it with `onni task plan set`',
    });
  }
  return read.plan;
}

export async function writeTreePlan(
  context: ManagerStateContext,
  runId: string,
  input: TreePlanPut,
): Promise<TreePlan | { denied: string; status: 400 | 403 | 404 | 409 }> {
  const run = context.store.getRun(runId);
  const access = requireRootManager(run, 'write the tree plan');
  if (!access.ok) return { denied: access.denied, status: access.status };
  const normalized = normalizePlanParts(context, run!, input.parts);
  if ('denied' in normalized) return normalized;
  const outcome = await writePlan(context.dataDir, run!.id, { parts: normalized.parts, revision: input.revision });
  if (!outcome.ok) return { denied: outcome.error, status: 409 };
  appendLedger(context.dataDir, run!.id, {
    type: 'plan',
    action: 'put',
    parts: outcome.plan.parts.length,
    revision: outcome.plan.revision,
  });
  context.store.appendEvent(runId, {
    type: 'note',
    stepId: context.active.get(runId)?.currentStepId,
    message: `tree plan written: ${outcome.plan.parts.length} part${outcome.plan.parts.length === 1 ? '' : 's'}`,
  });
  return outcome.plan;
}

export async function patchTreePlanPart(
  context: ManagerStateContext,
  runId: string,
  partId: string,
  input: TreePlanPatch,
): Promise<TreePlan | { denied: string; status: 400 | 403 | 404 | 409 }> {
  const run = context.store.getRun(runId);
  const access = requireRootManager(run, 'update the tree plan');
  if (!access.ok) return { denied: access.denied, status: access.status };
  let runRef = input.runId;
  if (runRef !== undefined && runRef !== '') {
    const target = treeMember(context, run!, runRef);
    if (!target) return { denied: `run "${runRef}" is not part of this task tree`, status: 409 };
    runRef = target.id;
  }
  const outcome = await patchPlanPart(context.dataDir, run!.id, partId, {
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(runRef !== undefined ? { runId: runRef } : {}),
  });
  if (!outcome.ok) return { denied: outcome.error, status: outcome.status };
  appendLedger(context.dataDir, run!.id, {
    type: 'plan',
    action: 'patch',
    partId,
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(runRef !== undefined && runRef !== '' ? { runId: runRef } : {}),
  });
  context.store.appendEvent(runId, {
    type: 'note',
    stepId: context.active.get(runId)?.currentStepId,
    message: `plan part "${partId}"${input.status !== undefined ? ` → ${input.status}` : ''}${runRef ? ` (${runRef.slice(0, 8)})` : ''}`,
  });
  return outcome.plan;
}

/** A run of this manager's tree, by full id or by a 6+ character prefix. */
function treeMember(context: ManagerStateContext, root: RunRecord, ref: string): RunRecord | undefined {
  return context.store.listRuns().find((run) => treeRootOf(run) === root.id && (run.id === ref || (ref.length >= 6 && run.id.startsWith(ref))));
}

/** Server-side plan rules that the schema cannot express. */
function normalizePlanParts(
  context: ManagerStateContext,
  root: RunRecord,
  parts: TreePlanPart[],
): { parts: TreePlanPart[] } | { denied: string; status: 400 | 409 } {
  const workers = root.roster?.workers ?? [];
  const allowed = workers.map((worker) => rosterWorkerKey(worker)).join(', ') || 'none';
  const normalized: TreePlanPart[] = [];
  for (const part of parts) {
    if (part.worker !== undefined && !workers.some((worker) => rosterWorkerKey(worker) === part.worker || worker.runner === part.worker)) {
      return { denied: `worker "${part.worker}" is not in this task's roster — allowed workers: ${allowed}`, status: 400 };
    }
    // `@chuyensau` (docs/design/work-intensity-modes.md §6.4): an open part states what it takes
    // for granted and what could sink it; a finished or dropped one is history, not a plan.
    if (root.intensity === 'deep' && part.status !== 'done' && part.status !== 'dropped' && (!part.assumptions?.length || !part.risks?.length)) {
      const missing = [part.assumptions?.length ? '' : '"assumptions"', part.risks?.length ? '' : '"risks"'].filter(Boolean).join(' and ');
      return { denied: `deep mode: plan part "${part.id}" needs ${missing} (one line each at least) — what it takes for granted, and what could sink it`, status: 400 };
    }
    let runId = part.runId;
    if (runId) {
      const target = treeMember(context, root, runId);
      if (!target) return { denied: `run "${runId}" is not part of this task tree`, status: 409 };
      runId = target.id;
    }
    const title = sanitizeMemoryEntry(part.title, (text) => context.store.redactRunText(root.id, text));
    if (!title) return { denied: `plan part "${part.id}" has an empty title after cleaning`, status: 400 };
    const notes = (list: string[] | undefined) => list?.map((item) => sanitizeMemoryEntry(item, (text) => context.store.redactRunText(root.id, text)).slice(0, 300)).filter(Boolean);
    const assumptions = notes(part.assumptions);
    const risks = notes(part.risks);
    normalized.push({
      ...part,
      title,
      ...(runId !== undefined ? { runId } : {}),
      ...(assumptions ? { assumptions } : {}),
      ...(risks ? { risks } : {}),
    });
  }
  const cycle = findPlanCycle(normalized);
  if (cycle) return { denied: `the plan has a cycle: ${cycle.join(' → ')}`, status: 400 };
  return { parts: normalized };
}

/** `--part` on a dispatch: the part becomes `assigned` with the child's id. */
export async function assignPlanPart(context: ManagerStateContext, rootRunId: string, partId: string, childRunId: string, updateWorker = false): Promise<void> {
  const workerKey = updateWorker ? context.store.getRun(childRunId)?.dispatch?.workerKey : undefined;
  const worker = workerKey && workerKey.length <= 80 ? workerKey : undefined;
  const outcome = await patchPlanPart(context.dataDir, rootRunId, partId, {
    status: 'assigned', runId: childRunId, ...(worker ? { worker } : {}),
  });
  const stepId = context.active.get(rootRunId)?.currentStepId;
  if (!outcome.ok) {
    context.store.appendEvent(rootRunId, {
      type: 'note',
      stepId,
      tone: 'danger',
      message: `dispatched ${childRunId.slice(0, 8)} but the tree plan could not be updated — ${outcome.error}`,
    });
    return;
  }
  appendLedger(context.dataDir, rootRunId, { type: 'plan', action: 'assign', partId, runId: childRunId });
  context.store.appendEvent(rootRunId, {
    type: 'note',
    stepId,
    message: `plan part "${partId}" → assigned (${childRunId.slice(0, 8)})`,
  });
}

export function askSolo(context: ManagerStateContext, runId: string, reason: string): ReturnType<typeof askUser> {
  const run = context.store.getRun(runId);
  if (!soloEligible(run, context.managerComplexityPolicyEnabled())) {
    return { denied: 'Only a roster manager under the complexity policy can request this exception.', status: 403 };
  }
  seedSolo(context, run);
  return askUser(context, runId, {
    question: `Allow the manager to do the main work for this delivery? ${context.store.redactRunText(runId, reason).slice(0, 1000)}`,
    options: [{ label: ALLOW_SOLO }, { label: HAND_OVER }],
  }, true);
}

const ASK_HEADER = 'Question from the manager';
export function askUser(
  context: ManagerStateContext,
  runId: string,
  input: ManagerAskInput,
  solo = false,
): ManagerAskResponse | { denied: string; status: 403 | 404 | 409 } {
  const run = context.store.getRun(runId);
  const access = requireRootManager(run, 'ask the user');
  if (!access.ok) return { denied: access.denied, status: access.status };
  if (!run?.dispatch) return { denied: 'run is not part of a dispatch tree', status: 409 };
  if (run.status === 'done' || run.status === 'failed' || run.status === 'cancelled' || run.status === 'review') {
    return { denied: 'this task is not live — open it with Continue, then ask', status: 409 };
  }
  if (run.dispatch.pendingAsk || run.dispatch.softAsk) {
    return { denied: 'one open question per task — answer the current one first', status: 409 };
  }
  const requestId = randomUUID();
  const askedAt = new Date().toISOString();
  const expiresAt = input.timeoutMinutes !== undefined
    ? new Date(Date.now() + input.timeoutMinutes * 60_000).toISOString()
    : undefined;
  const options = input.options ?? [];
  context.makeUiSink(runId, context.active.get(runId)?.currentStepId ?? 'ask').handle({
    type: 'ask.requested',
    requestId,
    questions: [{
      header: ASK_HEADER,
      question: input.question,
      options: options.map((option) => ({
        label: option.label,
        ...(option.description !== undefined ? { description: option.description } : {}),
      })),
    }],
    source: 'manager',
  });
  context.updateDispatch(runId, (current) => ({
    ...current,
    softAsk: {
      ...(solo ? { solo: true } : {}),
      requestId,
      askedAt,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      question: input.question.slice(0, MANAGER_ASK_RECORD_QUESTION_MAX_CHARS),
      optionCount: options.length,
    },
  }));
  armSoftAskTimer(context, runId, expiresAt);
  try {
    appendLedger(context.dataDir, run.dispatch.rootRunId, {
      type: 'manager-ask',
      runId,
      requestId,
      question: input.question.slice(0, MANAGER_ASK_RECORD_QUESTION_MAX_CHARS),
      optionCount: options.length,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    });
  } catch {
    // best effort — the record carries the question either way
  }
  context.store.appendEvent(runId, {
    type: 'note',
    stepId: context.active.get(runId)?.currentStepId,
    message: solo ? `Waiting for your decision: ${input.question}` : expiresAt !== undefined
      ? `asked you: "${input.question}" — the manager keeps working until you answer or ${expiresAt} passes`
      : `asked you: "${input.question}" — the manager keeps working until you answer`,
  });
  return { requestId };
}

export function softAskFor(context: ManagerStateContext, runId: string, requestId: string | undefined): import('@onni/contract').RunDispatch['softAsk'] {
  if (requestId === undefined) return undefined;
  const soft = context.store.getRun(runId)?.dispatch?.softAsk;
  return soft?.requestId === requestId ? soft : undefined;
}

export function clearSoftAsk(context: ManagerStateContext, runId: string, requestId?: string, answer?: string): void {
  const soft = context.store.getRun(runId)?.dispatch?.softAsk;
  if (requestId !== undefined && requestId !== soft?.requestId) return;
  const timer = context.softAskTimers.get(runId);
  if (timer) clearTimeout(timer);
  context.softAskTimers.delete(runId);
  if (!soft) return;
  const choice = `${ASK_HEADER}: ${ALLOW_SOLO}`;
  const allow = soft.solo && requestId === soft.requestId && (answer === choice || answer?.startsWith(`${choice}, `)) &&
    (soft.expiresAt === undefined || Date.parse(soft.expiresAt) > Date.now());
  context.updateDispatch(runId, ({ softAsk: _answered, ...rest }) => allow
    ? { ...rest, solo: { ...rest.solo, approvedAt: new Date().toISOString(), reason: soft.question.slice(0, 1000) } }
    : rest);
}

export function armSoftAskTimer(context: ManagerStateContext, runId: string, expiresAt: string | undefined): void {
  const prior = context.softAskTimers.get(runId);
  if (prior) clearTimeout(prior);
  context.softAskTimers.delete(runId);
  if (expiresAt === undefined) return;
  const delay = Math.max(0, Date.parse(expiresAt) - Date.now());
  const timer = setTimeout(() => {
    context.softAskTimers.delete(runId);
    expireSoftAsk(context, runId);
  }, delay);
  timer.unref?.();
  context.softAskTimers.set(runId, timer);
}

export function expireSoftAsk(context: ManagerStateContext, runId: string): void {
  const soft = context.store.getRun(runId)?.dispatch?.softAsk;
  if (!soft) return;
  context.store.appendEvent(runId, {
    type: 'note',
    message: `no answer to "${soft.question}" by its deadline`,
  });
  const state = context.active.get(runId);
  // A delivery retires the Guard's `pendingAsk`, so nudging here while one is open would answer a question the user never saw answered.
  if (!state || state.cancelled || !state.session?.open || context.store.getRun(runId)?.dispatch?.pendingAsk) return;
  clearSoftAsk(context, runId);
  context.deliverMessage(runId, [{ type: 'text', text: SOFT_ASK_EXPIRED_NUDGE }], false);
}

export function recoverSoftAsks(context: ManagerStateContext): void {
  for (const run of context.store.listRuns()) {
    const soft = run.dispatch?.softAsk;
    if (!soft) continue;
    if (soft.expiresAt !== undefined && Date.parse(soft.expiresAt) <= Date.now()) expireSoftAsk(context, run.id);
    else armSoftAskTimer(context, run.id, soft.expiresAt);
  }
}

export function flushPendingReports(context: ManagerStateContext, runId: string): string | undefined {
  const dispatch = context.dispatchOf(runId);
  const pending = dispatch?.pendingReports;
  if (!dispatch || !pending?.length) return undefined;
  const { pendingReports: _flushed, ...rest } = dispatch;
  context.store.updateRun(runId, { dispatch: rest });
  const block = pendingReportsBlock(pending, (childId) => context.store.getRun(childId)?.dispatch?.order);
  const board = workerStatusBoard(context.store.listRuns(), dispatch.rootRunId);
  if (!block) return block;
  const playbook = reportPlaybook(dispatch.rootRunId === runId ? context.store.getRun(runId) : undefined);
  return [block, board, playbook].filter(Boolean).join('\n\n');
}

export function ackPendingReport(context: ManagerStateContext, runId: string, fromRunId: string, at: string): void {
  const dispatch = context.store.getRun(runId)?.dispatch;
  const pending = dispatch?.pendingReports;
  if (!dispatch || !pending?.length) return;
  const kept = pending.filter((entry) => entry.fromRunId !== fromRunId || entry.at !== at);
  if (kept.length === pending.length) return;
  const { pendingReports: _acked, ...rest } = dispatch;
  context.store.updateRun(runId, { dispatch: kept.length ? { ...rest, pendingReports: kept } : rest });
}

export function handleDispatchTurn(
  context: ManagerStateContext,
  runId: string,
  turnText: string,
  ctx: ManagerStateTurnContext,
): DispatchTurnResult {
  const idle: DispatchTurnResult = { hasDispatch: false, dispatched: false, overBudget: false, rePrompted: false };
  const dispatch = context.dispatchOf(runId);
  const dispatched = Boolean(ctx.state.dispatchedThisTurn);
  ctx.state.dispatchedThisTurn = false;
  ctx.state.soloDone = false;
  const session = ctx.state.session;
  const chatPending = !ctx.state.cancelled && session?.open && !endsWithAsk(turnText)
    && (remindLiveChat(ctx.state, () => context.store.getRun(runId)) || (session instanceof AcpSession && session.hasQueuedUserPrompt));
  const note = (message: string, tone?: 'danger') =>
    context.store.appendEvent(runId, { type: 'note', stepId: ctx.stepId, message, ...(tone ? { tone } : {}) });
  function finishTurn(): DispatchTurnResult {
    const overBudget = !!dispatch && !ctx.done && context.enforceDispatchBudget(runId, note);
    const rePrompted = !!chatPending || (!!dispatch && !dispatched && !overBudget && deliverOwnInbox(context, runId, ctx.state, ctx.stepId, turnText));
    if (dispatch && !ctx.done) notifyTreeInboxes(context, dispatch.rootRunId, runId);
    return { hasDispatch: !!dispatch, dispatched, overBudget, rePrompted, ...(chatPending && ctx.done && { doneBlocked: true }) };
  }
  // Before the no-dispatch early return: a manager that never dispatched is exactly the case.
  const solo = ctx.done && !chatPending ? inspectSolo(context, runId) : undefined;
  if (!ctx.done) void checkManagerComplexity(context, runId, ctx);
  if (solo?.facts?.mergePending) {
    context.store.appendEvent(runId, { type: 'note', stepId: ctx.stepId, message: `ONNI:DONE held. ${PENDING_MERGE}` });
    const rePrompted = ctx.state.session?.open === true && ctx.state.session.sendMessage([{ type: 'text', text: PENDING_MERGE }]);
    return { ...idle, hasDispatch: true, doneBlocked: true, rePrompted };
  }
  if (solo?.verdict.breach) {
    const run = context.store.getRun(runId)!;
    seedSolo(context, run);
    const holds = (run.dispatch?.solo?.holds ?? 0) + 1;
    context.updateDispatch(runId, d => ({ ...d, solo: { ...d.solo, holds, warnedLines: solo.facts?.own.lines } }));
    const message = `ONNI:DONE held. ${solo.verdict.message}`;
    context.store.appendEvent(runId, { type: 'note', stepId: ctx.stepId, message, tone: 'danger' });
    const wait = holds >= 2 || !!run.dispatch?.softAsk?.solo;
    if (wait && !run.dispatch?.softAsk && !run.dispatch?.pendingAsk) {
      askSolo(context, runId, solo.verdict.message);
    }
    const rePrompted = !wait && ctx.state.session?.open === true && ctx.state.session.sendMessage([{ type: 'text', text: message }]);
    return { ...idle, hasDispatch: true, doneBlocked: true, rePrompted };
  }
  if (!dispatch && !solo) return chatPending ? finishTurn() : idle;
  const run = context.store.getRun(runId);
  if (dispatch && run?.roster && isOneAndOneRoster(run.roster) && run.id === dispatch.rootRunId) {
    const pairId = dispatch.pair?.pairId;
    if (!pairId) return chatPending ? finishTurn() : { hasDispatch: true, dispatched, overBudget: false, rePrompted: false, doneBlocked: ctx.done };
    const pairs = new PairStore(context.dataDir);
    const state = pairs.readState(pairId);
    const order = state?.currentOrderId ? pairs.getOrder(pairId, state.currentOrderId) : null;
    const accepted = /^ONNI:PAIR:ACCEPT\s*$/m.test(turnText);
    const acceptedViaControl = ctx.state.pairAcceptedTurnSeq !== undefined
      && ctx.state.pairAcceptedTurnSeq === (ctx.state.pairTurnSeq ?? 0);
    ctx.state.pairAcceptedTurnSeq = undefined;
    let acceptedNow = acceptedViaControl;
    let acceptanceError: string | undefined;
    if (accepted && !acceptedViaControl) {
      if (run?.dispatch?.pairStopRequested) {
        acceptanceError = 'pair stop-all is pending';
        note(`One & One acceptance refused — ${acceptanceError}`, 'danger');
      } else if (state?.phase === 'manager_review' && order?.status === 'reported') {
        try {
          pairs.acceptOrder(pairId, { orderId: order.id });
          mirrorPairState(context.store, pairs.readState(pairId)!);
          acceptedNow = true;
          note(`One & One order ${order.id.slice(0, 8)} accepted — final checks required before completion`);
        } catch (error) {
          acceptanceError = error instanceof Error ? error.message : String(error);
          note(`One & One acceptance failed — ${acceptanceError}`, 'danger');
        }
      } else {
        note('One & One acceptance ignored — there is no reported order awaiting review', 'danger');
      }
    }
    // A queued chat replaces the next engine prompt, not the acceptance itself.
    if (chatPending) return finishTurn();
    if (acceptanceError && ctx.state.session?.open === true) {
      const rePrompted = ctx.state.session.sendMessage([{ type: 'text', text: `One & One acceptance refused: ${acceptanceError}. Address this before accepting again; failed worker orders require a revised order.` }]);
      return { hasDispatch: true, dispatched, overBudget: false, rePrompted, doneBlocked: ctx.done };
    }
    const current = pairs.readState(pairId);
    const currentOrder = current?.currentOrderId ? pairs.getOrder(pairId, current.currentOrderId) : null;
    // Only read the checkout when it decides something: an order-less task asking to end.
    const idle = ctx.done && !dispatched && !acceptedNow && current && pairHasNoOrder(current)
      ? pairIdleGate(pairChangedPathsSync(current.workspace.repoRoot, ownedCheckExclusions(current.workspace.repoRoot, ctx.state.autosaveExcludedPaths)),
        context.managerComplexityPolicyEnabled() ? run : undefined)
      : undefined;
    const verdict = pairDoneGate({ dispatched, acceptedNow, state: current, order: currentOrder, idle });
    if (ctx.done && !verdict.allow) {
      const message = verdict.message;
      const rePrompted = ctx.state.session?.open === true && ctx.state.session.sendMessage([{ type: 'text', text: message }]) === true;
      return { hasDispatch: true, dispatched, overBudget: false, rePrompted, doneBlocked: true };
    }
    if (acceptedNow && ctx.state.session?.open === true) {
      const message = 'Order accepted. Run final verification and inspect the complete diff from the pair baseline. If everything is correct, end a later turn with ONNI:DONE.';
      const rePrompted = ctx.state.session.sendMessage([{ type: 'text', text: message }]);
      return { hasDispatch: true, dispatched, overBudget: false, rePrompted };
    }
    return { hasDispatch: true, dispatched, overBudget: false, rePrompted: false };
  }
  if (ctx.done && !chatPending) {
    const gate = run?.roster && run.id === dispatch?.rootRunId ? integrationGate(context, runId, ctx) : undefined;
    if (gate) return { hasDispatch: true, dispatched: false, overBudget: false, rePrompted: gate.rePrompted, doneBlocked: true };
    if (solo) {
      advanceSolo(context, runId, solo.facts?.head, true);
      ctx.state.soloDone = true;
    }
    return { hasDispatch: true, dispatched: false, overBudget: false, rePrompted: false };
  }
  return finishTurn();
}

export { DONE_GATE_MAX_BLOCKS } from '../../orchestration/gates.ts';

/**
 * The roster manager's ONNI:DONE integration gate: refused while a worker is still running or a
 * settled worker with work has no accept / leave-out (`onni task decide`). Returns undefined to let
 * the DONE through. After DONE_GATE_MAX_BLOCKS refusals it lets it through with a danger note.
 */
function integrationGate(
  context: ManagerStateContext,
  runId: string,
  ctx: ManagerStateTurnContext,
): { rePrompted: boolean } | undefined {
  const gaps = integrationGaps(context.store.listRuns(), runId, (id) => context.active.has(id));
  const blocks = ctx.state.doneGateBlocks ?? 0;
  const unanswered = unansweredIds(listAssist(context.dataDir, runId), (id) => {
    const worker = context.store.getRun(id);
    return worker !== undefined && !isTerminalStatus(worker.status);
  });
  const verdict = integrationDoneGate({ ...gaps, unanswered, blocks });
  if (verdict.allow) {
    if (verdict.forced) context.store.appendEvent(runId, { type: 'note', stepId: ctx.stepId, message: verdict.forced, tone: 'danger' });
    const open = openCriteriaSummary(context.store.listRuns(), runId);
    if (open) context.store.appendEvent(runId, { type: 'note', stepId: ctx.stepId, message: open, tone: 'danger' });
    return undefined;
  }
  ctx.state.doneGateBlocks = blocks + 1;
  context.store.appendEvent(runId, { type: 'note', stepId: ctx.stepId, message: `ONNI:DONE held — ${verdict.gaps}` });
  const rePrompted = ctx.state.session?.open === true && ctx.state.session.sendMessage([{ type: 'text', text: verdict.message }]) === true;
  return { rePrompted };
}

export async function mergeFromAgent(
  context: ManagerStateContext,
  runId: string,
  input: MergeInput,
): Promise<MergeOutcome | { denied: string }> {
  const run = context.store.getRun(runId);
  if (!run) return { denied: `no such run: ${runId}` };
  const note = (message: string, tone?: 'danger') =>
    context.store.appendEvent(runId, { type: 'note', stepId: context.active.get(runId)?.currentStepId, message, ...(tone ? { tone } : {}) });
  const access = requireRootManager(run, 'merge');
  if (!access.ok) return { denied: access.denied };
  if (run.managerFullAccess !== true) {
    const denied = 'Manager chưa được cấp quyền merge. Hãy đề nghị người dùng merge thủ công, hoặc bật "Full quyền manager" trong Cài đặt nhiệm vụ.';
    note(`merge refused — ${denied}`, 'danger');
    return { denied };
  }
  if (!run.worktreePath || !run.branch || !existsSync(run.worktreePath)) return { denied: 'the manager has no worktree to merge in' };
  let sourceBranch: string | undefined;
  let impliedAccept: { worker: RunRecord; head: string | undefined } | undefined;
  if (input.into === 'task' && !input.abort) {
    const ref = input.source ?? '';
    const members = context.store.listRuns().filter((r) => r.dispatch?.rootRunId === runId && r.id !== runId && r.branch);
    const hit = members.find((r) => r.id === ref || (ref.length >= 6 && r.id.startsWith(ref)) || r.branch === ref);
    if (!hit) {
      const known = members.map((r) => `${r.id.slice(0, 8)} (${r.branch})`).join(', ') || 'none yet';
      return { denied: `"${ref}" is not a worker of this task. Workers: ${known}` };
    }
    // A branch the post-merge cleanup deleted is still named by its commit: the merge reports up-to-date.
    const cleaned = hit.branchCleanup?.status === 'deleted' ? hit.branchCleanup.tip : undefined;
    sourceBranch = cleaned ?? hit.branch;
    // The merge tool takes only checked work: an explicit accept, or a passing verify at the branch's head.
    const decided = hit.dispatch?.decision?.decision;
    if (decided === 'leave-out') {
      const denied = `worker ${hit.id.slice(0, 8)} was left out (onni task decide); decide accept first if you changed your mind`;
      note(`merge refused — ${denied}`, 'danger');
      return { denied };
    }
    if (decided !== 'accept' && !cleaned) {
      const head = hit.worktreePath && existsSync(hit.worktreePath) ? await worktreeHeadShort(hit.worktreePath) : undefined;
      const basis = acceptBasis(hit, head, false);
      if ('refused' in basis) {
        const denied = basis.refused.replace(/^cannot accept/, 'cannot merge');
        note(`merge refused — ${denied}`, 'danger');
        return { denied };
      }
      impliedAccept = { worker: hit, head };
    }
  }
  // Check before autosave: an already staged merge must not be silently completed here.
  const solo = input.into === 'base' && !input.abort ? inspectSolo(context, runId) : undefined;
  if (solo?.facts?.mergePending) return { denied: PENDING_MERGE };
  if (solo?.verdict.breach) {
    note(`Base merge refused. ${solo.verdict.message}`, 'danger');
    return { denied: solo.verdict.message };
  }
  const saved = input.abort ? undefined : await autosaveCommit(run.worktreePath, 'wip before merge');
  if (saved === 'refused' || saved === 'failed') {
    // A half-resolved merge from an earlier conflict is fine: runManagerMerge reports it.
    if (saved === 'failed') return { denied: 'your uncommitted work could not be committed before merging' };
  }
  const result = await runManagerMerge({
    worktree: run.worktreePath,
    taskBranch: run.branch,
    baseBranch: run.baseBranch ?? '',
    repoRoot: context.repoRoot,
    into: input.into,
    ...(sourceBranch ? { sourceBranch } : {}),
    ...(input.abort ? { abort: true } : {}),
  });
  if (solo && (result.outcome === 'merged' || result.outcome === 'up-to-date')) advanceSolo(context, runId, result.after ?? solo.facts?.head);
  const target = input.into === 'base' ? run.baseBranch : run.branch;
  const detail = `merge (${input.into}) ${input.source ? `${input.source} → ` : ''}${target}: ${result.outcome} — ${result.message}${'before' in result && result.before ? ` [${result.before.slice(0, 8)} → ${result.after?.slice(0, 8) ?? '?'}]` : ''}`;
  note(detail, result.outcome === 'conflict' || result.outcome === 'refused' ? 'danger' : undefined);
  appendLedger(context.dataDir, runId, {
    type: 'merge',
    runId,
    into: input.into,
    source: sourceBranch ?? input.source ?? null,
    target: target ?? null,
    outcome: result.outcome,
    before: 'before' in result ? result.before ?? null : null,
    after: 'after' in result ? result.after ?? null : null,
  });
  if (result.outcome === 'refused') return { denied: result.message };
  const mergeNext = compactBriefEnabled() ? mergePlaybook(input.into ?? 'task', result.outcome) : undefined;
  if (impliedAccept && (result.outcome === 'merged' || result.outcome === 'up-to-date')) {
    recordImpliedAccept({
      store: context.store,
      dataDir: context.dataDir,
      currentStepId: (id) => context.active.get(id)?.currentStepId,
      updateDispatch: context.updateDispatch,
    }, run, impliedAccept.worker, impliedAccept.head);
  }
  return mergeNext ? { ...result, message: `${result.message}\n${mergeNext}` } : result;
}

function deliverOwnInbox(context: ManagerStateContext, runId: string, state: ManagerStateActive, stepId: string, turnText: string): boolean {
  if (!state.autonomous || state.cancelled || !state.session?.open) return false;
  if (parseAskMarker(context.turnEndMarkerText(turnText)) !== null) return false;
  if ((state.autoContinues ?? 0) >= context.maxAutoContinues) return false;
  const digest = flushInbox(context, runId);
  if (!digest || !state.session.sendMessage([{ type: 'text', text: digest }])) return false;
  state.autoContinues = (state.autoContinues ?? 0) + 1;
  context.store.appendEvent(runId, {
    type: 'note',
    stepId,
    message: `tree inbox digest delivered into the session at turn end (${state.autoContinues}/${context.maxAutoContinues})`,
  });
  return true;
}

export function flushInbox(context: ManagerStateContext, runId: string): string | undefined {
  const dispatch = context.dispatchOf(runId);
  if (!dispatch) return undefined;
  const recipient = inboxName(runId, dispatch.rootRunId);
  const items = listInbox(context.dataDir, dispatch.rootRunId, recipient, dispatch.inboxSeenAt);
  if (items.length === 0) return undefined;
  context.updateDispatch(runId, (current) => ({ ...current, inboxSeenAt: new Date().toISOString() }));
  return inboxDigest(items, taskPaths(context.dataDir, dispatch.rootRunId, runId).inbox);
}

export function notifyTreeInboxes(context: ManagerStateContext, rootRunId: string, writerId: string): void {
  if (!context.dispatchEnabled()) return;
  for (const run of context.store.listRuns()) {
    if (run.id === writerId || run.dispatch?.rootRunId !== rootRunId) continue;
    if (run.status !== 'running' || run.activity !== 'monitoring') continue;
    const state = context.active.get(run.id);
    if (!state?.session?.open) continue;
    const recipient = inboxName(run.id, rootRunId);
    const items = listInbox(context.dataDir, rootRunId, recipient, run.dispatch.inboxSeenAt);
    if (items.length === 0) continue;
    const digest = inboxDigest(items, taskPaths(context.dataDir, rootRunId, run.id).inbox);
    if (!digest || !context.deliverMessage(run.id, [{ type: 'text', text: digest }], false)) continue;
    context.updateDispatch(run.id, (current) => ({ ...current, inboxSeenAt: new Date().toISOString() }));
    context.store.appendEvent(run.id, {
      type: 'note',
      message: `${items.length} new tree inbox message${items.length === 1 ? '' : 's'} — delivered into the session`,
    });
    appendLedger(context.dataDir, rootRunId, { type: 'inbox-notice', runId: run.id, files: items.map((item) => item.name) });
  }
}

export function recordAsk(context: ManagerStateContext, runId: string, sink: UiEventSink, ask: AskRequest): AttentionRequest {
  const requestId = context.emitAskRequested(sink, ask);
  const attention = recordAttention(requestId, ask.questions);
  const dispatch = context.dispatchOf(runId);
  if (!dispatch) return attention;
  const questions = ask.questions.map((question) => question.question.slice(0, 400));
  const recorded = questions.slice(0, PENDING_ASK_MAX_QUESTIONS);
  const omittedQuestions = questions.length - recorded.length;
  context.updateDispatch(runId, (current) => ({
    ...current,
    pendingAsk: {
      requestId,
      questions: recorded,
      ...(omittedQuestions > 0 ? { omittedQuestions } : {}),
      askedAt: attention.askedAt,
    },
  }));
  if (!dispatch.parentRunId) return attention;
  const run = context.store.getRun(runId);
  try {
    writeInboxMessage(context.dataDir, dispatch.rootRunId, inboxName(dispatch.parentRunId, dispatch.rootRunId), {
      from: runId,
      subject: `Blocked on a Guard question — ${run?.title ?? runId}`,
      body: [
        `Your task "${run?.title ?? runId}" (${runId}) has parked on a question only the human can answer:`,
        ...questions.map((question) => `- ${question}`),
        '',
        "It holds one of your children-in-flight slots until it is answered in the cockpit. You cannot answer on the human's behalf; you can re-plan around it, wait, or raise the decision yourself with ONNI:ASK if your own work depends on it.",
      ].join('\n'),
    });
    appendLedger(context.dataDir, dispatch.rootRunId, { type: 'guard-ask', runId, parentRunId: dispatch.parentRunId, questions });
    notifyTreeInboxes(context, dispatch.rootRunId, runId);
  } catch {
    // best effort
  }
  return attention;
}

export function recordAttention(
  requestId: string,
  input: readonly { question: string; options?: readonly { label: string; description?: string }[] }[],
): AttentionRequest {
  const attention: AttentionRequest = {
    requestId,
    askedAt: new Date().toISOString(),
    questions: input.slice(0, 20).map((q) => ({
      question: q.question.slice(0, 2000),
      ...(q.options ? { options: q.options.slice(0, 10).map((o) => ({ label: o.label.slice(0, 120), ...(o.description ? { description: o.description.slice(0, 500) } : {}) })) } : {}),
    })),
  };
  return attention;
}

export function clearPendingAsk(context: ManagerStateContext, runId: string): void {
  if (!context.dispatchOf(runId)?.pendingAsk) return;
  context.updateDispatch(runId, ({ pendingAsk: _answered, ...rest }) => rest);
}
