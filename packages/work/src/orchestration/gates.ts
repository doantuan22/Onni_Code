/**
 * The orchestration gates (docs/design/orchestration-core.md §4): facts in, "let it through" or
 * "refused, and here is the next step" out. Pure — the engine gathers the facts and delivers the
 * message. A gate fires on what happened (an order, changed files), never on guessed intent.
 */
import type { DispatchInput, PairOrder, PairState } from '@onni/contract';
import { isTerminalStatus, sameHead, statusToReportStatus } from '../dispatch/engine.ts';
import type { RunRecord } from '../runs/store.ts';
import { managerDoingComplexAlone } from '../workflows/manager-worker.ts';
import { openCriteria } from './criteria.ts';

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
export function pairIdleGate(changed: readonly string[] | undefined): GateVerdict {
  if (changed === undefined) {
    return { allow: false, message: 'One & One cannot end this task: the shared checkout could not be read, so onni cannot tell that nothing changed. Check git status, then end the turn again.' };
  }
  if (changed.length === 0) return ALLOW;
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
