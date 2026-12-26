/**
 * The orchestration gates (docs/design/orchestration-core.md §4): facts in, "let it through" or
 * "refused, and here is the next step" out. Pure — the engine gathers the facts and delivers the
 * message. A gate fires on what happened (an order, changed files), never on guessed intent.
 */
import type { DispatchInput, Intensity, PairOrder, PairState, TreePlanPart } from '@onni/contract';
import { isTerminalStatus, sameHead, statusToReportStatus } from '../dispatch/engine.ts';
import type { RunRecord } from '../runs/store.ts';
import { managerDoingComplexAlone } from '../workflows/manager-worker.ts';
import { parseScope } from '../dispatch/conflicts.ts';
import { openCriteria } from './criteria.ts';
import { researchGate } from './research.ts';

export type GateVerdict = { allow: true } | { allow: false; message: string };

export const ALLOW: GateVerdict = { allow: true };

const NAMED_PATHS = 8;

export function namePaths(paths: readonly string[]): string {
  const shown = paths.slice(0, NAMED_PATHS).join(', ');
  return paths.length > NAMED_PATHS ? `${shown} (+${paths.length - NAMED_PATHS} more)` : shown;
}

/** A pair task scope that has no order at all: nothing was delegated, so nothing awaits acceptance. */
export function pairHasNoOrder(state: Pick<PairState, 'phase' | 'currentOrderId'> | null | undefined): boolean {
  return state?.phase === 'planning' && state.currentOrderId === undefined;
}

/**
 * May a One & One manager end a task that never had an order? Yes when it changed nothing: a
 * question, a status check or running the app has nothing to accept (E1). Changed or unreadable
 * files keep the old rule — they must go through an order.
 */
export function pairIdleGate(changed: readonly string[] | undefined, manager?: Pick<RunRecord, 'dispatch' | 'intensity'>): GateVerdict {
  if (changed === undefined) {
    return { allow: false, message: 'One & One cannot end this task: the shared checkout could not be read, so onni cannot tell that nothing changed. Check git status, then end the turn again.' };
  }
  if (changed.length === 0) {
    const research = manager?.dispatch?.research;
    if (research && researchGate(research, manager?.intensity).breach) {
      return { allow: false, message: 'One & One cannot finish broad research without an order. Give source groups to your worker with onni task create --kind review and accept its report. Native subagents are not workers.' };
    }
    return ALLOW;
  }
  return {
    allow: false,
    message: `One & One cannot end this task: it has no order, but the shared checkout has changed files (${namePaths(changed)}). Hand that work to the worker with onni task create and accept its report, or remove changes you made yourself, then end the turn again. A turn that only answers a question or runs something needs no order.`,
  };
}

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
    // A recorded empty diff has nothing to integrate; neither does an investigation that changed nothing.
    if (run.diffStat ? run.diffStat.files === 0 : run.dispatch.investigate === true) continue;
    const status = workerReportStatus(run);
    if (status === 'done' || status === 'partial') undecided.push(`${label} (${status})`);
  }
  return { live, undecided };
}

/**
 * A large diff accepted on the manager's own reading, with nobody else having judged it: worth
 * suggesting a second pair of eyes. Advice only.
 */
export function reviewAdvice(
  runs: readonly Pick<RunRecord, 'id' | 'branch' | 'dispatch'>[],
  worker: Pick<RunRecord, 'id' | 'branch' | 'dispatch' | 'diffStat'>,
): string | undefined {
  const stat = worker.diffStat;
  if (!stat || !managerDoingComplexAlone(stat, 0) || worker.dispatch?.order?.kind === 'review') return undefined;
  const names = [worker.id, worker.id.slice(0, 8), worker.branch].filter(Boolean);
  const reviewed = runs.some((run) => run.dispatch?.rootRunId === worker.dispatch?.rootRunId
    && run.dispatch?.order?.reviewOf?.some((ref) => names.includes(ref)));
  if (reviewed) return undefined;
  return `This diff is large (${stat.files} files, +${stat.adds} -${stat.dels}) and was accepted on your own reading. Consider an independent review: onni task create "Review ${worker.branch ?? worker.id.slice(0, 8)}" --kind review --review-of ${worker.branch ?? worker.id.slice(0, 8)}.`;
}

/** What the accepted workers of a root left unmet or unchecked, for the note a passing DONE leaves. */
export function openCriteriaSummary(
  runs: readonly Pick<RunRecord, 'id' | 'title' | 'dispatch'>[],
  rootId: string,
): string | undefined {
  const lines = runs.flatMap((run) => {
    if (run.dispatch?.rootRunId !== rootId || run.dispatch.decision?.decision !== 'accept') return [];
    const open = openCriteria(run.dispatch.decision.criteria);
    return open ? [`${run.id.slice(0, 8)} "${run.title}" — ${open}`] : [];
  });
  return lines.length ? `completed with success criteria not established: ${lines.join(' | ')}` : undefined;
}

/** Refusals before an ONNI:DONE goes through anyway, noted as a danger — the gate must never trap a session. */
export const DONE_GATE_MAX_BLOCKS = 2;

export type DoneGateVerdict =
  | { allow: true; forced?: string }
  | { allow: false; gaps: string; message: string };

/** The roster manager's ONNI:DONE gate over what is still unintegrated. */
export function integrationDoneGate(facts: { live: readonly string[]; undecided: readonly string[]; blocks: number; unanswered?: readonly string[] }): DoneGateVerdict {
  const unanswered = facts.unanswered ?? [];
  const gaps = [
    unanswered.length ? `unanswered worker requests: ${unanswered.join(', ')}` : '',
    facts.live.length ? `still running: ${facts.live.join(', ')}` : '',
    facts.undecided.length ? `no decision yet: ${facts.undecided.join(', ')}` : '',
  ].filter(Boolean).join('; ');
  if (!gaps) return { allow: true };
  if (facts.blocks >= DONE_GATE_MAX_BLOCKS) return { allow: true, forced: `completed with workers not integrated — ${gaps}` };
  return {
    allow: false,
    gaps,
    message: `ONNI:DONE was not accepted yet — ${gaps}. ${unanswered.length ? 'Answer each request first with onni task answer <request id> "<answer>". ' : ''}For each settled worker: read its diff against your order's success criteria, run onni task verify <id>, then record onni task decide <id> accept|leave-out --note "<what you checked>" (--manual only when verify cannot give a pass). Wait for running workers with ONNI:MONITORING, or cancel them. Then end with ONNI:DONE again.`,
  };
}

export interface PairDoneFacts {
  dispatched: boolean;
  acceptedNow: boolean;
  state: Pick<PairState, 'phase' | 'currentOrderId'> | null | undefined;
  order: Pick<PairOrder, 'status'> | null | undefined;
  /** The order-less verdict; read only when the pair has no order. */
  idle?: GateVerdict | undefined;
}

/** The One & One manager's ONNI:DONE gate. */
export function pairDoneGate(facts: PairDoneFacts): GateVerdict {
  const { dispatched, acceptedNow, state, order, idle } = facts;
  const accepted = order?.status === 'accepted'
    && (state?.phase === 'final_check' || state?.phase === 'transitioning' || state?.phase === 'complete');
  if (!dispatched && !acceptedNow && (accepted || idle?.allow === true)) return ALLOW;
  if (idle && !idle.allow) return idle;
  return {
    allow: false,
    message: acceptedNow
      ? 'Order accepted. Run the final checks now, then emit ONNI:DONE in a later turn. Do not merge, push, or open a PR.'
      : dispatched
        ? 'You dispatched the One & One worker and cannot complete this turn. Wait for its report, review the diff, and accept or revise the order.'
        : 'One & One cannot complete until the worker reports, you review the actual diff, and you accept the current order with ONNI:PAIR:ACCEPT.',
  };
}

/**
 * An implement order without its contract cannot be judged later. Enforced with the compact brief,
 * which no longer spells out how to write an order (§4.2).
 */
export function implementOrderGate(input: Pick<DispatchInput, 'kind' | 'scope' | 'success_criteria' | 'required_evidence'>): GateVerdict {
  if ((input.kind ?? 'implement') !== 'implement') return ALLOW;
  const missing = [
    input.scope?.trim() ? '' : '--scope "<files or directories it may touch>"',
    input.success_criteria?.trim() ? '' : '--success "<how it knows it is done>"',
    input.required_evidence?.trim() ? '' : '--evidence "<what it must show>"',
  ].filter(Boolean);
  if (missing.length === 0) return ALLOW;
  return { allow: false, message: `an implement order needs its contract; add ${missing.join(', ')}. For example: onni task create "Add the export route" --backend codex --scope "src/server" --success "GET /export answers 200 with CSV" --evidence "the route test output".` };
}

/** Parts a `fast` root's plan needs before its first implement order (docs/design/work-intensity-modes.md §5.1). */
export const FAST_PLAN_MIN_PARTS = 2;

/**
 * `@nhanh`: the manager spends its effort on the plan, so an implement order from a fast root is
 * refused until the plan has {@link FAST_PLAN_MIN_PARTS} parts. One part is enough when it says why
 * the work cannot be split (an assumption) — the gate must never trap a task that is one piece.
 * Investigate and review orders are how a manager learns enough to plan, so they pass.
 */
export function fastPlanGate(facts: {
  intensity: Intensity | undefined;
  kind: DispatchInput['kind'];
  parts: readonly Pick<TreePlanPart, 'status' | 'assumptions'>[];
}): GateVerdict {
  if (facts.intensity !== 'fast' || (facts.kind ?? 'implement') !== 'implement') return ALLOW;
  const live = facts.parts.filter((part) => part.status !== 'dropped');
  if (live.length >= FAST_PLAN_MIN_PARTS) return ALLOW;
  if (live.length === 1 && (live[0]!.assumptions?.length ?? 0) > 0) return ALLOW;
  return {
    allow: false,
    message: `fast mode: save the plan before the first implement order. Split the work into ${FAST_PLAN_MIN_PARTS}+ independently verifiable parts with onni task plan set, then dispatch every ready part at once with --part. If the work really is one piece, record one part whose assumptions say what makes it inseparable.`,
  };
}

/** The literal directory or file a scope token names, wildcards cut off ("src/a/**" → "src/a"). */
function scopeRoot(token: string): string {
  const path = token.replace(/\\/g, '/').replace(/^\.\//, '');
  const cut = path.search(/[*?]/);
  return (cut === -1 ? path : path.slice(0, cut)).replace(/\/+$/, '');
}

/** True when two path-like scopes can touch the same file. Free-text or missing scopes never overlap. */
export function scopesOverlap(a: string | undefined, b: string | undefined): boolean {
  const left = parseScope(a);
  const right = parseScope(b);
  if (left.state !== 'checked' || right.state !== 'checked') return false;
  return left.tokens.some((x) => right.tokens.some((y) => {
    const p = scopeRoot(x);
    const q = scopeRoot(y);
    return p === q || p === '' || q === '' || p.startsWith(`${q}/`) || q.startsWith(`${p}/`);
  }));
}

/** Advice for a fast root: the new order's scope against workers that are running now. Never refuses. */
export function fastScopeAdvice(newScope: string | undefined, running: readonly { id: string; scope?: string }[]): string | undefined {
  const clash = running.filter((run) => scopesOverlap(newScope, run.scope));
  if (clash.length === 0) return undefined;
  return `scope overlaps worker${clash.length === 1 ? '' : 's'} ${clash.map((run) => run.id.slice(0, 8)).join(', ')} running now; parallel parts should own different files. Narrow --scope, or order this part --after the other.`;
}

/** `--after` with no matching dependency in the plan: an ordering nobody can explain later. */
export function unplannedAfterAdvice(partId: string | undefined, after: readonly string[] | undefined, parts: readonly Pick<TreePlanPart, 'id' | 'after'>[]): string | undefined {
  if (!after?.length) return undefined;
  const part = partId === undefined ? undefined : parts.find((candidate) => candidate.id === partId);
  if (part?.after?.length) return undefined;
  return `--after serializes this order but the plan records no dependency for it${part ? ` (part "${part.id}" has no after)` : ' (the order has no --part)'}. If the dependency is real, add it to the plan; otherwise drop --after so it runs in parallel.`;
}

/**
 * `@chuyensau`: a part that rests on assumptions is investigated before it is built. The first
 * implement order for such a part waits for a settled `--kind investigate` order on the same part.
 * A failed or cancelled investigation still counts as settled — the gate must never trap a task.
 */
export function deepInvestigateGate(facts: {
  intensity: Intensity | undefined;
  kind: DispatchInput['kind'];
  partId: string | undefined;
  part: Pick<TreePlanPart, 'id' | 'assumptions'> | undefined;
  investigations: readonly { settled: boolean }[];
}): GateVerdict {
  if (facts.intensity !== 'deep' || (facts.kind ?? 'implement') !== 'implement') return ALLOW;
  if (facts.partId === undefined || !facts.part?.assumptions?.length) return ALLOW;
  if (facts.investigations.some((investigation) => investigation.settled)) return ALLOW;
  if (facts.investigations.length > 0) {
    return { allow: false, message: `deep mode: part "${facts.partId}" rests on assumptions and its investigation is still running. Wait for its report, then dispatch the implement order.` };
  }
  return {
    allow: false,
    message: `deep mode: part "${facts.partId}" rests on assumptions (${facts.part.assumptions.slice(0, 2).join('; ')}). Check them first: onni task create "Check the assumptions of ${facts.partId}" --kind investigate --part ${facts.partId} --backend <worker>, then build on what it reports.`,
  };
}

/**
 * `@chuyensau` (docs/design/work-intensity-modes.md §6.4): the order that has an independent
 * reviewer read a large diff the manager accepted on its own reading. The reviewer is a roster
 * worker other than the author when the roster has one; reviewing is read-only, so no scope applies.
 */
export function autoReviewOrder(
  target: Pick<RunRecord, 'id' | 'branch' | 'runner' | 'title' | 'dispatch'>,
  roster: { workers: readonly { runner: string; model?: string | undefined }[] },
): DispatchInput | undefined {
  const reviewer = roster.workers.find((worker) => worker.runner !== target.runner) ?? roster.workers[0];
  if (!reviewer) return undefined;
  const ref = target.branch ?? target.id.slice(0, 8);
  const criteria = target.dispatch?.order?.successCriteria;
  return {
    title: `Review ${ref}`.slice(0, 120),
    objective: `Independently review the work on ${ref} ("${target.title}"). Read its diff against the order${criteria ? ` and its success criteria: ${criteria}` : ''}. Report real defects, missing cases and anything unchecked with evidence; change nothing.`.slice(0, 4000),
    kind: 'review',
    review_of: [ref],
    backend: reviewer.runner as NonNullable<DispatchInput['backend']>,
    ...(reviewer.model ? { model: reviewer.model } : {}),
  };
}
