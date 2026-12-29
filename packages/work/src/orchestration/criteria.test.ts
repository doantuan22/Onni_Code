import { workerDecisionInputSchema } from '@onni/contract';
import { describe, expect, it } from 'vitest';
import { planBlock } from '../workflows/manager-worker.ts';
import { judgeCriteria, openCriteria, splitCriteria } from './criteria.ts';

describe('success criteria', () => {
  it('reads one criterion per line or clause', () => {
    expect(splitCriteria('- route answers 200; CSV has a header\n2. tests pass')).toEqual(['route answers 200', 'CSV has a header', 'tests pass']);
    // Numbers written on one line win over `;`, so the manager judges the numbers it wrote.
    expect(splitCriteria('1. chat is wrapped; others are not. 2. one reminder. 3. tests pass')).toEqual(['chat is wrapped; others are not.', 'one reminder.', 'tests pass']);
    expect(splitCriteria(undefined)).toEqual([]);
  });

  it('wants every criterion judged once, and a met one explained', () => {
    const criteria = ['a', 'b'];
    expect(judgeCriteria(criteria, [])).toMatchObject({ refused: expect.stringContaining('1. a | 2. b') });
    expect(judgeCriteria(criteria, [{ n: 1, state: 'met' }, { n: 2, state: 'unchecked' }])).toMatchObject({ refused: expect.stringContaining('without saying how') });
    expect(judgeCriteria(criteria, [{ n: 1, state: 'unchecked' }, { n: 1, state: 'unchecked' }])).toMatchObject({ refused: expect.stringContaining('twice') });
    expect(judgeCriteria(criteria, [{ n: 3, state: 'unchecked' }])).toMatchObject({ refused: expect.stringContaining('no criterion 3') });
    const judged = judgeCriteria(criteria, [{ n: 2, state: 'unchecked' }, { n: 1, state: 'met', how: 'ran it' }]);
    expect(judged).toEqual({ record: [{ text: 'a', state: 'met', how: 'ran it' }, { text: 'b', state: 'unchecked' }] });
    expect('record' in judged && openCriteria(judged.record)).toBe('unchecked: b');
  });

  it('is accepted by the decision request body', () => {
    const body = { target: 'abc', decision: 'accept', note: 'read the diff by hand', criteria: [{ n: 1, state: 'not-met' }] };
    expect(workerDecisionInputSchema.safeParse(body).success).toBe(true);
  });
});

describe('plan notes', () => {
  it('shows what a part assumes and risks', () => {
    const block = planBlock({ parts: [{ id: 'api', title: 'API', status: 'planned', assumptions: ['the schema is final'], risks: ['slow query'] }], updatedAt: 'x', revision: '1' });
    expect(block).toContain('assumes: the schema is final');
    expect(block).toContain('risks: slow query');
  });
});
