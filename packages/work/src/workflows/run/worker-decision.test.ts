import { describe, expect, it } from 'vitest';
import type { RunRecord } from '../../runs/store.ts';
import { acceptBasis, integrationGaps } from './worker-decision.ts';

type Rec = Pick<RunRecord, 'id' | 'title' | 'status' | 'dispatch' | 'diffStat'>;
const worker = (id: string, patch: Partial<Rec> = {}, dispatch: Partial<NonNullable<Rec['dispatch']>> = {}): Rec => ({
  id,
  title: id,
  status: 'done',
  ...patch,
  dispatch: { rootRunId: 'root', parentRunId: 'root', ...dispatch },
});
const order = (kind: 'implement' | 'review') => ({ objective: 'o', title: 't', kind, retryLimit: 0, backend: 'codex' as const, after: [] });

describe('integrationGaps', () => {
  it('lists running workers and settled ones with work but no decision', () => {
    const runs: Rec[] = [
      { id: 'root', title: 'root', status: 'running', dispatch: { rootRunId: 'root' } },
      worker('live0000', { status: 'running' }),
      worker('undec000'),
      worker('partial0', {}, { report: { status: 'partial', result: 'r', evidence: [], side_effects: [], errors: [], checks: [], suggestions: [] } }),
      worker('decided0', {}, { decision: { decision: 'accept', note: 'n', at: 'x' } }),
      worker('review00', {}, { order: order('review') }),
      worker('redirect', {}, { redirectedTo: 'other' }),
      worker('failed00', { status: 'failed' }),
      worker('nodiff00', { diffStat: { files: 0, adds: 0, dels: 0 } }),
      { id: 'foreign0', title: 'f', status: 'done', dispatch: { rootRunId: 'other' } },
    ];
    const gaps = integrationGaps(runs, 'root', () => false);
    expect(gaps.live).toEqual(['live0000 "live0000"']);
    expect(gaps.undecided).toEqual(['undec000 "undec000" (done)', 'partial0 "partial0" (partial)']);
  });

  it('counts a terminal record that is still active as live', () => {
    expect(integrationGaps([worker('settling')], 'root', () => true).live).toHaveLength(1);
  });
});

describe('acceptBasis', () => {
  const verified = (state: 'passed' | 'failed', headCommit = 'abcdef1') =>
    ({ dispatch: { rootRunId: 'root', verify: { runs: 1, last: { at: 'x', headCommit, state, source: 'discovered' as const, results: [] } } } });

  it('accepts only a passing verify at the same head without --manual', () => {
    expect(acceptBasis(verified('passed'), 'abcdef1234', false)).toEqual({ verified: 'passed' });
    expect(acceptBasis(verified('passed'), '1234567', false)).toMatchObject({ refused: expect.stringContaining('stale') });
    expect(acceptBasis(verified('failed'), 'abcdef1', false)).toMatchObject({ refused: expect.stringContaining('FAILED') });
    expect(acceptBasis({ dispatch: { rootRunId: 'root' } }, 'abcdef1', false)).toMatchObject({ refused: expect.stringContaining('not been verified') });
    expect(acceptBasis({ dispatch: { rootRunId: 'root' } }, undefined, true)).toEqual({ verified: 'manual' });
  });
});
