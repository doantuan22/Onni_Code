import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PairState } from '@onni/contract';
import { removeTempDir } from '../test-fixtures/remove-temp-dir.testkit.ts';
import { RunStore } from './store.ts';

let dataDir: string;
let store: RunStore;
let clock = 0;
beforeEach(() => {
  vi.stubEnv('ONNI_RUNS_KEEP', '2'); vi.stubEnv('ONNI_ARCHIVED_RUNS_KEEP', '2');
  vi.useFakeTimers({ toFake: ['Date'] }); clock = Date.parse('2026-01-01T00:00:00Z');
  dataDir = mkdtempSync(join(tmpdir(), 'onni-pair-retention-')); store = RunStore.open(dataDir);
});
afterEach(async () => { store.flush(); vi.useRealTimers(); vi.unstubAllEnvs(); await removeTempDir(dataDir); });

function create(title: string) {
  vi.setSystemTime(clock += 1000);
  return store.createRun({ title, task: title, workflow: '(one-and-one)', steps: [], worktree: false });
}
function pair(phase: PairState['phase'] = 'complete', archived = false) {
  const manager = create('manager'); const worker = create('worker');
  const now = new Date().toISOString();
  store.updateRun(manager.id, { status: 'done', archived, dispatch: { rootRunId: manager.id, pair: {
    pairId: manager.id, managerRunId: manager.id, workerRunId: worker.id, phase, activeRole: 'manager',
    workspace: { repoRoot: 'C:/repo', branch: 'dev', baselineSha: 'a'.repeat(40) },
    orderRevision: 1, handoffs: 2, createdAt: now, updatedAt: now,
  } } });
  store.updateRun(worker.id, { status: 'done', archived, dispatch: { rootRunId: manager.id, parentRunId: manager.id,
    pairMember: { pairId: manager.id, role: 'worker', peerRunId: manager.id } } });
  for (const r of [manager, worker]) store.appendEvent(r.id, { type: 'note', message: 'history' });
  return [manager.id, worker.id];
}
function fill() { for (let i = 0; i < 3; i++) store.updateRun(create('new task').id, { status: 'done' }); }

it('prunes both settled historical peers and their transcripts after both cross the cap', () => {
  const ids = pair(); fill();
  for (const id of ids) {
    expect(store.getRun(id)).toBeUndefined();
    expect(existsSync(join(dataDir, 'runs', `${id}.ndjson`))).toBe(false);
  }
  store.flush();
  expect(RunStore.open(dataDir).listRuns()).toHaveLength(2);
});

it('retains both peers at a retention boundary, then prunes them together', () => {
  const ids = pair(); create('new task');
  for (const id of ids) expect(store.getRun(id)).toBeDefined();
  create('newer task');
  for (const id of ids) expect(store.getRun(id)).toBeUndefined();
});

it('keeps an open pair even when both participant turns are settled', () => {
  const ids = pair('manager_review'); fill();
  for (const id of ids) expect(store.getRun(id)).toBeDefined();
});

it('keeps a terminal pair while its worker is live', () => {
  const ids = pair('stopped'); store.updateRun(ids[1]!, { status: 'waiting' }); fill();
  for (const id of ids) expect(store.getRun(id)).toBeDefined();
});

it('bounds archived pairs using the archived cap', () => {
  const ids = pair('complete', true);
  for (let i = 0; i < 3; i++) store.updateRun(create('archived').id, { status: 'done', archived: true });
  create('trigger pruning');
  for (const id of ids) expect(store.getRun(id)).toBeUndefined();
});
