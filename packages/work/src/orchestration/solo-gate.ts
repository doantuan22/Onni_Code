import { isOneAndOneRoster } from '@onni/contract';
import type { RunRecord } from '../runs/store.ts';
import { COMPLEXITY, isLargeSoloChange } from '../workflows/manager-worker.ts';
import type { OwnWorkFacts, OwnWorkInput } from './own-work.ts';

export function soloEligible(run: RunRecord | undefined, enabled: boolean): run is RunRecord & Required<Pick<RunRecord, 'roster'>> {
  return !!(enabled && run?.roster?.workers.length && !isOneAndOneRoster(run.roster)
    && !run.dispatch?.parentRunId && (!run.dispatch || run.dispatch.rootRunId === run.id));
}

export function soloWorkers(runs: readonly RunRecord[], rootId: string): OwnWorkInput['workers'] {
  return runs.flatMap(({ id, dispatch, branchCleanup, branch }) => {
    if (id === rootId || dispatch?.rootRunId !== rootId || dispatch.investigate ||
      dispatch.kind === 'review' || dispatch.decision?.decision === 'leave-out') return [];
    const tip = branchCleanup?.status === 'deleted' ? branchCleanup.tip : branch;
    // The branch may be deleted a moment before `branchCleanup` says so; the accepted head still names the work.
    return tip ? [{ id, tip, fork: dispatch.forkCommit, accepted: dispatch.decision?.headCommit }] : [];
  });
}

export const ALLOW_SOLO = 'Allow the manager to do it';
export const HAND_OVER = 'Hand it to workers';
export const PENDING_MERGE = 'Finish or abort the merge before marking the task done.';

export function capacityException(remaining: number) {
  return {
    breach: false as const,
    note: remaining <= 0 ? 'No worker can take work: subtask limit reached.' : 'No worker can take work: all worker accounts are on hold.',
  };
}

export function soloGate(run: RunRecord, facts: OwnWorkFacts | undefined, remaining: number, held: boolean):
  { breach: false; note?: string } | { breach: true; message: string; warn: boolean } {
  if (!facts) return { breach: false, note: 'Could not measure manager and worker changes.' };
  const { own, delivered } = facts;
  if (run.dispatch?.solo?.approvedAt || own.lines <= delivered.lines ||
    !isLargeSoloChange(own.files, own.lines)) return { breach: false };
  if (remaining <= 0 || held) return capacityException(remaining);
  const warned = run.dispatch?.solo?.warnedLines;
  return {
    breach: true,
    warn: warned === undefined || own.lines >= warned + COMPLEXITY.warnLines,
    message: `Large solo job. Manager: ${own.files} files, ${own.lines} lines; merged workers: ${delivered.lines} lines. Finish the edit in hand, then give the remaining parts to workers. If nothing is left to hand over, or no worker can take it, ask the user with onni task solo "<reason>".`,
  };
}
