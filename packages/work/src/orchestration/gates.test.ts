import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunRecord } from '../runs/store.ts';
import { implementOrderGate, integrationGaps, openCriteriaSummary, reviewAdvice } from './gates.ts';
import { mergePlaybook, reportPlaybook } from './playbooks.ts';

const order = (kind: 'implement' | 'review', reviewOf?: string[]) => ({ objective: 'o', title: 't', kind, retryLimit: 0, backend: 'codex' as const, after: [], ...(reviewOf ? { reviewOf } : {}) });
const run = (id: string, dispatch: Partial<NonNullable<RunRecord['dispatch']>> = {}, patch: Partial<RunRecord> = {}) =>
  ({ id, title: id, status: 'done', ...patch, dispatch: { rootRunId: 'root', parentRunId: 'root', ...dispatch } }) as RunRecord;

describe('implementOrderGate', () => {
  it('names every missing piece of the contract and shows an example', () => {
    expect(implementOrderGate({})).toMatchObject({ allow: false, message: expect.stringContaining('--success') });
    expect(implementOrderGate({ scope: 's', success_criteria: 'c' })).toMatchObject({ allow: false, message: expect.stringContaining('--evidence') });
    expect(implementOrderGate({ scope: 's', success_criteria: 'c', required_evidence: 'e' })).toEqual({ allow: true });
  });

  it('asks nothing of a review or an investigation', () => {
    expect(implementOrderGate({ kind: 'review' })).toEqual({ allow: true });
    expect(implementOrderGate({ kind: 'investigate' })).toEqual({ allow: true });
  });
});

describe('investigations and large diffs', () => {
  it('needs no decision for an investigation unless it changed files', () => {
    const quiet = run('aaaa1111', { investigate: true });
    const noisy = run('bbbb2222', { investigate: true }, { diffStat: { files: 1, adds: 1, dels: 0 } });
    expect(integrationGaps([quiet, noisy], 'root', () => false).undecided).toEqual(['bbbb2222 "bbbb2222" (done)']);
  });

  it('suggests a review for a large diff nobody else judged', () => {
    const big = run('cccc3333', { order: order('implement') }, { branch: 'onni/cccc3333', diffStat: { files: 9, adds: 300, dels: 10 } });
    expect(reviewAdvice([big], big)).toContain('--kind review --review-of onni/cccc3333');
    expect(reviewAdvice([big, run('dddd4444', { order: order('review', ['onni/cccc3333']) })], big)).toBeUndefined();
    expect(reviewAdvice([], { ...big, diffStat: { files: 1, adds: 2, dels: 0 } })).toBeUndefined();
  });

  it('summarizes what accepts left open', () => {
    const accepted = run('eeee5555', { decision: { decision: 'accept', note: 'n', at: 'x', criteria: [{ text: 'tests pass', state: 'unchecked' }] } });
    expect(openCriteriaSummary([accepted], 'root')).toContain('unchecked: tests pass');
    expect(openCriteriaSummary([run('ffff6666')], 'root')).toBeUndefined();
  });
});

describe('event playbooks', () => {
  beforeEach(() => vi.unstubAllEnvs());
  const root = { id: 'root', roster: { manager: { runner: 'claude' }, workers: [] } } as unknown as RunRecord;

  it('arrive with events only under the compact brief, and never for One & One', () => {
    expect(reportPlaybook(root, {})).toBeUndefined();
    expect(reportPlaybook(root, { ONNI_COMPACT_BRIEF: '1' })).toContain('onni task verify');
    expect(reportPlaybook({ ...root, roster: { ...root.roster!, mode: 'one-and-one' } } as RunRecord, { ONNI_COMPACT_BRIEF: '1' })).toBeUndefined();
    expect(mergePlaybook('task', 'merged')).toBeTruthy();
  });
});
