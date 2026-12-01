/**
 * Manager assist — a worker asks its manager a question or for a command to be run, and gets the
 * answer back. Opt-in (`ONNI_MANAGER_ASSIST=1`). It never answers a Guard (`ONNI:ASK`): that stays
 * with the human. The worker's CLI long-polls; when it has stopped waiting the answer is steered
 * into the worker's session instead.
 */
import { existsSync } from 'node:fs';
import {
  ASSIST_OPEN_PER_WORKER_MAX,
  ASSIST_WAIT_MAX_SECONDS,
  type AssistAnswerInput,
  type AssistCreateInput,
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
  isAssistId,
  listAssist,
  newAssistRequest,
  readAssist,
  saveAssist,
} from '../../dispatch/assist.ts';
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
const POLL_MS = 400;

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
}

function treeOf(ctx: AssistContext, worker: RunRecord | undefined): { root: RunRecord } | Denied {
  if (!worker?.dispatch?.parentRunId) return { denied: 'only a worker of a manager–worker task can use manager assist', status: 403 };
  const root = ctx.store.getRun(worker.dispatch.rootRunId);
  const access = requireRootManager(root, 'receive worker requests');
  if (!access.ok || !root) return { denied: 'this task has no manager to ask', status: 409 };
  return { root };
}

function disabled(): Denied {
  return { denied: 'manager assist is off (set ONNI_MANAGER_ASSIST=1 and restart the cockpit)', status: 409 };
}

function notifyManager(ctx: AssistContext, root: RunRecord, worker: RunRecord, request: AssistRequest): void {
  try {
    const subject = request.kind === 'question'
      ? `Question from ${worker.title ?? worker.id.slice(0, 8)}`
      : `Command request from ${worker.title ?? worker.id.slice(0, 8)}`;
    writeInboxMessage(ctx.dataDir, root.id, inboxName(root.id, root.id), {
      from: worker.id,
      subject,
      body: assistInboxBody(request, worker.title ?? worker.id.slice(0, 8)),
    });
    appendLedger(ctx.dataDir, root.id, { type: 'assist-request', runId: worker.id, requestId: request.id, kind: request.kind });
    notifyTreeInboxes(ctx.managerState, root.id, worker.id);
  } catch {
    // best effort: the request file is the source of truth
  }
}

function create(ctx: AssistContext, worker: RunRecord, root: RunRecord, kind: AssistKind, text: string, command?: string): AssistRequest | Denied {
  const request = newAssistRequest({ workerId: worker.id, kind, text, ...(command ? { command } : {}) });
  if (!saveAssist(ctx.dataDir, root.id, request)) return { denied: 'could not record the request (read-only data directory)', status: 409 };
  ctx.store.appendEvent(root.id, {
    type: 'note',
    message: `worker ${worker.id.slice(0, 8)} ${kind === 'question' ? 'asked the manager a question' : kind === 'denied' ? 'was refused a command' : 'asked the manager to run a command'} (request ${request.id})`,
  });
  notifyManager(ctx, root, worker, request);
  return request;
}

/** `POST /runs/:id/assist` — the worker asks. */
export function createAssistFor(ctx: AssistContext, workerId: string, input: AssistCreateInput, env: NodeJS.ProcessEnv): { request: AssistRequest } | Denied {
  if (!assistEnabled(env)) return disabled();
  const worker = ctx.store.getRun(workerId);
  const tree = treeOf(ctx, worker);
  if ('denied' in tree) return tree;
  if (worker!.status !== 'running') return { denied: `worker is ${worker!.status}; only a running worker can ask`, status: 409 };
  const mine = listAssist(ctx.dataDir, tree.root.id).filter((request) => request.workerId === workerId);
  if (mine.filter((request) => request.state === 'open' && request.kind !== 'denied').length >= ASSIST_OPEN_PER_WORKER_MAX) {
    return { denied: `${ASSIST_OPEN_PER_WORKER_MAX} requests are already open; wait for the manager to resolve one`, status: 409 };
  }
  if (input.command) {
    const refusal = assistCommandRefusal(input.command);
    if (refusal) return { denied: refusal, status: 409 };
  }
  const made = create(ctx, worker!, tree.root, input.command ? 'run' : 'question', input.text, input.command);
  return 'denied' in made ? made : { request: made };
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
  if (!assistEnabled(env)) return disabled();
  const worker = ctx.store.getRun(workerId);
  const tree = treeOf(ctx, worker);
  if ('denied' in tree) return tree;
  if (!isAssistId(requestId)) return { denied: 'no such request', status: 404 };
  const deadline = Date.now() + Math.min(Math.max(0, waitSeconds), ASSIST_WAIT_MAX_SECONDS) * 1000;
  ctx.waiting.set(requestId, (ctx.waiting.get(requestId) ?? 0) + 1);
  try {
    for (;;) {
      const request = readAssist(ctx.dataDir, tree.root.id, requestId);
      if (!request || request.workerId !== workerId) return { denied: 'no such request', status: 404 };
      if (request.state !== 'open' || Date.now() >= deadline || signal?.aborted) return { request };
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  } finally {
    const left = (ctx.waiting.get(requestId) ?? 1) - 1;
    if (left > 0) ctx.waiting.set(requestId, left);
    else ctx.waiting.delete(requestId);
  }
}

/** `GET /runs/:id/assist` — the manager lists what is open. */
export function listAssistFor(ctx: AssistContext, managerId: string, env: NodeJS.ProcessEnv): { requests: AssistRequest[] } | Denied {
  if (!assistEnabled(env)) return disabled();
  const access = requireRootManager(ctx.store.getRun(managerId), 'read worker requests');
  if (!access.ok) return { denied: access.denied, status: access.status };
  return { requests: listAssist(ctx.dataDir, managerId).filter((request) => request.state === 'open') };
}

function openOne(ctx: AssistContext, managerId: string, requestId: string, env: NodeJS.ProcessEnv): { request: AssistRequest; worker: RunRecord } | Denied {
  if (!assistEnabled(env)) return disabled();
  const access = requireRootManager(ctx.store.getRun(managerId), 'resolve worker requests');
  if (!access.ok) return { denied: access.denied, status: access.status };
  const request = isAssistId(requestId) ? readAssist(ctx.dataDir, managerId, requestId) : undefined;
  if (!request) return { denied: `no such request: ${requestId}`, status: 404 };
  if (request.state !== 'open') return { denied: `request ${requestId} is already ${request.state}`, status: 409 };
  const worker = ctx.store.getRun(request.workerId);
  if (!worker) return { denied: 'the worker is gone', status: 404 };
  return { request, worker };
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
  const text = input.text ? ctx.store.redactRunText(open.worker.id, input.text).trim() : undefined;
  const resolved: AssistRequest = {
    ...open.request,
    state: input.decline ? 'declined' : 'answered',
    resolvedAt: new Date().toISOString(),
    ...(text ? { answer: text } : input.decline ? { answer: 'The manager declined this request.' } : {}),
  };
  if (!saveAssist(ctx.dataDir, managerId, resolved)) return { denied: 'could not record the answer', status: 409 };
  appendLedger(ctx.dataDir, managerId, { type: 'assist-resolved', runId: open.worker.id, requestId, state: resolved.state });
  handBack(ctx, resolved);
  return { request: resolved };
}

/** `POST /runs/:id/assist/:requestId/approve` — run the RECORDED command in the worker's worktree. */
export async function approveAssistFor(ctx: AssistContext, managerId: string, requestId: string, env: NodeJS.ProcessEnv): Promise<{ request: AssistRequest } | Denied> {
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
    create(ctx, worker!, tree.root, 'denied', `The backend refused permission: ${item.title.slice(0, 200)}`, command);
  } catch {
    // an observation, never a failure of the worker's turn
  }
}
