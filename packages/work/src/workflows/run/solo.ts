import { createHash } from 'node:crypto';
import type { AgentEvent } from '../../core/agent-runner.ts';
import { childrenOf, isTerminalStatus } from '../../dispatch/engine.ts';
import { classifyResearch, emptyResearch, researchGate, researchScore, type Research } from '../../orchestration/research.ts';
import type { RunRecord } from '../../runs/store.ts';
import { headCommitSync, measureOwnWork, measureOwnWorkSync, type OwnWorkFacts } from '../../orchestration/own-work.ts';
import { isLargeSoloChange } from '../manager-worker.ts';
import { capacityException, soloEligible, soloGate, soloWorkers } from '../../orchestration/solo-gate.ts';
import type { ManagerStateActive, ManagerStateContext, ManagerStateTurnContext } from './internal-types.ts';

function snapshot(ctx: ManagerStateContext, id: string) {
  const run = ctx.store.getRun(id);
  if (!run?.roster || !soloEligible(run, ctx.managerComplexityPolicyEnabled())) return;
  const cwd = run.worktreePath ?? (run.worktree === false ? ctx.repoRoot : undefined);
  const base = run.baseBranch;
  return {
    run,
    input: cwd && base ? { cwd, base, since: run.dispatch?.solo?.since, workers: soloWorkers(ctx.store.listRuns(), id) } : undefined,
  };
}

export function seedSolo(ctx: ManagerStateContext, run: RunRecord) {
  if (!run.dispatch) ctx.store.updateRun(run.id, { dispatch: { rootRunId: run.id } });
}

function researchVerdict(ctx: ManagerStateContext, run: RunRecord, research: Research) {
  if (run.dispatch?.solo?.approvedAt) return;
  const pair = run.dispatch?.pair;
  if (pair) {
    if (pair.phase === 'planning' && !pair.currentOrderId) return researchGate(research, run.intensity, 0, true);
    return;
  }
  let credit = 0;
  for (const child of childrenOf(ctx.store.listRuns(), run.id)) {
    if (!isTerminalStatus(child.status) || ctx.active.has(child.id)) return;
    const dispatch = child.dispatch!;
    if ((research.since && child.createdAt < research.since) || dispatch.decision?.decision === 'leave-out'
      || dispatch.redirectedTo || (child.status !== 'done' && child.status !== 'review')
      || (dispatch.report && dispatch.report.status !== 'done')) continue;
    credit += Math.max(12, researchScore(dispatch.research));
  }
  return researchGate(research, run.intensity, credit);
}

// Keep full deduplication for the live delivery; persist only the recent replay window.
const seen = new WeakMap<ManagerStateActive, { since: string | undefined; calls: Set<string> }>();

function recordResearch(ctx: ManagerStateContext, id: string, turn: ManagerStateTurnContext, event: Extract<AgentEvent, { type: 'tool-call' }>) {
  const run = ctx.store.getRun(id);
  if (!run || (!run.roster?.workers.length && !run.dispatch?.parentRunId) || !ctx.managerComplexityPolicyEnabled()) return;
  const kind = classifyResearch(event);
  if (kind === 'none') return;
  const prior: Research = run.dispatch?.research ?? emptyResearch;
  const hash = createHash('sha256').update(event.id).digest('hex').slice(0, 16);
  let delivery = seen.get(turn.state);
  if (!delivery || delivery.since !== prior.since) {
    delivery = { since: prior.since, calls: new Set(prior.recent) };
    seen.set(turn.state, delivery);
  }
  if (delivery.calls.has(hash)) return;
  delivery.calls.add(hash);
  const research = { ...prior, [kind]: prior[kind] + 1, recent: [...(prior.recent ?? []).slice(-63), hash] };
  // The store updates synchronously but coalesces disk saves across bursts of tool calls.
  ctx.store.updateRun(id, { dispatch: { ...(run.dispatch ?? { rootRunId: id }), research } });
  if (run.dispatch?.parentRunId || run.dispatch?.softAsk?.solo || !researchGate(research, run.intensity).warn) return;
  const verdict = researchVerdict(ctx, run, research);
  if (!verdict?.warn) return;
  const capacity = ctx.workerCapacity(run);
  if (capacity.held || capacity.remaining <= 0) return;
  ctx.updateDispatch(id, d => ({ ...d, research: { ...research, warned: true } }));
  ctx.store.appendEvent(id, { type: 'note', stepId: turn.stepId, message: `Manager complexity policy: ${verdict.message}`, tone: 'danger' });
  if (turn.state.session?.open) turn.state.session.sendMessage([{ type: 'text', text: verdict.message }]);
}

function evaluate(ctx: ManagerStateContext, run: RunRecord, facts?: OwnWorkFacts, boundary = false) {
  const { remaining, held } = ctx.workerCapacity(run);
  const research = boundary && run.dispatch?.research && researchVerdict(ctx, run, run.dispatch.research);
  const verdict = research && research.breach
    ? remaining <= 0 || held ? capacityException(remaining) : { ...research, breach: true as const }
    : soloGate(run, facts, remaining, held);
  if (!verdict.breach && verdict.note && run.dispatch?.solo?.reason !== verdict.note) {
    seedSolo(ctx, run);
    ctx.updateDispatch(run.id, d => ({ ...d, solo: { ...d.solo, reason: verdict.note } }));
    ctx.store.appendEvent(run.id, { type: 'note', message: verdict.note });
  }
  return verdict;
}

/** Synchronous at decision boundaries: neither DONE nor a base merge may outrun Git. */
export function inspectSolo(ctx: ManagerStateContext, id: string) {
  const snap = snapshot(ctx, id);
  if (!snap) return;
  const facts = snap.input && measureOwnWorkSync(snap.input);
  return { facts, verdict: evaluate(ctx, snap.run, facts, true) };
}

export function advanceSolo(ctx: ManagerStateContext, id: string, head: string | undefined, delivered = false) {
  const run = ctx.store.getRun(id);
  if (!run) return;
  seedSolo(ctx, run);
  ctx.updateDispatch(id, d => ({
    ...d,
    solo: { since: head ?? d.solo?.since },
    ...(delivered ? { research: { ...emptyResearch, since: new Date().toISOString() } } : {}),
    ...(d.softAsk?.solo ? { softAsk: undefined } : {}),
  }));
}

/**
 * DONE inspected the dirty overlay. Include its final autosave/landing in that same delivery.
 * Synchronous: the record already reads settled, so an await here would open a window in which a
 * user's answer or Continue meets an owner that is still unwinding.
 */
export function checkpointSolo(ctx: ManagerStateContext, id: string, owner: ManagerStateActive): void {
  const run = ctx.store.getRun(id);
  const since = run?.dispatch?.solo?.since;
  const cwd = run?.worktreePath ?? (run?.worktree === false ? ctx.repoRoot : undefined);
  if (!cwd || !run?.dispatch?.solo || !owner.soloDone || owner.cancelled || ctx.active.get(id) !== owner
    || (run.status !== 'done' && run.status !== 'review')) return;
  const head = headCommitSync(cwd);
  if (head && head !== since) ctx.updateDispatch(id, d => ({ ...d, solo: { ...d.solo, since: head } }));
}

/** How long a large measurement must hold still before the manager is told about it. */
const CONFIRM_MS = 1_500;

const probes = new WeakMap<ManagerStateActive, { at: number; pending: boolean }>();

export async function checkManagerComplexity(
  ctx: ManagerStateContext, id: string, turn: ManagerStateTurnContext, tool?: AgentEvent,
): Promise<boolean> {
  const state = turn.state;
  if (state.cancelled) return false;
  if (tool?.type === 'tool-call') {
    try {
      recordResearch(ctx, id, turn, tool);
    } catch {
      // Malformed adapter input must not interrupt the event loop or the Git probe.
    }
  }
  const prior = probes.get(state);
  if (prior?.pending || (tool && prior && Date.now() - prior.at < 30_000)) return false;
  const probe = { at: Date.now(), pending: true };
  probes.set(state, probe);
  try {
    const snap = snapshot(ctx, id);
    if (!snap || snap.run.dispatch?.solo?.approvedAt) return false;
    let facts = snap.input && await measureOwnWork(snap.input);
    if (facts && snap.input && isLargeSoloChange(facts.own.files, facts.own.lines)) {
      // Git writes a merge's files before it moves HEAD, so one sample can count a worker's change
      // as the manager's. Only a tree that reads the same twice is the manager's own work.
      const first = facts;
      await new Promise((resolve) => setTimeout(resolve, CONFIRM_MS));
      facts = await measureOwnWork({ ...snap.input, workers: soloWorkers(ctx.store.listRuns(), id) });
      if (!facts || facts.head !== first.head || facts.own.lines !== first.own.lines) return false;
    }
    const current = ctx.store.getRun(id);
    if (facts?.mergePending || ctx.active.get(id) !== state || state.cancelled || state.soloDone ||
      !soloEligible(current, ctx.managerComplexityPolicyEnabled()) || current.dispatch?.solo?.since !== snap.input?.since) return false;
    const verdict = evaluate(ctx, current, facts);
    if (!facts || !verdict.breach || !verdict.warn || current.dispatch?.softAsk?.solo) return false;
    seedSolo(ctx, current);
    ctx.updateDispatch(id, d => ({ ...d, solo: { ...d.solo, warnedLines: facts.own.lines } }));
    ctx.store.appendEvent(id, { type: 'note', stepId: turn.stepId, message: `Manager complexity policy: ${verdict.message}`, tone: 'danger' });
    return state.session?.open === true && state.session.sendMessage([{ type: 'text', text: verdict.message }]);
  } catch {
    // Advisory probes must never interrupt the adapter's event loop.
    return false;
  } finally {
    probe.pending = false;
  }
}
