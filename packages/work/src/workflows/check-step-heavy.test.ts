import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RunStore } from '../runs/store.ts';
import { HeavySlotLimiter } from '../workspace/heavy-slots.ts';
import { SecretStore } from '../workspace/secrets.ts';
import type { CheckActiveRun, CheckContext } from './run/internal-types.ts';
import { runCheckStep } from './run/check-steps.ts';

describe('heavy slots for workflow check steps', () => {
  let repoRoot: string;
  let store: RunStore;
  let heavy: HeavySlotLimiter;
  let runId: string;
  let state: CheckActiveRun;
  let events: Array<{ type: string; stepId?: string; [key: string]: unknown }>;
  let context: CheckContext;

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'onni-check-heavy-'));
    mkdirSync(join(repoRoot, '.ai/onni'), { recursive: true });
    store = RunStore.open(join(repoRoot, '.ai/onni'));
    const run = store.createRun({ title: 'check', workflow: 'quick-task', task: 't', steps: [] });
    store.updateRun(run.id, { status: 'running' });
    runId = run.id;
    heavy = new HeavySlotLimiter({ limit: 1 });
    state = { cancelled: false, cwd: repoRoot, interrupt: () => undefined };
    events = [];
    context = {
      store,
      active: new Map([[runId, state]]),
      secrets: new SecretStore(),
      projectId: undefined,
      repoRoot,
      dataDir: join(repoRoot, '.ai/onni'),
      checkOutputCap: 10_000,
      heavy,
    };
  });

  afterEach(() => {
    for (const holder of heavy.snapshot().holders) heavy.release(holder.id);
    heavy.dispose();
    store.flush();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (condition: () => boolean, timeoutMs = 3_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error('condition not met');
      await wait(10);
    }
  };

  it('waits for a heavy slot before spawning, then releases it after the check finishes', async () => {
    const blocker = (await heavy.acquire({ kind: 'cli', runId: 'other', command: 'npm test' }))!;
    const pending = runCheckStep(context, runId, state, { id: 'check', command: 'echo check-ran' }, (event) => events.push(event));
    await until(() => heavy.snapshot().queue.length === 1);
    expect(heavy.snapshot().queue[0]).toMatchObject({ kind: 'engine', runId, command: 'echo check-ran' });
    await wait(40);
    expect(events.filter((event) => event.type === 'check-output')).toEqual([]);
    expect(heavy.snapshot().holders.map((slot) => slot.runId)).toEqual(['other']);

    blocker.release();
    const result = await pending;
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
    expect(result.output).toContain('check-ran');
    expect(heavy.snapshot()).toMatchObject({ holders: [], queue: [] });
  }, 30_000);

  it('holds the slot while the command runs and releases it even when the check fails', async () => {
    const running = runCheckStep(context, runId, state, { id: 'check', command: 'node -e "setTimeout(()=>{}, 250)"' }, () => undefined);
    await until(() => heavy.snapshot().holders.length === 1);
    expect(heavy.snapshot().holders[0]).toMatchObject({ kind: 'engine', runId });
    expect(await running).toMatchObject({ ok: true });
    expect(heavy.snapshot().holders).toEqual([]);

    const failed = await runCheckStep(context, runId, state, { id: 'check', command: 'exit 3' }, () => undefined);
    expect(failed).toMatchObject({ ok: false, exitCode: 3 });
    expect(heavy.snapshot().holders).toEqual([]);
  }, 30_000);

  it('aborts while waiting when the run is cancelled, leaving the queue without spawning', async () => {
    const blocker = (await heavy.acquire({ kind: 'cli', runId: 'other', command: 'npm test' }))!;
    const pending = runCheckStep(context, runId, state, { id: 'check', command: 'echo never-runs' }, (event) => events.push(event));
    await until(() => heavy.snapshot().queue.length === 1);
    state.cancelled = true;
    state.interrupt();
    const result = await pending;
    expect(result).toEqual({ ok: false, output: 'cancelled', exitCode: -1 });
    expect(heavy.snapshot().queue).toEqual([]);
    expect(events.filter((event) => event.type === 'check-output')).toEqual([]);
    expect(heavy.snapshot().holders.map((slot) => slot.runId)).toEqual(['other']);
    blocker.release();
  }, 30_000);
});
