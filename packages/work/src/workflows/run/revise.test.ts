import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { workerReviseInputSchema, type RunDispatch } from '@onni/contract';
import type { AgentEvent, AgentRunSpec } from '../../core/agent-runner.ts';
import { RunStore, type RunRecord } from '../../runs/store.ts';
import { RunManager } from '../run.ts';
import type { PendingContinuation } from './internal-types.ts';

const spawn = vi.hoisted(() => vi.fn((spec: AgentRunSpec, emit: (e: AgentEvent) => void) => ({
  result: Promise.resolve().then(() => {
    emit({ type: 'error', message: `No conversation found with session ID ${spec.sessionId}` });
    return { text: '', toolCalls: [], tokensUsed: 0 };
  }),
  open: false, interrupt() {}, end() {}, sendMessage: () => false,
})));
vi.mock('../../core/runner-factory.ts', () => ({ createRunner: () => ({ backend: 'claude', startSession: spawn }) }));

let repo: string;
let cwd: string;
let store: RunStore;
let manager: RunManager;
let root: RunRecord;
let worker: RunRecord;
let seam: {
  active: Map<string, unknown>;
  verifying: Map<string, AbortController>;
  merging: Map<string, number>;
  pendingContinuations: Map<string, PendingContinuation>;
  pump(): Promise<void>;
  reviveQueuedRun(run: RunRecord, reason: string): Promise<void>;
  runContinuation(id: string, stepId: string, sessionId: string, backend: string, prompt: string): Promise<void>;
};
const oldReport = { status: 'done' as const, result: 'previous work', evidence: [], errors: [], side_effects: [], checks: [], suggestions: [] };
const change = (patch: Partial<RunRecord>, dispatch: Partial<RunDispatch> = {}) =>
  store.updateRun(worker.id, { ...patch, dispatch: { ...worker.dispatch!, ...dispatch } });
const revise = () => manager.reviseFor(root.id, { target: worker.id.slice(0, 8), instruction: 'fix the parser' });

beforeAll(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'onni-revise-')));
  cwd = join(repo, 'worker');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, timeout: 5_000 });
  git('init', '-q', '-b', 'manager');
  git('-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-qm', 'base');
  git('worktree', 'add', '-q', '-b', 'worker', cwd);
});
afterAll(() => rmSync(repo, { recursive: true, force: true, maxRetries: 5 }));
beforeEach(() => {
  store = RunStore.open(mkdtempSync(join(repo, 'state-')));
  manager = new RunManager(store, repo, { env: () => ({}) });
  seam = manager as unknown as typeof seam;
  vi.spyOn(seam, 'pump').mockResolvedValue();
  root = store.createRun({ title: 'manage', task: 'manage', workflow: 'quick-task', runner: 'codex', steps: [] });
  store.updateRun(root.id, {
    status: 'running', branch: 'manager', dispatch: { rootRunId: root.id, budgetUsd: 10 },
    roster: { manager: { runner: 'codex' }, workers: [{ runner: 'claude', role: 'worker', maxConcurrent: 1 }] },
  });
  seam.active.set(root.id, { cancelled: false });
  worker = store.createRun({ title: 'worker', task: 'work', workflow: 'quick-task', runner: 'claude', steps: [{ id: 'work', name: 'work', kind: 'agent' }] });
  store.updateStep(worker.id, 'work', { status: 'done', backend: 'claude', sessionId: 'old-session' });
  change({
    status: 'done', branch: 'worker', worktreePath: cwd, autonomous: true, costUsd: 2,
    limits: { mode: 'capped', maxCostUsd: 8 },
  }, {
    parentRunId: root.id, rootRunId: root.id, workerKey: 'claude:', budgetUsd: 8, report: oldReport,
    order: { title: 'worker', objective: 'parse', kind: 'implement', backend: 'claude', retryLimit: 0, after: [], scope: 'src', successCriteria: 'old' },
    decision: { decision: 'leave-out', note: 'needs work', at: 'now' },
    verify: { runs: 3, last: { state: 'passed', results: [], source: 'discovered', at: 'now' } },
  });
});
afterEach(() => {
  manager.dispose();
  store.flush();
  vi.restoreAllMocks();
  spawn.mockClear();
});

describe('manager revisions', () => {
  it('queues the original worker and session, resets all judgments and replaces only named fields', async () => {
    store.updateRun(root.id, { dispatch: { ...root.dispatch!, pendingReports: [{ fromRunId: worker.id, title: 'old', report: oldReport, at: 'now' }] } });
    const input = { target: worker.id, instruction: 'fix it', scope: 'tests', successCriteria: 'new' };
    expect(await manager.reviseFor(root.id, input)).toEqual({ targetId: worker.id, revision: 1 });
    expect(worker).toMatchObject({ status: 'queued', worktreePath: cwd, autonomous: true, limits: { maxCostUsd: 8 } });
    expect(worker.dispatch).toMatchObject({ revision: { previousReport: oldReport, count: 1 }, scope: 'tests', order: { objective: 'parse', scope: 'tests', successCriteria: 'new' } });
    for (const key of ['report', 'verify', 'decision'] as const) expect(worker.dispatch?.[key]).toBeUndefined();
    expect(root.dispatch?.pendingReports).toEqual([]);
    expect(seam.pendingContinuations.get(worker.id)).toMatchObject({ sessionId: 'old-session', prompt: expect.stringContaining('Success criteria: new') });
    expect(seam.pump).toHaveBeenCalled();
    expect(await revise()).toHaveProperty('denied');
  });

  it('resumes review in its checkout with unattended fences; missing transcript never starts fresh', async () => {
    change({ status: 'review' });
    expect(await revise()).toHaveProperty('revision', 1);
    const q = seam.pendingContinuations.get(worker.id)!;
    expect(q.prompt).toContain('Scope: src');
    await seam.runContinuation(worker.id, q.stepId, q.sessionId!, q.backend, q.prompt);
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0]?.[0]).toMatchObject({ resume: true, strictResume: true, sessionId: 'old-session', cwd, deniedTools: expect.any(Array) });
    expect(worker.status).toBe('failed');
    expect(worker.error).toContain('No conversation found');
    expect(worker.dispatch?.revision?.previousReport).toEqual(oldReport);
    expect(worker.autoResumeAt).toBeUndefined();
  }, 15_000);

  it('recovers a queued revision with the same prompt and session, then requires new verification', async () => {
    expect(await revise()).toHaveProperty('revision', 1);
    seam.pendingContinuations.clear();
    await seam.reviveQueuedRun(worker, 'restart');
    const q = seam.pendingContinuations.get(worker.id)!;
    expect(q.prompt).toContain('fix the parser');
    expect(q.sessionId).toBe('old-session');
    spawn.mockImplementationOnce(() => ({
      result: Promise.resolve().then(() => {
        manager.recordReport(worker.id, { ...oldReport, result: 'revised work' });
        return { text: 'completed', toolCalls: [], tokensUsed: 0 };
      }),
      open: false, interrupt() {}, end() {}, sendMessage: () => false,
    }));
    await seam.runContinuation(worker.id, q.stepId, q.sessionId!, q.backend, q.prompt);
    expect(worker.status).toBe('done');
    expect(worker.dispatch?.report?.result).toBe('revised work');
    expect(worker.dispatch?.decision).toBeUndefined();
    expect(worker.dispatch?.verify).toBeUndefined();
  }, 15_000);

  it('never recovers a queued revision as a new workflow without its session', async () => {
    expect(await revise()).toHaveProperty('revision', 1);
    seam.pendingContinuations.clear();
    store.updateStep(worker.id, 'work', { sessionId: undefined });
    await seam.reviveQueuedRun(worker, 'restart');
    expect(worker.status).toBe('failed');
    expect(worker.error).toContain('missing worker session');
    expect(seam.pendingContinuations.size).toBe(0);
  });

  it.each([
    ['non-manager', () => store.updateRun(root.id, { roster: undefined }), 'only the manager'],
    ['inactive manager', () => seam.active.delete(root.id), 'live roster'],
    ['cancelled manager', () => seam.active.set(root.id, { cancelled: true }), 'live roster'],
    ['settled manager', () => store.updateRun(root.id, { status: 'review' }), 'live roster'],
    ['One & One', () => store.updateRun(root.id, { roster: { ...root.roster!, mode: 'one-and-one' } }), 'One & One'],
    ['foreign worker', () => change({}, { rootRunId: 'foreign' }), 'direct worker'],
    ['indirect worker', () => change({}, { parentRunId: 'other' }), 'direct worker'],
    ['removed entry', () => change({}, { workerKey: 'removed:' }), 'roster'],
    ['missing order', () => change({}, { order: undefined }), 'order'],
    ['redirected worker', () => change({}, { redirectedTo: 'replacement' }), 'order'],
    ['archived worker', () => change({ archived: true }), 'settled'],
    ['active worker', () => seam.active.set(worker.id, {}), 'settled'],
    ['pending verification', () => seam.verifying.set(root.id, new AbortController()), 'verify'],
    ['pending merge', () => seam.merging.set(root.id, 1), 'merge'],
    ['failed worker', () => change({ status: 'failed' }), 'settled'],
    ['waiting worker', () => change({ status: 'waiting' }), 'settled'],
    ['cancelled worker', () => change({ status: 'cancelled' }), 'settled'],
    ['Guard even on failure', () => change({ status: 'failed' }, { pendingAsk: { askedAt: 'now', questions: ['why'] } }), 'Guard'],
    ['soft ask', () => change({}, { softAsk: { requestId: 'q', askedAt: 'now', question: 'why', optionCount: 0 } }), 'Guard'],
    ['scheduled retry', () => change({ status: 'failed', autoResumeAt: new Date().toISOString() }), 'retry'],
    ['hit limit', () => change({ limitHit: { kind: 'cost', limit: 1, used: 2, scope: 'run', at: 'now' } }), 'limit'],
    ['unswept tree ceiling', () => store.updateRun(root.id, { runner: 'claude', limits: { mode: 'capped', maxCostUsd: 1 } }), 'limit'],
    ['exhausted worker budget', () => change({ limits: undefined, costUsd: 8 }), 'budget'],
    ['insufficient reservation', () => store.updateRun(root.id, { costUsd: 3 }), 'budget'],
    ['accepted and merged', () => change({}, { decision: { decision: 'accept', at: 'now', note: 'ok' } }), 'merged'],
    ['revision cap', () => change({}, { revision: { count: 3, stepId: 'continue-3', prompt: 'old' } }), 'cap'],
    ['missing worktree', () => change({ worktreePath: join(repo, 'missing') }), 'worktree'],
    ['reclaimed worktree', () => change({ worktreeReclaimedAt: new Date().toISOString() }), 'worktree'],
    ['wrong checkout', () => change({ branch: 'manager' }), 'worktree'],
    ['missing session', () => store.updateStep(worker.id, 'work', { sessionId: undefined }), 'session'],
    ['backend switch', () => store.updateStep(worker.id, 'work', { backend: 'codex' }), 'different backend'],
    ['account switch', () => change({ agentProfile: 'other' }), 'account'],
    ['Cursor', () => {
      store.updateRun(root.id, { roster: { ...root.roster!, workers: [{ runner: 'cursor', role: 'worker', maxConcurrent: 1 }] } });
      change({ runner: 'cursor' }, { workerKey: 'cursor:' });
    }, 'Cursor'],
  ] as const)('refuses %s without erasing evidence', async (_, setup, reason) => {
    setup();
    expect(await revise()).toMatchObject({ denied: expect.stringContaining(reason) });
    expect(worker.dispatch?.report).toEqual(oldReport);
    expect(seam.pendingContinuations.size).toBe(0);
  });

  it.each(['dependent', 'tree concurrency', 'entry concurrency'])('refuses %s', async (reason) => {
    const sibling = store.createRun({ title: 'other', workflow: 'quick-task', task: 'x', steps: [] });
    store.updateRun(sibling.id, { status: 'running', dispatch: {
      rootRunId: root.id, parentRunId: root.id, workerKey: 'claude:', after: reason === 'dependent' ? [worker.id] : [],
    } });
    if (reason === 'tree concurrency') store.updateRun(root.id, { dispatch: { ...root.dispatch!, intent: { inFlight: 1 } } });
    if (reason === 'entry concurrency') seam.active.set(sibling.id, {});
    expect(await revise()).toMatchObject({ denied: expect.stringContaining(reason === 'dependent' ? reason : 'concurrency') });
  });

  it('rejects unknown references, blank instructions and any attempt to raise limits or change runners', async () => {
    expect(await manager.reviseFor(root.id, { target: 'unknown', instruction: 'try' })).toHaveProperty('status', 404);
    vi.spyOn(store, 'listRuns').mockReturnValueOnce([root, worker, { ...worker, id: `${worker.id}-other` }]);
    expect(await revise()).toMatchObject({ denied: 'ambiguous worker id' });
    for (const patch of [{ instruction: ' ' }, { scope: 'x'.repeat(1001) }, { runner: 'codex' }, { raiseLimits: true }]) {
      expect(workerReviseInputSchema.safeParse({ target: worker.id, instruction: 'try', ...patch }).success).toBe(false);
    }
  });
});
