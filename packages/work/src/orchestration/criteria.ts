/**
 * Accepting an implement order criterion by criterion (docs/design/orchestration-core.md §4.4):
 * what was met, what was not, what nobody checked, and how. Pure.
 */
import { CRITERIA_MAX, CRITERION_TEXT_MAX_CHARS, type WorkerCriterion, type WorkerCriterionInput } from '@onni/contract';

/**
 * The order's success criteria as a list: by its own numbers when it has them on one line
 * ("1. … 2. …"), otherwise one per line or per `;`-separated clause.
 */
export function splitCriteria(text: string | undefined): string[] {
  const source = text ?? '';
  const inline = !/\n/.test(source.trim()) && /^\s*1[.)]\s/.test(source) && /\s2[.)]\s/.test(source);
  return source
    .split(inline ? /\s+(?=\d{1,2}[.)]\s)/ : /\r?\n|;\s+/)
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim())
    .filter(Boolean)
    .slice(0, CRITERIA_MAX)
    .map((line) => (line.length <= CRITERION_TEXT_MAX_CHARS ? line : `${line.slice(0, CRITERION_TEXT_MAX_CHARS - 1)}…`));
}

function numbered(criteria: readonly string[]): string {
  return criteria.map((text, index) => `${index + 1}. ${text}`).join(' | ');
}

/** An accept names every criterion once; a `met` says how it was established. */
export function judgeCriteria(
  criteria: readonly string[],
  given: readonly WorkerCriterionInput[],
): { record: WorkerCriterion[] } | { refused: string } {
  const teach = `Judge each success criterion: ${numbered(criteria)}. Add one --criterion "<n>=met|not-met|unchecked: <how you checked>" per number.`;
  const byNumber = new Map<number, WorkerCriterionInput>();
  for (const entry of given) {
    if (entry.n > criteria.length) return { refused: `cannot accept: there is no criterion ${entry.n}. ${teach}` };
    if (byNumber.has(entry.n)) return { refused: `cannot accept: criterion ${entry.n} is judged twice. ${teach}` };
    if (entry.state === 'met' && !entry.how) return { refused: `cannot accept: criterion ${entry.n} is "met" without saying how you checked it. ${teach}` };
    byNumber.set(entry.n, entry);
  }
  if (byNumber.size < criteria.length) return { refused: `cannot accept yet. ${teach}` };
  return {
    record: criteria.map((text, index) => {
      const entry = byNumber.get(index + 1)!;
      return { text, state: entry.state, ...(entry.how ? { how: entry.how } : {}) };
    }),
  };
}

export function uncheckedCriteria(criteria: readonly string[]): WorkerCriterion[] {
  return criteria.map((text) => ({ text, state: 'unchecked' }));
}

export function criterionLine(entry: WorkerCriterion): string {
  return `${entry.state}: ${entry.text}${entry.how ? ` (${entry.how})` : ''}`;
}

/** What an accept left open, or undefined when every criterion was met. */
export function openCriteria(criteria: readonly WorkerCriterion[] | undefined): string | undefined {
  const open = (criteria ?? []).filter((entry) => entry.state !== 'met');
  return open.length ? open.map((entry) => `${entry.state}: ${entry.text}`).join('; ') : undefined;
}
