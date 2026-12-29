import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rosterSchema } from '@onni/contract';
import { seedRepo } from '../../git-seed.testkit.ts';
import { autosaveCommit } from '../../git-worktree.ts';
import { RunStore } from '../../runs/store.ts';
import { RunManager } from '../run.ts';
import { WorkspaceSemaphore } from '../../workspace/semaphore.ts';
import { createApp } from '../../server/server.ts';
import { apiRequest } from '../../server/loopback-request.testkit.ts';
import type { DispatchTurnResult, ManagerStateActive, ManagerStateContext, ManagerStateTurnContext } from './internal-types.ts';
import { checkManagerComplexity, checkpointSolo } from './solo.ts';

const roster = rosterSchema.parse({ manager: { runner: 'claude' }, workers: [{ runner: 'codex' }] });
const allow = 'Question from the manager: Allow the manager to do it';

describe('manager solo enforcement', () => {
  let dir: string;
  let cwd: string;
  let store: RunStore;
  let manager: RunManager;
  let semaphore: WorkspaceSemaphore;
  let id: string;
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', ...args],
    { cwd, timeout: 10_000, encoding: 'utf8' }).trim();
  const commit = (name: string, lines: number) => {
    writeFileSync(join(cwd, name), 'x\n'.repeat(lines));
    git('add', name);
    git('commit', '-qm', name);
  };
  const root = () => store.getRun(id)!;
  const engine = () => manager as unknown as {
    active: Map<string, ManagerStateActive>;
    managerStateContext(): ManagerStateContext;
    handleDispatchTurn(id: string, text: string, turn: ManagerStateTurnContext): DispatchTurnResult;
    settleSuccess(id: string, owner?: ManagerStateActive): Promise<boolean>;
  };
  const state = (accept = true) => ({
    cancelled: false, doneGateBlocks: 100, session: { open: true, sendMessage: vi.fn(() => accept) },
  });
  const done = (owner = state()) => engine().handleDispatchTurn(id, 'ONNI:DONE', { state: owner, stepId: 'task', done: true });
  const boot = () => {
    store = RunStore.open(join(dir, 'data'));
    semaphore = new WorkspaceSemaphore({ initial: {} });
    manager = new RunManager(store, cwd, { semaphore });
  };
  const close = () => {
    engine().active.delete(id);
    manager.dispose();
    store.flush();
  };
  beforeEach(() => {
    vi.stubEnv('ONNI_DISPATCH', '1');
    vi.stubEnv('ONNI_DRY_RUN', '1');
    dir = mkdtempSync(join(tmpdir(), 'onni-solo-'));
    cwd = join(dir, 'repo');
    seedRepo(cwd);
    git('checkout', '-qb', 'task');
    boot();
    id = store.createRun({ title: 'manager', workflow: '(planned)', task: 't', steps: [] }).id;
    store.updateRun(id, { status: 'running', roster, branch: 'task', baseBranch: 'main', worktreePath: cwd, managerFullAccess: true });
  });
  afterEach(() => {
    close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('warns during a burst, holds zero-edit research across restart and credits an investigation once', async () => {
    let owner = state();
    engine().active.set(id, owner);
    store.updateRun(id, { baseBranch: undefined });
    const worker = state();
    const lookup = (n: number, target = id) => checkManagerComplexity(engine().managerStateContext(), target,
      { state: target === id ? owner : worker, stepId: 'task', done: false }, { type: 'tool-call', id: `c${n}`, tool: 'webSearch', input: {} });
    await Promise.all([1, 2, 3, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20].map(n => lookup(n)));
    expect(owner.session.sendMessage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(owner.session.sendMessage.mock.calls)).toContain('--kind investigate');
    expect(done().doneBlocked).toBe(true);
    close();
    boot();
    owner = state();
    engine().active.set(id, owner);
    store.updateRun(id, { status: 'running' });
    await lookup(6);
    expect(root().dispatch?.research?.web).toBe(20);
    expect(done().doneBlocked).toBe(true);
    expect(root().dispatch?.softAsk?.solo).toBe(true);
    const child = store.createRun({ title: 'sources', workflow: '(planned)', task: 't', steps: [] });
    store.updateRun(child.id, { status: 'running', dispatch: { rootRunId: id, parentRunId: id, investigate: true } });
    await lookup(21);
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) await lookup(n, child.id);
    store.updateRun(child.id, { status: 'done' });
    expect(done().doneBlocked).toBeFalsy();
    expect(root().dispatch?.research?.web).toBe(0);
    expect(root().dispatch?.softAsk).toBeUndefined();
    store.updateRun(child.id, { createdAt: new Date(0).toISOString() });
    await lookup(1);
    expect(done().doneBlocked).toBeFalsy();
    await Promise.all([11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30].map(n => lookup(n)));
    expect(done().doneBlocked).toBe(true);
  });

  it('protects markerless research and honors user approval and policy off', async () => {
    const research = { local: 80, web: 0, native: 0, warned: false };
    store.updateRun(id, { dispatch: { rootRunId: id, research: { ...research, local: 79 } } });
    expect(await manager.mergeFromAgent(id, { into: 'base' })).toMatchObject({ outcome: 'up-to-date' });
    expect(root().dispatch?.research?.local).toBe(79);
    store.updateRun(id, { dispatch: { rootRunId: id, research } });
    expect(await engine().settleSuccess(id)).toBe(true);
    expect(root().status).toBe('review');
    store.updateRun(id, { status: 'running' });
    engine().active.set(id, state());
    manager.askSolo(id, 'no access');
    expect(manager.sendMessage(id, [{ type: 'text', text: allow }], root().dispatch!.softAsk!.requestId)).toBe(true);
    expect(done().doneBlocked).toBeFalsy();
    store.updateRun(id, { dispatch: { rootRunId: id, research } });
    vi.spyOn(semaphore, 'safety').mockReturnValue({ ...semaphore.safety(), managerComplexityPolicy: false });
    expect(done().doneBlocked).toBeFalsy();
  });

  it('holds a root with no dispatch, survives restart and never forces DONE through', () => {
    commit('manager', 400);
    expect(root().dispatch).toBeUndefined();
    expect(done(state(false))).toMatchObject({ doneBlocked: true, rePrompted: false });
    close();
    boot();
    expect(root().dispatch?.solo?.holds).toBe(1);
    // A restarted running record is interrupted until the next continuation.
    store.updateRun(id, { status: 'running' });
    expect(done()).toMatchObject({ doneBlocked: true, rePrompted: false });
    const ask = root().dispatch?.softAsk;
    expect(ask?.solo).toBe(true);
    expect(done().doneBlocked).toBe(true);
    expect(root().dispatch?.softAsk?.requestId).toBe(ask?.requestId);
    expect(root().dispatch?.solo?.holds).toBe(3);
  }, 30_000);

  it('drops an in-flight probe after ownership changes and throttles tool checks', async () => {
    commit('manager', 400);
    const first = state();
    const second = state();
    const probe = (owner: ManagerStateActive) =>
      checkManagerComplexity(engine().managerStateContext(), id, { state: owner, stepId: 'task', done: false },
        { type: 'tool-call', id: 'probe', tool: 'Edit', input: {} });
    engine().active.set(id, first);
    const stale = probe(first);
    engine().active.set(id, second);
    expect(await stale).toBe(false);
    expect(root().dispatch?.solo?.warnedLines).toBeUndefined();
    const fresh = probe(second);
    expect(await probe(second)).toBe(false);
    expect(await fresh).toBe(true);
    commit('more', 400);
    expect(await probe(second)).toBe(false);
    expect(second.session.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('does not blame the manager for worker files a merge is still writing', async () => {
    const owner = state();
    engine().active.set(id, owner);
    writeFileSync(join(cwd, 'incoming'), 'x\n'.repeat(400));
    const probe = checkManagerComplexity(engine().managerStateContext(), id, { state: owner, stepId: 'task', done: false });
    setTimeout(() => { git('add', 'incoming'); git('commit', '-qm', 'merge lands'); }, 700);
    expect(await probe).toBe(false);
    expect(owner.session.sendMessage).not.toHaveBeenCalled();
  });

  it('keeps pending merges out of solo holds and checkpoints, even for committed work', async () => {
    git('checkout', '-qb', 'side');
    commit('side', 1);
    git('checkout', '-q', 'task');
    commit('manager', 400);
    git('merge', '--no-commit', '--no-ff', 'side');
    const owner = state();
    engine().active.set(id, owner);
    const since = git('rev-parse', 'main');
    store.updateRun(id, { dispatch: { rootRunId: id, solo: { since, holds: 1 } } });
    expect(await checkManagerComplexity(engine().managerStateContext(), id, { state: owner, stepId: 'task', done: false })).toBe(false);
    expect(owner.session.sendMessage).not.toHaveBeenCalled();
    expect(done(owner)).toMatchObject({ doneBlocked: true, rePrompted: true });
    expect(JSON.stringify(owner.session.sendMessage.mock.calls)).toContain('Finish or abort');
    expect(await manager.mergeFromAgent(id, { into: 'base' })).toMatchObject({ denied: expect.stringContaining('Finish or abort') });
    expect(root().dispatch?.softAsk).toBeUndefined();
    expect(root().dispatch?.solo).toEqual({ since, holds: 1 });
    // Even an exception that normally clears the solo gate cannot finish a pending merge.
    const holds = vi.spyOn(semaphore, 'accountHolds').mockReturnValue({ deadline: new Set(['codex:default']), inFlight: new Set() });
    expect(done(owner).doneBlocked).toBe(true);
    expect(await engine().settleSuccess(id, owner)).toBe(true);
    expect(root().status).toBe('review');
    expect(root().dispatch?.solo?.since).toBe(since);
    holds.mockRestore();
    expect(await manager.mergeFromAgent(id, { into: 'base', abort: true })).toMatchObject({ outcome: 'aborted' });
    store.updateRun(id, { status: 'running' });
    expect(done(owner).doneBlocked).toBe(true);
    expect(root().dispatch?.solo?.holds).toBe(2);
  });

  it('accepts an answer on continuation and spends it on clean DONE', () => {
    commit('manager', 400);
    manager.askSolo(id, 'access');
    const replyTo = root().dispatch!.softAsk!.requestId;
    store.addStep(id, { id: 'task', kind: 'agent', name: 'Task' });
    store.updateStep(id, 'task', { status: 'done', sessionId: 'prior' });
    store.updateRun(id, { status: 'review' });
    expect(manager.continueRun(id, { text: allow, replyTo }, true)).toEqual({ ok: true });
    expect(root().dispatch?.solo?.approvedAt).toBeTruthy();
    store.updateRun(id, { status: 'running' });
    expect(done().doneBlocked).toBeFalsy();
    expect(root().dispatch?.solo).toEqual({ since: git('rev-parse', 'HEAD') });
  });

  it.each(['before', 'after'])('checkpoints approved dirty work autosaved %s settlement, then allows a tiny continuation', async when => {
    const owner = state();
    engine().active.set(id, owner);
    writeFileSync(join(cwd, '.git', 'info', 'exclude'), '.ai/onni/\n');
    writeFileSync(join(cwd, 'approved'), 'x\n'.repeat(410));
    manager.askSolo(id, 'access');
    expect(manager.sendMessage(id, [{ type: 'text', text: allow }], root().dispatch!.softAsk!.requestId)).toBe(true);
    expect(done(owner).doneBlocked).toBeFalsy();
    const original = git('rev-parse', 'HEAD');
    expect(root().dispatch?.solo).toEqual({ since: original });
    if (when === 'after') expect(await engine().settleSuccess(id, owner)).toBe(true);
    expect(await autosaveCommit(cwd, 'turn end')).toBe('committed');
    if (when === 'before') expect(await engine().settleSuccess(id, owner)).toBe(true);
    else {
      // A Continue queued while the old turn unwinds has not started: its HEAD still belongs to this delivery.
      Object.assign(owner, { continueOnDrop: { opts: {}, deferForCapacity: false } });
      checkpointSolo(engine().managerStateContext(), id, owner);
    }
    const final = git('rev-parse', 'HEAD');
    expect(final).not.toBe(original);
    expect(root().dispatch?.solo).toEqual({ since: final });

    const next = state();
    engine().active.set(id, next);
    store.updateRun(id, { status: 'running' });
    commit('tiny', 1);
    checkpointSolo(engine().managerStateContext(), id, owner);
    expect(root().dispatch?.solo?.since).toBe(final);
    expect(done(next).doneBlocked).toBeFalsy();
  });

  it('a merged token worker is insufficient; equal implementation passes; review gives no credit', () => {
    commit('manager', 400);
    const forkCommit = git('rev-parse', 'HEAD');
    git('checkout', '-qb', 'worker');
    commit('token', 1);
    git('checkout', '-q', 'task');
    git('merge', '--ff-only', 'worker');
    const child = store.createRun({ title: 'worker', workflow: '(planned)', task: 't', steps: [] });
    const dispatch = { parentRunId: id, rootRunId: id, forkCommit };
    store.updateRun(child.id, { status: 'done', dispatch, branch: 'worker' });
    expect(done().doneBlocked).toBe(true);
    git('checkout', '-q', 'worker');
    commit('real', 399);
    git('checkout', '-q', 'task');
    git('merge', '--ff-only', 'worker');
    store.updateRun(child.id, { dispatch: { ...dispatch, kind: 'review' } });
    expect(done().doneBlocked).toBe(true);
    store.updateRun(child.id, { dispatch });
    expect(done().doneBlocked).toBeFalsy();
    expect(root().dispatch?.solo).toEqual({ since: git('rev-parse', 'HEAD') });
    expect(root().dispatch?.softAsk).toBeUndefined();
    commit('later', 400);
    expect(done().doneBlocked).toBe(true);
  }, 30_000);

  it('blocks base merge and markerless settlement, including recovery without an owner', async () => {
    const base = git('rev-parse', 'main');
    commit('manager', 401);
    expect(await manager.mergeFromAgent(id, { into: 'base' })).toMatchObject({ denied: expect.stringContaining('401 lines') });
    expect(git('rev-parse', 'main')).toBe(base);
    expect(await manager.mergeFromAgent(id, { into: 'base', abort: true })).toMatchObject({ denied: expect.stringContaining('no merge') });
    expect(await engine().settleSuccess(id)).toBe(true);
    expect(root().status).toBe('review');
    expect(store.readEvents(id)).toContainEqual(expect.objectContaining({ type: 'note', tone: 'danger', message: expect.stringContaining('Review required') }));
  }, 30_000);

  it('only a browser answer to the current request grants a single delivery', async () => {
    commit('manager', 400);
    engine().active.set(id, state());
    const app = createApp({ repoRoot: cwd, store, manager, version: 'test' });
    const post = (route: string, body: object, browser = false) => apiRequest(app, `/api/v1/runs/${id}/${route}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(browser ? { origin: 'http://127.0.0.1:4321' } : {}) },
      body: JSON.stringify(body),
    });
    expect((await post('solo', { reason: 'access', approvedAt: 'now' })).status).toBe(400);
    expect(await (await post('solo', { reason: 'access' })).json()).toEqual({ asked: true });
    const replyTo = root().dispatch!.softAsk!.requestId;
    for (const route of ['messages', 'continue']) expect((await post(route, { text: allow, replyTo })).status).toBe(403);
    expect((await post('messages', { text: allow, replyTo: 'wrong' }, true)).status).toBe(200);
    expect(root().dispatch?.solo?.approvedAt).toBeUndefined();
    expect((await post('messages', { text: `Question from the manager: Hand it to workers, ${allow}`, replyTo }, true)).status).toBe(200);
    expect(root().dispatch?.solo?.approvedAt).toBeUndefined();
    expect(done().doneBlocked).toBe(true);
    await post('solo', { reason: 'access' });
    expect((await post('messages', { text: `${allow}, only for this delivery`, replyTo: root().dispatch!.softAsk!.requestId }, true)).status).toBe(200);
    expect(root().dispatch?.solo?.approvedAt).toBeTruthy();
    expect(await manager.mergeFromAgent(id, { into: 'base' })).toMatchObject({ outcome: 'merged' });
    expect(root().dispatch?.solo).toEqual({ since: git('rev-parse', 'HEAD') });
    commit('later', 401);
    expect(done().doneBlocked).toBe(true);
  }, 30_000);

  it('expiry denies approval and all workers held allows completion', () => {
    commit('manager', 400);
    engine().active.set(id, state());
    manager.askSolo(id, 'access');
    const d = root().dispatch!;
    store.updateRun(id, { dispatch: { ...d, softAsk: { ...d.softAsk!, expiresAt: new Date(0).toISOString() } } });
    expect(manager.sendMessage(id, [{ type: 'text', text: allow }], d.softAsk!.requestId)).toBe(true);
    expect(done().doneBlocked).toBe(true);
    vi.spyOn(semaphore, 'accountHolds').mockReturnValue({ deadline: new Set(['codex:default']), inFlight: new Set() });
    expect(done().doneBlocked).toBeFalsy();
    expect(store.readEvents(id)).toContainEqual(expect.objectContaining({ message: expect.stringContaining('all worker accounts') }));
  }, 20_000);
});
