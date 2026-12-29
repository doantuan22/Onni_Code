import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DispatchInput } from '@onni/contract';
import type { RunRecord } from '../../runs/store.ts';
import { autoReviewOrder } from '../../orchestration/gates.ts';
import { decideWorkerFor } from './worker-decision.ts';
import type { VerifyContext } from './internal-types.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const ROOT = 'a1b2c3d4-root';
const ROSTER = { manager: { runner: 'claude' }, workers: [{ runner: 'codex', model: 'gpt-5' }, { runner: 'opencode' }] };

function setup(intensity: RunRecord['intensity'], dispatchReview: VerifyContext['dispatchReview']) {
  const dataDir = mkdtempSync(join(tmpdir(), 'decision-review-'));
  dirs.push(dataDir);
  const root = { id: ROOT, title: 'm', status: 'running', roster: ROSTER, ...(intensity ? { intensity } : {}), dispatch: { rootRunId: ROOT } } as unknown as RunRecord;
  const worker = {
    id: 'w1w2w3w4-worker', title: 'api', status: 'done', runner: 'codex', branch: 'onni/w1w2w3w4',
    diffStat: { files: 10, adds: 400, dels: 20 },
    dispatch: { rootRunId: ROOT, parentRunId: ROOT, order: { kind: 'implement', objective: 'o', title: 'api', retryLimit: 0, backend: 'codex', after: [] } },
  } as unknown as RunRecord;
  const runs = [root, worker];
  const events: string[] = [];
  const context = {
    store: {
      getRun: (id: string) => runs.find((run) => run.id === id),
      listRuns: () => runs,
      appendEvent: (_id: string, event: { message?: string }) => { events.push(event.message ?? ''); },
      redactRunText: (_id: string, text: string) => text,
    },
    dataDir,
    verifyDeps: { now: Date.now },
    isActive: () => false,
    currentStepId: () => undefined,
    updateDispatch: (id: string, patch: Parameters<VerifyContext['updateDispatch']>[1]) => {
      const run = runs.find((r) => r.id === id);
      if (run?.dispatch) run.dispatch = patch(run.dispatch);
    },
    ...(dispatchReview ? { dispatchReview } : {}),
  } as unknown as VerifyContext;
  return { context, events, runs, worker };
}

const accept = { target: 'w1w2w3w4', decision: 'accept' as const, note: 'read the diff by hand', manual: true };

describe('autoReviewOrder', () => {
  it('picks a reviewer other than the author and names the branch and the criteria', () => {
    const order = autoReviewOrder({ id: 'w1', branch: 'onni/w1', runner: 'codex', title: 'api', dispatch: { rootRunId: 'r', order: { successCriteria: '1. tests pass' } } } as never, ROSTER);
    expect(order).toMatchObject({ kind: 'review', review_of: ['onni/w1'], backend: 'opencode' });
    expect(order?.objective).toContain('1. tests pass');
    expect(autoReviewOrder({ id: 'w1', runner: 'codex', title: 't' } as never, { workers: [] })).toBeUndefined();
  });
});

describe('a large diff accepted on the manager’s own reading', () => {
  it('caps automatic reviews at two per tree across concurrent and later accepts', async () => {
    const start = vi.fn(async () => {
      const id = `review-${runs.length}`;
      runs.push({ id, dispatch: { rootRunId: ROOT, kind: 'review' } } as RunRecord);
      return { id };
    });
    const { context, runs, worker } = setup('deep', start);
    runs.push(
      { id: 'manual', dispatch: { rootRunId: ROOT, kind: 'review' } } as RunRecord,
      { id: 'other', dispatch: { rootRunId: 'other-root', autoReview: true } } as RunRecord,
    );
    const decide = (target: string) => {
      runs.push({ ...worker, id: target, branch: `onni/${target}` });
      return decideWorkerFor(context, ROOT, { ...accept, target });
    };
    const results = await Promise.all(['worker01', 'worker02', 'worker03'].map(decide));
    const advice = { advice: expect.stringContaining('Consider an independent review') };
    expect(results[2]).toMatchObject(advice);
    expect(await decide('worker04')).toMatchObject(advice);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('starts one independent review on a deep root', async () => {
    const dispatchReview = vi.fn(async (_root: string, _input: DispatchInput) => ({ id: 'rev12345-xx' }));
    const { context } = setup('deep', dispatchReview);
    const out = await decideWorkerFor(context, ROOT, accept);
    expect(dispatchReview).toHaveBeenCalledTimes(1);
    expect(dispatchReview.mock.calls[0]![1]).toMatchObject({ kind: 'review', review_of: ['onni/w1w2w3w4'], backend: 'opencode' });
    expect(out).toMatchObject({ decision: 'accept', advice: expect.stringContaining('started automatically (rev12345)') });
  });

  it('keeps the plain advice when the review is refused, and never reviews on other roots', async () => {
    const refused = vi.fn(async () => ({ refused: 'cap' }));
    expect(await decideWorkerFor(setup('deep', refused).context, ROOT, accept)).toMatchObject({ advice: expect.stringContaining('Consider an independent review') });
    for (const intensity of [undefined, 'fast'] as const) {
      const never = vi.fn(async () => ({ id: 'x' }));
      await decideWorkerFor(setup(intensity, never).context, ROOT, accept);
      expect(never).not.toHaveBeenCalled();
    }
  });
});
