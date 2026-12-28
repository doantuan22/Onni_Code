import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SAFETY_SETTINGS, rosterSchema, type Roster } from '@onni/contract';
import { writeReportFull } from '../../dispatch/tree-fs.ts';

const gitProbeHook = vi.hoisted(() => ({
  onProbe: undefined as (() => Promise<void> | void) | undefined,
}));
vi.mock('../../git-worktree.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../git-worktree.ts')>();
  return {
    ...actual,
    worktreeChangedFilesReadOnly: async (...args: Parameters<typeof actual.worktreeChangedFilesReadOnly>) => {
      if (gitProbeHook.onProbe) await gitProbeHook.onProbe();
      return actual.worktreeChangedFilesReadOnly(...args);
    },
  };
});
import { seedRepo } from '../../git-seed.testkit.ts';
import { writeRunDraftSurface } from '../../runs/drafts.ts';
import { writeRunLayouts } from '../../runs/layouts.ts';
import { RunStore, type RunRecord } from '../../runs/store.ts';
import { WorkspaceSemaphore, type WorkspaceResourceLimits } from '../../workspace/semaphore.ts';
import { RunManager } from '../run.ts';
import type { WorkflowDef } from '../types.ts';

const exec = promisify(execFile);
const GIT_ID = ['-c', 'user.name=test', '-c', 'user.email=test@local'];
const STEP: WorkflowDef = { name: '(planned)', source: 'built-in', steps: [{ id: 'task', name: 'Task', prompt: '{{task}}' }] };
const ROSTER: Roster = rosterSchema.parse({
  manager: { runner: 'claude', model: 'opus' },
  workers: [{ runner: 'claude', model: 'haiku', role: 'quick edits' }],
});

function listAiOnni(root: string, prefix = ''): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    out.push(entry.isDirectory() ? `${rel}/` : rel);
    if (entry.isDirectory()) out.push(...listAiOnni(join(root, entry.name), rel));
  }
  return out;
}

describe('worker-purge workflow integration (Criteria 1, 2, 4)', () => {
  let repoRoot: string;
  let dataDir: string;
  let store: RunStore;
  let manager: RunManager;
  let semaphore: WorkspaceSemaphore;
  const started: string[] = [];
  const saved: Record<string, string | undefined> = {};

  const boot = (limits: Partial<WorkspaceResourceLimits> = {}) => {
    manager?.dispose();
    semaphore = new WorkspaceSemaphore({ initial: { maxParallel: 4, maxMonitoringSessions: 0, ...limits } });
    manager = new RunManager(store, repoRoot, { semaphore });
  };

  const waitFor = async (id: string, pred: (r: RunRecord | undefined) => boolean, ms = 60_000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const r = store.getRun(id);
      if (pred(r)) return r!;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`timeout waiting for ${id}; last=${JSON.stringify(store.getRun(id)?.status)} purge=${JSON.stringify(store.getRun(id)?.purge)} branchCleanup=${JSON.stringify(store.getRun(id)?.branchCleanup)}`);
  };

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'onni-purge-wf-'));
    dataDir = join(repoRoot, '.ai', 'onni');
    for (const key of ['ONNI_DRY_RUN', 'ONNI_DISPATCH']) saved[key] = process.env[key];
    process.env.ONNI_DRY_RUN = '1';
    process.env.ONNI_DISPATCH = '1';
    seedRepo(repoRoot, { 'a.txt': 'one\n' });
    writeFileSync(join(repoRoot, '.git', 'info', 'exclude'), '.ai/\n', { flag: 'a' });
    store = RunStore.open(dataDir);
    boot();
    started.length = 0;
  });

  afterEach(async () => {
    gitProbeHook.onProbe = undefined;
    for (const id of started) manager.cancel(id);
    const deadline = Date.now() + 10_000;
    while (store.listRuns().some(({ id }) => manager.isActive(id)) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    manager.dispose();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    store.flush();
    rmSync(repoRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('purges merged worker after root finishes done, refuses continue/revise/verify, and still lets root Continue', async () => {
    const m = manager.startRun(STEP, { task: 'mock:monitoring manage', roster: ROSTER, limits: { mode: 'none' }, managerFullAccess: true });
    started.push(m.id);
    await waitFor(m.id, (r) => r?.activity === 'monitoring');

    const dispatched = await manager.dispatchFromAgent(m.id, {
      title: 'w1',
      objective: 'mock:monitoring work',
      kind: 'implement',
      backend: 'claude',
      model: 'haiku',
      scope: 'worker-file.txt',
      success_criteria: 'file added',
      required_evidence: 'git status',
      retry_limit: 0,
      after: [],
    });
    expect(dispatched).toHaveProperty('id');
    const workerId = (dispatched as { id: string }).id;
    started.push(workerId);

    const w = await waitFor(workerId, (r) => r?.activity === 'monitoring');
    writeFileSync(join(w.worktreePath!, 'worker-file.txt'), 'hello\n');
    await exec('git', ['add', '-A'], { cwd: w.worktreePath! });
    await exec('git', [...GIT_ID, 'commit', '-q', '-m', 'worker work'], { cwd: w.worktreePath! });
    expect(manager.sendMessage(workerId, [{ type: 'text', text: 'mock:done worker done' }])).toBe(true);
    await waitFor(workerId, (r) => r?.status === 'done' && !manager.isActive(workerId));

    // Seed draft + layout for the worker too
    writeRunDraftSurface(dataDir, workerId, 'composer', { text: 'draft', images: [] });
    writeRunLayouts(dataDir, workerId, { active: 'main', layouts: [{ name: 'main', columns: [{ view: 'session', width: 1 }] }] });

    expect(await manager.decideWorkerFor(m.id, {
      target: workerId,
      decision: 'accept',
      note: 'ok',
      manual: true,
      criteria: [{ n: 1, state: 'met', how: 'checked' }],
    })).toMatchObject({ decision: 'accept' });
    expect(await manager.mergeFromAgent(m.id, { into: 'task', source: workerId.slice(0, 8) })).toMatchObject({ outcome: 'merged' });
    await waitFor(workerId, (r) => r?.branchCleanup?.status === 'deleted');

    // While root is still live (monitoring/waiting), worker artifacts are NOT purged yet!
    const beforeListing = listAiOnni(dataDir);
    expect(beforeListing.some((p) => p.includes(workerId))).toBe(true);
    expect(existsSync(join(dataDir, 'runs', `${workerId}.ndjson`))).toBe(true);
    expect(store.getRun(workerId)!.purge).toBeUndefined();

    // Finish manager root -> root becomes done -> enforceRetention cleans worker!
    expect(manager.sendMessage(m.id, [{ type: 'text', text: 'mock:done manager done' }])).toBe(true);
    await waitFor(m.id, (r) => (r?.status === 'done' || r?.status === 'review' || r?.status === 'waiting') && (r?.status === 'waiting' || !manager.isActive(m.id)));
    if (store.getRun(m.id)?.status !== 'done') {
      expect(manager.finish(m.id)).toBe(true);
      await waitFor(m.id, (r) => r?.status === 'done' && !manager.isActive(m.id));
    }

    await waitFor(workerId, (r) => r?.purge?.status === 'done');
    const afterListing = listAiOnni(dataDir);
    expect(afterListing.some((p) => p.includes(workerId))).toBe(false);
    expect(existsSync(join(dataDir, 'runs', `${workerId}.ndjson`))).toBe(false);
    expect(existsSync(join(dataDir, 'runs', `${workerId}.handoff.md`))).toBe(false);
    expect(existsSync(join(dataDir, 'drafts', workerId))).toBe(false);
    expect(existsSync(join(dataDir, 'layouts', `${workerId}.json`))).toBe(false);
    expect(existsSync(join(dataDir, 'dispatch', m.id, 'units', workerId.slice(0, 8)))).toBe(false);
    expect(existsSync(join(dataDir, 'dispatch', m.id, 'brief.md'))).toBe(true);

    // Purged worker cannot be continued
    const contWorker = manager.continueRun(workerId, { text: 'mock:done try again' });
    expect(contWorker.ok).toBe(false);
    expect(contWorker.error).toMatch(/purged/i);

    // Root Continue STILL WORKS!
    const contRoot = manager.continueRun(m.id, { text: 'mock:monitoring follow-up' });
    expect(contRoot).toEqual({ ok: true });
    await waitFor(m.id, (r) => r?.status === 'running' || r?.status === 'waiting');

    // While root is live again, revise and verify on the purged worker refuse clearly
    const rev = await manager.reviseFor(m.id, { target: workerId, instruction: 'redo' });
    expect(rev).toMatchObject({ status: 409, denied: expect.stringMatching(/purged/i) });
    const ver = await manager.verifyFor(m.id, { target: workerId });
    expect(ver).toMatchObject({ status: 409, denied: expect.stringMatching(/purged/i) });

    // Cleanly finish root
    await waitFor(m.id, (r) => r?.activity === 'monitoring' || r?.status === 'waiting' || r?.status === 'done');
    if (store.getRun(m.id)?.status !== 'done') {
      manager.finish(m.id);
      await waitFor(m.id, (r) => r?.status === 'done' && !manager.isActive(m.id));
    }
  }, 120_000);

  it('respects managerBranchCleanup: false setting', async () => {
    boot({ safety: { ...DEFAULT_SAFETY_SETTINGS, managerBranchCleanup: false } });
    const root = store.createRun({ title: 'Root', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(root.id, { status: 'done', roster: ROSTER, dispatch: { rootRunId: root.id } });
    const worker = store.createRun({ title: 'W', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(worker.id, {
      status: 'done',
      branchCleanup: { status: 'deleted', at: 'now' },
      dispatch: { rootRunId: root.id, parentRunId: root.id },
    });
    store.appendEvent(worker.id, { type: 'note', message: 'keep me' });
    mkdirSync(join(dataDir, 'tmp', worker.id), { recursive: true });

    expect(await manager.purgeMergedWorkers()).toEqual([]);
    expect(existsSync(join(dataDir, 'runs', `${worker.id}.ndjson`))).toBe(true);
    expect(store.getRun(worker.id)!.purge).toBeUndefined();
  });

  it('Point 2: late recordReport and post-probe settle refuse a purged worker and recreate no unit/inbox files', async () => {
    const root = store.createRun({ title: 'Root', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(root.id, { status: 'done', roster: ROSTER, dispatch: { rootRunId: root.id } });
    const worker = store.createRun({ title: 'Late', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(worker.id, {
      status: 'done',
      branchCleanup: { status: 'deleted', at: 'now' },
      dispatch: { rootRunId: root.id, parentRunId: root.id },
    });
    const id8 = worker.id.slice(0, 8);
    expect(await manager.purgeMergedWorkers()).toEqual([worker.id]);
    expect(store.getRun(worker.id)!.purge?.status).toBe('done');

    const persistDetails = vi.fn(() => {
      writeReportFull(dataDir, root.id, worker.id, 'late full report');
    });
    const recorded = manager.recordReport(
      worker.id,
      { status: 'done', result: 'late summary', evidence: ['a.ts:1'], side_effects: [], errors: [], checks: [], suggestions: [] },
      persistDetails,
    );
    expect(recorded).toMatchObject({ denied: expect.stringMatching(/purged/i) });
    expect(persistDetails).not.toHaveBeenCalled();
    expect(existsSync(join(dataDir, 'dispatch', root.id, 'units', id8, 'report-full.md'))).toBe(false);

    // Also test settle path racing with purge during the awaited git probe
    const racer = store.createRun({ title: 'Racer', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(racer.id, {
      status: 'done',
      worktreePath: repoRoot,
      branchCleanup: { status: 'deleted', at: 'now' },
      dispatch: { rootRunId: root.id, parentRunId: root.id },
    });
    const racerId8 = racer.id.slice(0, 8);
    gitProbeHook.onProbe = async () => {
      await manager.purgeMergedWorkers();
    };
    const internals = manager as unknown as { reportSettledChildToParent(id: string): Promise<void> };
    await internals.reportSettledChildToParent(racer.id);

    expect(store.getRun(racer.id)!.purge?.status).toBe('done');
    expect(existsSync(join(dataDir, 'dispatch', root.id, 'units', racerId8))).toBe(false);
    expect(existsSync(join(dataDir, 'dispatch', root.id, 'inbox', racerId8))).toBe(false);
  });
});
