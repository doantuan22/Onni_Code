/**
 * What a roster session is told, chosen from facts the engine gathered
 * (docs/design/orchestration-core.md §4). Pure: no store, no git, no clock. The seat decides the
 * brief; every variation by backend or by ability lives behind this one function.
 */
import { isOneAndOneRoster, type Intensity, type OrderKind, type PairOrder, type Roster } from '@onni/contract';
import { oneAndOneManagerPrompt, oneAndOneWorkerPrompt } from '../dispatch/pair-prompts.ts';
import { MANAGER_SCORECARD_PROMPT_MAX_CHARS, PROMPT_MAX_CHARS } from '../dispatch/prompt-budget.ts';
import { compactManagerCommands, workerCommandsBlock } from '../dispatch/commands.ts';
import { MCP_WORKER_ASK, MCP_WORKER_REPORT } from '../dispatch/prompts.ts';
import { assistEnabled, exchangeEnabled } from '../dispatch/assist.ts';
import { INVESTIGATE_PROMPT } from '../dispatch/prompts.ts';
import {
  ANTIGRAVITY_DENIAL_RULE,
  complexityFor,
  describeWorker,
  expiredAskBlock,
  managerPrompt,
  memoryBlock,
  planBlock,
  remainingLines,
  reviewAddendum,
  rosterLines,
  workerPrompt,
  type ManagerSessionContext,
  type RemainingBudget,
} from '../workflows/manager-worker.ts';
import { managerCard, workerCard, type RoleCard } from './contract.ts';
import { intensityLines, intensitySection } from './intensity.ts';
import { compactBriefEnabled } from './mode.ts';

export interface WorkerSeat {
  mcp?: boolean;
  kind: OrderKind | undefined;
  runner: string | undefined;
  /** The current order of a One & One worker; a roster worker has none. */
  pairOrder?: PairOrder | null | undefined;
  /** The root's short id, the user's original request (redacted) and what is left, for the card. */
  tree?: string | undefined;
  userRequest?: string | undefined;
  left?: string | undefined;
  /** The root's `@nhanh` / `@chuyensau`; absent renders the brief exactly as before. */
  intensity?: Intensity | undefined;
}

export interface ManagerSeat {
  mcp?: boolean;
  roster: Roster;
  left: RemainingBudget;
  complexityPolicy: boolean;
  fullAccess: boolean;
  context: ManagerSessionContext;
  /** The formatted worker history, '' when no worker has enough of it. */
  scorecard: string;
  intensity?: Intensity | undefined;
}

export function renderWorkerBrief(seat: WorkerSeat, env: NodeJS.ProcessEnv = process.env): string {
  if (seat.pairOrder) return oneAndOneWorkerPrompt(seat.pairOrder) + (seat.mcp ? `\n${MCP_WORKER_REPORT}` : '');
  if (compactBriefEnabled(env)) return compactWorkerBrief(seat, env);
  const section = intensitySection('worker', seat.intensity);
  const prompt = workerPrompt(seat.kind, seat.runner, seat.mcp, env);
  return section ? `${prompt}

${section}` : prompt;
}

export function renderManagerBrief(seat: ManagerSeat, env: NodeJS.ProcessEnv = process.env): string {
  if (isOneAndOneRoster(seat.roster)) return oneAndOneManagerPrompt(seat.roster.workers[0]!, seat.complexityPolicy);
  const brief = compactBriefEnabled(env) ? compactManagerBrief(seat) : managerPrompt(seat.roster, seat.left, {
    complexityPolicy: seat.complexityPolicy,
    fullAccess: seat.fullAccess,
    context: seat.context,
  });
  const section = compactBriefEnabled(env) ? '' : intensitySection('manager', seat.intensity);
  return withScorecard(section ? `${brief}

${section}` : brief, seat.scorecard);
}

export function renderCard(card: RoleCard): string {
  const section = (title: string, lines: readonly string[]) =>
    lines.length ? `### ${title}\n${lines.map((line) => (line.startsWith('> ') ? line : `- ${line}`)).join('\n')}` : '';
  return [
    `## Your role\n${card.who}`,
    section('Your job', card.mission),
    section('You decide', card.decide),
    section('You must ask', card.ask),
    section('Onni refuses', card.blocked),
    section('You hand back', card.returns),
    section('Work mode', card.mode ?? []),
    card.left.length ? `### What is left\n${card.left.join('\n')}` : '',
  ].filter(Boolean).join('\n\n');
}

function compactManagerBrief(seat: ManagerSeat): string {
  const { roster, context } = seat;
  const sizing = complexityFor(seat.intensity);
  const card = managerCard({
    manager: describeWorker(roster.manager),
    fullAccess: seat.fullAccess,
    sizing: seat.complexityPolicy ? { files: sizing.complexMinFiles, parts: sizing.complexMinParts } : undefined,
    left: [remainingLines(seat.left)],
    mode: intensityLines('manager', seat.intensity),
  });
  const traits = roster.workers.some((w) => w.tier || w.kinds?.length)
    ? '\nMatch a part to tier (heavy = hard or multi-file, light = mechanical) and to what the worker suits.'
    : '';
  const workers = `## Your workers\n${rosterLines(roster, context.antigravityLevel)}${traits}\nThe live roster is authoritative. Do not give test, build, or lint verification work to a worker without verification command grants.`;
  const commands = seat.mcp
    ? `## Commands\nUse MCP tools dispatch_create, dispatch_inspect, dispatch_verify (poll by target; rerun:true for fresh checks), dispatch_decide; if missing, run node "$ONNI_BIN" task create|decide|verify.\nOther commands run as node "$ONNI_BIN" task <command>; --help lists every flag.\n${compactManagerCommands({ fullAccess: seat.fullAccess, mcp: true })}`
    : `## Commands\nRun as node "$ONNI_BIN" task <command>; --help lists every flag.\n${compactManagerCommands({ fullAccess: seat.fullAccess })}`;
  const working = `## Orders and waiting
- A worker sees its order and the tree directory, nothing else you know: give the goal, the context and what finished means. An implement order needs --scope, --success and --evidence.
- Concurrent edits need separate scopes; a part that needs an earlier result gets --after.
- Leave --budget out unless the user asked for a cost limit.
- Missing facts: dispatch --kind investigate (read-only, findings with evidence, no decision needed).
- Send every ready part in the same turn, then end with a line containing exactly ONNI:MONITORING. Never poll or sleep. Reports arrive with their integration steps.
- Heavy commands (\`onni task heavy -- <command>\`) share one FIFO queue: workers run only change-related tests, one at a time; full-suite checks are yours, once, via \`onni task verify\`. \`onni task heavy --status\` shows it; \`--first <worker>\` moves a waiting worker up.
- Onni commits your uncommitted work before a worker forks the tip of your branch.${assistEnabled() || exchangeEnabled() ? '\n- A worker may question, object or propose: it arrives in your inbox; answer each one.' : ''}`;
  const notes = `${memoryBlock(context.memory)}${planBlock(context.plan)}${expiredAskBlock(context.expiredAsk)}`.trimEnd();
  return [renderCard(card), workers, commands, working, notes].filter(Boolean).join('\n\n');
}

/** How a roster worker asks its manager; Antigravity has no CLI to ask with. */
function askManagerLine(runner: string | undefined): string | undefined {
  if (runner === 'antigravity' || (!assistEnabled() && !exchangeEnabled())) return undefined;
  const command = assistEnabled() ? ' It can also run a command you may not (--run).' : '';
  return `Your manager, with onni task ask-manager: a question, an objection with evidence, or options with your recommendation (3 per order; --blocking only when nothing else can proceed).${command} Keep working meanwhile.`;
}

function compactWorkerBrief(seat: WorkerSeat, env: NodeJS.ProcessEnv): string {
  const card = workerCard({
    runner: seat.runner,
    kind: seat.kind,
    tree: seat.tree,
    userRequest: seat.userRequest,
    askManager: seat.mcp ? (assistEnabled(env) || exchangeEnabled(env) ? MCP_WORKER_ASK : undefined) : askManagerLine(seat.runner),
    left: seat.left ? [`${seat.left}; you cannot dispatch.`] : [],
    mode: intensityLines('worker', seat.intensity),
  });
  const investigateEvidence = seat.kind === 'investigate' && seat.runner !== 'antigravity'
    ? '\nFor --kind investigate, `onni task report --status done` without `--evidence` is refused.'
    : '';
  const report = seat.runner === 'antigravity'
    ? `## Finishing\nDo not look up environment variables or run a report command: end with a plain final text summary${seat.kind === 'review' ? ' that states your verdict and findings' : ''}. Onni builds the manager's report from the run.\n${ANTIGRAVITY_DENIAL_RULE}`
    : seat.mcp ? `## Finishing\n${MCP_WORKER_REPORT}`
    : `## Finishing\nRun as node "$ONNI_BIN" task <command>:\n${workerCommandsBlock()}${investigateEvidence}`;
  const heavy = seat.runner === 'antigravity'
    ? ''
    : `## Heavy work\nRun only tests related to your change, one at a time; wrap any test suite, build or typecheck in \`onni task heavy -- <command>\` (it waits for a shared slot; exit 75 = slots busy, do other work and retry). Full-suite checks are your manager's, once, via \`onni task verify\`.`;
  const review = seat.kind === 'review' ? reviewAddendum(seat.runner) : seat.kind === 'investigate' ? INVESTIGATE_PROMPT : '';
  return [renderCard(card), report, heavy, review].filter(Boolean).join('\n\n');
}

/** The history is advice: it is dropped whole when it, or the brief with it, would exceed its budget. */
function withScorecard(brief: string, scorecard: string): string {
  if (!scorecard) return brief;
  const block = `\n\n## Worker scorecard (settled work, last 30 days)\n${scorecard}`;
  return block.length <= MANAGER_SCORECARD_PROMPT_MAX_CHARS && brief.length + block.length <= PROMPT_MAX_CHARS
    ? `${brief}${block}`
    : brief;
}
