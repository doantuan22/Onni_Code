import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  answerAssistFor,
  extendAssistFor,
  approveAssistFor,
  createAssistFor,
  listAssistFor,
  noteDeniedFor,
  waitAssistFor,
  settleAssist,
  sweepAssist,
  type AssistContext,
} from './assist.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const ON = { ONNI_MANAGER_ASSIST: '1' } as NodeJS.ProcessEnv;
const OFF = { ONNI_EXCHANGE: '0' } as NodeJS.ProcessEnv;
const ROOT = 'a1b2c3d4-root';
const WORKER = 'w1w2w3w4-worker';

function setup(overrides: { runCommand?: AssistContext['verifyDeps']['runCommand'] } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'assist-'));
  dirs.push(dataDir);
  const runs: Record<string, Record<string, unknown>> = {
    [ROOT]: { id: ROOT, title: 'manager', status: 'running', roster: { manager: {}, workers: [] }, dispatch: { rootRunId: ROOT } },
    [WORKER]: { id: WORKER, title: 'worker', status: 'running', worktreePath: dataDir, dispatch: { rootRunId: ROOT, parentRunId: ROOT } },
  };
  const events: string[] = [];
  const delivered: string[] = [];
  const live = new Set<string>();
  const ctx = {
    dataDir,
    store: {
      getRun: (id: string) => runs[id],
      listRuns: () => Object.values(runs),
      appendEvent: (_id: string, event: { message?: string }) => { events.push(event.message ?? ''); },
      redactRunText: (_id: string, text: string) => text,
    },
    verifyDeps: {
      runCommand: overrides.runCommand ?? vi.fn(async () => ({ exitCode: 0, timedOut: false, aborted: false, output: 'ok', durationMs: 5 })),
      resolveBash: () => ({ path: 'bash', pathDirs: [] }),
      now: Date.now,
      env: () => ({}),
      baselineTimeoutMs: 1,
    },
    managerState: { dispatchEnabled: () => false },
    deliverToWorker: (_id: string, text: string) => { delivered.push(text); return true; },
    isLive: (id: string) => live.has(id),
    waiting: new Map<string, number>(),
    executing: new Set<string>(),
  } as unknown as AssistContext;
  return { ctx, events, delivered, runs, live };
}

describe('manager assist', () => {
  it('is refused with ONNI_EXCHANGE=0 and no assist, and runs no command without ONNI_MANAGER_ASSIST=1', async () => {
    const { ctx } = setup();
    expect(createAssistFor(ctx, WORKER, { text: 'which db?' }, OFF)).toMatchObject({ status: 409 });
    expect(listAssistFor(ctx, ROOT, OFF)).toMatchObject({ status: 409 });
    expect(createAssistFor(ctx, WORKER, { text: 'x', command: 'git status' }, {})).toMatchObject({ status: 409 });
    expect(await approveAssistFor(ctx, ROOT, 'abcdef12', {})).toMatchObject({ status: 409 });
  });

  it('only a worker of a manager tree can ask, and only the root manager can answer', () => {
    const { ctx } = setup();
    expect(createAssistFor(ctx, ROOT, { text: 'hi' }, ON)).toMatchObject({ status: 403 });
    const made = createAssistFor(ctx, WORKER, { text: 'which db?' }, ON);
    expect('request' in made && made.request.state).toBe('open');
    if (!('request' in made)) return;
    expect(answerAssistFor(ctx, WORKER, made.request.id, { text: 'sqlite' }, ON)).toMatchObject({ status: 403 });
  });

  it('answers a question, hands it back when nothing is waiting, and refuses a second answer', async () => {
    const { ctx, delivered, events } = setup();
    const made = createAssistFor(ctx, WORKER, { text: 'which db?' }, ON);
    if (!('request' in made)) throw new Error('create failed');
    expect(events.some((line) => line.includes('raised a question'))).toBe(true);
    expect((listAssistFor(ctx, ROOT, ON) as { requests: unknown[] }).requests).toHaveLength(1);
    const open = await waitAssistFor(ctx, WORKER, made.request.id, 0, ON);
    expect('request' in open && open.request.state).toBe('open');

    const done = answerAssistFor(ctx, ROOT, made.request.id, { text: 'use sqlite' }, ON);
    expect('request' in done && done.request).toMatchObject({ state: 'answered', answer: 'use sqlite' });
    expect(delivered).toHaveLength(1);
    expect(answerAssistFor(ctx, ROOT, made.request.id, { text: 'again' }, ON)).toMatchObject({ status: 409 });
    expect((listAssistFor(ctx, ROOT, ON) as { requests: unknown[] }).requests).toHaveLength(0);
  });

  it('a waiting CLI gets the answer itself and is not also messaged', async () => {
    const { ctx, delivered } = setup();
    const made = createAssistFor(ctx, WORKER, { text: 'which db?' }, ON);
    if (!('request' in made)) throw new Error('create failed');
    const waiting = waitAssistFor(ctx, WORKER, made.request.id, 5, ON);
    await new Promise((resolve) => setTimeout(resolve, 60));
    answerAssistFor(ctx, ROOT, made.request.id, { decline: true }, ON);
    const result = await waiting;
    expect('request' in result && result.request.state).toBe('declined');
    expect(delivered).toHaveLength(0);
  });

  it('wakes on the answer rather than on a poll, and wakes on abort and on expiry', async () => {
    const { ctx, runs } = setup();
    const made = createAssistFor(ctx, WORKER, { text: 'which db?' }, ON);
    if (!('request' in made)) throw new Error('create failed');
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const started = Date.now();
    const waiting = waitAssistFor(ctx, WORKER, made.request.id, 30, ON);
    await new Promise((resolve) => setImmediate(resolve));
    answerAssistFor(ctx, ROOT, made.request.id, { text: 'sqlite' }, ON);
    const result = await waiting;
    expect('request' in result && result.request.state).toBe('answered');
    expect(Date.now() - started).toBeLessThan(1_000);
    // One safety-net timer for the wait, never a loop of short ones.
    expect(timers.mock.calls.filter(([, ms]) => typeof ms === 'number' && ms === 400)).toHaveLength(0);
    timers.mockRestore();

    const second = createAssistFor(ctx, WORKER, { text: 'and the cache?' }, ON);
    if (!('request' in second)) throw new Error('create failed');
    const controller = new AbortController();
    const aborted = waitAssistFor(ctx, WORKER, second.request.id, 30, ON, controller.signal);
    controller.abort();
    expect('request' in (await aborted) && (await aborted)).toMatchObject({ request: { state: 'open' } });
    expect(runs[WORKER]).toBeDefined();
  });

  it('applies the root intensity: fast never blocks, deep allows eight exchanges per order', () => {
    const fast = setup();
    fast.runs[ROOT]!.intensity = 'fast';
    const asked = createAssistFor(fast.ctx, WORKER, { text: 'blocked?', blocking: true }, ON);
    if (!('request' in asked)) throw new Error('create failed');
    expect(asked.request.blocking).toBe(false);
    expect(Date.parse(asked.request.expiresAt!) - Date.parse(asked.request.askedAt)).toBeLessThanOrEqual(5 * 60_000 + 50);

    const deep = setup();
    deep.runs[ROOT]!.intensity = 'deep';
    for (let i = 0; i < 8; i += 1) {
      const made = createAssistFor(deep.ctx, WORKER, { text: `q${i}` }, ON);
      if (!('request' in made)) throw new Error(`create ${i} failed: ${JSON.stringify(made)}`);
      answerAssistFor(deep.ctx, ROOT, made.request.id, { text: 'ok' }, ON);
    }
    expect(createAssistFor(deep.ctx, WORKER, { text: 'q9' }, ON)).toMatchObject({ status: 409, denied: expect.stringContaining('8 questions') });
  });

  it('@chuyensau: the manager can push a deadline back twice without answering, and a waiting worker re-reads it', async () => {
    const { ctx, runs } = setup();
    expect(extendAssistFor(ctx, ROOT, 'abcdef12', { minutes: 5 }, ON)).toMatchObject({ status: 404 });
    runs[ROOT]!.intensity = 'deep';
    const made = createAssistFor(ctx, WORKER, { text: 'which db?' }, ON);
    if (!('request' in made)) throw new Error('create failed');
    const before = Date.parse(made.request.expiresAt!);
    const first = extendAssistFor(ctx, ROOT, made.request.id, { minutes: 10 }, ON);
    expect('request' in first && first.request).toMatchObject({ state: 'open', extensions: 1 });
    expect('request' in first && Date.parse(first.request.expiresAt!) - before).toBeGreaterThanOrEqual(10 * 60_000 - 50);
    expect(extendAssistFor(ctx, ROOT, made.request.id, { minutes: 1 }, ON)).toMatchObject({ request: { extensions: 2 } });
    expect(extendAssistFor(ctx, ROOT, made.request.id, { minutes: 1 }, ON)).toMatchObject({ status: 409, denied: expect.stringContaining('already extended') });
    expect(answerAssistFor(ctx, ROOT, made.request.id, { text: 'sqlite' }, ON)).toMatchObject({ request: { state: 'answered' } });
    expect(extendAssistFor(ctx, ROOT, made.request.id, { minutes: 1 }, ON)).toMatchObject({ status: 409 });
  });

  it('refuses to extend outside deep mode and for a command request', () => {
    const { ctx, runs } = setup();
    const made = createAssistFor(ctx, WORKER, { text: 'which db?' }, ON);
    if (!('request' in made)) throw new Error('create failed');
    expect(extendAssistFor(ctx, ROOT, made.request.id, { minutes: 5 }, ON)).toMatchObject({ status: 409, denied: expect.stringContaining('deep mode') });
    runs[ROOT]!.intensity = 'deep';
    const run = createAssistFor(ctx, WORKER, { text: 'x', command: 'git status' }, ON);
    if (!('request' in run)) throw new Error('create failed');
    expect(extendAssistFor(ctx, ROOT, run.request.id, { minutes: 5 }, ON)).toMatchObject({ status: 409 });
  });

  it('approve runs the recorded command in the worker worktree and records the result', async () => {
    const runCommand = vi.fn(async () => ({ exitCode: 2, timedOut: false, aborted: false, output: 'tests failed', durationMs: 9 }));
    const { ctx, delivered, runs } = setup({ runCommand });
    const made = createAssistFor(ctx, WORKER, { text: 'need tests', command: 'npm test' }, ON);
    if (!('request' in made)) throw new Error('create failed');
    expect(made.request.kind).toBe('run');
    const done = await approveAssistFor(ctx, ROOT, made.request.id, ON);
    expect(runCommand).toHaveBeenCalledWith(expect.objectContaining({ command: 'npm test', cwd: runs[WORKER]!.worktreePath }));
    expect('request' in done && done.request).toMatchObject({ state: 'failed', result: { exitCode: 2, output: 'tests failed' } });
    expect(delivered[0]).toContain('tests failed');
    expect(ctx.executing.size).toBe(0);
  });

  it('refuses a push, merge or destructive command both when asked and when approved', async () => {
    const { ctx } = setup();
    expect(createAssistFor(ctx, WORKER, { text: 'ship it', command: 'git push origin HEAD' }, ON)).toMatchObject({ status: 409 });
    expect(createAssistFor(ctx, WORKER, { text: 'x', command: 'gh pr merge 5' }, ON)).toMatchObject({ status: 409 });
    expect(createAssistFor(ctx, WORKER, { text: 'x', command: 'sudo rm -rf /' }, ON)).toMatchObject({ status: 409 });
    const ok = createAssistFor(ctx, WORKER, { text: 'x', command: 'git status' }, ON);
    expect('request' in ok).toBe(true);
  });

  it('caps open questions per worker', () => {
    const { ctx } = setup();
    for (let i = 0; i < 3; i += 1) expect('request' in createAssistFor(ctx, WORKER, { text: `q${i}` }, ON)).toBe(true);
    expect(createAssistFor(ctx, WORKER, { text: 'q4' }, ON)).toMatchObject({ status: 409 });
  });

  it('records a refused command once, and only for a manager tree with assist on', () => {
    const { ctx } = setup();
    const item = { input: { command: 'npm run build' }, title: 'Ran npm run build' };
    noteDeniedFor(ctx, WORKER, item, {});
    expect((listAssistFor(ctx, ROOT, {}) as { requests: unknown[] }).requests).toHaveLength(0);
    noteDeniedFor(ctx, WORKER, item, ON);
    noteDeniedFor(ctx, WORKER, item, ON);
    noteDeniedFor(ctx, WORKER, { input: { command: 'git push' }, title: 'Ran git push' }, ON);
    const list = (listAssistFor(ctx, ROOT, ON) as { requests: { kind: string; command?: string }[] }).requests;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'denied', command: 'npm run build' });
  });
});

describe('worker exchange', () => {
  const proposal = {
    text: 'two ways to store it', kind: 'proposal' as const, recommendation: 'a',
    options: [{ id: 'a', title: 'one file' }, { id: 'b', title: 'a directory' }],
  };
  const made = (ctx: AssistContext, input: Parameters<typeof createAssistFor>[2] = { text: 'which db?' }) => {
    const out = createAssistFor(ctx, WORKER, input, {});
    if (!('request' in out)) throw new Error(out.denied);
    return out.request;
  };
  const openOnes = (ctx: AssistContext) => (listAssistFor(ctx, ROOT, {}) as { requests: { id: string }[] }).requests;

  it('is on by default, and a deadline depends on whether it blocks', () => {
    const { ctx } = setup();
    const aside = made(ctx);
    const blocking = made(ctx, { text: 'stuck', blocking: true });
    expect(aside).toMatchObject({ state: 'open', blocking: false });
    expect(Date.parse(blocking.expiresAt!)).toBeGreaterThan(Date.parse(aside.expiresAt!));
  });

  it('redacts option titles and details before writing proposals', () => {
    const { ctx } = setup();
    ctx.store.redactRunText = (_, text) => text.replaceAll('private', '[redacted]');
    made(ctx, { ...proposal, options: proposal.options.map(o => ({ ...o, title: 'private title', detail: 'private detail' })) });
    expect(JSON.stringify(openOnes(ctx))).not.toContain('private');
    expect(JSON.stringify(openOnes(ctx))).toContain('[redacted] detail');
  });

  it('answers a proposal only by choosing or declining', () => {
    const { ctx, delivered } = setup();
    const request = made(ctx, proposal);
    expect(answerAssistFor(ctx, ROOT, request.id, { text: 'sure' }, {})).toMatchObject({ status: 400 });
    expect(answerAssistFor(ctx, ROOT, request.id, { option: 'z' }, {})).toMatchObject({ status: 400 });
    const done = answerAssistFor(ctx, ROOT, request.id, { option: 'b', text: 'smaller diffs' }, {});
    expect('request' in done && done.request).toMatchObject({ state: 'answered', chosen: 'b', answer: 'Chosen: b — a directory\nsmaller diffs' });
    expect(delivered[0]).toContain('Chosen: b');
  });

  it('caps what one order may raise, answered or not', () => {
    const { ctx } = setup();
    for (let i = 0; i < 3; i += 1) {
      const request = made(ctx);
      answerAssistFor(ctx, ROOT, request.id, { text: 'ok' }, {});
    }
    expect(createAssistFor(ctx, WORKER, { text: 'q4' }, {})).toMatchObject({ status: 409 });
  });

  it('expires an unanswered item and tells the worker what to do instead', () => {
    const { ctx, delivered } = setup();
    made(ctx);
    sweepAssist(ctx, Date.now() + 19 * 60_000);
    expect(openOnes(ctx)).toHaveLength(1);
    sweepAssist(ctx, Date.now() + 21 * 60_000);
    expect(openOnes(ctx)).toHaveLength(0);
    expect(delivered[0]).toContain('is expired without an answer');
    expect(delivered[0]).toContain('Decide on your recommendation');
  });

  it('closes an item when the manager is gone, and tells a blocked worker to report blocked', () => {
    const { ctx, delivered, runs } = setup();
    const request = made(ctx, { text: 'stuck', blocking: true });
    runs[ROOT]!.status = 'failed';
    sweepAssist(ctx);
    expect(delivered[0]).toContain(`report --status blocked, naming request ${request.id}`);
  });

  it('leaves the items of a worker that is still in its slot for its settle report', () => {
    const { ctx, runs, live } = setup();
    made(ctx);
    runs[WORKER]!.status = 'done';
    live.add(WORKER);
    sweepAssist(ctx);
    expect(openOnes(ctx)).toHaveLength(1);
    live.delete(WORKER);
    sweepAssist(ctx);
    expect(openOnes(ctx)).toHaveLength(0);
  });

  it('hands what nobody answered to the settle report and closes it', () => {
    const { ctx, delivered } = setup();
    const request = made(ctx, { text: 'the order names a removed file', kind: 'objection', evidence: ['src/a.ts is gone'] });
    const raised = settleAssist(ctx, ROOT, WORKER);
    expect(raised).toContain(`objection ${request.id}`);
    expect(raised).toContain('src/a.ts is gone');
    expect(openOnes(ctx)).toHaveLength(0);
    expect(delivered).toHaveLength(0);
    expect(settleAssist(ctx, ROOT, WORKER)).toBeUndefined();
  });

  it('leaves a One & One task to its own channel', () => {
    const { ctx, runs } = setup();
    runs[ROOT]!.roster = { manager: {}, workers: [], mode: 'one-and-one' };
    expect(createAssistFor(ctx, WORKER, { text: 'hi' }, {})).toMatchObject({ status: 409 });
    expect(createAssistFor(ctx, WORKER, proposal, ON)).toMatchObject({ status: 409 });
  });
});
