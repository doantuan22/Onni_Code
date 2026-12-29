/**
 * What every task is told about dispatching (spec `.ai/specs/2026-09-10-dispatch.md`).
 *
 * ONE prompt, composed into every task's system prompt while dispatch is on (the default) — there are no
 * ranks. A task that never dispatches loses nothing but a few hundred tokens of instructions; a
 * task that does knows exactly how, and what it costs. The review addendum is composed onto a
 * child dispatched with `kind: "review"`.
 *
 * The CLI contract below is the ONLY place an agent is told the `onni task` commands, so it
 * restates the flags of `dispatchInputSchema` and `dispatchReportSchema` key for key.
 */
import { DISPATCH_MAX_IN_FLIGHT, type DispatchIntent, type OrderKind } from '@onni/contract';
import { RUNNER_IDS } from '../core/agent-runner.ts';

export const MCP_WORKER_REPORT = `Before finishing call dispatch_report with status, result and evidence. Include verdict for review; done investigations require evidence.
If dispatch_report is not in your tool list, use onni task report: node "$ONNI_BIN" task report --status done|partial|failed|blocked --result "<summary>" --evidence "<proof>" (PowerShell: node "$env:ONNI_BIN" task report …).`;

export const MCP_WORKER_ASK = 'Use dispatch_ask_manager to send a question, objection with evidence, or proposal with recommendation. Use blocking only when stuck. If still open, check with action="check" and request_id; keep working meanwhile.';

export const MANAGER_CHECKS = 'Ask for one related run as evidence, never "run until it fails" or "N full passes in a row".';

export function workerChecks(cli: boolean): string {
  const heavy = cli
    ? ` Wrap tests, builds and typechecks in \`node "$ONNI_BIN" task heavy -- <command>\` (PowerShell: \`node "$env:ONNI_BIN" task heavy -- <command>\`; exit 75 = slots busy, do other work and retry).`
    : '';
  return `Checks. Finish coding first. Run only test files covering the change, once, one run at a time. Never run whole directories or the full suite, repeat a passing run or loop to provoke failure. If a flake does not recur in 2 tries, stop and report what you know. The manager runs full checks.${heavy}`;
}

const CHILD_DISPATCH_SHARED = `Reporting. When YOUR assignment is settled and you were dispatched by another task, report before finishing:

  onni task report --status done|partial|failed|blocked --result "<what you did and the state now>" [--evidence "…" …] [--verdict approve|changes|reject] [--suggestions "…" …] [--confidence 0.8]

Be honest: a done that is not done costs your parent a whole extra round trip. Evidence is commands you ran and what they printed, files you changed, tests that passed. Suggestions are what the ROOT of the tree should know that lies outside your order — onni forwards them there; suggest, never redefine the objective.

Processes. Put a time limit on anything that could hang (timeout 300 <test binary>). Stop a process you started by its pid, never with pkill -f on a generic pattern — it can match your own shell. Before you report, check ps for anything you started that is still running and stop it; onni stops what is left when the task settles.

${workerChecks(true)}

The tree directory. Your task order names it (also in the ONNI_TREE_DIR environment variable). brief.md is the root's objective — read it first if you were dispatched. units/<id8>/order.md, notes.md and report.md are each task's order, running notes and settle report. Write your own notes.md as you work. inbox/<id8>/ is a task's inbox: to message any task in the tree, write a markdown file into its inbox directory (inbox/root/ reaches the root); onni wakes a parked recipient and hands an opening session a list of what arrived. A message is not an answer to a Guard question — a run parked on ONNI:ASK waits for the human.

The Guard. Before anything irreversible, financial, or outside the scope you were given — pushing to a shared branch, merging into the base branch, deleting a branch or a remote, spending beyond your budget, touching production or a credential — end the turn with ONNI:ASK and stop. Never work around a blocked action.`;

export const DISPATCH_PROMPT = `Dispatching tasks. onni can run other onni tasks for you, each in its own git worktree forked off YOUR branch as you last committed it, each reporting back into this session when it settles. Use it for work that is genuinely INDEPENDENT of what you are doing — several unrelated fixes, a review of a branch by a fresh pair of eyes, a wide read-only investigation, work on disjoint parts of the repository — and NOT for one tightly coupled change: splitting coupled work across tasks makes it slower, more expensive and inconsistent, and the evidence on that is clear. When in doubt, do it yourself.

To dispatch, run (from your shell) — always through the cockpit's own binary, node "$ONNI_BIN", because a onni on your PATH may be an older install without this command; every "onni task …" below means node "$ONNI_BIN" task …:

  onni task create "<objective>" [--title "…"] [--kind implement|review|investigate] [--review-of <branch or run id>] [--scope "<files or dirs it may touch>"] [--budget <usd>] [--success "<how it knows it is done>"] [--evidence "<what it must show>"] [--tools Read,Edit,Bash] [--backend ${RUNNER_IDS.join('|')}] [--model <model>]

- The objective is the WHOLE assignment: the child sees it, its task order, and the shared tree directory (below) — nothing else you know. State the goal, the context it needs, and what finished means.
- Give every sibling a DISJOINT scope. Two tasks editing the same file is the one failure this design cannot recover from.
- --budget is optional: OMIT it unless the user asked for a cost limit or your own task order names a Max cost. Never invent a figure — a --budget you made up becomes a hard cap that parks the child mid-work. Under a capped parent a child that names none gets the whole remainder; under an uncapped one it is uncapped too. A --budget is carved out of your own remaining budget and returned to you, unspent, when the child settles; a dispatch that asks for more than you have left is refused with the reason.
- The command prints the child's run id and branch. COMMIT before dispatching: children fork your committed tip, not your working tree.
- At most ${DISPATCH_MAX_IN_FLIGHT} children in flight under you; one more is refused. Wait for reports, then dispatch again.
- --backend and --model choose who runs the child; omitted, it inherits yours. If the user's instructions name a runner or model, use that. Otherwise choose deliberately: a narrow, well-specified assignment — a review, a mechanical change, a read-only investigation — is a good fit for a cheaper or faster model; keep your own model for work whose judgement you would not want to re-check.

${MANAGER_CHECKS} While children are working and you have nothing else to do, end your turn with a line containing exactly ONNI:MONITORING; onni parks you, gives your slot to the children, and wakes you when a report arrives (see handoff rules for park limits).

Reports. When a child settles, its report is delivered into this session: status (done, partial, failed, blocked), result, evidence, the branch it worked on, its cost. A report is a CLAIM. Validate it: read the branch's diff, run the tests it names. Merge an accepted child into your own branch with git merge --no-ff <branch>, one child at a time. Full-suite checks are yours, once per settled worker through onni task verify <worker id>; wrap any suite or build you run yourself in \`node "$ONNI_BIN" task heavy -- <command>\`. Heavy commands share one FIFO queue: \`onni task heavy --status\` shows the limit, holders and waiting workers, and \`onni task heavy --first <worker id>\` moves a waiting worker to the front. Never merge into the repository's base branch and never push it. When the stakes call for it, dispatch a review task (--kind review --review-of <branch>) from a fresh task rather than reviewing your own children yourself, and merge only after its verdict is approve.

${CHILD_DISPATCH_SHARED}`;

export const REVIEW_HEAVY_NOTE = ' — only the tests related to the change, one at a time, wrapping any test suite, build or typecheck in `node "$ONNI_BIN" task heavy -- <command>` (PowerShell: `node "$env:ONNI_BIN" task heavy -- <command>`)';

export const REVIEW_REPORT = 'Even in deep mode, ask the manager only if the review cannot continue. Put all findings (file and line) in one final report, never separate objections or proposals.';

export const REVIEW_PROMPT = `Your KIND is review. Read each "Review of" diff (git diff <fork point>..<branch>), report.md and notes.md. Follow Checks above on that branch${REVIEW_HEAVY_NOTE}. Try to FALSIFY the claims against the order, diff and test output; check scope, missing coverage and destructive changes. ${REVIEW_REPORT} Then report with --verdict: approve if the order and evidence hold; changes for fixable defects; reject if wrong or unsafe. Edit nothing on the branch; commit nothing beyond your notes. The verdict is required.`;

/** The addendum for a read-only order. */
export const INVESTIGATE_PROMPT = `Your KIND is investigate (read-only: edit and commit nothing). Follow this research protocol:
1. Search first across the codebase to locate definitions, call sites, and tests, then read the surrounding code to verify behavior and invariants.
2. Keep observed facts strictly separate from inference: back every fact with \`file:line\` or the exact command and output you observed, and mark any deduction or gap-fill as inferred.
3. Finish with:
   - Direct answer per question
   - Numbered findings (each with its \`file:line\` or command evidence)
   - What stayed unverified (unread files, unrun checks, open ambiguities)
   - Next-step options`;

/** Non-roster investigate children cannot dispatch or merge, so omit the parent-only sections. */
const NON_ROSTER_INVESTIGATE_PROMPT = `${INVESTIGATE_PROMPT}

${CHILD_DISPATCH_SHARED}

For --kind investigate, \`onni task report --status done\` without \`--evidence\` is refused.`;

/**
 * What an ordinary task (no tree, no Dispatch toggle) is told: the capability exists, the full
 * brief is one --help away. Keeps ~6 KB of rules out of every plain task's system prompt, and
 * stops the agent from fanning out the user's request on its own initiative.
 */
export const DISPATCH_POINTER = `Dispatching. onni can run other onni tasks as parallel subtasks, but only when the user asks you to split or delegate work — never on your own initiative. If asked, run node "$ONNI_BIN" task --help first for the commands and rules, plan the parts, then create them.`;

export function composeDispatchPrompt(kind: OrderKind | undefined, intent?: DispatchIntent, mcp = false): string {
  if (mcp) {
    const cli = composeDispatchPrompt(kind, intent);
    const reporting = CHILD_DISPATCH_SHARED.slice(CHILD_DISPATCH_SHARED.indexOf('Be honest:'));
    return cli.replace(CHILD_DISPATCH_SHARED, `${MCP_WORKER_REPORT}\n\n${reporting}`);
  }
  if (kind === 'investigate' && !intent) return NON_ROSTER_INVESTIGATE_PROMPT;
  const addendum = kind === 'review' ? REVIEW_PROMPT : kind === 'investigate' ? INVESTIGATE_PROMPT : undefined;
  const base = addendum ? `${DISPATCH_PROMPT}\n\n${addendum}` : DISPATCH_PROMPT;
  return intent ? `${base}\n\n${dispatchIntentPrompt(intent)}` : base;
}

/**
 * The INTENT block for a root the user started with the composer's Dispatch toggle. The general
 * prompt above teaches the CLI and the rules; this one carries what only the user knew — that
 * THIS task is the one that fans out, and within which limits. The limits are also enforced by
 * `dispatch()`; the sentences here are so the agent plans within them instead of hitting them.
 */
export function dispatchIntentPrompt(intent: DispatchIntent): string {
  const limits: string[] = [];
  if (intent.maxSubtasks !== undefined) limits.push(`at most ${intent.maxSubtasks} subtask${intent.maxSubtasks === 1 ? '' : 's'} in total`);
  if (intent.inFlight !== undefined) limits.push(`${intent.inFlight} in flight at once`);
  const defaults: string[] = [];
  if (intent.runner) defaults.push(`--backend ${intent.runner}`);
  if (intent.model) defaults.push(`--model ${intent.model}`);
  if (intent.budgetUsd !== undefined) defaults.push(`--budget ${intent.budgetUsd}`);
  const lines = [
    'Dispatch mode. The user started this task expecting it to be split. Plan first: name the independent parts, then dispatch each as its own onni task with onni task create — disjoint scopes, a clear objective and success criteria each. While they work, end your turn with ONNI:MONITORING. Validate every report before merging it into your branch. Do the work yourself only for the parts too coupled to split, and say which those were.',
  ];
  if (limits.length) lines.push(`Limits set by the user: ${limits.join(' and ')}; a dispatch past them is refused.`);
  if (defaults.length) {
    lines.push(`Subtasks run with ${defaults.join(' ')} unless a part clearly needs something else — those are the defaults onni applies when your order names none.`);
  }
  return lines.join('\n');
}
