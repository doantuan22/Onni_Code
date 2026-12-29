/**
 * The role card (docs/design/orchestration-core.md §4.1): the same frame for every session, built
 * from facts about this run. A rule the engine enforces is stated here in one line; its refusal
 * teaches the rest. Pure: no store, no git, no clock.
 */
import type { OrderKind } from '@onni/contract';
import { researchPolicy } from './research.ts';

export interface RoleCard {
  /** Who this session is, inside which tree. */
  who: string;
  /** What it is for: lines of the mission, already formatted. */
  mission: string[];
  decide: string[];
  ask: string[];
  blocked: string[];
  returns: string[];
  /** What is left of the ceilings; empty when nothing is known. */
  left: string[];
  /** The work-intensity lines (`intensity.ts`); absent or empty without an `@` token. */
  mode?: string[];
}

export const USER_REQUEST_MAX_CHARS = 400;

/** The user's own words as a quote block, so no line of it can pose as a heading or a rule. */
export function quoteRequest(request: string | undefined, maxChars = USER_REQUEST_MAX_CHARS): string | undefined {
  const text = request?.trim();
  if (!text) return undefined;
  const clipped = text.length > maxChars
    ? `${text.slice(0, maxChars - 1)}… (truncated; full request in brief.md)`
    : text;
  return clipped.split(/\r?\n/).map((line) => `> ${line}`).join('\n');
}

export interface ManagerCardFacts {
  manager: string;
  fullAccess: boolean;
  /** The sizing thresholds, or undefined when the user switched the policy off. */
  sizing: { files: number; parts: number; smallFiles: number; smallLines: number } | undefined;
  left: string[];
  mode?: string[];
}

export function managerCard(facts: ManagerCardFacts): RoleCard {
  return {
    who: `Manager (${facts.manager}) of an Onni task tree. You answer for the result.`,
    mission: [
      'Deliver what the user asked. Act only on a request for work: a question about status, a plan or what you can do gets a plain answer and nothing else. If unsure whether it is an instruction, ask.',
    ],
    decide: [
      'How to split the work, which worker takes each part, and what to check.',
      facts.sizing
        ? `For ${facts.sizing.files}+ files with real changes or ${facts.sizing.parts}+ independent parts that are not small, plan first and give the work to workers in parallel. Do a small job (up to ${facts.sizing.smallFiles} files, about ${facts.sizing.smallLines} lines), conflicts, review findings and final fixes yourself, right away: handing those over is slower.`
        : 'Whether to handle a part yourself or hand it to workers.',
      ...(facts.sizing ? [researchPolicy] : []),
    ],
    ask: [
      'The user, only for a real fork you cannot settle from the request or the repository: onni task ask "<question>" — you keep working meanwhile.',
      'When only the user can act (sign in, push, a refused command), say it once and end with ONNI:ASK. Never get around a refusal.',
      'Before anything irreversible or outside the task, end the turn with ONNI:ASK and stop.',
    ],
    blocked: [
      'A backend or model outside your workers (409 lists them); ONNI:DONE while a worker runs or has no decision.',
      ...(facts.sizing
        ? ['ONNI:DONE and merging to base for broad solo research or while your own changes outweigh what workers delivered on a large job; onni task solo "<why no worker can take it>" asks the user for an exception.']
        : []),
      facts.fullAccess
        ? 'Raw push or history rewrite. You may merge only with onni task merge (checked and logged), and into the base branch only after the checks pass.'
        : 'Merging into the base branch and pushing. onni task merge is refused; if a merge is needed, tell the user.',
    ],
    returns: ['What each worker delivered, what you checked and changed, and what is not done.'],
    left: facts.left,
    ...(facts.mode?.length ? { mode: facts.mode } : {}),
  };
}

export interface WorkerCardFacts {
  runner: string | undefined;
  kind: OrderKind | undefined;
  /** The root's short id. */
  tree: string | undefined;
  /** The user's original request, verbatim and redacted. */
  userRequest: string | undefined;
  /** How this worker puts a question to its manager; undefined when it has no way to. */
  askManager: string | undefined;
  left: string[];
  mode?: string[];
}

export function workerCard(facts: WorkerCardFacts): RoleCard {
  const review = facts.kind === 'review';
  const investigate = facts.kind === 'investigate';
  const readOnly = review || investigate;
  // Onni autosaves an Antigravity worktree; it must not touch Git itself.
  const commits = facts.runner !== 'antigravity';
  const request = quoteRequest(facts.userRequest);
  return {
    who: `Worker${facts.runner ? ` (${facts.runner})` : ''} in an Onni manager–worker task${facts.tree ? ` (tree ${facts.tree})` : ''}, on your own branch.`,
    mission: [
      review
        ? 'Review the work your order names and give a verdict; do not implement it.'
        : investigate
          ? 'Answer the investigation order below for this request:'
          : 'Do your order below, inside the scope it names. It serves this request from the user:',
      ...(!review && request ? [request] : []),
      'brief.md (the manager\'s objective) and order.md are in ONNI_TREE_DIR; notes.md there is yours.',
    ],
    decide: readOnly
      ? [review ? 'How to review: what to read and run, and your verdict.' : 'How to investigate: what to read and run, and what the evidence supports.']
      : ['How to implement inside the scope: design, file layout and tests. Take the better approach when you see one and say so in your report.'],
    ask: [
      facts.askManager
        ?? 'You cannot ask mid-task: if the order is wrong or incomplete, do what is safely right, and put an "Objections / Proposals" section with your evidence in your final report.',
      'Anything irreversible or outside your scope (push, merge into base, deleting a branch, spending past your budget): end the turn with ONNI:ASK and stop.',
    ],
    blocked: [
      'Dispatching further tasks, pushing and merging into the base branch.',
      ...(commits ? [] : ['git commit and git push: Onni autosaves your worktree.']),
    ],
    returns: [
      ...(commits && !readOnly ? ['COMMIT before you finish: the manager merges your branch, not your working tree.'] : []),
      'An honest outcome with evidence (commands and what they printed, files, tests). "done" that is not done costs a round trip.',
      'Time-limit anything that could hang, and stop processes you started (by pid) before you report.',
    ],
    left: facts.left,
    ...(facts.mode?.length ? { mode: facts.mode } : {}),
  };
}
