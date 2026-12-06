/**
 * The worker–manager exchange rules (docs/design/orchestration-core.md §4.3): what a worker may
 * raise, how often, how long it waits and what it is told when nobody answers. Pure — the engine
 * keeps the files and delivers the text.
 */
import { ASSIST_OPEN_PER_WORKER_MAX, EXCHANGE_PER_ORDER_MAX, type AssistKind, type AssistRequest, type AssistState, type Intensity } from '@onni/contract';

export type ExchangeKind = 'question' | 'objection' | 'proposal';

export function isExchangeKind(kind: AssistKind): kind is ExchangeKind {
  return kind === 'question' || kind === 'objection' || kind === 'proposal';
}

const KIND_LABEL: Record<AssistKind, string> = {
  question: 'question',
  objection: 'objection',
  proposal: 'proposal',
  run: 'command request',
  denied: 'refused command',
};

export function exchangeLabel(kind: AssistKind): string {
  return KIND_LABEL[kind];
}

export const EXCHANGE_BLOCKING_TTL_MS = 30 * 60_000;
export const EXCHANGE_OPEN_TTL_MS = 20 * 60_000;

/**
 * What a root's work intensity changes about the exchange (docs/design/work-intensity-modes.md
 * §5.4, §6.2). Every number is a hard constant: a mode moves a ceiling, never removes one, and
 * the count still includes answered items (it bounds back-and-forth, not the backlog).
 */
export interface ExchangeRules {
  perOrderMax: number;
  openPerWorkerMax: number;
  blockingTtlMs: number;
  openTtlMs: number;
  /** `fast`: nothing a worker raises holds it up; it decides and says so in its report. */
  forceNonBlocking: boolean;
}

const DEFAULT_RULES: ExchangeRules = {
  perOrderMax: EXCHANGE_PER_ORDER_MAX,
  openPerWorkerMax: ASSIST_OPEN_PER_WORKER_MAX,
  blockingTtlMs: EXCHANGE_BLOCKING_TTL_MS,
  openTtlMs: EXCHANGE_OPEN_TTL_MS,
  forceNonBlocking: false,
};
const FAST_RULES: ExchangeRules = { ...DEFAULT_RULES, blockingTtlMs: 5 * 60_000, openTtlMs: 5 * 60_000, forceNonBlocking: true };
const DEEP_RULES: ExchangeRules = { ...DEFAULT_RULES, perOrderMax: 8, openPerWorkerMax: 5, blockingTtlMs: 15 * 60_000, openTtlMs: 10 * 60_000 };

export function exchangeRules(intensity?: Intensity): ExchangeRules {
  return intensity === 'fast' ? FAST_RULES : intensity === 'deep' ? DEEP_RULES : DEFAULT_RULES;
}

/** The cap counts every item, answered or not: it bounds back-and-forth, not the backlog. */
export function exchangeCapRefusal(mine: readonly Pick<AssistRequest, 'kind'>[], rules: ExchangeRules = DEFAULT_RULES): string | undefined {
  if (mine.filter((request) => isExchangeKind(request.kind)).length < rules.perOrderMax) return undefined;
  return `this order already raised ${rules.perOrderMax} questions, objections or proposals; decide yourself and say so in your report`;
}

export function exchangeDeadline(now: number, blocking: boolean, rules: ExchangeRules = DEFAULT_RULES): string {
  return new Date(now + (blocking ? rules.blockingTtlMs : rules.openTtlMs)).toISOString();
}

export function isExpired(request: Pick<AssistRequest, 'state' | 'expiresAt'>, now: number): boolean {
  return request.state === 'open' && request.expiresAt !== undefined && Date.parse(request.expiresAt) <= now;
}

/** Why an open item stops waiting without the manager's answer. */
export type ExchangeEnd = 'expired' | 'manager-gone' | 'worker-ended';

function endAnswer(request: Pick<AssistRequest, 'id' | 'blocking'>, end: ExchangeEnd): string {
  if (end === 'worker-ended') return 'The worker ended before this was answered.';
  const why = end === 'expired' ? 'Your manager did not answer in time.' : 'Your manager has ended, so no answer is coming.';
  return request.blocking
    ? `${why} Stop the work that depends on this and report --status blocked, naming request ${request.id}.`
    : `${why} Decide on your recommendation (or your best judgment) and say so in your report.`;
}

export function endExchange(request: AssistRequest, end: ExchangeEnd, now: number): AssistRequest {
  const state: AssistState = end === 'expired' ? 'expired' : 'closed';
  return { ...request, state, resolvedAt: new Date(now).toISOString(), answer: endAnswer(request, end) };
}

const RAISED_MAX_CHARS = 1_500;

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function raisedLine(request: AssistRequest): string {
  const options = request.options
    ? ` — options: ${request.options.map((option) => `${option.id} (${option.title})`).join(', ')}; recommends ${request.recommendation}`
    : '';
  const evidence = request.evidence?.length ? ` — evidence: ${request.evidence.join(' · ')}` : '';
  return `- ${exchangeLabel(request.kind)} ${request.id}: ${clip(request.text.replace(/\s+/g, ' '), 300)}${clip(`${options}${evidence}`, 300)}`;
}

/** What a settling worker raised and nobody answered; it travels inside its report. */
export function unansweredBlock(requests: readonly AssistRequest[]): string | undefined {
  const open = requests.filter((request) => request.state === 'open' && isExchangeKind(request.kind));
  if (open.length === 0) return undefined;
  return clip(['Raised by the worker and never answered (answer in your decision note):', ...open.map(raisedLine)].join('\n'), RAISED_MAX_CHARS);
}

const SECTION_HEADING = /^[\s#*_]*objections?\s*(?:\/|and|&)\s*proposals?[\s*_]*:?[\s*_]*(.*)$/i;

/** The "Objections / Proposals" section of a final report from a worker that cannot ask mid-task. */
export function objectionsSection(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => SECTION_HEADING.test(line));
  if (start < 0) return undefined;
  const body = [SECTION_HEADING.exec(lines[start]!)![1]!];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*#{1,6}\s/.test(line)) break;
    body.push(line);
  }
  const section = body.join('\n').trim();
  if (!section || /^[-*\s]*(none|n\/a)[.\s]*$/i.test(section)) return undefined;
  return clip(`Objections / Proposals from the worker (answer in your decision note):\n${section}`, RAISED_MAX_CHARS);
}

/** Open items of workers that are still alive; the manager owes each an answer before DONE. */
export function unansweredIds(requests: readonly AssistRequest[], workerAlive: (workerId: string) => boolean): string[] {
  return requests
    .filter((request) => request.state === 'open' && isExchangeKind(request.kind) && workerAlive(request.workerId))
    .map((request) => `${request.id} (${exchangeLabel(request.kind)} from ${request.workerId.slice(0, 8)})`);
}
