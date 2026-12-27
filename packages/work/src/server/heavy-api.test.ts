import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { heavyStatusSchema, rosterSchema } from '@onni/contract';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { WorkspaceSemaphore } from '../workspace/semaphore.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { connectedProviderAuth } from './provider-auth.testkit.ts';
import { createApp } from './server.ts';

/**
 * `onni task heavy …` routes: the engine-owned heavy-slot queue shared by every project.
 * `GET /runs/:id/heavy/status`, `POST /runs/:id/heavy/{acquire,heartbeat,release,first}`.
 */
describe('the heavy-slot routes', () => {
  const savedEnv = new Map<string, string | undefined>();
  let home: string;
  let repoRoot: string;
  let store: RunStore;
  let semaphore: WorkspaceSemaphore;
  let app: Hono;

  const saveEnv = (name: string) => {
    if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  };
  beforeEach(() => {
    saveEnv('ONNI_HOME');
    saveEnv('ONNI_DISPATCH');
    saveEnv('ONNI_ANTIGRAVITY_UNATTENDED_BYPASS');
    home = mkdtempSync(join(tmpdir(), 'onni-heavy-api-home-'));
    repoRoot = mkdtempSync(join(tmpdir(), 'onni-heavy-api-repo-'));
    mkdirSync(join(repoRoot, '.ai/onni'), { recursive: true });
    process.env.ONNI_HOME = home;
    process.env.ONNI_DISPATCH = '1';
    delete process.env.ONNI_ANTIGRAVITY_UNATTENDED_BYPASS;
    store = RunStore.open(join(repoRoot, '.ai/onni'));
    semaphore = new WorkspaceSemaphore({ initial: { heavyParallel: 1 } });
    app = createApp({
      repoRoot,
      store,
      manager: { semaphore } as unknown as RunManager,
      version: '0.0.0-test',
      env: { ONNI_DISPATCH: '1' },
      providerAuth: connectedProviderAuth(),
    });
  });

  afterEach(() => {
    for (const holder of semaphore.heavy.snapshot().holders) semaphore.heavy.release(holder.id);
    semaphore.heavy.dispose();
    store.flush();
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    savedEnv.clear();
    rmSync(home, { recursive: true, force: true });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  const json = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const mkRun = (title: string, patch: Record<string, unknown> = {}) => {
    const created = store.createRun({ title, workflow: 'quick-task', task: title, steps: [] });
    store.updateRun(created.id, { status: 'running', runner: 'codex', ...patch });
    return store.getRun(created.id)!;
  };
  const acquire = (runId: string, command: string, init: RequestInit = {}) =>
    apiRequest(app, `/api/v1/runs/${runId}/heavy/acquire`, { ...json({ command }), ...init });
  const heartbeat = (runId: string, leaseId: string, command = 'npm test') =>
    apiRequest(app, `/api/v1/runs/${runId}/heavy/heartbeat`, json({ leaseId, command }));
  const release = (runId: string, leaseId: string) =>
    apiRequest(app, `/api/v1/runs/${runId}/heavy/release`, json({ leaseId }));
  const status = (runId: string) => apiRequest(app, `/api/v1/runs/${runId}/heavy/status`);
  const first = (callerId: string, target: string) =>
    apiRequest(app, `/api/v1/runs/${callerId}/heavy/first`, json({ target }));
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (condition: () => Promise<boolean>, timeoutMs = 2_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!(await condition())) {
      if (Date.now() > deadline) throw new Error('condition not met');
      await wait(5);
    }
  };

  it('grants a slot, lists holders with worker titles, heartbeat/release, and queues the next caller', async () => {
    const worker = mkRun('Fix the bug');
    const other = mkRun('Write docs');
    const granted = await acquire(worker.id, 'npm test');
    expect(granted.status).toBe(200);
    const lease = (await granted.json()) as { granted: boolean; leaseId: string; limit: number };
    expect(lease).toMatchObject({ granted: true, limit: 1 });

    const listed = await status(worker.id);
    expect(listed.status).toBe(200);
    const snapshot = heavyStatusSchema.parse(await listed.json());
    expect(snapshot.limit).toBe(1);
    expect(snapshot.holders).toEqual([
      expect.objectContaining({ id: lease.leaseId, runId: worker.id, title: 'Fix the bug', command: 'npm test', kind: 'cli' }),
    ]);
    expect(snapshot.queue).toEqual([]);

    // A second caller waits in FIFO (the long-poll stays open until a slot frees).
    const pending = acquire(other.id, 'npm run build');
    await until(async () => {
      const body = heavyStatusSchema.parse(await (await status(worker.id)).json());
      return body.queue.length === 1;
    });
    const queued = heavyStatusSchema.parse(await (await status(worker.id)).json());
    expect(queued.queue).toEqual([
      expect.objectContaining({ runId: other.id, title: 'Write docs', command: 'npm run build', kind: 'cli', retained: false }),
    ]);

    expect(await (await heartbeat(other.id, queued.queue[0]!.id, 'npm run build')).json()).toEqual({ ok: false });
    expect((await (await heartbeat(worker.id, lease.leaseId)).json())).toEqual({ ok: true });
    expect((await (await heartbeat(other.id, lease.leaseId)).json())).toEqual({ ok: false });
    expect((await (await release(worker.id, lease.leaseId)).json())).toEqual({ ok: true });

    const second = await pending;
    expect(second.status).toBe(200);
    const secondLease = (await second.json()) as { granted: boolean; leaseId: string };
    expect(secondLease.granted).toBe(true);
    const after = heavyStatusSchema.parse(await (await status(worker.id)).json());
    expect(after.holders.map((slot) => slot.runId)).toEqual([other.id]);
    expect(after.queue).toEqual([]);
    expect((await (await release(other.id, secondLease.leaseId)).json())).toEqual({ ok: true });
    expect(heavyStatusSchema.parse(await (await status(worker.id)).json())).toMatchObject({ holders: [], queue: [] });
  });

  it('refuses read-only seats, terminal runs, and commands outside a restricted seat’s allowlist', async () => {
    const readOnly = mkRun('Answer from files', { readOnly: true });
    const readOnlyRes = await acquire(readOnly.id, 'npm test');
    expect(readOnlyRes.status).toBe(403);
    expect(((await readOnlyRes.json()) as { error: string }).error).toContain('read-only');

    const ended = mkRun('Done', { status: 'done' });
    const endedRes = await acquire(ended.id, 'npm test');
    expect(endedRes.status).toBe(409);
    expect(((await endedRes.json()) as { error: string }).error).toContain('ended');

    const restricted = mkRun('Restricted claude', {
      runner: 'claude',
      workflowDef: { name: 'w', source: 'built-in', steps: [{ id: 'task', prompt: '{{task}}', bashAllowlist: ['npm test'] }] },
    });
    const denied = await acquire(restricted.id, 'rm -rf /');
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: string }).error).toContain('heavy refused');
    expect(heavyStatusSchema.parse(await (await status(restricted.id)).json())).toMatchObject({ holders: [], queue: [] });

    const allowed = await acquire(restricted.id, 'npm test -- packages/work/x.test.ts');
    expect(allowed.status).toBe(200);
    const lease = (await allowed.json()) as { leaseId: string };
    expect((await (await release(restricted.id, lease.leaseId)).json())).toEqual({ ok: true });

    const noBash = mkRun('No bash', {
      runner: 'claude',
      workflowDef: { name: 'w', source: 'built-in', steps: [{ id: 'task', prompt: '{{task}}', allowedTools: ['Read'] }] },
    });
    expect((await acquire(noBash.id, 'npm test')).status).toBe(403);

    const agy = mkRun('Agy worker', {
      runner: 'antigravity',
      autonomous: true,
      dispatch: { rootRunId: 'root', parentRunId: 'root' },
    });
    expect((await acquire(agy.id, 'npm run dev')).status).toBe(403);
    const agyAllowed = await acquire(agy.id, 'git status');
    expect(agyAllowed.status).toBe(200);
    const agyLease = (await agyAllowed.json()) as { leaseId: string };
    await release(agy.id, agyLease.leaseId);
  });

  it('rejects invented, unauthorized, mismatched and released heartbeats even during restart grace', async () => {
    const worker = mkRun('Worker');
    const readOnly = mkRun('Read only', { readOnly: true });
    const beat = async (id: string, leaseId: string, command = 'npm test') =>
      (await apiRequest(app, `/api/v1/runs/${id}/heavy/heartbeat`, json({ leaseId, command }))).json();
    expect(await beat(readOnly.id, crypto.randomUUID())).toEqual({ ok: false });
    expect(await beat(worker.id, 'never-issued')).toEqual({ ok: false });
    const { leaseId } = await (await acquire(worker.id, 'npm test')).json() as { leaseId: string };
    expect(await beat(worker.id, leaseId, 'npm run build')).toEqual({ ok: false });
    await release(worker.id, leaseId);
    expect(await beat(worker.id, leaseId)).toEqual({ ok: false });
    expect(semaphore.heavy.snapshot().holders).toHaveLength(0);
    for (let i = 0; i < 2; i++) {
      const id = crypto.randomUUID();
      expect(await beat(worker.id, id)).toEqual({ ok: true, reattached: true });
      await release(worker.id, id);
      expect(await beat(worker.id, id)).toEqual({ ok: false });
    }
    expect(await beat(worker.id, crypto.randomUUID())).toEqual({ ok: false });
  });

  it('heartbeat re-registers a lost lease for a live run (counted) and answers ended for a terminal run, freeing it', async () => {
    const worker = mkRun('Worker');
    const granted = { leaseId: crypto.randomUUID() }; // Granted before restart.
    expect(heavyStatusSchema.parse(await (await status(worker.id)).json()).holders).toEqual([]);
    const reattached = await apiRequest(app, `/api/v1/runs/${worker.id}/heavy/heartbeat`, json({ leaseId: granted.leaseId, command: 'npm test' }));
    expect(reattached.status).toBe(200);
    expect(await reattached.json()).toEqual({ ok: true, reattached: true });
    expect(heavyStatusSchema.parse(await (await status(worker.id)).json()).holders).toEqual([
      expect.objectContaining({ id: granted.leaseId, runId: worker.id, command: 'npm test', kind: 'cli' }),
    ]);
    // The re-registered holder counts: no new grant until it drains.
    const other = mkRun('Other');
    const pending = acquire(other.id, 'npm run build');
    await until(async () => heavyStatusSchema.parse(await (await status(worker.id)).json()).queue.length === 1);
    expect(heavyStatusSchema.parse(await (await status(worker.id)).json()).queue.map((slot) => slot.runId)).toEqual([other.id]);

    // The run ended: the heartbeat says so and frees the CLI lease.
    store.updateRun(worker.id, { status: 'cancelled' });
    const ended = await apiRequest(app, `/api/v1/runs/${worker.id}/heavy/heartbeat`, json({ leaseId: granted.leaseId, command: 'npm test' }));
    expect(ended.status).toBe(200);
    expect(await ended.json()).toEqual({ ok: false, ended: true });
    const next = (await (await pending).json()) as { granted: boolean; leaseId: string };
    expect(next.granted).toBe(true);
    await release(other.id, next.leaseId);
  });

  it('never renews or releases an engine lease over HTTP', async () => {
    const worker = mkRun('Worker');
    const engineLease = (await semaphore.heavy.acquire({ kind: 'engine', runId: worker.id, command: 'verify w' }))!;
    const beat = await apiRequest(app, `/api/v1/runs/${worker.id}/heavy/heartbeat`, json({ leaseId: engineLease.id, command: 'verify w' }));
    expect(beat.status).toBe(403);
    const rel = await release(worker.id, engineLease.id);
    expect(rel.status).toBe(403);
    expect(heavyStatusSchema.parse(await (await status(worker.id)).json()).holders).toEqual([
      expect.objectContaining({ id: engineLease.id, kind: 'engine', runId: worker.id }),
    ]);
    const waiting = acquire(worker.id, 'npm test');
    await until(async () => heavyStatusSchema.parse(await (await status(worker.id)).json()).queue.length === 1);
    // The genuine engine release is what frees the slot for the waiter.
    expect(engineLease.release()).toBe(true);
    const got = (await (await waiting).json()) as { granted: boolean; leaseId: string };
    expect(got.granted).toBe(true);
    await release(worker.id, got.leaseId);
  });

  it('keeps two identical live commands of one run apart by their waiter ids', async () => {
    const holder = mkRun('Holder');
    const worker = mkRun('Worker');
    const held = (await (await acquire(holder.id, 'npm test')).json()) as { leaseId: string };
    const waitA = apiRequest(app, `/api/v1/runs/${worker.id}/heavy/acquire`, json({ command: 'npm test', waiterId: 'inv-a' }));
    const waitB = apiRequest(app, `/api/v1/runs/${worker.id}/heavy/acquire`, json({ command: 'npm test', waiterId: 'inv-b' }));
    await until(async () => heavyStatusSchema.parse(await (await status(holder.id)).json()).queue.length === 2);
    const queued = heavyStatusSchema.parse(await (await status(holder.id)).json()).queue;
    expect(new Set(queued.map((slot) => slot.id)).size).toBe(2);
    expect(queued.map((slot) => [slot.runId, slot.retained])).toEqual([[worker.id, false], [worker.id, false]]);
    await release(holder.id, held.leaseId);
    const leaseA = (await (await waitA).json()) as { granted: boolean; leaseId: string };
    expect(leaseA.granted).toBe(true);
    await release(worker.id, leaseA.leaseId);
    const leaseB = (await (await waitB).json()) as { granted: boolean; leaseId: string };
    expect(leaseB.granted).toBe(true);
    await release(worker.id, leaseB.leaseId);
    expect(heavyStatusSchema.parse(await (await status(holder.id)).json())).toMatchObject({ holders: [], queue: [] });
  });

  it('keeps a CLI waiter’s queue place for ~3 min after it leaves, and a retry adopts that place', async () => {
    const holder = mkRun('Holder');
    const waiter = mkRun('Waiter');
    const other = mkRun('Other');
    const held = (await (await acquire(holder.id, 'npm test')).json()) as { leaseId: string };

    const abort = new AbortController();
    const firstWait = acquire(waiter.id, 'npm run build', { signal: abort.signal });
    await until(async () => heavyStatusSchema.parse(await (await status(holder.id)).json()).queue.length === 1);
    abort.abort();
    const aborted = await firstWait;
    expect(aborted.status).toBe(202);
    expect(await aborted.json()).toMatchObject({ granted: false });

    const retained = heavyStatusSchema.parse(await (await status(holder.id)).json());
    expect(retained.queue).toEqual([
      expect.objectContaining({ runId: waiter.id, command: 'npm run build', retained: true }),
    ]);
    const retainedId = retained.queue[0]!.id;

    const otherWait = acquire(other.id, 'npm test');
    await until(async () => heavyStatusSchema.parse(await (await status(holder.id)).json()).queue.length === 2);
    const retryWait = acquire(waiter.id, 'npm run build');
    await until(async () => {
      const body = heavyStatusSchema.parse(await (await status(holder.id)).json());
      return body.queue.filter((slot) => slot.runId === waiter.id).every((slot) => !slot.retained);
    });
    const withRetry = heavyStatusSchema.parse(await (await status(holder.id)).json());
    expect(withRetry.queue.map((slot) => slot.runId)).toEqual([waiter.id, other.id]);
    expect(withRetry.queue[0]!.id).toBe(retainedId);

    await release(holder.id, held.leaseId);
    const retried = (await (await retryWait).json()) as { granted: boolean; leaseId: string };
    expect(retried.granted).toBe(true);
    await release(waiter.id, retried.leaseId);
    const otherLease = (await (await otherWait).json()) as { granted: boolean; leaseId: string };
    expect(otherLease.granted).toBe(true);
    await release(other.id, otherLease.leaseId);
    expect(heavyStatusSchema.parse(await (await status(holder.id)).json())).toMatchObject({ holders: [], queue: [] });
  });

  it('--first moves a waiting worker to the front, for the tree’s root manager only', async () => {
    const roster = rosterSchema.parse({ manager: { runner: 'claude' }, workers: [{ runner: 'codex' }] });
    const manager = mkRun('Manager', { roster });
    const workerA = mkRun('Worker A', { dispatch: { rootRunId: manager.id, parentRunId: manager.id } });
    const workerB = mkRun('Worker B', { dispatch: { rootRunId: manager.id, parentRunId: manager.id } });
    const otherRoot = mkRun('Other manager', { roster });
    const foreign = mkRun('Foreign worker', { dispatch: { rootRunId: otherRoot.id, parentRunId: otherRoot.id } });
    const holder = mkRun('Holder');
    const plain = mkRun('Plain task');
    const held = (await (await acquire(holder.id, 'npm test')).json()) as { leaseId: string };

    const waitA = acquire(workerA.id, 'npm test');
    const waitB = acquire(workerB.id, 'npm test');
    await until(async () => heavyStatusSchema.parse(await (await status(holder.id)).json()).queue.length === 2);
    expect(heavyStatusSchema.parse(await (await status(holder.id)).json()).queue.map((slot) => slot.runId)).toEqual([workerA.id, workerB.id]);

    // A worker, a plain task, another tree's worker and the manager itself are all refused.
    expect((await first(workerA.id, workerB.id)).status).toBe(403);
    expect((await first(plain.id, workerA.id)).status).toBe(403);
    expect((await first(manager.id, foreign.id)).status).toBe(409);
    expect((await first(manager.id, manager.id)).status).toBe(409);
    expect((await first(manager.id, 'no-such-run')).status).toBe(404);

    const moved = await first(manager.id, workerB.id);
    expect(moved.status).toBe(200);
    expect(await moved.json()).toEqual({ targetId: workerB.id, moved: 1 });
    expect(heavyStatusSchema.parse(await (await status(holder.id)).json()).queue.map((slot) => slot.runId)).toEqual([workerB.id, workerA.id]);

    await release(holder.id, held.leaseId);
    const leaseB = (await (await waitB).json()) as { granted: boolean; leaseId: string };
    expect(leaseB.granted).toBe(true);
    await release(workerB.id, leaseB.leaseId);
    const leaseA = (await (await waitA).json()) as { granted: boolean; leaseId: string };
    expect(leaseA.granted).toBe(true);
    await release(workerA.id, leaseA.leaseId);
  });

  it('serves status with the boot project’s runs even for a project-scoped spelling', async () => {
    const worker = mkRun('Scoped title');
    const held = (await (await acquire(worker.id, 'npm test')).json()) as { leaseId: string };
    const scoped = await apiRequest(app, `/api/v1/p/default/runs/${worker.id}/heavy/status`);
    expect(scoped.status).toBe(200);
    expect(heavyStatusSchema.parse(await scoped.json()).holders).toEqual([
      expect.objectContaining({ runId: worker.id, title: 'Scoped title' }),
    ]);
    await release(worker.id, held.leaseId);
  });

  it('rejects an unknown run with 404 and an empty command with 400', async () => {
    expect((await acquire('no-such-run', 'npm test')).status).toBe(404);
    const worker = mkRun('Worker');
    expect((await apiRequest(app, `/api/v1/runs/${worker.id}/heavy/acquire`, json({ command: '   ' }))).status).toBe(400);
    expect((await status('no-such-run')).status).toBe(404);
  });
});
