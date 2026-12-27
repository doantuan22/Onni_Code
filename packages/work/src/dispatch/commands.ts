/**
 * The `onni task` command table — the ONE source for CLI help and for the briefs a manager or a
 * worker reads (plan v2 §5 H5). A command an agent is never told about does not exist for it, so
 * adding, removing or renaming one is a single edit here. Deliberately no feature flag: removing
 * the line from the table is the off switch.
 */
import { RUNNER_IDS } from '../core/agent-runner.ts';
import { assistEnabled, exchangeEnabled } from './assist.ts';
import { MANAGER_ASSIST_COMMANDS_EXTRA_CHARS, MANAGER_COMMANDS_MAX_CHARS, MANAGER_EXCHANGE_COMMANDS_EXTRA_CHARS } from './prompt-budget.ts';

export interface TaskCommand {
  name: string;
  role: 'manager' | 'worker' | 'both';
  /** CLI help text; continuation lines keep their own alignment. */
  usage: string;
  /** The shorter form shown in the brief of the role that may use it. */
  brief?: string;
  /** One-line description for the brief when `brief` is not a full usage line. */
  oneLine: string;
  /** The syntax-only form of the compact manager brief; commands without one are left to `--help`. */
  compact?: string;
  /** Briefed only while its channel is on (`ONNI_EXCHANGE`, `ONNI_MANAGER_ASSIST`); help always lists it. */
  optIn?: 'assist' | 'exchange';
  /** Replaces `brief` while `ONNI_MANAGER_ASSIST=1` also lets a command be asked for. */
  assistBrief?: string;
}

const CREATE_USAGE = `onni task create "<objective>" [--title "…"] [--kind implement|review|investigate] [--review-of <branch|run>]
                  [--scope "…"] [--budget <usd>] [--success "…"] [--evidence "…"] [--tools A,B]
                  [--backend ${RUNNER_IDS.join('|')}] [--model <model>] [--retry-limit <0-3>] [--after "<title or id of an earlier order>" …]
                  [--part <tree plan part id>]`;

const REPORT_USAGE = `onni task report --status done|partial|failed|blocked --result "…" [--evidence "…"]…
                  [--check "<command>=<exit code>"]… [--verdict approve|changes|reject]
                  [--suggestions "…"]… [--confidence <0-1>]
                  [--side-effect "…"]… [--error "…"]… [--next "…"]`;

export const TASK_COMMANDS: readonly TaskCommand[] = [
  {
    name: 'create',
    role: 'manager',
    usage: CREATE_USAGE,
    brief: 'onni task create "<objective>" --backend <worker backend> [--model <model>] [--after "<earlier order title>"] --scope "<files or dirs it may touch>" --success "<how it knows it is done>" [--title "…"] [--budget <usd>] [--evidence "<what it must show>"] [--kind implement|review|investigate] [--review-of <branch or run id>]',
    oneLine: 'hand one independent part to a worker',
    compact: 'create "<objective>" --backend <b> [--model <m>] --scope "<paths>" --success "<done when>" --evidence "<what to show>" [--title "…"] [--after "<order title>"] [--part <id>] [--kind investigate | --kind review --review-of <branch>]',
  },
  {
    name: 'ask',
    role: 'manager',
    usage: 'onni task ask "<question>" [--option "<label>" …] [--timeout <minutes>]   ask the user without stopping your turn',
    brief: 'onni task ask "<question>" [--option "<label>" …] [--timeout <minutes>]   ask the user a decision you cannot make; keep working on other workers while you wait, one question open per task',
    oneLine: 'ask the user a question without stopping your turn',
    compact: 'ask "<question>" [--option "…"] [--timeout <minutes>]',
  },
  {
    name: 'solo',
    role: 'manager',
    usage: 'onni task solo "<why no worker can take it>"   ask the user to allow doing a large job alone',
    brief: 'onni task solo "<why no worker can take it>"   ask the user for a solo exception',
    oneLine: 'ask the user to allow doing a large job alone',
    compact: 'solo "<why no worker can take it>"',
  },
  {
    name: 'ask-manager',
    role: 'worker',
    optIn: 'exchange',
    usage: `onni task ask-manager "<text>" [--kind question|objection|proposal] [--blocking] [--evidence "…"]…
                  [--option "<id>: <title>"]… [--recommend <id>] [--run "<command>"] [--wait <seconds>]
  onni task ask-manager --check <request id> [--wait <seconds>]   wait again for an open request`,
    brief: 'onni task ask-manager "<text>" [--kind objection --evidence "…"] [--kind proposal --option "a: <title>" --option "b: <title>" --recommend a] [--blocking]   raise a question (default), an objection or a proposal with your MANAGER (not the user); onni task ask-manager --check <id> waits for the answer',
    assistBrief: 'onni task ask-manager "<text>" [--kind objection --evidence "…"] [--kind proposal --option "a: <title>" --option "b: <title>" --recommend a] [--blocking] [--run "<command>"]   raise a question (default), an objection or a proposal with your MANAGER (not the user), or have it run a command you cannot; onni task ask-manager --check <id> waits for the answer',
    oneLine: 'ask, object or propose to your manager',
  },
  {
    name: 'requests',
    role: 'manager',
    optIn: 'exchange',
    usage: 'onni task requests                    open questions, objections, proposals and command requests from your workers',
    brief: 'onni task requests   what your workers raised and you have not answered (also in your inbox)',
    oneLine: 'list what workers raised and await an answer',
    compact: 'requests',
  },
  {
    name: 'answer',
    role: 'manager',
    optIn: 'exchange',
    usage: 'onni task answer <request id> "<answer>" [--option <id>] [--decline] | --extend <minutes>   answer, choose or decline what a worker raised; --extend (deep mode) only waits longer',
    brief: 'onni task answer <request id> "<answer>" [--option <id>] [--decline]   --option picks a proposal; never answers a worker ONNI:ASK',
    oneLine: 'answer or decline what a worker raised',
    compact: 'answer <request id> "<answer>" [--option <id>] [--decline]',
  },
  {
    name: 'approve',
    role: 'manager',
    optIn: 'assist',
    usage: 'onni task approve <request id>      run the command a worker asked for, in its worktree',
    brief: 'onni task approve <request id>   run the command recorded in a worker request, in its worktree (5 min); read it first',
    oneLine: "run a worker's requested command in its worktree",
    compact: 'approve <request id>   (runs the recorded command; read it first)',
  },
  {
    name: 'report',
    role: 'worker',
    usage: REPORT_USAGE,
    brief: 'onni task report --status done|partial|failed|blocked --result "<what you did and the state now>" [--evidence "…" …] [--check "npm test=0" …] [--suggestions "…" …] [--confidence 0.8]',
    oneLine: 'report your outcome before you finish',
  },
  {
    name: 'pair',
    role: 'both',
    usage: `onni task pair show [--json]   read authoritative One & One state (manager or worker)
  onni task pair message "<text>" [--kind note|question|answer] [--order <id>] [--reply-to <id>]
  onni task pair propose --question "<question>" --option "<id>:<title>" [--option ...] [--recommendation <id>] [--order <id>]
  onni task pair decide --proposal <id> --outcome chosen|declined [--option <id>] [--note "<note>"]
  onni task pair accept --order <id> [--note "<note>"]   manager only; final checks still required`,
    oneLine: 'read and control the authoritative One & One pair',
  },
  {
    name: 'merge',
    role: 'manager',
    usage: `onni task merge <run id|branch>      (manager, needs "Full quyền manager") merge a worker's branch into yours
  onni task merge --to-base            (manager) bring base into your branch, then fast-forward the local base
  onni task merge --abort              abandon a merge left in progress`,
    brief: 'onni task merge <run id or branch>   merge one worker branch into yours (needs "Full quyền manager")',
    oneLine: 'merge a worker branch, or the base branch, into your own',
    compact: 'merge <worker> | merge --to-base | merge --abort',
  },
  {
    name: 'list',
    role: 'manager',
    usage: 'onni task list                       the tree this task belongs to, with status and cost',
    brief: 'onni task list   the tree this task belongs to, with status and cost',
    oneLine: 'see the tree this task belongs to, with status and cost',
    compact: 'list | peek [<worker>] [--transcript | --diff [<path>]]   (do not poll: reports arrive)',
  },
  {
    name: 'budget',
    role: 'manager',
    usage: "onni task budget                     what is left of this tree's cost, token, time, step and worker ceilings",
    brief: "onni task budget   what is left of this tree's ceilings — ask before a large or late dispatch",
    oneLine: "see what is left of this tree's ceilings",
  },
  {
    name: 'roster',
    role: 'manager',
    usage: `onni task roster                                      show the current manager and workers
  onni task roster add <backend[:model]> [--role <text>] [--tier light|standard|heavy] [--kinds implement,test,explore,review] [--concurrent N]
  onni task roster remove <backend[:model]>       remove a worker from future dispatches`,
    brief: 'onni task roster | roster add <backend[:model]> [--role ...] [--tier ...] [--kinds ...] [--concurrent N] | roster remove <backend[:model]>   manage the live worker roster',
    oneLine: 'show or change the live worker roster',
    compact: 'roster | roster add <backend[:model]> | roster remove <backend[:model]>',
  },
  {
    name: 'peek',
    role: 'manager',
    usage: `onni task peek [<worker id>] [--all] [--tail <1-30>]   a worker's state, changed files and recent lines (read-only)
  onni task peek <worker id> --transcript [--page N]   paginated, redacted transcript (messages and tool calls/results)
  onni task peek <worker id> --diff [<path>]           tracked diff against the worker's fork point (read-only)`,
    brief: 'onni task peek [<worker id>] [--tail N | --transcript [--page N] | --diff [<path>]]   worker status, files and tail, paginated transcript, or tracked diff; --all for list. Peek on silence; do NOT poll',
    oneLine: "see where a worker is, what it changed, its transcript or diff",
  },
  {
    name: 'message',
    role: 'manager',
    usage: 'onni task message <worker id> "<text>"   send a direction to a live or queued worker; does not answer its Guard/ask',
    brief: 'onni task message <worker> "<text>"   direct a live or queued worker; this does not answer its Guard/ask',
    oneLine: 'send a direction to a worker without answering its Guard/ask',
    compact: 'message <worker> "<direction>" | cancel <worker> | redirect <worker> "<instruction>" [--backend <b>]',
  },
  {
    name: 'cancel',
    role: 'manager',
    usage: 'onni task cancel <worker id> [--reason "<reason>"]   stop a live worker and give the manager a blocked report',
    brief: 'onni task cancel <worker> [--reason "..."]   stop a live worker; its blocked report preserves partial work for review',
    oneLine: 'stop a worker and preserve its partial work for review',
  },
  {
    name: 'redirect',
    role: 'manager',
    usage: 'onni task redirect <worker id> "<instruction>" [--backend <backend> [--model <model>]]   re-dispatch the order; name a different roster backend after a provider usage limit',
    brief: 'onni task redirect <worker> "<instruction>" [--backend <backend> [--model <model>]]   re-dispatch the order; change backend after a usage limit',
    oneLine: 'replace a worker with a fresh run using the same order and a new direction',
  },
  {
    name: 'revise',
    role: 'manager',
    usage: 'onni task revise <worker> "<instruction>" [--success "..."] [--scope "..."]   resume settled work; verify and decide again',
    brief: 'onni task revise <worker> "<instruction>" [--success "..."] [--scope "..."]   resume settled work',
    oneLine: 'resume a settled worker in its session and worktree',
    compact: 'revise <settled worker> "<instruction>" [--success ...] [--scope ...]',
  },
  {
    name: 'verify',
    role: 'manager',
    usage: 'onni task verify <worker id> [--only "<command>"]… [--baseline]   run checks in a SETTLED worker\'s worktree; --baseline compares failures to the base (heuristic)',
    brief: 'onni task verify <worker id> [--only "<command>" …] [--baseline]   run checks in a settled worker\'s tree; --baseline shows new failures vs base (heuristic); 3 runs, ~5 min',
    oneLine: "have onni run the repository's checks in a settled worker's worktree",
    compact: 'verify <worker> [--baseline]',
  },
  {
    name: 'heavy',
    role: 'both',
    usage: `onni task heavy -- <command> [args…] [--wait <seconds>]   run a test suite, build or typecheck inside a shared heavy slot
  onni task heavy --status              show the heavy-slot limit, current holders and the queue
  onni task heavy --first <worker id>   (manager) move a waiting worker to the front of the queue`,
    brief: 'onni task heavy -- <command>   wrap any test suite, build or typecheck in a shared heavy slot (waits up to --wait, default 90s; exit 75 "slots busy" = do other work and retry)',
    oneLine: 'run a heavy test/build command inside a shared CPU slot',
    compact: 'heavy -- <command> | heavy --status | heavy --first <worker>',
  },
  {
    name: 'decide',
    role: 'manager',
    usage: 'onni task decide <worker id> accept|leave-out --note "<what you checked>" [--criterion "<n>=met|not-met|unchecked: <how>"]… [--manual]   record your verdict on a settled worker; accept needs a passing verify at its head, or --manual, and a --criterion per success criterion',
    brief: 'onni task decide <worker> accept|leave-out --note "<what you checked>" [--criterion "<n>=met|not-met|unchecked: <how>"] [--manual]   your verdict per settled worker; ONNI:DONE waits for one each',
    oneLine: 'record accept or leave-out for a settled worker',
    compact: 'decide <worker> accept|leave-out --note "<what you checked>" [--criterion "<n>=met|not-met|unchecked: <how>"] [--manual]',
  },
  {
    name: 'conflicts',
    role: 'manager',
    usage: 'onni task conflicts [<worker id>]   ADVISORY: show shared changed files, files outside a path-like scope and trial-merge results; never blocks a merge',
    brief: 'onni task conflicts [<worker id>]   advisory, never blocks: files workers share, files outside path-like scopes, and trial-merge results. Run it before merging and when workers run side by side',
    oneLine: 'see which files workers share and whether a merge would conflict',
    compact: 'conflicts | budget | memory add "<lesson>"',
  },
  {
    name: 'memory',
    role: 'manager',
    usage: 'onni task memory add "<lesson>"   remember one lesson for later tasks in this repository',
    brief: 'onni task memory add "<lesson>"   save a durable lesson (build order, a trap, a convention) for later tasks in this repository; one line',
    oneLine: 'save a lesson for later tasks in this repository',
  },
  {
    name: 'plan',
    role: 'manager',
    usage: `onni task plan show                     the plan you wrote for this tree, restored on every session
  onni task plan set --json '<json>' | @file   replace every part of the plan
  onni task plan update --part <id> --status planned|assigned|done|dropped [--run <id8>]   mark one part`,
    brief: 'onni task plan show | plan set --json @file | plan update --part <id> --status planned|assigned|done|dropped   keep the plan current; create --part <id> marks that part assigned',
    oneLine: 'write, show or update the plan for this task tree',
    compact: 'plan set --json @file | plan update --part <id> --status done|dropped',
  },
  {
    name: 'tree',
    role: 'manager',
    usage: 'onni task tree <run id>              the tree rooted at (or containing) another run',
    brief: 'onni task tree <run id>   the tree rooted at (or containing) another run',
    oneLine: 'see the tree rooted at (or containing) another run',
  },
];

export function taskCommand(name: string): TaskCommand | undefined {
  return TASK_COMMANDS.find((command) => command.name === name);
}

/** The CLI's help block. */
export function taskUsage(commands: readonly TaskCommand[] = TASK_COMMANDS): string {
  return commands.map((command) => `  ${command.usage}`).join('\n');
}

function briefed(command: TaskCommand): boolean {
  if (!command.optIn) return true;
  return assistEnabled() || (command.optIn === 'exchange' && exchangeEnabled());
}

/** Brief lines for one role, in table order. */
export function briefCommands(role: 'manager' | 'worker', commands: readonly TaskCommand[] = TASK_COMMANDS): string {
  return commands
    .filter((command) => (command.role === role || command.role === 'both') && command.brief && briefed(command))
    .map((command) => `  ${assistEnabled() ? command.assistBrief ?? command.brief : command.brief}`)
    .join('\n');
}

/**
 * Cut a prompt block at a LINE boundary: a block that outgrows its budget loses whole tail lines,
 * never half a line, and the blocks around it are untouched (plan v2 §3).
 */
export function clampLines(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const kept: string[] = [];
  let used = 0;
  for (const line of text.split('\n')) {
    const cost = line.length + 1;
    if (used + cost > maxChars) break;
    kept.push(line);
    used += cost;
  }
  return kept.join('\n');
}

/** Syntax lines for the compact manager brief; `merge` is listed only when the user granted it. */
export function compactManagerCommands(options: { fullAccess: boolean; mcp?: boolean }, commands: readonly TaskCommand[] = TASK_COMMANDS): string {
  return commands
    .filter((command) =>
      command.role !== 'worker'
      && command.compact
      && briefed(command)
      && (command.name !== 'merge' || options.fullAccess)
      && !(options.mcp && ['create', 'decide', 'verify'].includes(command.name)))
    .map((command) => `  ${command.compact}`)
    .join('\n');
}

/** The manager's command block, capped by its own budget (§3). */
export function managerCommandsBlock(): string {
  const extra = (exchangeEnabled() || assistEnabled() ? MANAGER_EXCHANGE_COMMANDS_EXTRA_CHARS : 0) + (assistEnabled() ? MANAGER_ASSIST_COMMANDS_EXTRA_CHARS : 0);
  return clampLines(briefCommands('manager'), MANAGER_COMMANDS_MAX_CHARS + extra);
}

/** The worker's command block, capped by its own budget (§3). */
export function workerCommandsBlock(): string {
  return clampLines(briefCommands('worker'), MANAGER_COMMANDS_MAX_CHARS);
}
