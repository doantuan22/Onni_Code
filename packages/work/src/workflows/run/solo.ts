import type { RunRecord } from '../../runs/store.ts';
import { getHeadCommit } from '../../server/git.ts';
import { measureOwnWork, measureOwnWorkSync, type OwnWorkFacts } from '../../orchestration/own-work.ts';
import { soloEligible, soloGate, soloWorkers } from '../../orchestration/solo-gate.ts';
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

function evaluate(ctx: ManagerStateContext, run: RunRecord, facts?: OwnWorkFacts) {
  const { remaining, held } = ctx.workerCapacity(run);
  const verdict = soloGate(run, facts, remaining, held);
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
  return { facts, verdict: evaluate(ctx, snap.run, facts) };
}

export function advanceSolo(ctx: ManagerStateContext, id: string, head: string | undefined) {
  const run = ctx.store.getRun(id);
  if (!run) return;
  seedSolo(ctx, run);
  ctx.updateDispatch(id, d => ({
    ...d,
    solo: { since: head ?? d.solo?.since },
    ...(d.softAsk?.solo ? { softAsk: undefined } : {}),
  }));
}

/** DONE inspected the dirty overlay. Include its final autosave/landing in that same delivery. */
export async function checkpointSolo(ctx: ManagerStateContext, id: string, owner: ManagerStateActive) {
  const run = ctx.store.getRun(id);
  const solo = run?.dispatch?.solo;
  const cwd = run?.worktreePath ?? (run?.worktree === false ? ctx.repoRoot : undefined);
  const stillSettled = () => owner.soloDone && !owner.cancelled && !owner.continueOnDrop &&
    ctx.active.get(id) === owner && ctx.store.getRun(id) === run && run?.dispatch?.solo === solo &&
    (run?.status === 'done' || run?.status === 'review');
  if (!cwd || !solo || !stillSettled()) return;
  const head = await getHeadCommit(cwd);
  if (head && head !== solo.since && stillSettled()) {
    ctx.updateDispatch(id, d => ({ ...d, solo: { ...d.solo, since: head } }));
  }
}

const probes = new WeakMap<ManagerStateActive, { at: number; pending: boolean }>();

export async function checkManagerComplexity(
  ctx: ManagerStateContext, id: string, turn: ManagerStateTurnContext, tool = false,
): Promise<boolean> {
  const state = turn.state;
  const prior = probes.get(state);
  if (state.cancelled || prior?.pending || (tool && prior && Date.now() - prior.at < 30_000)) return false;
  const probe = { at: Date.now(), pending: true };
  probes.set(state, probe);
  try {
    const snap = snapshot(ctx, id);
    if (!snap || snap.run.dispatch?.solo?.approvedAt) return false;
    const facts = snap.input && await measureOwnWork(snap.input);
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
