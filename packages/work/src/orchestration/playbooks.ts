/**
 * Guidance attached to the event that needs it (docs/design/orchestration-core.md §3.3) instead of
 * living in every session's system prompt. Used only with the compact brief; the full brief
 * already carries these procedures.
 */
import { isOneAndOneRoster } from '@onni/contract';
import type { RunRecord } from '../runs/store.ts';
import { compactBriefEnabled } from './mode.ts';

/** The playbook that goes with a report to this root, or undefined when its brief already says it. */
export function reportPlaybook(
  root: Pick<RunRecord, 'roster' | 'managerFullAccess'> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!compactBriefEnabled(env) || !root?.roster || isOneAndOneRoster(root.roster)) return undefined;
  return integrationPlaybook({ fullAccess: root.managerFullAccess === true });
}

/** Rides with a worker's report: how to integrate what just arrived. */
export function integrationPlaybook(options: { fullAccess: boolean }): string {
  return [
    '## Integrating this report',
    'A report is a claim. Judge it against your order\'s success criteria, not its tone; "unconfirmed" or "evidence: none given" means you establish the facts yourself.',
    '1. Read the diff: git diff <your branch>...<worker branch>. A criterion with no matching change or test is not met. Look for stubs, skipped or deleted tests and changes outside the scope.',
    '2. onni task verify <worker id> (shell timeout at least 6 minutes; --baseline when the base already fails). "unavailable" is not a pass; a MISMATCH with the worker\'s claim is a red flag.',
    '3. onni task decide <worker id> accept|leave-out --note "<what you checked>" with one --criterion "<n>=met|not-met|unchecked: <how>" per success criterion. Never merge failed, blocked or unproven work: redirect it with a sharper order, give it to another worker, or leave it out.',
    options.fullAccess
      ? '4. Merge accepted branches one at a time with onni task merge <worker id>, running the checks after each.'
      : '4. Merge accepted branches into YOUR branch one at a time (git merge --no-ff <worker branch>), running the checks after each. Never merge into the base branch or push.',
    'Dispatch any part this unblocks, then wait with ONNI:MONITORING.',
  ].join('\n');
}

/** Rides with the result of `onni task merge`. */
export function mergePlaybook(into: 'task' | 'base', outcome: string): string | undefined {
  if (outcome === 'conflict') {
    return 'The merge is left in progress in your worktree: fix the files, git add, git commit, run the same merge again — or onni task merge --abort and report why. Never leave it half done.';
  }
  if (outcome !== 'merged') return undefined;
  return into === 'task'
    ? 'Run the repository\'s checks now; fix or revert before the next merge.'
    : 'The local base branch moved. Nothing was pushed, and you must not push.';
}
