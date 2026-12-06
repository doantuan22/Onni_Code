/**
 * Worker–manager exchange and assist storage: what a worker raises with its manager,
 * kept as one small JSON file each under the tree directory (`assist/<id>.json`). Written state,
 * never required: a missing directory is "no requests". Nothing here answers a Guard (`ONNI:ASK`).
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ASSIST_OUTPUT_MAX_CHARS,
  assistRequestSchema,
  type AssistKind,
  type AssistRequest,
} from '@onni/contract';
import { isExchangeKind } from '../orchestration/exchange.ts';
import { treeDir } from './tree-fs.ts';

/** On by default (owner-approved): a question, objection or proposal changes nothing by itself. */
export function exchangeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ONNI_EXCHANGE !== '0';
}

/** Off by default: it lets a manager act for a worker, which widens what an agent can do. */
export function assistEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ONNI_MANAGER_ASSIST === '1';
}

const ID_RE = /^[a-f0-9]{8}$/;

export function isAssistId(id: string): boolean {
  return ID_RE.test(id);
}

function assistDir(dataDir: string, rootRunId: string): string {
  return join(treeDir(dataDir, rootRunId), 'assist');
}

export type NewAssist = Pick<AssistRequest, 'workerId' | 'kind' | 'text' | 'command' | 'blocking' | 'evidence' | 'options' | 'recommendation' | 'expiresAt'>;

export function newAssistRequest(input: NewAssist): AssistRequest {
  return assistRequestSchema.parse({
    id: randomUUID().replace(/-/g, '').slice(0, 8),
    workerId: input.workerId,
    kind: input.kind,
    state: 'open',
    text: input.text,
    ...(input.command ? { command: input.command } : {}),
    ...(input.blocking !== undefined ? { blocking: input.blocking } : {}),
    ...(input.evidence?.length ? { evidence: input.evidence } : {}),
    ...(input.options ? { options: input.options } : {}),
    ...(input.recommendation ? { recommendation: input.recommendation } : {}),
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    askedAt: new Date().toISOString(),
  });
}

/**
 * Waiters of a request, woken by every write to it (docs/design/work-intensity-modes.md §6.2.2):
 * the worker's long-poll sleeps until something changes, a deadline passes or it is aborted — not
 * on a timer loop. A process-local signal: the waiter and the writer are the same server.
 */
const assistWaiters = new Map<string, Set<() => void>>();

function wakeAssistWaiters(requestId: string): void {
  for (const wake of [...(assistWaiters.get(requestId) ?? [])]) wake();
}

/** Resolve on the next write to `requestId`, after `ms`, or on abort — whichever comes first. */
export function waitForAssistChange(requestId: string, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const waiters = assistWaiters.get(requestId) ?? new Set<() => void>();
    assistWaiters.set(requestId, waiters);
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      waiters.delete(finish);
      if (waiters.size === 0 && assistWaiters.get(requestId) === waiters) assistWaiters.delete(requestId);
      resolve();
    };
    const timer = setTimeout(finish, Math.max(0, ms));
    waiters.add(finish);
    if (signal?.aborted) finish();
    else signal?.addEventListener('abort', finish, { once: true });
  });
}

/** Atomic (tmp + rename, mode 0600). Returns false when the home is read-only. */
export function saveAssist(dataDir: string, rootRunId: string, request: AssistRequest): boolean {
  try {
    const dir = assistDir(dataDir, rootRunId);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${request.id}.json`);
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(request), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, path);
    wakeAssistWaiters(request.id);
    return true;
  } catch {
    return false;
  }
}

export function readAssist(dataDir: string, rootRunId: string, id: string): AssistRequest | undefined {
  if (!isAssistId(id)) return undefined;
  try {
    const parsed = assistRequestSchema.safeParse(JSON.parse(readFileSync(join(assistDir(dataDir, rootRunId), `${id}.json`), 'utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Every request of a tree, oldest first. A corrupt file is skipped, not fatal. */
export function listAssist(dataDir: string, rootRunId: string): AssistRequest[] {
  let names: string[];
  try {
    names = readdirSync(assistDir(dataDir, rootRunId));
  } catch {
    return [];
  }
  const out: AssistRequest[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const request = readAssist(dataDir, rootRunId, name.slice(0, -'.json'.length));
    if (request) out.push(request);
  }
  return out.sort((a, b) => a.askedAt.localeCompare(b.askedAt));
}

/** The tail of command output: the end is where a failure is. */
export function clampOutput(text: string): string {
  return text.length <= ASSIST_OUTPUT_MAX_CHARS ? text : `…${text.slice(-(ASSIST_OUTPUT_MAX_CHARS - 1))}`;
}

const REFUSED: readonly [RegExp, string][] = [
  [/\bgit\b[^|;&\n]*\bpush\b/i, 'git push'],
  [/\bgit\b[^|;&\n]*\b(merge|rebase|reset\s+--hard|clean\s+-[a-z]*f|branch\s+-D|update-ref)\b/i, 'a history or branch rewrite'],
  [/\bgh\b[^|;&\n]*\b(merge|release|repo\s+delete)\b/i, 'a gh merge, release or delete'],
  [/\bsudo\b|\brm\s+-[a-z]*r[a-z]*f?\s+(\/|~|\$HOME|\*)/i, 'a destructive or privileged command'],
  [/\b(curl|wget)\b[^|\n]*\|\s*(ba|z)?sh\b/i, 'piping a download into a shell'],
];

/** Why a worker's requested command may not be run for it, or undefined. A barrier, not a sandbox. */
export function assistCommandRefusal(command: string): string | undefined {
  for (const [pattern, label] of REFUSED) {
    if (pattern.test(command)) return `refusing to run ${label} on a worker's behalf — that stays with the user (ONNI:ASK)`;
  }
  return undefined;
}

/** The command a denied tool call tried to run, best effort. */
export function deniedCommandOf(item: { input?: unknown; title: string }): string | undefined {
  const input = item.input;
  const raw = typeof input === 'string'
    ? input
    : input && typeof input === 'object'
      ? (['command', 'cmd', 'script'] as const).map((key) => (input as Record<string, unknown>)[key]).find((value) => typeof value === 'string')
      : undefined;
  const command = typeof raw === 'string' ? raw.trim() : '';
  return command ? command.slice(0, 1_000) : undefined;
}

/** What the manager reads in its inbox; it names the exact commands to answer with. */
export function assistInboxBody(request: AssistRequest, workerTitle: string): string {
  const id = request.id;
  const head = `Worker "${workerTitle}" (${request.workerId.slice(0, 8)}) — request ${id}`;
  if (isExchangeKind(request.kind)) {
    const what = request.kind === 'question' ? 'a QUESTION' : request.kind === 'objection' ? 'an OBJECTION to its order' : 'a PROPOSAL';
    return [
      `${head}: ${what}. ${request.blocking ? 'It is BLOCKED until you answer.' : 'It keeps working meanwhile.'}`,
      '',
      request.text,
      ...(request.evidence?.length ? ['', 'Evidence:', ...request.evidence.map((item) => `- ${item}`)] : []),
      ...(request.options
        ? ['', 'Options:', ...request.options.map((option) => `- ${option.id}: ${option.title}${option.detail ? ` — ${option.detail}` : ''}`), `Its recommendation: ${request.recommendation}`]
        : []),
      '',
      request.options
        ? `Decide: onni task answer ${id} --option <option id> ["<why or what to change>"], or --decline "<why>".`
        : `Answer it yourself if the order or the repository settles it: onni task answer ${id} "<answer>" (or --decline).`,
      ...(request.kind === 'objection' ? ['If the evidence holds, change the order (answer with the new instruction); if not, say why it stands.'] : []),
      'If it is a real fork only the user can decide, raise it with onni task ask and tell the worker to proceed on a stated default.',
    ].join('\n');
  }
  const why = request.kind === 'denied'
    ? 'was REFUSED permission to run this command'
    : 'cannot run this command itself and asks you to run it';
  return [
    `${head}: the worker ${why}.`,
    '',
    `Command: ${request.command ?? '(none)'}`,
    request.text ? `Why: ${request.text}` : '',
    '',
    `If the command is safe and inside the order's scope, run it in the worker's worktree: onni task approve ${id}.`,
    `Otherwise: onni task answer ${id} "<what to do instead>" (or --decline). Never approve a push, merge or delete.`,
  ].filter((line, index, all) => line !== '' || all[index - 1] !== '').join('\n');
}

/** The text a worker is handed when it is no longer waiting on the CLI. */
export function assistWorkerNotice(request: AssistRequest): string {
  const lines = [request.state === 'expired' || request.state === 'closed'
    ? `Request ${request.id} is ${request.state} without an answer.`
    : `Your manager resolved request ${request.id} (${request.state}).`];
  if (request.answer) lines.push(request.answer);
  if (request.result) {
    lines.push(`Command: ${request.command ?? ''}`, `Exit code: ${request.result.exitCode ?? 'none'}${request.result.timedOut ? ' (timed out)' : ''}`, request.result.output);
  }
  return lines.join('\n');
}
