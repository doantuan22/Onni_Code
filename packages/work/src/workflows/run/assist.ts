/**
 * The worker–manager exchange: a worker raises a question, objection or proposal (default on,
 * `ONNI_EXCHANGE=0`), or with `ONNI_MANAGER_ASSIST=1` asks for a command to be run. It never answers
 * a Guard (`ONNI:ASK`): that stays with the human. The worker's CLI long-polls; when it has stopped
 * waiting the answer is steered into the worker's session instead.
 */
import { existsSync } from 'node:fs';
import {
  ASSIST_EXTENSIONS_MAX,
  ASSIST_WAIT_MAX_SECONDS,
  isOneAndOneRoster,
  type AssistAnswerInput,
  type AssistCreateInput,
  type AssistExtendInput,
  type AssistKind,
  type AssistRequest,
} from '@onni/contract';
import { BASH_MISSING_MESSAGE } from '../../core/bash-path.ts';
import { requireRootManager } from '../../dispatch/access.ts';
import {
  assistCommandRefusal,
  assistEnabled,
  assistInboxBody,
  assistWorkerNotice,
  clampOutput,
  deniedCommandOf,
  exchangeEnabled,
  isAssistId,
  listAssist,
  newAssistRequest,
  readAssist,
  saveAssist,
  waitForAssistChange,
  type NewAssist,
} from '../../dispatch/assist.ts';
import { isTerminalStatus } from '../../dispatch/engine.ts';
import {
  endExchange,
  exchangeCapRefusal,
  exchangeDeadline,
  exchangeLabel,
  exchangeRules,
  isExchangeKind,
  isExpired,
  unansweredBlock,
  type ExchangeEnd,
} from '../../orchestration/exchange.ts';
import { appendLedger, inboxName, writeInboxMessage } from '../../dispatch/tree-fs.ts';
import { buildVerifyEnv } from '../../dispatch/verify.ts';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import { notifyTreeInboxes } from './manager-state.ts';
import type { ManagerStateContext, VerifyDependencies } from './internal-types.ts';

type Denied = { denied: string; status: 400 | 403 | 404 | 409 };

/** One command at most this long; a check that needs more is `onni task verify`'s job. */
export const ASSIST_RUN_TIMEOUT_MS = 5 * 60_000;
/** Denied-command notices per worker, so a looping agent cannot flood the manager's inbox. */
const DENIED_PER_WORKER_MAX = 12;

export interface AssistContext {
  store: RunStore;
  dataDir: string;
  verifyDeps: VerifyDependencies;
  managerState: ManagerStateContext;
  /** Steer text into a worker's live session; false when it cannot take it. */
  deliverToWorker: (runId: string, text: string) => boolean;
  /** Request ids a CLI is currently waiting on, and ones whose command is executing. */
  waiting: Map<string, number>;
  executing: Set<string>;
  /** The run still has a live session; its settle report has not been written yet. */
  isLive: (runId: string) => boolean;
}

function treeOf(ctx: AssistContext, worker: RunRecord | undefined): { root: RunRecord } | Denied {
  if (!worker?.dispatch?.parentRunId) return { denied: 'only a worker of a manager–worker task can use manager assist', status: 403 };
  const root = ctx.store.getRun(worker.dispatch.rootRunId);
  const access = requireRootManager(root, 'receive worker requests');
  if (!access.ok || !root) return { denied: 'this task has no manager to ask', status: 409 };
  return { root };
}

/** Something may be raised at all: the exchange (default) or the opt-in assist. */
function channelOpen(env: NodeJS.ProcessEnv): boolean {
  return exchangeEnabled(env) || assistEnabled(env);
}

function disabled(): Denied {
  return { denied: 'worker requests are off (ONNI_EXCHANGE=0)', status: 409 };
}

function commandsDisabled(): Denied {
  return { denied: 'running a command for a worker is off (set ONNI_MANAGER_ASSIST=1 and restart the cockpit)', status: 409 };
}

/** `@chuyensau`: requests that arrive within this window reach the manager as ONE inbox delivery. */
export const DEEP_BATCH_WINDOW_MS = 1_500;
const pendingBatches = new Map<string, NodeJS.Timeout>();

function notifyManager(ctx: AssistContext, root: RunRecord, worker: RunRecord, request: AssistRequest): void {
  try {
    const label = isExchangeKind(request.kind) ? exchangeLabel(request.kind) : 'command request';
    const deep = root.intensity === 'deep';
    // The marker lets the digest put what holds a worker up first (§6.2.3); only a deep root writes it.
    const subject = `${deep && request.blocking ? 'Blocking ' : ''}${label[0]!.toUpperCase()}${label.slice(1)} from ${worker.title ?? worker.id.slice(0, 8)}`;
    writeInboxMessage(ctx.dataDir, root.id, inboxName(root.id, root.id), {
      from: worker.id,
      subject,
      body: assistInboxBody(request, worker.title ?? worker.id.slice(0, 8)),
    });
    appendLedger(ctx.dataDir, root.id, { type: 'assist-request', runId: worker.id, requestId: request.id, kind: request.kind });
    if (!deep) {
      notifyTreeInboxes(ctx.managerState, root.id, worker.id);
    } else if (!pendingBatches.has(root.id)) {
      const timer = setTimeout(() => {
        pendingBatches.delete(root.id);
        try { notifyTreeInboxes(ctx.managerState, root.id, worker.id); } catch { /* the inbox files are the source of truth */ }
      }, DEEP_BATCH_WINDOW_MS);
      timer.unref?.();
      pendingBatches.set(root.id, timer);
    }
  } catch {
    // best effort: the request file is the source of truth
  }
}

function create(ctx: AssistContext, worker: RunRecord, root: RunRecord, input: Omit<NewAssist, 'workerId'>): AssistRequest | Denied {
  const request = newAssistRequest({ workerId: worker.id, ...input });
  if (!saveAssist(ctx.dataDir, root.id, request)) return { denied: 'could not record the request (read-only data directory)', status: 409 };
  const did = request.kind === 'denied'
    ? 'was refused a command'
    : request.kind === 'run'
      ? 'asked the manager to run a command'
      : `${request.blocking ? 'is blocked on' : 'raised'} ${request.kind === 'objection' ? 'an' : 'a'} ${request.kind}`;
  ctx.store.appendEvent(root.id, { type: 'note', message: `worker ${worker.id.slice(0, 8)} ${did} (request ${request.id})` });
  notifyManager(ctx, root, worker, request);
  return request;
}

/** `POST /runs/:id/assist` — the worker asks. */
export function createAssistFor(ctx: AssistContext, workerId: string, input: AssistCreateInput, env: NodeJS.ProcessEnv): { request: AssistRequest } | Denied {
  if (!channelOpen(env)) return disabled();
  if (input.command && !assistEnabled(env)) return commandsDisabled();
  const worker = ctx.store.getRun(workerId);
  const tree = treeOf(ctx, worker);
  if ('denied' in tree) return tree;
  const kind: AssistKind = input.command ? 'run' : input.kind ?? 'question';
  if (tree.root.roster && isOneAndOneRoster(tree.root.roster) && (!assistEnabled(env) || kind === 'objection' || kind === 'proposal')) {
    return { denied: 'a One & One task talks through onni task pair message and onni task pair propose', status: 409 };
  }
  if (worker!.status !== 'running') return { denied: `worker is ${worker!.status}; only a running worker can ask`, status: 409 };
  sweepTreeAssist(ctx, tree.root.id);
  const mine = listAssist(ctx.dataDir, tree.root.id).filter((request) => request.workerId === workerId);
  const rules = exchangeRules(tree.root.intensity);
  if (mine.filter((request) => request.state === 'open' && request.kind !== 'denied').length >= rules.openPerWorkerMax) {
    return { denied: `${rules.openPerWorkerMax} requests are already open; wait for the manager to resolve one`, status: 409 };
  }
  if (isExchangeKind(kind)) {
    const capped = exchangeCapRefusal(mine, rules);
    if (capped) return { denied: capped, status: 409 };
  }
  if (input.command) {
    const refusal = assistCommandRefusal(input.command);
    if (refusal) return { denied: refusal, status: 409 };
  }
  const blocking = () => input.blocking === true && !rules.forceNonBlocking;
  const safe = (text: string) => ctx.store.redactRunText(workerId, text);
  const made = create(ctx, worker!, tree.root, {
    kind,
    text: safe(input.text),
    ...(input.command ? { command: input.command } : {}),
    ...(isExchangeKind(kind) ? { blocking: blocking(), expiresAt: exchangeDeadline(Date.now(), blocking(), rules) } : {}),
    ...(input.evidence ? { evidence: input.evidence.map(safe) } : {}),
    ...(input.options ? { options: input.options.map(option => ({
      ...option,
      title: safe(option.title),
      ...(option.detail ? { detail: safe(option.detail) } : {}),
    })) } : {}),
    ...(input.recommendation ? { recommendation: input.recommendation } : {}),
  });
  return 'denied' in made ? made : { request: made };
}

function settled(worker: RunRecord | undefined): boolean {
  if (!worker) return true;
  // A run holding its own unanswered Guard question has not ended: the user may still resume it.
  if (worker.awaitingAnswerSince !== undefined && worker.dispatch?.pendingAsk) return false;
  return isTerminalStatus(worker.status);
}

function end(ctx: Pick<AssistContext, 'store' | 'dataDir'>, rootId: string, request: AssistRequest, why: ExchangeEnd, now: number): AssistRequest | undefined {
  const ended = endExchange(request, why, now);
  if (!saveAssist(ctx.dataDir, rootId, ended)) return undefined;
  appendLedger(ctx.dataDir, rootId, { type: 'assist-resolved', runId: request.workerId, requestId: request.id, state: ended.state });
  return ended;
}

/** Every way an open item stops waiting without an answer: its worker ended, its manager ended, or time ran out. */
export function sweepTreeAssist(ctx: AssistContext, rootId: string, now: number = Date.now()): void {
  const root = ctx.store.getRun(rootId);
  for (const request of listAssist(ctx.dataDir, rootId)) {
    if (request.state !== 'open') continue;
    // A worker still in its slot reports from `dropActive`, which reads these items first.
    const why: ExchangeEnd | undefined = settled(ctx.store.getRun(request.workerId)) && !ctx.isLive(request.workerId)
      ? 'worker-ended'
      : !root || isTerminalStatus(root.status)
        ? 'manager-gone'
        : isExpired(request, now) ? 'expired' : undefined;
    if (!why) continue;
    const ended = end(ctx, rootId, request, why, now);
    if (!ended || why === 'worker-ended') continue;
    ctx.store.appendEvent(rootId, { type: 'note', message: `request ${request.id} from worker ${request.workerId.slice(0, 8)} ${ended.state} without an answer` });
    handBack(ctx, ended);
  }
}

/** The periodic pass over every tree with a live worker; nothing else fires when a deadline passes. */
export function sweepAssist(ctx: AssistContext, now: number = Date.now()): void {
  const roots = new Set<string>();
  for (const run of ctx.store.listRuns()) {
    if (run.dispatch?.parentRunId && !isTerminalStatus(run.status)) roots.add(run.dispatch.rootRunId);
  }
  for (const rootId of roots) sweepTreeAssist(ctx, rootId, now);
}

/** A worker settled: what it raised and nobody answered goes into its report, and every open item closes. */
export function settleAssist(ctx: Pick<AssistContext, 'store' | 'dataDir'>, rootId: string, workerId: string, now: number = Date.now()): string | undefined {
  const open = listAssist(ctx.dataDir, rootId).filter((request) => request.workerId === workerId && request.state === 'open');
  const raised = unansweredBlock(open);
  for (const request of open) end(ctx, rootId, request, 'worker-ended', now);
  return raised;
}

/** `GET /runs/:id/assist/:requestId` — the worker waits up to `waitSeconds` for the manager. */
export async function waitAssistFor(
  ctx: AssistContext,
  workerId: string,
  requestId: string,
  waitSeconds: number,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ request: AssistRequest } | Denied> {
  if (!channelOpen(env)) return disabled();
  const worker = ctx.store.getRun(workerId);
  const tree = treeOf(ctx, worker);
  if ('denied' in tree) return tree;
  if (!isAssistId(requestId)) return { denied: 'no such request', status: 404 };
  const deadline = Date.now() + Math.min(Math.max(0, waitSeconds), ASSIST_WAIT_MAX_SECONDS) * 1000;
  ctx.waiting.set(requestId, (ctx.waiting.get(requestId) ?? 0) + 1);
  try {
    for (;;) {
      const current = readAssist(ctx.dataDir, tree.root.id, requestId);
      if (current && isExpired(current, Date.now())) sweepTreeAssist(ctx, tree.root.id);
      const request = readAssist(ctx.dataDir, tree.root.id, requestId);
      if (!request || request.workerId !== workerId) return { denied: 'no such request', status: 404 };
      if (request.state !== 'open' || Date.now() >= deadline || signal?.aborted) return { request };
      // Registered in the same tick as the read above, so a write cannot slip between them. The
      // timer is the safety net: the wait's own deadline, or the item's expiry, whichever is first.
      const expires = request.expiresAt ? Date.parse(request.expiresAt) : Number.POSITIVE_INFINITY;
      await waitForAssistChange(requestId, Math.min(deadline, expires) - Date.now() + 5, signal);
    }
  } finally {
    const left = (ctx.waiting.get(requestId) ?? 1) - 1;
    if (left > 0) ctx.waiting.set(requestId, left);
    else ctx.waiting.delete(requestId);
  }
}

/** `GET /runs/:id/assist` — the manager lists what is open. */
export function listAssistFor(ctx: AssistContext, managerId: string, env: NodeJS.ProcessEnv): { requests: AssistRequest[] } | Denied {
  if (!channelOpen(env)) return disabled();
  const access = requireRootManager(ctx.store.getRun(managerId), 'read worker requests');
  if (!access.ok) return { denied: access.denied, status: access.status };
  sweepTreeAssist(ctx, managerId);
  return { requests: listAssist(ctx.dataDir, managerId).filter((request) => request.state === 'open') };
}

function openOne(ctx: AssistContext, managerId: string, requestId: string, env: NodeJS.ProcessEnv): { request: AssistRequest; worker: RunRecord } | Denied {
  if (!channelOpen(env)) return disabled();
  const access = requireRootManager(ctx.store.getRun(managerId), 'resolve worker requests');
  if (!access.ok) return { denied: access.denied, status: access.status };
  const request = isAssistId(requestId) ? readAssist(ctx.dataDir, managerId, requestId) : undefined;
  if (!request) return { denied: `no such request: ${requestId}`, status: 404 };
  if (request.state !== 'open') return { denied: `request ${requestId} is already ${request.state}`, status: 409 };
  const worker = ctx.store.getRun(request.workerId);
  if (!worker) return { denied: 'the worker is gone', status: 404 };
  return { request, worker };
}

/**
 * `POST /runs/:id/assist/:requestId/extend` — `@chuyensau` only (docs/design/work-intensity-modes.md
 * §6.2.4). The deadline moves, nothing is answered; the cap on extensions keeps every open item ending.
 */
export function extendAssistFor(ctx: AssistContext, managerId: string, requestId: string, input: AssistExtendInput, env: NodeJS.ProcessEnv): { request: AssistRequest } | Denied {
  const open = openOne(ctx, managerId, requestId, env);
  if ('denied' in open) return open;
  if (ctx.store.getRun(managerId)?.intensity !== 'deep') return { denied: 'extending a wait is part of deep mode (@chuyensau)', status: 409 };
  const { request } = open;
  if (!isExchangeKind(request.kind) || !request.expiresAt) return { denied: 'only a question, objection or proposal has a wait to extend', status: 409 };
  const used = request.extensions ?? 0;
  if (used >= ASSIST_EXTENSIONS_MAX) return { denied: `request ${requestId} was already extended ${used} times; answer it or decline it`, status: 409 };
  const now = Date.now();
  const extended: AssistRequest = {
    ...request,
    extensions: used + 1,
    expiresAt: new Date(Math.max(Date.parse(request.expiresAt), now) + input.minutes * 60_000).toISOString(),
  };
  if (!saveAssist(ctx.dataDir, managerId, extended)) return { denied: 'could not record the extension', status: 409 };
  appendLedger(ctx.dataDir, managerId, { type: 'assist-extended', runId: request.workerId, requestId, minutes: input.minutes });
  ctx.store.appendEvent(managerId, { type: 'note', message: `request ${requestId} extended by ${input.minutes} min (${used + 1}/${ASSIST_EXTENSIONS_MAX})` });
  return { request: extended };
}

/** Tell the worker when no CLI is waiting for the outcome; a settled worker is just left. */
function handBack(ctx: AssistContext, request: AssistRequest): void {
  if (ctx.waiting.has(request.id)) return;
  // A delivery would retire the worker's open Guard question, which only the user may answer.
  const worker = ctx.store.getRun(request.workerId);
  if (worker?.dispatch?.pendingAsk !== undefined || worker?.askParked === true) return;
  ctx.deliverToWorker(request.workerId, assistWorkerNotice(request));
}

/** `POST /runs/:id/assist/:requestId/answer` — the manager answers or declines. */
export function answerAssistFor(ctx: AssistContext, managerId: string, requestId: string, input: AssistAnswerInput, env: NodeJS.ProcessEnv): { request: AssistRequest } | Denied {
  const open = openOne(ctx, managerId, requestId, env);
  if ('denied' in open) return open;
  const option = input.option ? open.request.options?.find((entry) => entry.id === input.option) : undefined;
  if (input.option && !option) {
    return { denied: open.request.options ? `no option "${input.option}"; choose one of ${open.request.options.map((entry) => entry.id).join(', ')}` : '--option answers a proposal only', status: 400 };
  }
  if (open.request.kind === 'proposal' && !input.decline && !option) {
    return { denied: 'answer a proposal with --option <option id>, or --decline "<why>"', status: 400 };
  }
  const written = input.text ? ctx.store.redactRunText(open.worker.id, input.text).trim() : undefined;
  const text = option ? [`Chosen: ${option.id} — ${option.title}`, written].filter(Boolean).join('\n') : written;
  const resolved: AssistRequest = {
    ...open.request,
    state: input.decline ? 'declined' : 'answered',
    resolvedAt: new Date().toISOString(),
    ...(text ? { answer: text } : input.decline ? { answer: 'The manager declined this request.' } : {}),
    ...(option && !input.decline ? { chosen: option.id } : {}),
  };
  if (!saveAssist(ctx.dataDir, managerId, resolved)) return { denied: 'could not record the answer', status: 409 };
  appendLedger(ctx.dataDir, managerId, { type: 'assist-resolved', runId: open.worker.id, requestId, state: resolved.state });
  handBack(ctx, resolved);
  return { request: resolved };
}

/** `POST /runs/:id/assist/:requestId/approve` — run the RECORDED command in the worker's worktree. */
export async function approveAssistFor(ctx: AssistContext, managerId: string, requestId: string, env: NodeJS.ProcessEnv): Promise<{ request: AssistRequest } | Denied> {
  if (!assistEnabled(env)) return commandsDisabled();
  const open = openOne(ctx, managerId, requestId, env);
  if ('denied' in open) return open;
  const { request, worker } = open;
  if (!request.command) return { denied: 'this request has no command to run — answer it instead', status: 409 };
  const refusal = assistCommandRefusal(request.command);
  if (refusal) return { denied: refusal, status: 409 };
  if (env.ONNI_DRY_RUN === '1') return { denied: 'ONNI_DRY_RUN=1 — no command is executed', status: 409 };
  if (!worker.worktreePath || !existsSync(worker.worktreePath)) return { denied: "the worker's worktree is gone — nothing to run in", status: 409 };
  if (ctx.executing.size > 0) return { denied: 'another assisted command is still running; try again when it finishes', status: 409 };
  const bash = ctx.verifyDeps.resolveBash({ env: ctx.verifyDeps.env() });
  if (!bash) return { denied: BASH_MISSING_MESSAGE, status: 409 };
  ctx.executing.add(request.id);
  try {
    const run = await ctx.verifyDeps.runCommand({
      bashPath: bash.path,
      pathDirs: bash.pathDirs,
      command: request.command,
      cwd: worker.worktreePath,
      env: buildVerifyEnv(ctx.verifyDeps.env()),
      timeoutMs: ASSIST_RUN_TIMEOUT_MS,
    });
    const output = clampOutput(ctx.store.redactRunText(worker.id, run.spawnError ? `could not start: ${run.spawnError}` : run.output));
    const ok = !run.spawnError && !run.timedOut && run.exitCode === 0;
    const resolved: AssistRequest = {
      ...request,
      state: ok ? 'ran' : 'failed',
      resolvedAt: new Date().toISOString(),
      result: { exitCode: run.exitCode, timedOut: run.timedOut, durationMs: Math.max(0, Math.round(run.durationMs)), output },
    };
    saveAssist(ctx.dataDir, managerId, resolved);
    ctx.store.appendEvent(managerId, { type: 'note', message: `ran "${request.command.slice(0, 120)}" for worker ${worker.id.slice(0, 8)} on request ${request.id}: ${ok ? 'ok' : `exit ${run.exitCode ?? 'none'}`}` });
    appendLedger(ctx.dataDir, managerId, { type: 'assist-run', runId: worker.id, requestId, exitCode: run.exitCode, timedOut: run.timedOut });
    handBack(ctx, resolved);
    return { request: resolved };
  } finally {
    ctx.executing.delete(request.id);
  }
}

/**
 * A worker's command was refused by its backend: tell the manager what it tried, once. Nothing is
 * waiting on this, so the worker is only told if the manager approves or answers.
 */
export function noteDeniedFor(ctx: AssistContext, workerId: string, item: { input?: unknown; title: string }, env: NodeJS.ProcessEnv): void {
  try {
    if (!assistEnabled(env)) return;
    const worker = ctx.store.getRun(workerId);
    const tree = treeOf(ctx, worker);
    if ('denied' in tree) return;
    const command = deniedCommandOf(item);
    if (!command || assistCommandRefusal(command)) return;
    const mine = listAssist(ctx.dataDir, tree.root.id).filter((request) => request.workerId === workerId && request.kind === 'denied');
    if (mine.length >= DENIED_PER_WORKER_MAX || mine.some((request) => request.command === command)) return;
    create(ctx, worker!, tree.root, { kind: 'denied', text: `The backend refused permission: ${item.title.slice(0, 200)}`, command });
  } catch {
    // an observation, never a failure of the worker's turn
  }
}
