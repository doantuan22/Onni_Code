import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RunStore, type RunRecord } from '../runs/store.ts';
import { RunManager } from './run.ts';
import { WorkspaceSemaphore } from '../workspace/semaphore.ts';
import type { WorkflowDef } from './types.ts';

vi.mock('../git-worktree.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../git-worktree.ts')>(),
  autosaveCommit: vi.fn().mockResolvedValue({ result: 'nothing' }),
}));

const workflow: WorkflowDef = { name: '(planned)', source: 'built-in', steps: [{ id: 'task', prompt: '{{task}}' }] };
let root: string, store: RunStore, manager: RunManager;
type Runtime = {
  pump(): Promise<void>;
  agentEnvForStep: RunManager['agentEnvForStep'];
};
const runtime = () => manager as unknown as Runtime;
function boot() {
  // This file exercises nested admissions, so it lifts the default dispatch depth cap of 1.
  manager = new RunManager(store, root, { semaphore: new WorkspaceSemaphore({ initial: { safety: { waitExpiryMinutes: 30, dispatchMaxDepth: 3, dispatchMaxSubtasks: 12, dispatchUnlimitedSubtasks: false, dispatchRetryLimit: 1 } } }) });
  // Exercise real admission and persistence; keep every child queued, without a provider.
  vi.spyOn(runtime(), 'pump').mockResolvedValue();
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'deferred-child-')));
  vi.stubEnv('ONNI_HOME', join(root, 'home'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'original'));
  vi.stubEnv('ONNI_DRY_RUN', '1');
  vi.stubEnv('ONNI_AUTONAME', '0');
  vi.stubEnv('ONNI_DISPATCH', '1');
  mkdirSync(join(root, 'original'));
  mkdirSync(join(root, 'changed'));
  store = RunStore.open(join(root, 'state'), { keepLive: true });
  boot();
});
afterEach(() => {
  manager.dispose(); store.flush(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
function parent() {
  const run = store.createRun({ task: 'scheduled', title: 'scheduled', workflow: 'parent', runner: 'claude', steps: [{ id: 'first', name: 'First', kind: 'agent' }] });
  store.updateRun(run.id, { status: 'queued', workflowDef: workflow, deferredBinding: {
    revision: 'confirmed', runner: 'claude',
    accounts: [{ runner: 'claude', id: 'default', path: join(root, 'original') }],
  } });
  return run;
}
function child(parentId: string, def?: WorkflowDef): RunRecord {
  const result = manager.dispatch(parentId, { objective: 'child' }, def ? { workflow: def } : {});
  if ('refused' in result) throw new Error(result.refused);
  return store.getRun(result.id)!;
}
async function restart() {
  manager.dispose(); store.flush();
  store = RunStore.open(join(root, 'state'), { keepLive: true }); boot();
  await manager.recover();
}

it('guards a queued child after restart without reusing the scheduled identity', async () => {
  const scheduled = parent();
  const admitted = [child(scheduled.id), child(scheduled.id, workflow)];
  for (const run of admitted) {
    expect(run.id).not.toBe(scheduled.id);
    expect(run.automationTrigger).toBeUndefined();
    expect(run.status).toBe('queued');
    await expect(runtime().agentEnvForStep(run.id, 'claude')).resolves.toBeDefined();
  }
  await restart();
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'changed'));
  for (const run of admitted) {
    expect(store.getRun(run.id)?.status).toBe('queued');
    await expect(runtime().agentEnvForStep(run.id, 'claude')).rejects.toThrow('Scheduled account binding changed');
    expect(store.getRun(run.id)?.deferredBinding).toEqual(scheduled.deferredBinding);
  }
});

it('carries the guard through nested declarative admissions before any agent starts', async () => {
  const scheduled = parent();
  const nested = child(scheduled.id, workflow);
  const leaf = child(nested.id);
  await restart();
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'changed'));
  await expect(runtime().agentEnvForStep(leaf.id, 'claude')).rejects.toThrow('Scheduled account binding changed');
});

it('later child steps and children dispatched after an inline agent resolve normally', async () => {
  const scheduled = parent();
  const first = child(scheduled.id);
  store.updateStep(first.id, 'task', { profileId: 'default' });
  store.updateStep(scheduled.id, 'first', { profileId: 'default' });
  const later = child(scheduled.id);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'changed'));
  await expect(runtime().agentEnvForStep(first.id, 'claude')).resolves.toBeDefined();
  await expect(runtime().agentEnvForStep(later.id, 'claude')).resolves.toBeDefined();
  expect(later.deferredBinding).toBeUndefined();
});

it('a completed child session releases the parent and subsequent declarative steps after restart', async () => {
  const scheduled = parent();
  const first = child(scheduled.id);
  store.updateStep(first.id, 'task', { profileId: 'default' });
  store.updateRun(first.id, { status: 'done' });
  await restart();
  const later = child(scheduled.id);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'changed'));
  await expect(runtime().agentEnvForStep(scheduled.id, 'claude')).resolves.toBeDefined();
  await expect(runtime().agentEnvForStep(later.id, 'claude')).resolves.toBeDefined();
  expect(later.deferredBinding).toBeUndefined();
});

it('an unrelated launched tree and a launched fork sibling cannot release a queued child guard', async () => {
  const unrelated = parent();
  store.updateStep(unrelated.id, 'first', { profileId: 'default' });
  const scheduled = parent();
  const first = child(scheduled.id);
  const sibling = child(scheduled.id);
  store.updateStep(first.id, 'task', { profileId: 'default' });
  await restart();
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'changed'));
  await expect(runtime().agentEnvForStep(sibling.id, 'claude')).rejects.toThrow('Scheduled account binding changed');
});
