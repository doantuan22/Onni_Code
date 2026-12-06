import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunRecord } from '../runs/store.ts';
import { fastPlanGate, fastScopeAdvice, implementOrderGate, integrationGaps, openCriteriaSummary, reviewAdvice, scopesOverlap, unplannedAfterAdvice } from './gates.ts';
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

describe('fast mode gates (docs/design/work-intensity-modes.md §5)', () => {
  const part = (assumptions?: string[], status: 'planned' | 'dropped' = 'planned') => ({ status, ...(assumptions ? { assumptions } : {}) });

  it('refuses an implement order from a fast root with fewer than two live parts and names the next command', () => {
    expect(fastPlanGate({ intensity: 'fast', kind: undefined, parts: [] })).toMatchObject({ allow: false, message: expect.stringContaining('onni task plan set') });
    expect(fastPlanGate({ intensity: 'fast', kind: 'implement', parts: [part(), part(undefined, 'dropped')] })).toMatchObject({ allow: false });
  });

  it('lets through two parts, one part that explains itself, other kinds and every other mode', () => {
    expect(fastPlanGate({ intensity: 'fast', kind: 'implement', parts: [part(), part()] })).toEqual({ allow: true });
    expect(fastPlanGate({ intensity: 'fast', kind: 'implement', parts: [part(['one file, inseparable'])] })).toEqual({ allow: true });
    expect(fastPlanGate({ intensity: 'fast', kind: 'investigate', parts: [] })).toEqual({ allow: true });
    expect(fastPlanGate({ intensity: 'fast', kind: 'review', parts: [] })).toEqual({ allow: true });
    expect(fastPlanGate({ intensity: 'deep', kind: 'implement', parts: [] })).toEqual({ allow: true });
    expect(fastPlanGate({ intensity: undefined, kind: 'implement', parts: [] })).toEqual({ allow: true });
  });

  it('sees overlapping path scopes, directories against files, and ignores free text', () => {
    expect(scopesOverlap('src/api', 'src/api/routes.ts')).toBe(true);
    expect(scopesOverlap('src/api/**', 'src/api/x.ts, docs/')).toBe(true);
    expect(scopesOverlap('src/api', 'src/web')).toBe(false);
    expect(scopesOverlap('src/api', 'src/apix/a.ts')).toBe(false);
    expect(scopesOverlap('the whole auth flow', 'src/api')).toBe(false);
    expect(scopesOverlap(undefined, 'src/api')).toBe(false);
  });

  it('advises on a clash with a running worker and on an unexplained --after', () => {
    expect(fastScopeAdvice('src/api', [{ id: 'abcdef123', scope: 'src/api/x.ts' }])).toContain('abcdef12');
    expect(fastScopeAdvice('src/web', [{ id: 'abcdef123', scope: 'src/api' }])).toBeUndefined();
    expect(unplannedAfterAdvice('p2', ['first'], [{ id: 'p2' }])).toContain('no dependency');
    expect(unplannedAfterAdvice('p2', ['first'], [{ id: 'p2', after: ['p1'] }])).toBeUndefined();
    expect(unplannedAfterAdvice(undefined, undefined, [])).toBeUndefined();
  });
});
