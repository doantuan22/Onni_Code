import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rosterSchema } from '@onni/contract';
import { RunStore, type RunRecord } from '../runs/store.ts';
import { removeTempDir } from '../test-fixtures/remove-temp-dir.testkit.ts';
import { RunManager } from './run.ts';
import { armMonitoringWakeTimer, MAX_AUTO_CONTINUES, tryAutonomousNudge } from './run/monitoring.ts';
import type { MonitoringActiveRun, MonitoringContext } from './run/internal-types.ts';
import type { WorkflowDef } from './types.ts';

const runGit = promisify(execFile);
const GIT_ID = ['-c', 'user.name=test', '-c', 'user.email=test@local'];
const ROSTER = rosterSchema.parse({ manager: { runner: 'claude' }, workers: [{ runner: 'codex' }] });
const SINGLE_STEP: WorkflowDef = {
  name: 'quick-task',
  source: 'built-in',
  steps: [{ id: 'task', name: 'Task', prompt: '{{task}}' }],
};

/** A manager waiting for the user to do something must say so once, not once per nudge or wake-up. */
describe('a manager waiting on the user does not repeat itself', () => {
  let repoRoot: string;
  let store: RunStore;
  let manager: RunManager;
  let currentId: string | undefined;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    repoRoot = mkdtempSync(join(tmpdir(), 'onni-manager-wait-'));
    for (const key of ['ONNI_DRY_RUN', 'ONNI_DISPATCH']) savedEnv[key] = process.env[key];
    process.env.ONNI_DRY_RUN = '1';
    process.env.ONNI_DISPATCH = '1';
    await runGit('git', ['init', '-q', '-b', 'main'], { cwd: repoRoot });
    writeFileSync(join(repoRoot, 'a.txt'), 'one\n');
    await runGit('git', ['add', '-A'], { cwd: repoRoot });
    await runGit('git', [...GIT_ID, 'commit', '-q', '-m', 'base'], { cwd: repoRoot });
    store = RunStore.open(join(repoRoot, '.ai/onni'));
    manager = new RunManager(store, repoRoot);
    currentId = undefined;
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (currentId) manager.cancel(currentId);
    manager.dispose();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    store.flush();
    await removeTempDir(repoRoot);
  });

  const managerRecord = (): RunRecord => {
    const created = store.createRun({ title: 'manager', workflow: '(planned)', task: 't', steps: [] });
    store.updateRun(created.id, { status: 'running', dispatch: { rootRunId: created.id }, roster: ROSTER });
    return store.getRun(created.id)!;
  };

  const fakeState = () => {
    const sendMessage = vi.fn((_content: unknown) => true);
    const state = {
      cancelled: false,
      autonomous: true,
      cwd: repoRoot,
      session: { open: true, sendMessage },
    } as unknown as MonitoringActiveRun;
    return { state, sendMessage };
  };

  const fakeContext = (runId: string, state: MonitoringActiveRun) => {
    const parkMonitorAsWaiting = vi.fn();
    const deliverMessage = vi.fn(() => true);
    const context = {
      store,
      active: new Map([[runId, state]]),
      monitoring: new Set([runId]),
      semaphore: { monitoringWakeIntervalMinutes: () => 5, idleTimeoutMinutes: () => 15 },
      parkMonitorAsWaiting,
      deliverMessage,
    } as unknown as MonitoringContext;
    return { context, parkMonitorAsWaiting, deliverMessage };
  };

  const turn = { hasDispatch: true, dispatched: false, overBudget: false, rePrompted: false };

  it('parks an autonomous manager whose nudged turn did no work', async () => {
    const record = manager.startRun(SINGLE_STEP, { task: 'waiting for the user to push', autonomous: true });
    currentId = record.id;
    store.updateRun(record.id, { dispatch: { rootRunId: record.id }, roster: ROSTER });

    const deadline = Date.now() + 30_000;
    while (store.getRun(record.id)?.status !== 'waiting') {
      if (Date.now() > deadline) throw new Error('the manager never parked');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const notes = store.readEvents(record.id).map((e) => String((e as { message?: unknown }).message ?? ''));
    expect(notes.filter((n) => n.startsWith('autonomous — continuing'))).toHaveLength(1);
    expect(notes.filter((n) => n.includes('the last continue produced no work'))).toHaveLength(1);
  }, 40_000);

  it('keeps nudging a manager that is using tools', () => {
    const root = managerRecord();
    const { state, sendMessage } = fakeState();
    const { context } = fakeContext(root.id, state);
    expect(tryAutonomousNudge(context, root.id, state, 'task', null, turn)).toBe(true);
    state.usedTool = true;
    expect(tryAutonomousNudge(context, root.id, state, 'task', null, turn)).toBe(true);
    expect(tryAutonomousNudge(context, root.id, state, 'task', null, turn)).toBe(false);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(sendMessage.mock.calls[0])).toContain('end the turn with ONNI:ASK');
  });

  it('does not wake a manager whose question is open and has no worker running', () => {
    vi.useFakeTimers();
    const root = managerRecord();
    store.updateRun(root.id, {
      dispatch: { rootRunId: root.id, softAsk: { requestId: 'r', askedAt: new Date().toISOString(), question: 'push?', optionCount: 0 } },
    });
    const { state } = fakeState();
    const { context, parkMonitorAsWaiting, deliverMessage } = fakeContext(root.id, state);
    armMonitoringWakeTimer(context, root.id, state);
    vi.advanceTimersByTime(5 * 60_000);
    expect(parkMonitorAsWaiting).toHaveBeenCalledTimes(1);
    expect(deliverMessage).not.toHaveBeenCalled();
  });

  it('parks an autonomous worker whose nudged turn produced no work', () => {
    const worker = store.createRun({ title: 'worker', workflow: 'quick-task', task: 'do the piece', steps: [] });
    store.updateRun(worker.id, {
      status: 'running',
      autonomous: true,
      dispatch: { rootRunId: '11111111-1111-4111-8111-111111111111', parentRunId: '11111111-1111-4111-8111-111111111111' },
    });
    const { state, sendMessage } = fakeState();
    state.awaitingWork = true;
    state.usedTool = false;
    const { context, parkMonitorAsWaiting } = fakeContext(worker.id, state);

    expect(tryAutonomousNudge(context, worker.id, state, 'task', null, turn)).toBe(false);

    expect(sendMessage).not.toHaveBeenCalled();
    expect(parkMonitorAsWaiting).not.toHaveBeenCalled(); // the turn-end caller parks it on false
    const notes = store.readEvents(worker.id).map((e) => String((e as { message?: unknown }).message ?? ''));
    expect(notes.filter((n) => n.includes('the last continue produced no work'))).toHaveLength(1);
  });

  it('caps autonomous nudges at MAX_AUTO_CONTINUES when the agent keeps using tools', () => {
    const root = managerRecord();
    const { state, sendMessage } = fakeState();
    const { context } = fakeContext(root.id, state);
    for (let i = 0; i < MAX_AUTO_CONTINUES; i += 1) {
      state.usedTool = true;
      expect(tryAutonomousNudge(context, root.id, state, 'task', null, turn)).toBe(true);
    }
    state.usedTool = true;
    expect(tryAutonomousNudge(context, root.id, state, 'task', null, turn)).toBe(false);
    expect(sendMessage).toHaveBeenCalledTimes(MAX_AUTO_CONTINUES);
  });

  it('parks a manager after one wake-up that did no work', () => {
    vi.useFakeTimers();
    const root = managerRecord();
    const { state } = fakeState();
    const { context, parkMonitorAsWaiting, deliverMessage } = fakeContext(root.id, state);
    armMonitoringWakeTimer(context, root.id, state);
    vi.advanceTimersByTime(5 * 60_000);
    expect(deliverMessage).toHaveBeenCalledTimes(1);
    armMonitoringWakeTimer(context, root.id, state); // the wake-up turn re-parks without using a tool
    vi.advanceTimersByTime(5 * 60_000);
    expect(deliverMessage).toHaveBeenCalledTimes(1);
    expect(parkMonitorAsWaiting).toHaveBeenCalledTimes(1);
  });
});
