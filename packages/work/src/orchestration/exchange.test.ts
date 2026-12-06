import { assistAnswerInputSchema, assistCreateInputSchema, type AssistRequest } from '@onni/contract';
import { describe, expect, it } from 'vitest';
import { exchangeCapRefusal, exchangeDeadline, exchangeRules, objectionsSection, unansweredIds } from './exchange.ts';
import { integrationDoneGate } from './gates.ts';

describe('what a worker may raise', () => {
  it('requires evidence for an objection and options plus a recommendation for a proposal', () => {
    const options = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }];
    expect(assistCreateInputSchema.safeParse({ text: 't', kind: 'objection' }).success).toBe(false);
    expect(assistCreateInputSchema.safeParse({ text: 't', kind: 'objection', evidence: ['e'] }).success).toBe(true);
    expect(assistCreateInputSchema.safeParse({ text: 't', kind: 'proposal', options }).success).toBe(false);
    expect(assistCreateInputSchema.safeParse({ text: 't', kind: 'proposal', options, recommendation: 'c' }).success).toBe(false);
    expect(assistCreateInputSchema.safeParse({ text: 't', kind: 'proposal', options, recommendation: 'a' }).success).toBe(true);
    expect(assistCreateInputSchema.safeParse({ text: 't', kind: 'objection', evidence: ['e'], command: 'ls' }).success).toBe(false);
    expect(assistAnswerInputSchema.safeParse({ option: 'a' }).success).toBe(true);
    expect(assistAnswerInputSchema.safeParse({}).success).toBe(false);
  });
});

describe('objectionsSection', () => {
  it('takes the section up to the next heading, and ignores an empty one', () => {
    const text = 'Done.\n\n## Objections / Proposals\n- the route already exists (src/a.ts)\n\n## Next\nnothing';
    expect(objectionsSection(text)).toContain('the route already exists');
    expect(objectionsSection(text)).not.toContain('nothing');
    expect(objectionsSection('**Objections / Proposals:** use the other parser')).toContain('use the other parser');
    expect(objectionsSection('## Objections / Proposals\nNone.')).toBeUndefined();
    expect(objectionsSection('I had no objections or proposals to add.')).toBeUndefined();
    expect(objectionsSection(undefined)).toBeUndefined();
  });
});

describe('DONE with something unanswered', () => {
  it('names the open requests of live workers and how to answer them', () => {
    const item = (id: string, workerId: string): AssistRequest => ({ id, workerId, kind: 'question', state: 'open', text: 'q', askedAt: 'x' });
    const unanswered = unansweredIds([item('aaaa1111', 'live-worker'), item('bbbb2222', 'gone-worker')], (id) => id === 'live-worker');
    expect(unanswered).toEqual(['aaaa1111 (question from live-wor)']);
    const verdict = integrationDoneGate({ live: [], undecided: [], blocks: 0, unanswered });
    expect(verdict).toMatchObject({ allow: false });
    expect(!verdict.allow && verdict.message).toContain('onni task answer');
  });
});

describe('exchange rules by work intensity', () => {
  const items = (n: number) => Array.from({ length: n }, () => ({ kind: 'question' as const }));

  it('is today\'s rule with no intensity: 3 per order, 20 / 30 minutes', () => {
    const rules = exchangeRules(undefined);
    expect(rules).toEqual({ perOrderMax: 3, openPerWorkerMax: 3, blockingTtlMs: 30 * 60_000, openTtlMs: 20 * 60_000, forceNonBlocking: false });
    expect(exchangeCapRefusal(items(2), rules)).toBeUndefined();
    expect(exchangeCapRefusal(items(3), rules)).toContain('3 questions');
    expect(exchangeCapRefusal(items(3))).toBe(exchangeCapRefusal(items(3), rules));
  });

  it('deep raises the ceilings but keeps them finite and shortens the wait', () => {
    const rules = exchangeRules('deep');
    expect(rules.perOrderMax).toBe(8);
    expect(exchangeCapRefusal(items(7), rules)).toBeUndefined();
    expect(exchangeCapRefusal(items(8), rules)).toContain('8 questions');
    expect(rules.blockingTtlMs).toBeLessThan(30 * 60_000);
    expect(Date.parse(exchangeDeadline(0, true, rules))).toBe(rules.blockingTtlMs);
  });

  it('fast never lets an item block and expires it in five minutes', () => {
    const rules = exchangeRules('fast');
    expect(rules.forceNonBlocking).toBe(true);
    expect(Date.parse(exchangeDeadline(0, false, rules))).toBe(5 * 60_000);
  });
});
