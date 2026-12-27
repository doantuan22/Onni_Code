/**
 * `onni task …` — the CLI a running agent uses to dispatch other tasks and to report
 * (spec `.ai/specs/2026-09-10-dispatch.md`).
 *
 * It is a thin HTTP client over the dispatch family, addressed by three variables the engine puts
 * in every agent's environment while dispatch is on (the default; `ONNI_DISPATCH=0` turns it off): `ONNI_API_URL` (the cockpit), `ONNI_PROJECT_ID`
 * (which project the run belongs to) and `ONNI_TASK_ID` (the run itself). A human at a shell can
 * set the same three and use it too. No server, no dispatch: the command says so (`cockpit-address.ts`,
 * worded for whoever is asking) and exits 2.
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { ASSIST_WAIT_MAX_SECONDS, MANAGER_ASK_TIMEOUT_MINUTES_MAX, MANAGER_CANCEL_REASON_MAX_CHARS, MANAGER_MESSAGE_MAX_CHARS, MANAGER_REDIRECT_INSTRUCTION_MAX_CHARS, REPORT_CHECKS_MAX, PEEK_TAIL_MAX_LINES, VERIFY_POLL_WAIT_MS, VERIFY_QUEUE_WAIT_ALLOWANCE_MS, VERIFY_TOTAL_TIMEOUT_MS, WORKER_DECISION_NOTE_MAX_CHARS, WORKER_DECISION_NOTE_MIN_CHARS, pairAcceptInputSchema, pairDecisionInputSchema, pairMessageInputSchema, pairProposalInputSchema, rosterWorkerKey, rosterWorkerSchema, runnerSchema, type AssistListResponse, type AssistResponse, type DispatchBudget, type DispatchConflicts, type DispatchManagerCancelResult, type DispatchManagerMessageResult, type DispatchManagerRedirectResult, type DispatchPeek, type DispatchVerifyPollResponse, type DispatchVerifyResult, type ManagerMemoryRead, type PairAcceptInput, type PairDecisionInput, type PairMessage, type PairMessageInput, type PairProposalInput, type PairSnapshot, type Roster, type RosterWorker, type TreePlan, type WorkerDecisionResult } from '@onni/contract';
import { missingCockpitMessage } from '../cockpit-address.ts';
import { formatBudgetLine } from './budget-format.ts';
import { formatPeek } from './peek.ts';
import { formatVerify } from './verify.ts';
import { workerReviseInputSchema, type WorkerReviseResult } from '@onni/contract';
import { formatConflicts } from './conflicts.ts';
import { sanitizeMemoryEntry } from './memory.ts';
import { taskUsage } from './commands.ts';
import { runHeavyCommand } from './heavy-cli.ts';
import { authedFetch } from '../server/auth-token.ts';

/** How long the `onni task verify` client waits for the result overall: total run + heavy-slot
 *  queue wait + margin (the server's verify timer starts only once the slot is held). */
export const VERIFY_CLIENT_TIMEOUT_MS = VERIFY_TOTAL_TIMEOUT_MS + VERIFY_QUEUE_WAIT_ALLOWANCE_MS + 30_000;

export interface TaskCliEnv {
  ONNI_API_URL?: string;
  ONNI_PROJECT_ID?: string;
  ONNI_TASK_ID?: string;
  ONNI_HEAVY_ACTIVE?: string;
}

export interface TaskCliIo {
  fetch: typeof fetch;
  log: (line: string) => void;
  error: (line: string) => void;
}

const USAGE = `onni task — dispatch onni tasks from inside a task (on by default; ONNI_DISPATCH=0 on the cockpit turns it off)

${taskUsage()}

  --tools takes exact tool names; WebSearch and WebFetch are available to include (e.g. Read,Edit,WebSearch,WebFetch).`;

function base(env: TaskCliEnv): { url: string; scope: string } | null {
  const url = env.ONNI_API_URL?.replace(/\/+$/, '');
  if (!url) return null;
  const scope = env.ONNI_PROJECT_ID ? `${url}/api/v1/p/${encodeURIComponent(env.ONNI_PROJECT_ID)}` : `${url}/api/v1`;
  return { url, scope };
}

async function readError(response: Response): Promise<{ message: string; body?: unknown }> {
  try {
    const body: unknown = await response.json();
    if (typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string') {
      return { message: body.error, body };
    }
    return { message: `${response.status} ${response.statusText}`, body };
  } catch {
    // not JSON
  }
  return { message: `${response.status} ${response.statusText}` };
}

type RefusalFormatter = (status: number, body: unknown, reason: string) => string;

/**
 * One wrapper for every call this CLI makes. A 404 on a route the running server does not know is a
 * VERSION mismatch, not "no such run": saying so beats printing a bare status and sending the agent
 * looking for a bug in its own order (plan v2 §5 H4).
 */
async function callRoute(
  api: { url: string; scope: string },
  io: TaskCliIo,
  path: string,
  init: RequestInit,
  refusalPrefix?: string | RefusalFormatter,
  options: { missingIsRefusal?: boolean } = {},
): Promise<unknown> {
  let response: Response;
  try {
    response = await io.fetch(`${api.scope}${path}`, init);
  } catch (error) {
    throw new Error(`could not reach the cockpit — ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    if (response.status === 404 && !options.missingIsRefusal) throw new Error('server does not support this command yet — restart Onni (CLI and server versions differ)');
    const failure = await readError(response);
    if (typeof refusalPrefix === 'function') throw new Error(refusalPrefix(response.status, failure.body, failure.message));
    throw new Error(refusalPrefix ? `${refusalPrefix} ${failure.message}` : failure.message);
  }
  return response.json();
}

function number(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`--${name} must be a number`);
  return parsed;
}

function jsonOption(raw: string): unknown {
  const source = raw.startsWith('@') ? readFileSync(raw.slice(1), 'utf8') : raw;
  try {
    return JSON.parse(source);
  } catch (error) {
    throw new Error(`--json is not valid JSON — ${error instanceof Error ? error.message : String(error)}`);
  }
}

function formatPairSnapshot(snapshot: PairSnapshot): string {
  const { state } = snapshot;
  const lines = [
    `One & One ${state.pairId} — ${state.phase}${state.activeRole ? ` · ${state.activeRole}'s turn` : ''}`,
    `Manager ${state.managerRunId} · worker ${state.workerRunId ?? 'not assigned'} · order revision ${state.orderRevision} · handoffs ${state.handoffs}`,
  ];
  for (const order of snapshot.orders) {
    lines.push(`- order ${order.id.slice(0, 8)} r${order.revision} [${order.status}] ${order.objective}${order.report ? ` — ${order.report}` : ''}`);
  }
  const messages = snapshot.messages.slice(-20);
  if (messages.length) {
    lines.push(`Messages (${snapshot.messages.length}${snapshot.messages.length > messages.length ? ', latest 20' : ''}):`);
    for (const message of messages) lines.push(`- ${message.from}→${message.to} [${message.kind}] ${message.id.slice(0, 8)}: ${message.text}`);
  }
  const proposals = snapshot.proposals.slice(-10);
  if (proposals.length) {
    lines.push(`Proposals (${snapshot.proposals.length}${snapshot.proposals.length > proposals.length ? ', latest 10' : ''}):`);
    for (const proposal of proposals) lines.push(`- ${proposal.id.slice(0, 8)} [${proposal.status}] ${proposal.question} — ${proposal.options.map((option) => `${option.id}: ${option.title}`).join(' | ')}`);
  }
  const decisions = snapshot.decisions.slice(-10);
  if (decisions.length) {
    lines.push(`Decisions (${snapshot.decisions.length}${snapshot.decisions.length > decisions.length ? ', latest 10' : ''}):`);
    for (const decision of decisions) lines.push(`- ${decision.decidedBy} ${decision.outcome}${decision.optionId ? ` ${decision.optionId}` : ''} on ${decision.proposalId.slice(0, 8)}${decision.note ? ` — ${decision.note}` : ''}`);
  }
  return lines.join('\n');
}

/**
 * `<command>=<exit code>`, split on the LAST `=`, so a command that sets variables still reads
 * right (`FOO=1 npm test=0`). A claim by the worker — the report labels it worker-reported.
 */
function checkArg(raw: string): { command: string; exitCode: number } {
  const match = /^(.+)=(-?\d+)$/s.exec(raw);
  const command = match?.[1]?.trim();
  if (!match || !command) throw new Error(`--check must be "<command>=<exit code>", got "${raw}"`);
  return { command, exitCode: Number(match[2]) };
}

function formatRoster(roster: Roster): string {
  return [`Manager: ${roster.manager.runner}${roster.manager.model ? `:${roster.manager.model}` : ''}`,
    ...roster.workers.map((worker) => `- ${worker.runner}${worker.model ? `:${worker.model}` : ''}${worker.role ? ` — ${worker.role}` : ''}${worker.tier ? ` [${worker.tier}]` : ''}${worker.kinds?.length ? ` (${worker.kinds.join(', ')})` : ''}; concurrent ${worker.maxConcurrent}`),
  ].join('\n');
}

function workerIdentity(raw: string): Pick<RosterWorker, 'runner'> & { model?: string } {
  const separator = raw.indexOf(':');
  const runner = (separator < 0 ? raw : raw.slice(0, separator)).trim();
  const model = separator < 0 ? undefined : raw.slice(separator + 1).trim();
  if (!runner || (separator >= 0 && !model)) throw new Error('worker must be <backend> or <backend:model>');
  const parsed = runnerSchema.safeParse(runner);
  if (!parsed.success) throw new Error(`unknown backend "${runner}"`);
  return { runner: parsed.data, ...(model ? { model } : {}) };
}

/** `--criterion "2=met: ran the route test"`. */
function parseCriterion(entry: string): { n: number; state: string; how?: string } {
  const match = /^\s*(\d+)\s*=\s*(met|not-met|unchecked)\s*(?::\s*([\s\S]*))?$/.exec(entry);
  if (!match) throw new Error(`--criterion must be "<n>=met|not-met|unchecked: <how>", got "${entry}"`);
  const how = match[3]?.trim();
  return { n: Number(match[1]), state: match[2]!, ...(how ? { how: how.slice(0, 300) } : {}) };
}

export async function runTaskCommand(
  args: string[],
  env: TaskCliEnv = process.env,
  io: TaskCliIo = { fetch: authedFetch(), log: console.log, error: console.error },
): Promise<number> {
  const [command, ...rest] = args;
  if (!command || command === 'help' || command === '--help') {
    io.log(USAGE);
    return command ? 0 : 2;
  }
  const apiMaybe = base(env);
  // `heavy -- <command>` runs without a slot when the cockpit is unreachable, so it must not be
  // stopped here (and a `--help` after `--` belongs to the wrapped command, not to this CLI).
  if (!apiMaybe && command !== 'heavy') {
    io.error(missingCockpitMessage({
      command: 'onni task',
      example: 'onni task tree <run id>',
      insideTask: 'this command only works inside a task run by a cockpit with dispatch on (it is on by default; ONNI_DISPATCH=0 turns it off). Do not substitute sub-agents or do the delegated work yourself: stop and report that dispatch is unavailable.',
    }, env));
    return 2;
  }
  const api = apiMaybe as { url: string; scope: string };

  const heavySeparator = command === 'heavy' ? rest.indexOf('--') : -1;
  const helpArgs = heavySeparator >= 0 ? rest.slice(0, heavySeparator) : rest;
  if (helpArgs.includes('--help') || helpArgs.includes('-h')) {
    io.log(USAGE);
    return 0;
  }

  try {
    switch (command) {
      case 'heavy':
        return await runHeavyCommand(rest, env, io, apiMaybe);
      case 'create': {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: {
            title: { type: 'string' },
            kind: { type: 'string' },
            'review-of': { type: 'string', multiple: true },
            scope: { type: 'string' },
            budget: { type: 'string' },
            success: { type: 'string' },
            evidence: { type: 'string' },
            tools: { type: 'string' },
            backend: { type: 'string' },
            runner: { type: 'string' },
            model: { type: 'string' },
            'retry-limit': { type: 'string' },
            after: { type: 'string', multiple: true },
            part: { type: 'string' },
          },
        });
        const objective = positionals.join(' ').trim();
        if (!objective) throw new Error('an objective is required: onni task create "<objective>"');
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running task can dispatch');
        const body = {
          objective,
          ...(values.title ? { title: values.title } : {}),
          ...(values.kind ? { kind: values.kind } : {}),
          ...(values['review-of']?.length ? { review_of: values['review-of'] } : {}),
          ...(values.scope ? { scope: values.scope } : {}),
          ...(values.budget !== undefined ? { max_cost: number(values.budget, 'budget') } : {}),
          ...(values.success ? { success_criteria: values.success } : {}),
          ...(values.evidence ? { required_evidence: values.evidence } : {}),
          ...(values.tools ? { allowed_tools: values.tools.split(',').map((tool) => tool.trim()).filter(Boolean) } : {}),
          // --backend is the name; --runner stays as the compatible alias.
          ...(values.backend ? { backend: values.backend } : {}),
          ...(values.runner ? { runner: values.runner } : {}),
          ...(values.model ? { model: values.model } : {}),
          ...(values['retry-limit'] !== undefined ? { retry_limit: number(values['retry-limit'], 'retry-limit') } : {}),
          ...(values.after?.length ? { after: values.after } : {}),
          ...(values.part ? { partId: values.part } : {}),
        };
        const created = (await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/dispatch`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }, 'dispatch refused —')) as { id: string; branch?: string };
        io.log(`dispatched ${created.id}${created.branch ? ` on branch ${created.branch}` : ''}`);
        io.log('It reports into this session when it settles. Dispatch any other ready orders before waiting with ONNI:MONITORING.');
        return 0;
      }
      case 'solo': {
        if (!env.ONNI_TASK_ID) throw new Error('Only a running manager can ask for an exception.');
        const reason = rest.join(' ').trim();
        if (!reason) throw new Error('Explain why no worker can take the work: onni task solo "<reason>"');
        await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/solo`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ reason }),
        }, 'solo request refused —');
        io.log('Asked the user. Wait for approval before doing the main work.');
        return 0;
      }
      case 'ask': {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: { option: { type: 'string', multiple: true }, timeout: { type: 'string' } },
        });
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running task can ask');
        const question = positionals.join(' ').trim();
        if (!question) throw new Error('a question is required: onni task ask "<question>"');
        const timeout = number(values.timeout, 'timeout');
        if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1 || timeout > MANAGER_ASK_TIMEOUT_MINUTES_MAX)) {
          throw new Error(`--timeout must be 1-${MANAGER_ASK_TIMEOUT_MINUTES_MAX} minutes`);
        }
        const asked = (await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/ask`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            question,
            ...(values.option?.length ? { options: values.option.map((label) => ({ label })) } : {}),
            ...(timeout !== undefined ? { timeoutMinutes: timeout } : {}),
          }),
        }, 'ask refused —')) as { requestId: string };
        io.log(`asked the user — question ${asked.requestId}. Keep working: the answer arrives as a message that names this question.`);
        return 0;
      }
      case 'ask-manager': {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: {
            run: { type: 'string' },
            wait: { type: 'string' },
            check: { type: 'string' },
            kind: { type: 'string' },
            blocking: { type: 'boolean' },
            evidence: { type: 'string', multiple: true },
            option: { type: 'string', multiple: true },
            recommend: { type: 'string' },
          },
        });
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running worker can ask its manager');
        const kind = values.kind?.trim();
        if (kind && kind !== 'question' && kind !== 'objection' && kind !== 'proposal') throw new Error('--kind must be question, objection or proposal');
        const options = values.option?.map((entry) => {
          const cut = entry.indexOf(':');
          const id = entry.slice(0, cut).trim();
          const title = entry.slice(cut + 1).trim();
          if (cut < 0 || !id || !title) throw new Error(`--option must be "<id>: <title>", got "${entry}"`);
          return { id, title };
        });
        // Raising an objection or a proposal that blocks nothing must not stall the worker.
        const aside = (kind === 'objection' || kind === 'proposal') && !values.blocking;
        const wait = number(values.wait, 'wait') ?? (aside && !values.check ? 0 : 60);
        if (!Number.isInteger(wait) || wait < 0 || wait > ASSIST_WAIT_MAX_SECONDS) throw new Error(`--wait must be 0-${ASSIST_WAIT_MAX_SECONDS} seconds`);
        let requestId = values.check?.trim();
        if (!requestId) {
          const text = positionals.join(' ').trim();
          if (!text) throw new Error('usage: onni task ask-manager "<text>" [--kind question|objection|proposal] [--blocking] [--run "<command>"] [--wait <seconds>]');
          const made = (await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/assist`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              text,
              ...(values.run?.trim() ? { command: values.run.trim() } : {}),
              ...(kind ? { kind } : {}),
              ...(values.blocking ? { blocking: true } : {}),
              ...(values.evidence?.length ? { evidence: values.evidence } : {}),
              ...(options ? { options } : {}),
              ...(values.recommend?.trim() ? { recommendation: values.recommend.trim() } : {}),
            }),
          }, 'ask-manager refused —', { missingIsRefusal: true })) as AssistResponse;
          requestId = made.request.id;
          io.log(`asked the manager — request ${requestId}`);
          if (wait === 0) {
            io.log(`Keep working; the answer arrives as a message. To wait for it: onni task ask-manager --check ${requestId}`);
            return 0;
          }
        }
        const polled = (await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/assist/${encodeURIComponent(requestId)}?waitSeconds=${wait}`, {
          method: 'GET',
        }, 'ask-manager refused —', { missingIsRefusal: true })) as AssistResponse;
        const request = polled.request;
        if (request.state === 'open') {
          io.log(`no answer yet (request ${request.id}). Keep working on what does not depend on it; wait again with: onni task ask-manager --check ${request.id}`);
          return 0;
        }
        if (request.result) {
          io.log(`command: ${request.command ?? ''}`);
          io.log(`exit code: ${request.result.exitCode ?? 'none'}${request.result.timedOut ? ' (timed out)' : ''}`);
          io.log(request.result.output);
        } else {
          io.log(request.answer ?? `the manager marked the request ${request.state}`);
        }
        return request.state === 'answered' || request.state === 'ran' ? 0 : 3;
      }
      case 'requests': {
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running manager can list requests');
        const list = (await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/assist`, { method: 'GET' }, 'requests refused —', { missingIsRefusal: true })) as AssistListResponse;
        if (list.requests.length === 0) io.log('no open worker requests');
        for (const request of list.requests) {
          io.log(`${request.id}  ${request.kind}${request.blocking ? ' (blocking)' : ''}  worker ${request.workerId.slice(0, 8)}  ${request.text}`);
          if (request.command) io.log(`    command: ${request.command}`);
          for (const item of request.evidence ?? []) io.log(`    evidence: ${item}`);
          for (const option of request.options ?? []) io.log(`    option ${option.id}${option.id === request.recommendation ? ' (recommended)' : ''}: ${option.title}`);
        }
        return 0;
      }
      case 'answer': {
        const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { decline: { type: 'boolean' }, option: { type: 'string' }, extend: { type: 'string' } } });
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running manager can answer');
        const [requestId, ...words] = positionals;
        if (values.extend !== undefined) {
          // Deep mode: wait longer for the worker's item without answering it (docs/design/work-intensity-modes.md §6.2.4).
          const minutes = Number(values.extend);
          if (!requestId || words.length > 0 || values.decline || values.option || !Number.isInteger(minutes) || minutes < 1) throw new Error('usage: onni task answer <request id> --extend <minutes>');
          const extended = (await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/assist/${encodeURIComponent(requestId)}/extend`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ minutes }),
          }, 'extend refused —', { missingIsRefusal: true })) as AssistResponse;
          io.log(`request ${extended.request.id} still open until ${extended.request.expiresAt}; answer it before then`);
          return 0;
        }
        const text = words.join(' ').trim();
        const option = values.option?.trim();
        if (!requestId || (!text && !values.decline && !option)) throw new Error('usage: onni task answer <request id> "<answer>" [--option <id>] [--decline]');
        const done = (await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/assist/${encodeURIComponent(requestId)}/answer`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...(text ? { text } : {}), ...(values.decline ? { decline: true } : {}), ...(option ? { option } : {}) }),
        }, 'answer refused —', { missingIsRefusal: true })) as AssistResponse;
        io.log(`request ${done.request.id} ${done.request.state}; the worker is told`);
        return 0;
      }
      case 'approve': {
        const { positionals } = parseArgs({ args: rest, allowPositionals: true, options: {} });
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running manager can approve');
        const requestId = positionals[0]?.trim();
        if (!requestId || positionals.length !== 1) throw new Error('usage: onni task approve <request id>');
        const done = (await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/assist/${encodeURIComponent(requestId)}/approve`, {
          method: 'POST',
        }, 'approve refused —', { missingIsRefusal: true })) as AssistResponse;
        const result = done.request.result;
        io.log(`request ${done.request.id} ${done.request.state}: exit ${result?.exitCode ?? 'none'}${result?.timedOut ? ' (timed out)' : ''}; the worker is told`);
        if (result?.output) io.log(result.output);
        return done.request.state === 'ran' ? 0 : 3;
      }
      case 'report': {
        const { values } = parseArgs({
          args: rest,
          allowPositionals: false,
          options: {
            status: { type: 'string' },
            result: { type: 'string' },
            evidence: { type: 'string', multiple: true },
            check: { type: 'string', multiple: true },
            verdict: { type: 'string' },
            suggestions: { type: 'string', multiple: true },
            confidence: { type: 'string' },
            'side-effect': { type: 'string', multiple: true },
            error: { type: 'string', multiple: true },
            next: { type: 'string' },
          },
        });
        if (!values.status || !values.result) throw new Error('--status and --result are required');
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running task can report');
        const checks = (values.check ?? []).map(checkArg);
        if (checks.length > REPORT_CHECKS_MAX) throw new Error(`at most ${REPORT_CHECKS_MAX} --check entries`);
        const body = {
          status: values.status,
          result: values.result,
          evidence: values.evidence ?? [],
          side_effects: values['side-effect'] ?? [],
          errors: values.error ?? [],
          checks,
          suggestions: values.suggestions ?? [],
          ...(values.verdict ? { verdict: values.verdict } : {}),
          ...(values.confidence !== undefined ? { confidence: number(values.confidence, 'confidence') } : {}),
          ...(values.next ? { recommended_next_action: values.next } : {}),
        };
        await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/report`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }, 'report refused —');
        io.log(`report recorded — status ${values.status}${values.verdict ? `, verdict ${values.verdict}` : ''}. It is delivered to your parent when this task settles.`);
        return 0;
      }
      case 'pair': {
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running One & One task can use pair controls');
        const [sub, ...words] = rest;
        const scope = `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/pair`;
        const post = (suffix: string, body: unknown, prefix: string) => callRoute(
          api, io, `${scope}/${suffix}`,
          { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
          prefix, { missingIsRefusal: true },
        );
        if (sub === 'show') {
          const { values, positionals } = parseArgs({ args: words, allowPositionals: true, options: { json: { type: 'boolean' } } });
          if (positionals.length) throw new Error('usage: onni task pair show [--json]');
          const snapshot = await callRoute(api, io, scope, { method: 'GET' }, 'could not read the pair —', { missingIsRefusal: true }) as PairSnapshot;
          io.log(values.json ? JSON.stringify(snapshot, null, 2) : formatPairSnapshot(snapshot));
          return 0;
        }
        if (sub === 'message') {
          const { values, positionals } = parseArgs({
            args: words,
            allowPositionals: true,
            options: { kind: { type: 'string' }, order: { type: 'string' }, 'reply-to': { type: 'string' } },
          });
          const parsed = pairMessageInputSchema.safeParse({
            text: positionals.join(' ').trim(),
            ...(values.kind !== undefined ? { kind: values.kind } : {}),
            ...(values.order !== undefined ? { orderId: values.order } : {}),
            ...(values['reply-to'] !== undefined ? { replyTo: values['reply-to'] } : {}),
          });
          if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => issue.message).join('; '));
          const input: PairMessageInput = parsed.data;
          const message = await post('messages', input, 'pair message refused —') as PairMessage;
          io.log(`pair message ${message.id.slice(0, 8)}: ${message.from}→${message.to} [${input.kind ?? 'note'}]`);
          return 0;
        }
        if (sub === 'propose') {
          const { values, positionals } = parseArgs({
            args: words,
            allowPositionals: true,
            options: {
              json: { type: 'string' }, question: { type: 'string' }, option: { type: 'string', multiple: true },
              recommendation: { type: 'string' }, order: { type: 'string' },
            },
          });
          if (positionals.length) throw new Error('usage: onni task pair propose --question "<question>" --option "<id>:<title>" [--option ...] [--recommendation <id>] [--order <id>]');
          let candidate: unknown;
          if (values.json !== undefined) {
            if (values.question !== undefined || values.option?.length || values.recommendation !== undefined || values.order !== undefined) {
              throw new Error('--json cannot be combined with proposal flags');
            }
            candidate = jsonOption(values.json);
          } else {
            if (!values.question || !values.option?.length) throw new Error('propose needs --question and at least two --option "<id>:<title>" entries (or --json)');
            candidate = {
              question: values.question,
              options: values.option.map((raw) => {
                const separator = raw.indexOf(':');
                const id = (separator < 0 ? raw : raw.slice(0, separator)).trim();
                const title = separator < 0 ? '' : raw.slice(separator + 1).trim();
                if (!id || !title) throw new Error('--option must be "<id>:<title>"');
                return { id, title };
              }),
              ...(values.recommendation !== undefined ? { recommendation: values.recommendation } : {}),
              ...(values.order !== undefined ? { orderId: values.order } : {}),
            };
          }
          const parsed = pairProposalInputSchema.safeParse(candidate);
          if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => issue.message).join('; '));
          const input: PairProposalInput = parsed.data;
          const proposal = await post('proposals', input, 'pair proposal refused —') as { id: string; status: string };
          io.log(`pair proposal ${proposal.id.slice(0, 8)}: ${proposal.status} · ${input.options.map((option) => option.id).join(', ')}`);
          return 0;
        }
        if (sub === 'decide') {
          const { values, positionals } = parseArgs({
            args: words,
            allowPositionals: true,
            options: { proposal: { type: 'string' }, outcome: { type: 'string' }, option: { type: 'string' }, note: { type: 'string' } },
          });
          if (positionals.length) throw new Error('usage: onni task pair decide --proposal <id> --outcome chosen|declined [--option <id>] [--note "<note>"]');
          const parsed = pairDecisionInputSchema.safeParse({
            proposalId: values.proposal ?? '',
            outcome: values.outcome,
            ...(values.option !== undefined ? { optionId: values.option } : {}),
            ...(values.note !== undefined ? { note: values.note } : {}),
          });
          if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => issue.message).join('; '));
          const input: PairDecisionInput = parsed.data;
          const decision = await post('decisions', input, 'pair decision refused —') as { id: string; outcome: string };
          io.log(`pair decision ${decision.id.slice(0, 8)}: ${decision.outcome}${input.optionId ? ` ${input.optionId}` : ''}`);
          return 0;
        }
        if (sub === 'accept') {
          const { values, positionals } = parseArgs({
            args: words,
            allowPositionals: true,
            options: { order: { type: 'string' }, note: { type: 'string' } },
          });
          if (positionals.length) throw new Error('usage: onni task pair accept --order <id> [--note "<note>"]');
          const parsed = pairAcceptInputSchema.safeParse({
            orderId: values.order ?? '',
            ...(values.note !== undefined ? { note: values.note } : {}),
          });
          if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => issue.message).join('; '));
          const input: PairAcceptInput = parsed.data;
          const order = await post('accept', input, 'pair acceptance refused —') as { id: string; status: string };
          io.log(`pair order ${order.id.slice(0, 8)} ${order.status} — run final checks before ONNI:DONE`);
          return 0;
        }
        throw new Error('usage: onni task pair show [--json] | message "<text>" [--kind note|question|answer] [--order <id>] [--reply-to <id>] | propose --question "<question>" --option "<id>:<title>" [--option ...] [--recommendation <id>] [--order <id>] | decide --proposal <id> --outcome chosen|declined [--option <id>] [--note "<note>"] | accept --order <id> [--note "<note>"]');
      }
      case 'merge': {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: { 'to-base': { type: 'boolean' }, abort: { type: 'boolean' } },
        });
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running task can merge');
        const into = values['to-base'] ? 'base' : 'task';
        const source = positionals[0];
        if (into === 'task' && !values.abort && !source) throw new Error('name what to merge: onni task merge <run id or branch>  (or --to-base, or --abort)');
        const result = (await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/merge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ into, ...(source ? { source } : {}), ...(values.abort ? { abort: true } : {}) }),
        }, 'merge refused —')) as { outcome: string; message: string };
        io.log(`${result.outcome}: ${result.message}`);
        return result.outcome === 'conflict' ? 3 : 0;
      }
      case 'budget': {
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running task can read its budget');
        const budget = (await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/budget`, {
          method: 'GET',
        }, 'could not read the budget —')) as DispatchBudget;
        io.log(formatBudgetLine(budget));
        return 0;
      }
      case 'roster': {
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running task can read or change its roster');
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: {
            role: { type: 'string' }, tier: { type: 'string' }, kinds: { type: 'string' }, concurrent: { type: 'string' },
          },
        });
        const action = positionals[0];
        if (!action) {
          if (positionals.length) throw new Error('usage: onni task roster [add <backend[:model]> | remove <backend[:model]>]');
          const result = await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/roster`, { method: 'GET' }, 'could not read the roster —') as { roster: Roster };
          io.log(formatRoster(result.roster));
          return 0;
        }
        if (action !== 'add' && action !== 'remove') throw new Error('usage: onni task roster [add <backend[:model]> [--role <text>] [--tier light|standard|heavy] [--kinds implement,test,explore,review] [--concurrent N] | remove <backend[:model]>]');
        const identity = workerIdentity(positionals[1] ?? '');
        if (positionals.length !== 2) throw new Error(`usage: onni task roster ${action} <backend[:model]>`);
        if (action === 'remove' && (values.role !== undefined || values.tier !== undefined || values.kinds !== undefined || values.concurrent !== undefined)) {
          throw new Error('roster remove does not accept worker options');
        }
        const current = await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/roster`, { method: 'GET' }, 'could not read the roster —') as { roster: Roster };
        let workers = [...current.roster.workers];
        if (action === 'add') {
          const rawConcurrent = number(values.concurrent, 'concurrent');
          const existingIndex = workers.findIndex((worker) => rosterWorkerKey(worker) === rosterWorkerKey(identity));
          const existing = existingIndex >= 0 ? workers[existingIndex] : undefined;
          const candidate = rosterWorkerSchema.safeParse({
            ...existing,
            ...identity,
            ...(values.role !== undefined ? { role: values.role } : {}),
            ...(values.tier !== undefined ? { tier: values.tier } : {}),
            ...(values.kinds !== undefined ? { kinds: values.kinds.split(',').map((kind) => kind.trim()).filter(Boolean) } : {}),
            ...(rawConcurrent !== undefined ? { maxConcurrent: rawConcurrent } : {}),
          });
          if (!candidate.success) throw new Error(`invalid worker: ${candidate.error.issues.map((issue) => issue.message).join('; ')}`);
          if (existingIndex >= 0) workers[existingIndex] = candidate.data;
          else workers.push(candidate.data);
        } else {
          workers = workers.filter((worker) => rosterWorkerKey(worker) !== rosterWorkerKey(identity));
          if (workers.length === current.roster.workers.length) throw new Error(`worker ${rosterWorkerKey(identity)} is not in the current roster`);
          if (!workers.length) throw new Error('the roster must keep at least one worker');
        }
        const updated = await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/roster`, {
          method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workers }),
        }, (status, _body, reason) => `roster ${action} refused (${status === 409 ? 'conflict' : status === 400 ? 'invalid roster' : status}) — ${reason}`) as { roster: Roster };
        io.log(`roster updated\n${formatRoster(updated.roster)}`);
        return 0;
      }
      case 'peek': {
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running task can peek');
        const normalizedArgs: string[] = [];
        let diffPathFromEq: string | undefined;
        for (const arg of rest) {
          if (arg.startsWith('--diff=')) {
            const val = arg.slice('--diff='.length);
            if (!val.trim()) throw new Error('--diff path cannot be empty');
            normalizedArgs.push('--diff');
            diffPathFromEq = val;
          } else {
            normalizedArgs.push(arg);
          }
        }
        const { values, positionals } = parseArgs({
          args: normalizedArgs,
          allowPositionals: true,
          options: {
            all: { type: 'boolean' },
            tail: { type: 'string' },
            transcript: { type: 'boolean' },
            page: { type: 'string' },
            diff: { type: 'boolean' },
          },
        });
        if (values.transcript && values.diff) throw new Error('pass either --transcript or --diff, not both');
        if (values.page !== undefined && !values.transcript) throw new Error('--page requires --transcript');
        const page = number(values.page, 'page');
        if (page !== undefined && (!Number.isInteger(page) || page < 1)) throw new Error('--page must be >= 1');
        const tail = number(values.tail, 'tail');
        if (tail !== undefined && (!Number.isInteger(tail) || tail < 1 || tail > PEEK_TAIL_MAX_LINES)) {
          throw new Error(`--tail must be 1-${PEEK_TAIL_MAX_LINES}`);
        }
        const params = new URLSearchParams();
        if (values.transcript) {
          if (values.all || tail !== undefined) throw new Error('--transcript cannot be combined with --all or --tail');
          if (positionals.length !== 1 || !positionals[0]?.trim()) throw new Error('usage: onni task peek <worker id> --transcript [--page N]');
          params.set('target', positionals[0].trim());
          params.set('transcript', '1');
          if (page !== undefined) params.set('page', String(page));
        } else if (values.diff) {
          if (values.all || tail !== undefined) throw new Error('--diff cannot be combined with --all or --tail');
          const maxPositionals = diffPathFromEq !== undefined ? 1 : 2;
          if (positionals.length < 1 || positionals.length > maxPositionals || !positionals[0]?.trim()) {
            throw new Error('usage: onni task peek <worker id> --diff [<path>]');
          }
          const diffPath = diffPathFromEq ?? positionals[1];
          if (diffPath !== undefined && !diffPath.trim()) throw new Error('--diff path cannot be empty');
          params.set('target', positionals[0].trim());
          params.set('diff', '1');
          if (diffPath !== undefined) params.set('path', diffPath.trim());
        } else {
          if (positionals.length > 1) throw new Error('usage: onni task peek [<worker id>] [--all] [--tail <1-30>]');
          const target = positionals[0]?.trim();
          if (target && values.all) throw new Error('name an id OR pass --all, not both');
          if (target) params.set('target', target);
          if (values.all) params.set('all', '1');
          if (tail !== undefined) params.set('tail', String(tail));
        }
        const query = params.toString();
        const peek = (await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/peek${query ? `?${query}` : ''}`, {
          method: 'GET',
        }, 'could not peek —')) as DispatchPeek;
        io.log(formatPeek(peek));
        return 0;
      }
      case 'message': {
        const { positionals } = parseArgs({ args: rest, allowPositionals: true, options: {} });
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running task can message a worker');
        if (positionals.length !== 2 || !positionals[0]?.trim()) {
          throw new Error('usage: onni task message <worker id> "<text>"');
        }
        const [target, rawText] = positionals;
        const text = rawText?.trim() ?? '';
        if (!text || text.length > MANAGER_MESSAGE_MAX_CHARS) {
          throw new Error(`message text must be 1-${MANAGER_MESSAGE_MAX_CHARS} characters`);
        }
        const result = (await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/worker-message`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ target, text }),
        }, 'message refused —')) as DispatchManagerMessageResult;
        const detail = `manager message ${result.deliveryId.slice(0, 8)} to ${target}: ${result.state} (${result.capability})${result.reasonCode ? ` — ${result.reasonCode}` : ''}`;
        const caveat = 'adapter acceptance is not proof the worker read or understood it';
        if (result.state === 'rejected' || result.state === 'expired') {
          io.error(`${detail}; ${caveat}`);
          return 3;
        }
        io.log(`${detail}; ${caveat}`);
        return 0;
      }
      case 'cancel': {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: { reason: { type: 'string' } },
        });
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running task can cancel a worker');
        const target = positionals[0]?.trim();
        if (!target || positionals.length !== 1) throw new Error('usage: onni task cancel <worker id> [--reason "<reason>"]');
        const reason = values.reason?.trim();
        if (reason !== undefined && (!reason || reason.length > MANAGER_CANCEL_REASON_MAX_CHARS)) {
          throw new Error(`--reason must be 1-${MANAGER_CANCEL_REASON_MAX_CHARS} characters`);
        }
        const result = (await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/worker-cancel`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ target, ...(reason !== undefined ? { reason } : {}) }),
        }, 'cancel refused —')) as DispatchManagerCancelResult;
        io.log(`cancelled worker ${result.targetId}; manager report status ${result.reportStatus}${result.reason ? ` — ${result.reason}` : ''}`);
        return 0;
      }
      case 'redirect': {
        const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: { backend: { type: 'string' }, model: { type: 'string' } } });
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running task can redirect a worker');
        if (positionals.length !== 2 || !positionals[0]?.trim()) {
          throw new Error('usage: onni task redirect <worker id> "<instruction>" [--backend <worker backend> [--model <model>]]');
        }
        const target = positionals[0].trim();
        const instruction = positionals[1]?.trim() ?? '';
        if (!instruction || instruction.length > MANAGER_REDIRECT_INSTRUCTION_MAX_CHARS) {
          throw new Error(`redirect instruction must be 1-${MANAGER_REDIRECT_INSTRUCTION_MAX_CHARS} characters`);
        }
        if (values.model !== undefined && values.backend === undefined) throw new Error('--model requires --backend');
        const worker = values.backend !== undefined ? {
          backend: values.backend,
          ...(values.model !== undefined ? { model: values.model } : {}),
        } : undefined;
        const result = (await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/worker-redirect`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ target, instruction, ...(worker ? { worker } : {}) }),
        }, (status, body, reason) => {
          if (status === 409 && typeof body === 'object' && body !== null && 'cancelledRunId' in body && typeof body.cancelledRunId === 'string') {
            return `source ${body.cancelledRunId} was cancelled; replacement was refused — ${reason}`;
          }
          return `redirect refused — ${reason}`;
        })) as DispatchManagerRedirectResult;
        io.log(`redirected worker ${result.cancelledRunId} to replacement ${result.replacement.id}${result.replacement.branch ? ` on branch ${result.replacement.branch}` : ''}; repointed ${result.repointedDependents} dependent${result.repointedDependents === 1 ? '' : 's'}`);
        return 0;
      }
      case 'revise': {
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running manager can revise a worker');
        const { values, positionals } = parseArgs({
          args: rest, allowPositionals: true, options: { success: { type: 'string' }, scope: { type: 'string' } },
        });
        const input = workerReviseInputSchema.safeParse({
          target: positionals[0], instruction: positionals[1], scope: values.scope, successCriteria: values.success,
        });
        if (!input.success || positionals.length !== 2) {
          throw new Error('usage: onni task revise <worker> "<instruction>" [--success "..."] [--scope "..."]');
        }
        const result = await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/worker-revise`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input.data),
        }, 'revision refused —', { missingIsRefusal: true }) as WorkerReviseResult;
        io.log(`queued revision ${result.revision} for worker ${result.targetId}; verify and decide again after its report`);
        return 0;
      }
      case 'verify': {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: { only: { type: 'string', multiple: true }, baseline: { type: 'boolean' } },
        });
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running task can verify a worker');
        const target = positionals[0];
        if (!target || positionals.length !== 1) throw new Error('a worker id is required: onni task verify <worker id>');
        let body = JSON.stringify({
          target,
          ...(values.only?.length ? { only: values.only } : {}),
          ...(values.baseline ? { baseline: true } : {}),
        });
        // Start + poll: each request waits only ~20 s (well under Node's ~300 s response-header
        // timeout), so a long queue wait plus the checks can take the whole verify allowance.
        const startedAt = Date.now();
        let result: DispatchVerifyResult;
        for (;;) {
          if (Date.now() - startedAt > VERIFY_CLIENT_TIMEOUT_MS) {
            throw new Error('verify timed out waiting for the result');
          }
          const polled = (await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/verify/poll`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
            signal: AbortSignal.timeout(VERIFY_POLL_WAIT_MS + 40_000),
          }, 'verify refused —')) as DispatchVerifyPollResponse;
          if (polled.state === 'running') {
            if (!polled.jobId) throw new Error('verify did not return a job id — restart Onni');
            body = JSON.stringify({ jobId: polled.jobId });
            continue;
          }
          result = polled;
          break;
        }
        io.log(formatVerify(result, target.slice(0, 8)));
        if (result.baseline) {
          if (result.baseline.state === 'unavailable') return 4;
          return result.baseline.verdict === 'no-new-failures' ? 0 : result.baseline.verdict === 'new-failures' ? 3 : 4;
        }
        return result.state === 'passed' ? 0 : result.state === 'failed' ? 3 : 4;
      }
      case 'decide': {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: { note: { type: 'string' }, manual: { type: 'boolean' }, criterion: { type: 'string', multiple: true } },
        });
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running task can decide on a worker');
        const [target, decision] = positionals.map((word) => word.trim());
        if (!target || positionals.length !== 2 || (decision !== 'accept' && decision !== 'leave-out')) {
          throw new Error('usage: onni task decide <worker id> accept|leave-out --note "<what you checked>" [--criterion "<n>=met|not-met|unchecked: <how>"]… [--manual]');
        }
        const criteria = values.criterion?.map(parseCriterion);
        const note = values.note?.trim() ?? '';
        if (note.length < WORKER_DECISION_NOTE_MIN_CHARS || note.length > WORKER_DECISION_NOTE_MAX_CHARS) {
          throw new Error(`--note must be ${WORKER_DECISION_NOTE_MIN_CHARS}-${WORKER_DECISION_NOTE_MAX_CHARS} characters: say what you checked against the order`);
        }
        const result = (await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/worker-decision`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ target, decision, note, ...(values.manual ? { manual: true } : {}), ...(criteria ? { criteria } : {}) }),
        }, 'decide refused —')) as WorkerDecisionResult;
        io.log(`${result.decision} recorded for worker ${result.targetId}${result.verified ? ` (${result.verified === 'passed' ? 'verify passed' : 'manual review'})` : ''}`);
        if (result.advice) io.log(result.advice);
        return 0;
      }
      case 'conflicts': {
        const { positionals } = parseArgs({ args: rest, allowPositionals: true, options: {} });
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running task can check its worker conflicts');
        if (positionals.length > 1) throw new Error('usage: onni task conflicts [<worker id>]');
        const params = new URLSearchParams();
        if (positionals[0]) params.set('target', positionals[0]);
        const query = params.toString();
        const conflicts = (await callRoute(
          api,
          io,
          '/runs/' + encodeURIComponent(env.ONNI_TASK_ID) + '/conflicts' + (query ? '?' + query : ''),
          { method: 'GET' },
          'conflicts refused —',
        )) as DispatchConflicts;
        io.log(formatConflicts(conflicts));
        return 0;
      }
      case 'memory': {
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running task can write project memory');
        const [sub, ...words] = rest;
        if (sub !== 'add') throw new Error('usage: onni task memory add "<lesson>"');
        const entry = words.join(' ').trim();
        if (!entry) throw new Error('memory add needs a lesson');
        const memory = (await callRoute(api, io, `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/memory`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ entry }),
        }, 'could not save memory —')) as ManagerMemoryRead;
        io.log(`memory now ${memory.bytes}/${memory.maxBytes} bytes`);
        return 0;
      }
      case 'plan': {
        if (!env.ONNI_TASK_ID) throw new Error('ONNI_TASK_ID is not set — only a running task can use the tree plan');
        const scope = `/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/plan`;
        const print = (plan: TreePlan): void => {
          if (plan.parts.length === 0) {
            io.log('no plan yet — write one with: onni task plan set --json @plan.json');
            return;
          }
          io.log(`plan: ${plan.parts.length} part${plan.parts.length === 1 ? '' : 's'} · revision ${plan.revision}${plan.updatedAt ? ` · updated ${plan.updatedAt}` : ''}`);
          for (const part of plan.parts) {
            const flags = [
              part.worker ? `worker: ${sanitizeMemoryEntry(part.worker)}` : '',
              part.after?.length ? `after: ${part.after.map((ref) => sanitizeMemoryEntry(ref)).join(', ')}` : '',
              part.runId ? `run: ${part.runId.slice(0, 8)}` : '',
              part.assumptions?.length ? `assumes: ${part.assumptions.map((item) => sanitizeMemoryEntry(item)).join('; ')}` : '',
              part.risks?.length ? `risks: ${part.risks.map((item) => sanitizeMemoryEntry(item)).join('; ')}` : '',
            ].filter(Boolean).join(' · ');
            io.log(`- [${part.status}] ${sanitizeMemoryEntry(part.id)}: ${sanitizeMemoryEntry(part.title)}${flags ? ` — ${flags}` : ''}`);
          }
        };
        const [sub, ...words] = rest;
        if (sub === undefined || sub === 'show') {
          print((await callRoute(api, io, scope, { method: 'GET' }, 'could not read the plan —')) as TreePlan);
          return 0;
        }
        if (sub === 'set') {
          const { values } = parseArgs({ args: words, allowPositionals: false, options: { json: { type: 'string' } } });
          if (!values.json) throw new Error(`plan set needs --json '<json>' or --json @path`);
          let raw = values.json;
          if (raw.startsWith('@')) {
            try {
              raw = readFileSync(raw.slice(1), 'utf8');
            } catch (error) {
              throw new Error(`could not read ${raw.slice(1)} — ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch (error) {
            throw new Error(`--json is not valid JSON — ${error instanceof Error ? error.message : String(error)}`);
          }
          const parts = Array.isArray(parsed) ? parsed : (parsed as { parts?: unknown } | null)?.parts;
          if (!Array.isArray(parts)) throw new Error('the plan must be an array of parts, or an object with a "parts" array');
          // Read for the revision, then replace: the server refuses a stale revision instead of
          // silently merging two writers' plans.
          const current = (await callRoute(api, io, scope, { method: 'GET' }, 'could not read the plan —')) as TreePlan;
          const saved = (await callRoute(api, io, scope, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ parts, revision: current.revision }),
          }, 'could not save the plan —')) as TreePlan;
          io.log(`plan saved: ${saved.parts.length} part${saved.parts.length === 1 ? '' : 's'} · revision ${saved.revision}`);
          return 0;
        }
        if (sub === 'update') {
          const { values } = parseArgs({
            args: words,
            allowPositionals: false,
            options: { part: { type: 'string' }, status: { type: 'string' }, run: { type: 'string' } },
          });
          if (!values.part) throw new Error('plan update needs --part <id>');
          if (!values.status && !values.run) throw new Error('plan update needs --status and/or --run');
          const plan = (await callRoute(api, io, `${scope}/parts/${encodeURIComponent(values.part)}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              ...(values.status ? { status: values.status } : {}),
              ...(values.run ? { runId: values.run } : {}),
            }),
          }, 'could not update the plan —')) as TreePlan;
          const part = plan.parts.find((candidate) => candidate.id === values.part);
          io.log(`plan part "${values.part}"${part ? ` → [${part.status}]` : ' updated'}`);
          return 0;
        }
        throw new Error('usage: onni task plan show | plan set --json \'<json>\'|@path | plan update --part <id> --status planned|assigned|done|dropped [--run <id8>]');
      }
      case 'list':
      case 'tree': {
        const anchor = command === 'tree' ? rest[0] : env.ONNI_TASK_ID;
        if (!anchor) throw new Error(command === 'tree' ? 'a run id is required' : 'ONNI_TASK_ID is not set');
        const runs = (await callRoute(api, io, '/runs', { method: 'GET' }, 'could not list runs —')) as Array<{
          id: string;
          title: string;
          status: string;
          costUsd?: number;
          branch?: string;
          autoResumeAt?: string;
          autoResumeReason?: 'usage_limit' | 'transient';
          dispatch?: { rootRunId: string; parentRunId?: string; workerKey?: string; report?: { status: string; verdict?: string } };
        }>;
        const me = runs.find((run) => run.id === anchor || run.id.startsWith(anchor));
        if (!me) throw new Error(`no run ${anchor}`);
        const rootId = me.dispatch?.rootRunId ?? me.id;
        const byParent = new Map<string, typeof runs>();
        for (const run of runs) {
          if (run.dispatch?.rootRunId !== rootId) continue;
          const key = run.dispatch.parentRunId ?? '';
          byParent.set(key, [...(byParent.get(key) ?? []), run]);
        }
        const print = (run: (typeof runs)[number], depth: number): void => {
          const cost = run.costUsd !== undefined ? ` $${run.costUsd.toFixed(2)}` : '';
          const report = run.dispatch?.report ? ` → ${run.dispatch.report.status}${run.dispatch.report.verdict ? ` (${run.dispatch.report.verdict})` : ''}` : '';
          const worker = run.dispatch?.workerKey?.replace(/:$/, '');
          const hold = run.status === 'failed' && run.autoResumeAt && run.autoResumeReason !== 'transient'
            ? ` (usage limit until ${run.autoResumeAt})` : '';
          io.log(`${'  '.repeat(depth)}${run.id.slice(0, 8)}  ${run.status}${hold}${cost}  ${run.title}${worker ? `  (${worker})` : ''}${run.branch ? `  [${run.branch}]` : ''}${report}`);
          for (const child of byParent.get(run.id) ?? []) print(child, depth + 1);
        };
        const root = runs.find((run) => run.id === rootId);
        if (root) print(root, 0);
        else for (const child of byParent.get('') ?? []) print(child, 0);
        return 0;
      }
      default:
        io.error(`onni task: unknown command "${command}"\n\n${USAGE}`);
        return 2;
    }
  } catch (error) {
    io.error(`onni task: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
