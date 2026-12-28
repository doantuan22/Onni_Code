import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fsFail = vi.hoisted(() => ({ readPath: '', readCode: '' }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      if (fsFail.readCode && String(args[0]) === fsFail.readPath) {
        throw Object.assign(new Error(fsFail.readCode), { code: fsFail.readCode });
      }
      return fs.readFileSync(...args);
    },
  };
});
import { assistRequestSchema, lifecycleOperationSchema, rosterSchema, type WorktreeLifecycleRecord } from '@onni/contract';
import { saveAssist } from '../dispatch/assist.ts';
import { buildWorkerScorecard } from '../dispatch/scorecard.ts';
import { writeBrief, writeOrder, writePlan, writeReportFull } from '../dispatch/tree-fs.ts';
import { createApp } from '../server/server.ts';
import { apiRequest } from '../server/loopback-request.testkit.ts';
import type { RunManager } from '../workflows/run.ts';
import { subtreeUsage } from '../workflows/limits.ts';
import { LifecycleStore } from '../worktree-lifecycle/store.ts';
import { writeRunDraftImage, writeRunDraftSurface } from './drafts.ts';
import { writeRunLayouts } from './layouts.ts';
import { restoreCleanedBranch } from './retention.ts';
import { RunStore, type RunRecord } from './store.ts';
import { purgeMergedWorkers, sweepOrphanRunData } from './worker-purge.ts';

const ROSTER = rosterSchema.parse({ manager: { runner: 'claude' }, workers: [{ runner: 'codex' }] });
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const tempDirs: string[] = [];

function makeTempProject(): { repoRoot: string; dataDir: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'onni-worker-purge-')));
  tempDirs.push(dir);
  const dataDir = join(dir, '.ai', 'onni');
  mkdirSync(dataDir, { recursive: true });
  return { repoRoot: dir, dataDir };
}

function listTreeRelative(root: string, prefix = ''): string[] {
  if (!existsSync(root)) return [];
  const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const out: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(root, entry.name);
    if (entry.isSymbolicLink()) {
      out.push(`${rel} -> [symlink]`);
    } else if (entry.isDirectory()) {
      out.push(`${rel}/`);
      out.push(...listTreeRelative(full, rel));
    } else {
      out.push(rel);
    }
  }
  return out;
}

function seedWorkerArtifacts(
  repoRoot: string,
  dataDir: string,
  store: RunStore,
  rootId: string,
  worker: RunRecord,
  options: { withClosedAssist?: boolean; withOpenAssist?: boolean; withLifecycle?: boolean } = {},
): void {
  const id8 = worker.id.slice(0, 8);
  store.appendEvent(worker.id, { type: 'user-message', text: 'do work' });
  store.appendEvent(worker.id, { type: 'text', text: 'working on it' });
  writeFileSync(join(dataDir, 'runs', `${worker.id}.handoff.md`), '# Handoff\nsecret notes\n');
  mkdirSync(join(dataDir, 'runs', `${worker.id}-images`), { recursive: true });
  writeFileSync(join(dataDir, 'runs', `${worker.id}-images`, 'shot.png'), 'png');
  writeFileSync(join(dataDir, 'runs', `${worker.id}.deferred-messages`), '2');
  mkdirSync(join(dataDir, 'tmp', worker.id, 'nested'), { recursive: true });
  writeFileSync(join(dataDir, 'tmp', worker.id, 'nested', 'scratch.txt'), 'tmp');

  const img = writeRunDraftImage(dataDir, worker.id, { mediaType: 'image/png', name: 's.png', data: PNG_BASE64 });
  if (!img.ok) throw new Error(img.error);
  writeRunDraftSurface(dataDir, worker.id, 'composer', { text: 'unsent draft', images: [img.image.id] });
  writeRunLayouts(dataDir, worker.id, {
    active: 'main',
    layouts: [{ name: 'main', columns: [{ view: 'session', width: 1 }] }],
  });

  writeOrder(dataDir, rootId, worker.id, { title: worker.title, kind: 'implement', parentRunId: rootId, text: 'Full order body' });
  writeFileSync(join(dataDir, 'dispatch', rootId, 'units', id8, 'notes.md'), '# Notes\n');
  writeFileSync(join(dataDir, 'dispatch', rootId, 'units', id8, 'report.md'), '# Report\n');
  writeReportFull(dataDir, rootId, worker.id, 'Full verbose report');
  mkdirSync(join(dataDir, 'dispatch', rootId, 'inbox', id8), { recursive: true });
  writeFileSync(join(dataDir, 'dispatch', rootId, 'inbox', id8, '001-msg.md'), 'hi worker');

  if (options.withClosedAssist) {
    saveAssist(dataDir, rootId, assistRequestSchema.parse({
      id: 'aaaa1111',
      workerId: worker.id,
      kind: 'question',
      state: 'answered',
      text: 'closed q',
      askedAt: '2026-01-01T00:00:00.000Z',
      resolvedAt: '2026-01-01T00:01:00.000Z',
      answer: 'yes',
    }));
  }
  if (options.withOpenAssist) {
    saveAssist(dataDir, rootId, assistRequestSchema.parse({
      id: 'bbbb2222',
      workerId: worker.id,
      kind: 'question',
      state: 'open',
      text: 'open q',
      askedAt: '2026-01-01T00:00:00.000Z',
    }));
  }
  if (options.withLifecycle) {
    const lc = new LifecycleStore(dataDir, repoRoot);
    const worktreeId = randomUUID();
    const opId = randomUUID();
    const record: WorktreeLifecycleRecord = {
      schemaVersion: 1,
      worktreeId,
      runId: worker.id,
      projectRoot: repoRoot,
      worktreePath: join(dataDir, 'worktrees', worker.id),
      generation: 1,
      autoCleanupSuppressed: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:02:00.000Z',
    };
    const op = lifecycleOperationSchema.parse({
      schemaVersion: 1,
      id: opId,
      worktreeId,
      generation: 1,
      phase: 'teardown',
      intent: 'reclaim',
      state: 'completed',
      revision: 1,
      createdAt: '2026-01-01T00:01:00.000Z',
      updatedAt: '2026-01-01T00:02:00.000Z',
      finishedAt: '2026-01-01T00:02:00.000Z',
      executions: [],
    });
    // Write synchronously via LifecycleStore internals-free directory paths for deterministic sync setup.
    mkdirSync(join(lc.directory, 'worktrees'), { recursive: true });
    mkdirSync(join(lc.directory, 'operations'), { recursive: true });
    mkdirSync(join(lc.directory, 'output'), { recursive: true });
    writeFileSync(join(lc.directory, 'worktrees', `${worker.id}.json`), JSON.stringify(record));
    writeFileSync(join(lc.directory, 'operations', `${opId}.json`), JSON.stringify(op));
    writeFileSync(join(lc.directory, 'output', `${opId}.ndjson`), '{"seq":1}\n');
  }
}

afterEach(() => {
  fsFail.readPath = '';
  fsFail.readCode = '';
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('worker-purge (Criteria 1–5)', () => {
  it('Criterion 1: deletes every merged worker path once root is done while preserving compact row, tree, and cost totals', async () => {
    const { repoRoot, dataDir } = makeTempProject();
    const store = RunStore.open(dataDir);

    const root = store.createRun({
      title: 'Manager root',
      workflow: 'implement',
      task: 'Coordinate workers',
      steps: [{ id: 's1', name: 'Manage', kind: 'agent' }],
    });
    store.updateRun(root.id, {
      status: 'done',
      roster: ROSTER,
      branch: `onni/${root.id.slice(0, 8)}`,
      finishedAt: '2026-01-01T00:10:00.000Z',
      dispatch: { rootRunId: root.id },
    });

    const worker = store.createRun({
      title: 'Merged worker',
      workflow: 'implement',
      task: 'Large worker prompt body that must be dropped',
      model: 'gpt-5.1-codex',
      runner: 'codex',
      steps: [{ id: 'step-1', name: 'Implement', kind: 'agent' }],
    });
    store.updateRun(worker.id, {
      systemPrompt: 'huge system prompt',
      dispatch: {
        rootRunId: root.id,
        parentRunId: root.id,
        workerKey: 'codex:gpt-5.1-codex',
        kind: 'implement',
        order: {
          title: 'Merged worker',
          kind: 'implement',
          objective: 'Long order objective text',
          backend: 'codex',
          retryLimit: 0,
          after: [],
        },
      },
    });
    store.updateStep(worker.id, 'step-1', {
      status: 'done',
      iterations: 4,
      tokensUsed: 1200,
      inputTokens: 900,
      outputTokens: 300,
      costUsd: 0.42,
      sessionId: 'sess-secret-123',
      promptBlocks: ['hash-a', 'hash-b'],
      startedAt: '2026-01-01T00:01:00.000Z',
      finishedAt: '2026-01-01T00:05:00.000Z',
    });
    store.updateRun(worker.id, {
      status: 'done',
      titleSummary: 'Implemented purge feature',
      finishedAt: '2026-01-01T00:05:00.000Z',
      limitUsage: { wallMs: 45_000 },
      queuedMessages: [{ id: 'qm1', text: 'queued msg', createdAt: '2026-01-01T00:00:10.000Z' }],
      taskImages: ['/api/v1/runs/x/images/a.png'],
      branch: `onni/${worker.id.slice(0, 8)}`,
      worktreeReclaimedAt: '2026-01-01T00:06:00.000Z',
      branchCleanup: {
        status: 'deleted',
        at: '2026-01-01T00:06:00.000Z',
        tip: 'a'.repeat(40),
        baseSha: 'b'.repeat(40),
        mergedInto: `onni/${root.id.slice(0, 8)}`,
      },
      dispatch: {
        ...store.getRun(worker.id)!.dispatch!,
        decision: { decision: 'accept', note: 'looks good', at: '2026-01-01T00:05:30.000Z' },
        report: {
          status: 'done',
          result: 'Implemented everything cleanly',
          evidence: ['file.ts:10'],
          side_effects: [],
          errors: [],
          checks: [],
          suggestions: [],
        },
        pendingAsk: { questions: ['q?'], askedAt: '2026-01-01T00:00:00.000Z' },
        inboxSeenAt: '2026-01-01T00:04:00.000Z',
      },
    });

    // Review/investigate worker that changed no files qualifies via branchCleanup.status === 'deleted'.
    const reviewer = store.createRun({
      title: 'Review worker',
      workflow: 'implement',
      task: 'Review changes',
      runner: 'codex',
      steps: [{ id: 'rev-1', name: 'Review', kind: 'agent' }],
    });
    store.updateStep(reviewer.id, 'rev-1', { status: 'done', iterations: 2, tokensUsed: 300, costUsd: 0.08, sessionId: 'rev-sess' });
    store.updateRun(reviewer.id, {
      status: 'done',
      finishedAt: '2026-01-01T00:04:00.000Z',
      branch: `onni/${reviewer.id.slice(0, 8)}`,
      branchCleanup: { status: 'deleted', at: '2026-01-01T00:06:00.000Z', tip: 'c'.repeat(40), mergedInto: `onni/${root.id.slice(0, 8)}` },
      dispatch: {
        rootRunId: root.id,
        parentRunId: root.id,
        kind: 'review',
        investigate: true,
        workerKey: 'codex:default',
      },
    });

    seedWorkerArtifacts(repoRoot, dataDir, store, root.id, store.getRun(worker.id)!, {
      withClosedAssist: true,
      withLifecycle: true,
    });
    seedWorkerArtifacts(repoRoot, dataDir, store, root.id, store.getRun(reviewer.id)!);

    // Shared files that MUST stay untouched
    writeBrief(dataDir, root.id, 'Keep this brief');
    await writePlan(dataDir, root.id, { parts: [{ id: 'p1', title: 'Part 1', status: 'done', after: [] }], revision: '0' });
    writeFileSync(join(dataDir, 'dispatch', root.id, 'ledger.jsonl'), '{"type":"dispatch"}\n');
    mkdirSync(join(dataDir, 'dispatch', root.id, 'inbox', 'root'), { recursive: true });
    writeFileSync(join(dataDir, 'dispatch', root.id, 'inbox', 'root', 'report.md'), 'root inbox');
    writeFileSync(join(dataDir, 'manager-memory.md'), 'remember this');
    mkdirSync(join(dataDir, 'attachments'), { recursive: true });
    writeFileSync(join(dataDir, 'attachments', 'spec.txt'), 'keep attachment');
    mkdirSync(join(dataDir, 'hooks'), { recursive: true });
    writeFileSync(join(dataDir, 'hooks', 'pre-push'), '#!/bin/sh\n');
    store.flush();

    const usageBefore = subtreeUsage(store.listRuns(), root.id);
    const scorecardBefore = buildWorkerScorecard(store.listRuns(), { now: new Date('2026-01-02T00:00:00.000Z') });
    const treeBefore = listTreeRelative(dataDir);
    expect(treeBefore.some((p) => p.includes(worker.id))).toBe(true);

    const purged = await purgeMergedWorkers(repoRoot, store, { dataDir, isActive: () => false });
    expect(purged.sort()).toEqual([reviewer.id, worker.id].sort());

    const treeAfter = listTreeRelative(dataDir);
    console.log('AI_ONNI_BEFORE', JSON.stringify(treeBefore));
    console.log('AI_ONNI_AFTER', JSON.stringify(treeAfter));
    // Worker artifacts must be completely gone from .ai/onni
    for (const id of [worker.id, reviewer.id]) {
      const id8 = id.slice(0, 8);
      expect(existsSync(join(dataDir, 'runs', `${id}.ndjson`))).toBe(false);
      expect(existsSync(join(dataDir, 'runs', `${id}.handoff.md`))).toBe(false);
      expect(existsSync(join(dataDir, 'runs', `${id}-images`))).toBe(false);
      expect(existsSync(join(dataDir, 'runs', `${id}.deferred-messages`))).toBe(false);
      expect(existsSync(join(dataDir, 'tmp', id))).toBe(false);
      expect(existsSync(join(dataDir, 'drafts', id))).toBe(false);
      expect(existsSync(join(dataDir, 'layouts', `${id}.json`))).toBe(false);
      expect(existsSync(join(dataDir, 'dispatch', root.id, 'units', id8))).toBe(false);
      expect(existsSync(join(dataDir, 'dispatch', root.id, 'inbox', id8))).toBe(false);
    }
    expect(existsSync(join(dataDir, 'dispatch', root.id, 'assist', 'aaaa1111.json'))).toBe(false);
    expect(existsSync(join(dataDir, 'lifecycle', 'worktrees', `${worker.id}.json`))).toBe(false);
    expect(treeAfter.some((p) => p.startsWith('lifecycle/operations/') && p.endsWith('.json'))).toBe(false);
    expect(treeAfter.some((p) => p.startsWith('lifecycle/output/') && p.endsWith('.ndjson'))).toBe(false);

    // Shared files untouched
    expect(readFileSync(join(dataDir, 'dispatch', root.id, 'brief.md'), 'utf8')).toContain('Keep this brief');
    expect(existsSync(join(dataDir, 'dispatch', root.id, 'plan.json'))).toBe(true);
    expect(existsSync(join(dataDir, 'dispatch', root.id, 'ledger.jsonl'))).toBe(true);
    expect(existsSync(join(dataDir, 'dispatch', root.id, 'inbox', 'root', 'report.md'))).toBe(true);
    expect(readFileSync(join(dataDir, 'manager-memory.md'), 'utf8')).toBe('remember this');
    expect(existsSync(join(dataDir, 'attachments', 'spec.txt'))).toBe(true);
    expect(existsSync(join(dataDir, 'hooks', 'pre-push'))).toBe(true);

    // Compact row + totals + scorecards preserved across reload
    const reloaded = RunStore.open(dataDir);
    const compact = reloaded.getRun(worker.id)!;
    expect(compact.purge?.status).toBe('done');
    expect(compact.task).toBe('');
    expect(compact.queuedMessages).toBeUndefined();
    expect(compact.taskImages).toBeUndefined();
    expect(compact.systemPrompt).toBeUndefined();
    expect(compact.steps[0]?.sessionId).toBeUndefined();
    expect(compact.steps[0]?.promptBlocks).toBeUndefined();
    expect(compact.steps[0]?.iterations).toBe(4);
    expect(compact.dispatch?.order).toBeUndefined();
    expect(compact.dispatch?.pendingAsk).toBeUndefined();
    expect(compact.dispatch?.decision?.decision).toBe('accept');
    expect(compact.dispatch?.report?.result).toBe('Implemented everything cleanly');
    expect(compact.branchCleanup).toMatchObject({ status: 'deleted', tip: 'a'.repeat(40), mergedInto: `onni/${root.id.slice(0, 8)}` });
    expect(compact.costUsd).toBe(0.42);
    expect(compact.tokensUsed).toBe(1200);
    expect(subtreeUsage(reloaded.listRuns(), root.id)).toEqual(usageBefore);
    expect(buildWorkerScorecard(reloaded.listRuns(), { now: new Date('2026-01-02T00:00:00.000Z') })).toEqual(scorecardBefore);
  });

  it('Criterion 2: skips leave-out, unmerged, kept, live, root-busy, resumed workers, and respects id8 collisions and symlinks', async () => {
    const { repoRoot, dataDir } = makeTempProject();
    const store = RunStore.open(dataDir);

    const root = store.createRun({ title: 'Root', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(root.id, { status: 'done', roster: ROSTER, dispatch: { rootRunId: root.id } });

    const leaveOut = store.createRun({ title: 'leave-out', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(leaveOut.id, {
      status: 'done',
      branchCleanup: { status: 'deleted', at: 'now' },
      dispatch: { rootRunId: root.id, parentRunId: root.id, decision: { decision: 'leave-out', note: 'no', at: 'now' } },
    });

    const kept = store.createRun({ title: 'kept', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(kept.id, {
      status: 'done',
      branchCleanup: { status: 'kept', at: 'now', reason: 'unmerged' },
      dispatch: { rootRunId: root.id, parentRunId: root.id },
    });

    const unmerged = store.createRun({ title: 'unmerged', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(unmerged.id, { status: 'done', dispatch: { rootRunId: root.id, parentRunId: root.id } });

    const liveWorker = store.createRun({ title: 'live', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(liveWorker.id, {
      status: 'done',
      branchCleanup: { status: 'deleted', at: 'now' },
      dispatch: { rootRunId: root.id, parentRunId: root.id },
    });

    const resumedWorker = store.createRun({ title: 'resumed', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(resumedWorker.id, {
      status: 'done',
      branchCleanup: { status: 'deleted', at: 'now' },
      dispatch: { rootRunId: root.id, parentRunId: root.id },
    });

    for (const w of [leaveOut, kept, unmerged, liveWorker, resumedWorker]) {
      seedWorkerArtifacts(repoRoot, dataDir, store, root.id, w);
    }

    // Root busy prevents purge
    expect(await purgeMergedWorkers(repoRoot, store, {
      dataDir,
      isActive: () => false,
      rootBusy: (id) => id === root.id,
    })).toEqual([]);

    // Resume claim prevents purging resumedWorker, isActive prevents liveWorker
    await restoreCleanedBranch(repoRoot, store, resumedWorker.id);
    expect(await purgeMergedWorkers(repoRoot, store, {
      dataDir,
      isActive: (id) => id === liveWorker.id,
    })).toEqual([]);

    for (const w of [leaveOut, kept, unmerged, liveWorker, resumedWorker]) {
      expect(existsSync(join(dataDir, 'runs', `${w.id}.ndjson`))).toBe(true);
      expect(store.getRun(w.id)!.purge).toBeUndefined();
    }

    // id8 collision: two runs sharing prefix in the same tree skip units/<id8> and inbox/<id8>
    const sharedPrefix = 'deadbeef';
    const colA = `${sharedPrefix}-1111-4111-8111-111111111111`;
    const colB = `${sharedPrefix}-2222-4222-8222-222222222222`;
    store.createRun({ id: colA, title: 'A', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(colA, { status: 'done', branchCleanup: { status: 'deleted', at: 'now' }, dispatch: { rootRunId: root.id, parentRunId: root.id } });
    store.createRun({ id: colB, title: 'B', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(colB, { status: 'done', dispatch: { rootRunId: root.id, parentRunId: root.id } });
    seedWorkerArtifacts(repoRoot, dataDir, store, root.id, store.getRun(colA)!);

    // Symlink target outside .ai/onni must never be followed or deleted
    const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'onni-outside-')));
    tempDirs.push(outsideDir);
    writeFileSync(join(outsideDir, 'keep.txt'), 'sacred');
    const symWorker = store.createRun({ title: 'sym', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(symWorker.id, { status: 'done', branchCleanup: { status: 'deleted', at: 'now' }, dispatch: { rootRunId: root.id, parentRunId: root.id } });
    seedWorkerArtifacts(repoRoot, dataDir, store, root.id, store.getRun(symWorker.id)!);
    rmSync(join(dataDir, 'tmp', symWorker.id), { recursive: true, force: true });
    symlinkSync(outsideDir, join(dataDir, 'tmp', symWorker.id), 'junction');

    const purged2 = await purgeMergedWorkers(repoRoot, store, {
      dataDir,
      isActive: (id) => [liveWorker.id, resumedWorker.id].includes(id),
    });
    expect(purged2).toContain(colA);
    expect(existsSync(join(dataDir, 'runs', `${colA}.ndjson`))).toBe(false);
    // Shared id8 units & inbox preserved!
    expect(existsSync(join(dataDir, 'dispatch', root.id, 'units', sharedPrefix))).toBe(true);
    expect(existsSync(join(dataDir, 'dispatch', root.id, 'inbox', sharedPrefix))).toBe(true);
    // Symlinked worker stays pending and outside file is untouched!
    expect(readFileSync(join(outsideDir, 'keep.txt'), 'utf8')).toBe('sacred');
    expect(store.getRun(symWorker.id)!.purge?.status).toBe('pending');
  });

  it('Criterion 3: persists pending before unlink on a locked file and finishes on next sweep/boot', async () => {
    const { repoRoot, dataDir } = makeTempProject();
    const store = RunStore.open(dataDir);
    const root = store.createRun({ title: 'Root', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(root.id, { status: 'done', roster: ROSTER, dispatch: { rootRunId: root.id } });

    const worker = store.createRun({
      title: 'Locked worker', workflow: 'implement', task: 'prompt',
      steps: [{ id: 's1', name: 'Work', kind: 'agent' }],
    });
    store.updateStep(worker.id, 's1', { status: 'done', iterations: 1, tokensUsed: 10, sessionId: 'sess' });
    store.updateRun(worker.id, {
      status: 'done',
      branchCleanup: { status: 'deleted', at: 'now', tip: 'a'.repeat(40), mergedInto: 'main' },
      dispatch: { rootRunId: root.id, parentRunId: root.id },
    });
    seedWorkerArtifacts(repoRoot, dataDir, store, root.id, store.getRun(worker.id)!);
    store.flush();

    const lockedNdjson = join(dataDir, 'runs', `${worker.id}.ndjson`);
    let sawPendingBeforeFirstUnlink = false;
    const purged1 = await purgeMergedWorkers(repoRoot, store, {
      dataDir,
      isActive: () => false,
      fsOps: {
        unlink: (p) => {
          if (!sawPendingBeforeFirstUnlink) {
            const disk = JSON.parse(readFileSync(join(dataDir, 'runs.json'), 'utf8')) as RunRecord[];
            const row = disk.find((r) => r.id === worker.id);
            expect(row?.purge?.status).toBe('pending');
            sawPendingBeforeFirstUnlink = true;
          }
          if (p === lockedNdjson) {
            const err = new Error('EBUSY') as NodeJS.ErrnoException;
            err.code = 'EBUSY';
            throw err;
          }
          unlinkSync(p);
        },
        rmdir: (p) => rmSync(p, { recursive: true, force: false }),
      },
    });
    expect(sawPendingBeforeFirstUnlink).toBe(true);
    expect(purged1).toEqual([]);
    expect(store.getRun(worker.id)!.purge?.status).toBe('pending');
    // Other paths WERE still deleted even though ndjson was locked!
    expect(existsSync(lockedNdjson)).toBe(true);
    expect(existsSync(join(dataDir, 'runs', `${worker.id}.handoff.md`))).toBe(false);
    expect(existsSync(join(dataDir, 'tmp', worker.id))).toBe(false);
    expect(existsSync(join(dataDir, 'drafts', worker.id))).toBe(false);
    expect(existsSync(join(dataDir, 'layouts', `${worker.id}.json`))).toBe(false);

    // Simulated boot reload: retry completes once lock is released
    const rebooted = RunStore.open(dataDir);
    const purged2 = await purgeMergedWorkers(repoRoot, rebooted, { dataDir, isActive: () => false });
    expect(purged2).toEqual([worker.id]);
    expect(existsSync(lockedNdjson)).toBe(false);
    expect(rebooted.getRun(worker.id)!.purge?.status).toBe('done');
  });

  it('Criterion 4 (store/routes): late event, draft, layout, and continue writes refuse and recreate nothing', async () => {
    const { repoRoot, dataDir } = makeTempProject();
    const store = RunStore.open(dataDir);
    const root = store.createRun({ title: 'Root', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(root.id, { status: 'done', roster: ROSTER, dispatch: { rootRunId: root.id } });
    const worker = store.createRun({
      title: 'Purged', workflow: 'implement', task: 't',
      steps: [{ id: 's1', name: 'Work', kind: 'agent' }],
    });
    store.updateStep(worker.id, 's1', { status: 'done', iterations: 2, tokensUsed: 50, sessionId: 'sess' });
    store.updateRun(worker.id, {
      status: 'done',
      branchCleanup: { status: 'deleted', at: 'now' },
      dispatch: { rootRunId: root.id, parentRunId: root.id },
    });
    seedWorkerArtifacts(repoRoot, dataDir, store, root.id, store.getRun(worker.id)!);

    await purgeMergedWorkers(repoRoot, store, { dataDir, isActive: () => false });
    expect(store.getRun(worker.id)!.purge?.status).toBe('done');

    // Late store writes recreate nothing
    store.appendEvent(worker.id, { type: 'note', message: 'late event' });
    store.emitEphemeral(worker.id, { type: 'item.delta', text: 'late delta' });
    store.addStep(worker.id, { id: 'late', name: 'Late', kind: 'agent' });
    store.updateStep(worker.id, 's1', { iterations: 99 });
    expect(existsSync(join(dataDir, 'runs', `${worker.id}.ndjson`))).toBe(false);
    expect(store.getRun(worker.id)!.steps.map((s) => s.id)).toEqual(['s1']);
    expect(store.getRun(worker.id)!.steps[0]!.iterations).toBe(2);

    // HTTP routes refuse drafts, layouts, continue, and serve empty history cleanly
    const app = createApp({
      repoRoot,
      store,
      manager: { continueRun: vi.fn(), isActive: () => false } as unknown as RunManager,
      version: '0.0.0-test',
    });

    const draftPut = await apiRequest(app, `/api/v1/runs/${worker.id}/drafts/composer`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'late draft', images: [] }),
    });
    expect(draftPut.status).toBe(409);
    expect(existsSync(join(dataDir, 'drafts', worker.id))).toBe(false);

    const layoutPut = await apiRequest(app, `/api/v1/runs/${worker.id}/layouts`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ active: 'main', layouts: [{ name: 'main', columns: [{ view: 'session', width: 1 }] }] }),
    });
    expect(layoutPut.status).toBe(409);
    expect(existsSync(join(dataDir, 'layouts', `${worker.id}.json`))).toBe(false);

    const contRes = await apiRequest(app, `/api/v1/runs/${worker.id}/continue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'try anyway' }),
    });
    expect(contRes.status).toBe(409);
    expect((await contRes.json() as { error: string }).error).toMatch(/purged/i);

    const histRes = await apiRequest(app, `/api/v1/runs/${worker.id}/history`);
    expect(histRes.status).toBe(200);
    expect(await histRes.json()).toMatchObject({ events: [], itemCount: 0, hasOlder: false });
  });

  it('Criterion 5: deleteRun deletes per-path despite a locked file, root delete removes dispatch/<root>, and orphan sweep is guarded', async () => {
    const { repoRoot, dataDir } = makeTempProject();
    const store = RunStore.open(dataDir);

    const root = store.createRun({ title: 'Root', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(root.id, { status: 'done', roster: ROSTER, dispatch: { rootRunId: root.id } });
    const worker = store.createRun({ title: 'W', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(worker.id, { dispatch: { rootRunId: root.id, parentRunId: root.id } });
    seedWorkerArtifacts(repoRoot, dataDir, store, root.id, worker);

    const lockedNdjson = join(dataDir, 'runs', `${worker.id}.ndjson`);
    const deleted = store.deleteRun(worker.id, {
      unlink: (p) => {
        if (p === lockedNdjson) {
          const err = new Error('EBUSY') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        unlinkSync(p);
      },
      rmdir: (p) => rmSync(p, { recursive: true, force: false }),
    });
    expect(deleted).toBe(true);
    // Locked ndjson remains, while ALL other paths were still removed
    expect(existsSync(lockedNdjson)).toBe(true);
    expect(existsSync(join(dataDir, 'runs', `${worker.id}.handoff.md`))).toBe(false);
    expect(existsSync(join(dataDir, 'runs', `${worker.id}-images`))).toBe(false);
    expect(existsSync(join(dataDir, 'runs', `${worker.id}.deferred-messages`))).toBe(false);
    expect(existsSync(join(dataDir, 'tmp', worker.id))).toBe(false);
    expect(existsSync(join(dataDir, 'drafts', worker.id))).toBe(false);
    expect(existsSync(join(dataDir, 'layouts', `${worker.id}.json`))).toBe(false);

    // Deleting the root removes dispatch/<root>
    writeBrief(dataDir, root.id, 'root brief');
    expect(existsSync(join(dataDir, 'dispatch', root.id))).toBe(true);
    expect(store.deleteRun(root.id)).toBe(true);
    expect(existsSync(join(dataDir, 'dispatch', root.id))).toBe(false);

    // Orphan sweep guards:
    const nowMs = Date.UTC(2026, 5, 10, 0, 0, 0);
    const oldTime = new Date(nowMs - 25 * 60 * 60 * 1000);
    const freshTime = new Date(nowMs - 2 * 60 * 60 * 1000);

    const oldOrphanId = randomUUID();
    const freshOrphanId = randomUUID();
    const referencedParentId = randomUUID();

    // Child row referencing referencedParentId
    const keeper = store.createRun({
      title: 'Keeper', workflow: 'implement', task: 't', steps: [],
    });
    store.updateRun(keeper.id, {
      dispatch: { rootRunId: referencedParentId, parentRunId: referencedParentId },
    });
    store.flush();

    // Create orphans & guarded paths
    mkdirSync(join(dataDir, 'dispatch', oldOrphanId), { recursive: true });
    writeFileSync(join(dataDir, 'dispatch', oldOrphanId, 'brief.md'), 'old');
    utimesSync(join(dataDir, 'dispatch', oldOrphanId, 'brief.md'), oldTime, oldTime);
    utimesSync(join(dataDir, 'dispatch', oldOrphanId), oldTime, oldTime);

    mkdirSync(join(dataDir, 'dispatch', freshOrphanId), { recursive: true });
    utimesSync(join(dataDir, 'dispatch', freshOrphanId), freshTime, freshTime);

    mkdirSync(join(dataDir, 'dispatch', 'not-a-uuid'), { recursive: true });
    utimesSync(join(dataDir, 'dispatch', 'not-a-uuid'), oldTime, oldTime);

    mkdirSync(join(dataDir, 'dispatch', referencedParentId), { recursive: true });
    utimesSync(join(dataDir, 'dispatch', referencedParentId), oldTime, oldTime);

    writeFileSync(join(dataDir, 'runs', `${oldOrphanId}.ndjson`), '{}');
    utimesSync(join(dataDir, 'runs', `${oldOrphanId}.ndjson`), oldTime, oldTime);
    writeFileSync(join(dataDir, 'runs', '.index-tombstones.json'), JSON.stringify([oldOrphanId]));
    writeFileSync(join(dataDir, 'runs', `${keeper.id}.ndjson`), '{}');
    utimesSync(join(dataDir, 'runs', `${keeper.id}.ndjson`), oldTime, oldTime);

    const loadedStore = RunStore.open(dataDir);

    // Invalid index refuses orphan sweep completely
    expect(sweepOrphanRunData(dataDir, {
      listRuns: () => loadedStore.listRuns(),
      getIndexReadHealth: () => ({ state: 'unavailable', omittedRuns: 1, reason: 'corrupt' }),
      mayOwnWorktree: (id) => loadedStore.mayOwnWorktree(id),
      hasLoadedIndex: () => loadedStore.hasLoadedIndex(),
    }, { nowMs })).toEqual([]);
    expect(existsSync(join(dataDir, 'dispatch', oldOrphanId))).toBe(true);

    // Valid index sweeps ONLY old unreferenced, non-owner full-UUID orphan entries
    const swept = sweepOrphanRunData(dataDir, loadedStore, { nowMs });
    expect(swept.sort()).toEqual([`dispatch/${oldOrphanId}`, `runs/${oldOrphanId}.ndjson`].sort());
    expect(existsSync(join(dataDir, 'dispatch', oldOrphanId))).toBe(false);
    expect(existsSync(join(dataDir, 'runs', `${oldOrphanId}.ndjson`))).toBe(false);
    // Guarded entries remain untouched
    expect(existsSync(join(dataDir, 'dispatch', freshOrphanId))).toBe(true);
    expect(existsSync(join(dataDir, 'dispatch', 'not-a-uuid'))).toBe(true);
    expect(existsSync(join(dataDir, 'dispatch', referencedParentId))).toBe(true);
    expect(existsSync(join(dataDir, 'runs', `${keeper.id}.ndjson`))).toBe(true);
  });

  it('Point 1: sweepOrphanRunData stops when runs.json was missing/lost and protects untombstoned histories behind a new runs.json', () => {
    const { dataDir } = makeTempProject();
    const nowMs = Date.UTC(2026, 5, 10, 0, 0, 0);
    const oldTime = new Date(nowMs - 25 * 60 * 60 * 1000);
    const freshTime = new Date(nowMs - 2 * 60 * 60 * 1000);

    const oldHistoryId = randomUUID();
    const noNdjsonOrphanId = randomUUID();
    const tombstonedId = randomUUID();
    const referencedRootId = randomUUID();
    const freshOrphanId = randomUUID();

    mkdirSync(join(dataDir, 'runs'), { recursive: true });
    for (const id of [oldHistoryId, noNdjsonOrphanId, tombstonedId, referencedRootId]) {
      mkdirSync(join(dataDir, 'dispatch', id), { recursive: true });
      writeFileSync(join(dataDir, 'dispatch', id, 'brief.md'), 'keep');
      utimesSync(join(dataDir, 'dispatch', id, 'brief.md'), oldTime, oldTime);
      utimesSync(join(dataDir, 'dispatch', id), oldTime, oldTime);
    }
    mkdirSync(join(dataDir, 'dispatch', freshOrphanId), { recursive: true });
    utimesSync(join(dataDir, 'dispatch', freshOrphanId), freshTime, freshTime);

    writeFileSync(join(dataDir, 'runs', `${oldHistoryId}.ndjson`), '{"seq":1}\n');
    utimesSync(join(dataDir, 'runs', `${oldHistoryId}.ndjson`), oldTime, oldTime);
    writeFileSync(join(dataDir, 'runs', `${oldHistoryId}.handoff.md`), '# Old handoff\n');
    utimesSync(join(dataDir, 'runs', `${oldHistoryId}.handoff.md`), oldTime, oldTime);

    writeFileSync(join(dataDir, 'runs', `${tombstonedId}.ndjson`), '{"seq":1}\n');
    utimesSync(join(dataDir, 'runs', `${tombstonedId}.ndjson`), oldTime, oldTime);
    writeFileSync(join(dataDir, 'runs', '.index-tombstones.json'), JSON.stringify([tombstonedId]));

    // 1a. Missing runs.json: RunStore.open reports health 'complete', yet sweep MUST do nothing.
    const missingIndexStore = RunStore.open(dataDir);
    expect(missingIndexStore.getIndexReadHealth().state).toBe('complete');
    expect(sweepOrphanRunData(dataDir, missingIndexStore, { nowMs })).toEqual([]);
    expect(existsSync(join(dataDir, 'dispatch', oldHistoryId))).toBe(true);
    expect(existsSync(join(dataDir, 'dispatch', noNdjsonOrphanId))).toBe(true);
    expect(existsSync(join(dataDir, 'runs', `${oldHistoryId}.ndjson`))).toBe(true);

    // 1b. Writing a NEW runs.json from that store after loss must still not sweep in the same boot,
    // nor make untombstoned histories sweepable after reopen.
    const keeper = missingIndexStore.createRun({ title: 'New', workflow: 'implement', task: 't', steps: [] });
    missingIndexStore.updateRun(keeper.id, { dispatch: { rootRunId: referencedRootId, parentRunId: referencedRootId } });
    missingIndexStore.flush();
    expect(sweepOrphanRunData(dataDir, missingIndexStore, { nowMs })).toEqual([]);
    expect(existsSync(join(dataDir, 'dispatch', noNdjsonOrphanId))).toBe(true);

    const reopened = RunStore.open(dataDir);
    const swept = sweepOrphanRunData(dataDir, reopened, { nowMs });
    expect(swept.sort()).toEqual([
      `dispatch/${noNdjsonOrphanId}`,
      `dispatch/${tombstonedId}`,
      `runs/${tombstonedId}.ndjson`,
    ].sort());
    // Untombstoned old history behind the new runs.json survives!
    expect(existsSync(join(dataDir, 'dispatch', oldHistoryId))).toBe(true);
    expect(existsSync(join(dataDir, 'runs', `${oldHistoryId}.ndjson`))).toBe(true);
    expect(existsSync(join(dataDir, 'runs', `${oldHistoryId}.handoff.md`))).toBe(true);
    // Referenced parent/root and <24h fresh orphan survive!
    expect(existsSync(join(dataDir, 'dispatch', referencedRootId))).toBe(true);
    expect(existsSync(join(dataDir, 'dispatch', freshOrphanId))).toBe(true);
  });

  it('Point 3: removeTerminalLifecycleHistory preserves retry map on output EBUSY and keeps purge pending on unreadable operation files', async () => {
    const { repoRoot, dataDir } = makeTempProject();
    const store = RunStore.open(dataDir);
    const root = store.createRun({ title: 'Root', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(root.id, { status: 'done', roster: ROSTER, dispatch: { rootRunId: root.id } });

    const w1 = store.createRun({ title: 'W1', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(w1.id, {
      status: 'done',
      branchCleanup: { status: 'deleted', at: 'now' },
      dispatch: { rootRunId: root.id, parentRunId: root.id },
    });
    seedWorkerArtifacts(repoRoot, dataDir, store, root.id, w1, { withLifecycle: true });
    const lcDir = join(dataDir, 'lifecycle');
    const [opFile] = readdirSync(join(lcDir, 'operations')).filter((n) => n.endsWith('.json'));
    const [outFile] = readdirSync(join(lcDir, 'output')).filter((n) => n.endsWith('.ndjson'));
    const opPath = join(lcDir, 'operations', opFile!);
    const outPath = join(lcDir, 'output', outFile!);
    const wtPath = join(lcDir, 'worktrees', `${w1.id}.json`);

    const purgedLocked = await purgeMergedWorkers(repoRoot, store, {
      dataDir,
      isActive: () => false,
      fsOps: {
        unlink: (p) => {
          if (p === outPath) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
          unlinkSync(p);
        },
        rmdir: (p) => rmSync(p, { recursive: true, force: false }),
      },
    });
    expect(purgedLocked).toEqual([]);
    expect(store.getRun(w1.id)!.purge?.status).toBe('pending');
    expect(existsSync(outPath)).toBe(true);
    expect(existsSync(opPath)).toBe(true);
    expect(existsSync(wtPath)).toBe(true);

    // Retry without lock removes output, operation, and worktree record and finishes purge
    expect(await purgeMergedWorkers(repoRoot, store, { dataDir, isActive: () => false })).toEqual([w1.id]);
    expect(existsSync(outPath)).toBe(false);
    expect(existsSync(opPath)).toBe(false);
    expect(existsSync(wtPath)).toBe(false);
    expect(store.getRun(w1.id)!.purge?.status).toBe('done');

    // Unreadable/corrupt operation file keeps purge pending instead of falsely marking done
    const w2 = store.createRun({ title: 'W2', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(w2.id, {
      status: 'done',
      branchCleanup: { status: 'deleted', at: 'now' },
      dispatch: { rootRunId: root.id, parentRunId: root.id },
    });
    seedWorkerArtifacts(repoRoot, dataDir, store, root.id, w2, { withLifecycle: true });
    writeFileSync(join(lcDir, 'operations', `${randomUUID()}.json`), '{unreadable');

    expect(await purgeMergedWorkers(repoRoot, store, { dataDir, isActive: () => false })).toEqual([]);
    expect(store.getRun(w2.id)!.purge?.status).toBe('pending');
    expect(existsSync(join(lcDir, 'worktrees', `${w2.id}.json`))).toBe(true);
  });

  it('Point 4: removeClosedAssistForWorker keeps purge pending on EBUSY read error while still skipping corrupt JSON', async () => {
    const { repoRoot, dataDir } = makeTempProject();
    const store = RunStore.open(dataDir);
    const root = store.createRun({ title: 'Root', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(root.id, { status: 'done', roster: ROSTER, dispatch: { rootRunId: root.id } });
    const worker = store.createRun({ title: 'W', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(worker.id, {
      status: 'done',
      branchCleanup: { status: 'deleted', at: 'now' },
      dispatch: { rootRunId: root.id, parentRunId: root.id },
    });
    seedWorkerArtifacts(repoRoot, dataDir, store, root.id, worker, { withClosedAssist: true });
    const assistDir = join(dataDir, 'dispatch', root.id, 'assist');
    const assistPath = join(assistDir, 'aaaa1111.json');
    writeFileSync(join(assistDir, 'cccc3333.json'), '{not valid json');

    fsFail.readPath = assistPath;
    fsFail.readCode = 'EBUSY';
    expect(await purgeMergedWorkers(repoRoot, store, { dataDir, isActive: () => false })).toEqual([]);
    expect(store.getRun(worker.id)!.purge?.status).toBe('pending');
    expect(existsSync(assistPath)).toBe(true);

    // Clear EBUSY: corrupt JSON is still skipped and purge finishes
    fsFail.readPath = '';
    fsFail.readCode = '';
    expect(await purgeMergedWorkers(repoRoot, store, { dataDir, isActive: () => false })).toEqual([worker.id]);
    expect(store.getRun(worker.id)!.purge?.status).toBe('done');
    expect(existsSync(assistPath)).toBe(false);
    expect(existsSync(join(assistDir, 'cccc3333.json'))).toBe(true);
  });

  it('Point 5: removeEntrySafely unlinks symlinks and junctions inside tmp/<id> and images dir without touching target contents', async () => {
    const { repoRoot, dataDir } = makeTempProject();
    const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'onni-link-target-')));
    tempDirs.push(outsideDir);
    writeFileSync(join(outsideDir, 'sacred.txt'), 'keep-me');

    const store = RunStore.open(dataDir);
    const root = store.createRun({ title: 'Root', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(root.id, { status: 'done', roster: ROSTER, dispatch: { rootRunId: root.id } });
    const worker = store.createRun({ title: 'LinkInside', workflow: 'implement', task: 't', steps: [] });
    store.updateRun(worker.id, {
      status: 'done',
      branchCleanup: { status: 'deleted', at: 'now' },
      dispatch: { rootRunId: root.id, parentRunId: root.id },
    });
    seedWorkerArtifacts(repoRoot, dataDir, store, root.id, worker);

    const tmpJunction = join(dataDir, 'tmp', worker.id, 'nested', 'junc');
    symlinkSync(outsideDir, tmpJunction, 'junction');
    const tmpFileLink = join(dataDir, 'tmp', worker.id, 'sacred-link.txt');
    symlinkSync(join(outsideDir, 'sacred.txt'), tmpFileLink, 'file');
    const imgJunction = join(dataDir, 'runs', `${worker.id}-images`, 'img-junc');
    symlinkSync(outsideDir, imgJunction, 'junction');

    // Simulate a Windows junction where unlink throws EPERM and rmdir removes the junction itself
    const purged = await purgeMergedWorkers(repoRoot, store, {
      dataDir,
      isActive: () => false,
      fsOps: {
        unlink: (p) => {
          if (process.platform === 'win32' && p === tmpJunction) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
          unlinkSync(p);
        },
        rmdir: rmdirSync,
      },
    });
    expect(purged).toEqual([worker.id]);
    expect(store.getRun(worker.id)!.purge?.status).toBe('done');
    expect(existsSync(join(dataDir, 'tmp', worker.id))).toBe(false);
    expect(existsSync(join(dataDir, 'runs', `${worker.id}-images`))).toBe(false);
    expect(readFileSync(join(outsideDir, 'sacred.txt'), 'utf8')).toBe('keep-me');
  });
});
