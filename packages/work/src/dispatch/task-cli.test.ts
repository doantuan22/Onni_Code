import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPORT_CHECKS_MAX, VERIFY_QUEUE_WAIT_ALLOWANCE_MS, VERIFY_TOTAL_TIMEOUT_MS } from '@onni/contract';
import { RUNNER_IDS } from '../core/agent-runner.ts';
import { runTaskCommand, VERIFY_CLIENT_TIMEOUT_MS, type TaskCliIo } from './task-cli.ts';

function containsRunnerToken(text: string, runner: string): boolean {
  return new RegExp(`(?:^|[^A-Za-z0-9_-])${runner}(?=$|[^A-Za-z0-9_-])`).test(text);
}

/** The `onni task` CLI is a thin client: what is pinned is the request it builds from flags and
 *  env, and how it answers a refusal — never the engine, which has its own tests. */
describe('onni task', () => {
  const env = { ONNI_API_URL: 'http://127.0.0.1:4321/', ONNI_PROJECT_ID: 'proj', ONNI_TASK_ID: 'run-1' };
  const pairSnapshot = {
    state: {
      pairId: 'pair-1', managerRunId: 'run-1', workerRunId: 'worker-1', phase: 'planning', activeRole: 'manager',
      workspace: { repoRoot: '/repo', branch: 'main', baselineSha: 'a'.repeat(40) }, orderRevision: 0, handoffs: 0,
      createdAt: '2026-11-23T00:00:00.000Z', updatedAt: '2026-11-23T00:00:00.000Z',
    },
    orders: [], messages: [], proposals: [], decisions: [],
  };

  it('documents roster and every One & One pair subcommand in task help', async () => {
    const h = harness({ status: 200, body: {} });
    expect(await runTaskCommand(['--help'], env, h.io)).toBe(0);
    expect(h.out.join('\n')).toContain('onni task roster add <backend[:model]>');
    expect(h.out.join('\n')).toContain('onni task roster remove <backend[:model]>');
    for (const command of ['show', 'message', 'propose', 'decide', 'accept']) {
      expect(h.out.join('\n')).toContain(`onni task pair ${command}`);
    }
  });

  const harness = (reply: { status: number; body: unknown }) => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const out: string[] = [];
    const err: string[] = [];
    const io: TaskCliIo = {
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
      log: (line) => out.push(line),
      error: (line) => err.push(line),
    };
    return { calls, out, err, io };
  };

  it('solo only submits a reason and never prints an approval id', async () => {
    const h = harness({ status: 200, body: { requestId: 'hidden' } });
    expect(await runTaskCommand(['solo'], env, h.io)).toBe(1);
    expect(await runTaskCommand(['solo', 'needs access'], env, h.io)).toBe(0);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.url).toMatch(/\/runs\/run-1\/solo$/);
    expect(JSON.parse(String(h.calls[0]?.init?.body))).toEqual({ reason: 'needs access' });
    expect(h.out.join('')).not.toContain('hidden');
  });

  /** Like `harness`, but each call gets the next reply — `plan set` reads then writes. */
  const sequence = (replies: Array<{ status: number; body: unknown }>) => {
    let index = 0;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const out: string[] = [];
    const err: string[] = [];
    const io: TaskCliIo = {
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        const reply = replies[Math.min(index, replies.length - 1)]!;
        index += 1;
        return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
      log: (line) => out.push(line),
      error: (line) => err.push(line),
    };
    return { calls, out, err, io };
  };

  it('pair show reads the project-scoped snapshot in compact or JSON form', async () => {
    const h = harness({ status: 200, body: pairSnapshot });
    expect(await runTaskCommand(['pair', 'show'], env, h.io)).toBe(0);
    expect(h.calls.map((call) => [call.init?.method ?? 'GET', call.url])).toEqual([
      ['GET', 'http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/pair'],
    ]);
    expect(h.out[0]).toContain('One & One pair-1 — planning');
    expect(h.out[0]).toContain('worker worker-1');

    const json = harness({ status: 200, body: pairSnapshot });
    expect(await runTaskCommand(['pair', 'show', '--json'], env, json.io)).toBe(0);
    expect(JSON.parse(json.out[0]!)).toEqual(pairSnapshot);
  });

  it('pair message and accept send exact typed bodies to their nested routes', async () => {
    const message = harness({ status: 200, body: { id: 'message-full-id', from: 'manager', to: 'worker' } });
    expect(await runTaskCommand([
      'pair', 'message', 'Which', 'option?', '--kind', 'question', '--order', 'order-1', '--reply-to', 'reply-1',
    ], env, message.io)).toBe(0);
    expect(message.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/pair/messages');
    expect(JSON.parse(String(message.calls[0]?.init?.body))).toEqual({
      text: 'Which option?', kind: 'question', orderId: 'order-1', replyTo: 'reply-1',
    });
    expect(message.out[0]).toContain('manager→worker [question]');

    const accepted = harness({ status: 200, body: { id: 'order-full-id', status: 'accepted' } });
    expect(await runTaskCommand(['pair', 'accept', '--order', 'order-full-id', '--note', 'Verified'], env, accepted.io)).toBe(0);
    expect(accepted.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/pair/accept');
    expect(JSON.parse(String(accepted.calls[0]?.init?.body))).toEqual({ orderId: 'order-full-id', note: 'Verified' });
    expect(accepted.out[0]).toContain('run final checks before ONNI:DONE');
  });

  it('pair propose parses options or JSON and pair decide posts the selected outcome', async () => {
    const proposal = harness({ status: 200, body: { id: 'proposal-full-id', status: 'open' } });
    expect(await runTaskCommand([
      'pair', 'propose', '--question', 'Which approach?', '--option', 'small:Small diff', '--option', 'wide:Wide refactor',
      '--recommendation', 'small', '--order', 'order-1',
    ], env, proposal.io)).toBe(0);
    expect(proposal.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/pair/proposals');
    expect(JSON.parse(String(proposal.calls[0]?.init?.body))).toEqual({
      question: 'Which approach?', options: [{ id: 'small', title: 'Small diff' }, { id: 'wide', title: 'Wide refactor' }],
      recommendation: 'small', orderId: 'order-1',
    });
    expect(proposal.out[0]).toContain('open · small, wide');

    const input = { question: 'JSON proposal?', options: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] };
    const fromJson = harness({ status: 200, body: { id: 'proposal-json', status: 'open' } });
    expect(await runTaskCommand(['pair', 'propose', '--json', JSON.stringify(input)], env, fromJson.io)).toBe(0);
    expect(JSON.parse(String(fromJson.calls[0]?.init?.body))).toEqual(input);

    const decision = harness({ status: 200, body: { id: 'decision-full-id', outcome: 'chosen' } });
    expect(await runTaskCommand([
      'pair', 'decide', '--proposal', 'proposal-full-id', '--outcome', 'chosen', '--option', 'small', '--note', 'Focused',
    ], env, decision.io)).toBe(0);
    expect(decision.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/pair/decisions');
    expect(JSON.parse(String(decision.calls[0]?.init?.body))).toEqual({
      proposalId: 'proposal-full-id', outcome: 'chosen', optionId: 'small', note: 'Focused',
    });
    expect(decision.out[0]).toContain('chosen small');
  });

  it('pair validates locally and treats a pair 404 as a refusal rather than a version mismatch', async () => {
    const invalid = harness({ status: 200, body: {} });
    for (const args of [
      ['pair', 'message', '   '],
      ['pair', 'message', 'hello', '--kind', 'shout'],
      ['pair', 'propose', '--question', 'Q', '--option', 'bad'],
      ['pair', 'propose', '--question', 'Q', '--option', 'a:A', '--option', 'a:Again'],
      ['pair', 'decide', '--proposal', 'p', '--outcome', 'chosen'],
      ['pair', 'accept'],
      ['pair', 'show', 'extra'],
      ['pair', 'unknown'],
    ]) expect(await runTaskCommand(args, env, invalid.io)).toBe(1);
    expect(invalid.calls).toHaveLength(0);

    const missing = harness({ status: 404, body: { error: 'run is not part of a One & One pair' } });
    expect(await runTaskCommand(['pair', 'show'], env, missing.io)).toBe(1);
    expect(missing.err[0]).toContain('could not read the pair — run is not part of a One & One pair');
    expect(missing.err[0]).not.toContain('versions differ');
  });

  it('create posts the task order to the parent’s dispatch route, scoped to the project', async () => {
    const h = harness({ status: 201, body: { id: 'child-1', branch: 'onni/child1' } });
    const code = await runTaskCommand(
      ['create', 'Review the login flow', '--title', 'Review login', '--kind', 'review', '--review-of', 'onni/abc', '--budget', '2.5', '--tools', 'Read,Bash', '--scope', 'src/auth/**'],
      env,
      h.io,
    );
    expect(code).toBe(0);
    expect(h.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/dispatch');
    expect(JSON.parse(String(h.calls[0]?.init?.body))).toEqual({
      objective: 'Review the login flow',
      title: 'Review login',
      kind: 'review',
      review_of: ['onni/abc'],
      scope: 'src/auth/**',
      max_cost: 2.5,
      allowed_tools: ['Read', 'Bash'],
    });
    expect(h.out[0]).toContain('dispatched child-1 on branch onni/child1');
    expect(h.out[1]).toContain('Dispatch any other ready orders before waiting');
  });

  it('shows which roster entry owns each order and distinguishes a quota hold from a transient retry', async () => {
    const autoResumeAt = '2026-11-18T04:00:00.000Z';
    const dispatch = { rootRunId: 'run-1', parentRunId: 'run-1' };
    const h = harness({ status: 200, body: [
      { id: 'run-1', title: 'Manager', status: 'running' },
      { id: 'worker-1', title: 'API', status: 'queued', dispatch: { ...dispatch, workerKey: 'codex:standard' } },
      { id: 'worker-2', title: 'UI', status: 'failed', autoResumeAt, dispatch: { ...dispatch, workerKey: 'codex:heavy' } },
      { id: 'worker-3', title: 'Docs', status: 'failed', autoResumeAt, autoResumeReason: 'transient', dispatch: { ...dispatch, workerKey: 'opencode:' } },
    ] });
    expect(await runTaskCommand(['list'], env, h.io)).toBe(0);
    expect(h.out.slice(1)).toEqual([
      '  worker-1  queued  API  (codex:standard)',
      `  worker-2  failed (usage limit until ${autoResumeAt})  UI  (codex:heavy)`,
      '  worker-3  failed  Docs  (opencode)',
    ]);
  });

  it('create surfaces a refusal with the server’s reason and a non-zero exit', async () => {
    const h = harness({ status: 409, body: { error: 'no budget left' } });
    expect(await runTaskCommand(['create', 'x'], env, h.io)).toBe(1);
    expect(h.err[0]).toContain('dispatch refused — no budget left');
  });

  it('reads and updates the live roster from the latest server state', async () => {
    const initial = { manager: { runner: 'claude' }, workers: [{ runner: 'codex', role: 'existing', maxConcurrent: 1 }] };
    const added = { manager: initial.manager, workers: [...initial.workers, { runner: 'opencode', model: 'fast', role: 'docs', tier: 'light', kinds: ['explore'], maxConcurrent: 2 }] };
    const h = sequence([
      { status: 200, body: { roster: initial } },
      { status: 200, body: { roster: added } },
    ]);
    expect(await runTaskCommand(['roster', 'add', 'opencode:fast', '--role', 'docs', '--tier', 'light', '--kinds', 'explore', '--concurrent', '2'], env, h.io)).toBe(0);
    expect(h.calls.map((call) => [call.init?.method ?? 'GET', call.url])).toEqual([
      ['GET', 'http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/roster'],
      ['PATCH', 'http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/roster'],
    ]);
    expect(JSON.parse(String(h.calls[1]?.init?.body))).toEqual({ workers: added.workers });

    const shown = harness({ status: 200, body: { roster: initial } });
    expect(await runTaskCommand(['roster'], env, shown.io)).toBe(0);
    expect(shown.out[0]).toContain('Manager: claude');
    expect(shown.out[0]).toContain('- codex — existing');
  });

  it('updates an existing single worker instead of adding a duplicate', async () => {
    const initial = { manager: { runner: 'claude' }, workers: [{ runner: 'codex', role: 'old', tier: 'light', kinds: ['explore'], maxConcurrent: 1 }] };
    const updated = { manager: initial.manager, workers: [{ runner: 'codex', role: 'tests', tier: 'heavy', kinds: ['test'], maxConcurrent: 3 }] };
    const h = sequence([
      { status: 200, body: { roster: initial } },
      { status: 200, body: { roster: updated } },
    ]);

    expect(await runTaskCommand(['roster', 'add', 'codex', '--role', 'tests', '--tier', 'heavy', '--kinds', 'test', '--concurrent', '3'], env, h.io)).toBe(0);
    expect(JSON.parse(String(h.calls[1]?.init?.body))).toEqual({ workers: updated.workers });
  });

  it('removes from the fetched roster and explains invalid or conflicting updates', async () => {
    const roster = { manager: { runner: 'claude' }, workers: [{ runner: 'codex', maxConcurrent: 1 }, { runner: 'opencode', maxConcurrent: 1 }] };
    const h = sequence([
      { status: 200, body: { roster } },
      { status: 200, body: { roster: { ...roster, workers: [roster.workers[1]] } } },
    ]);
    expect(await runTaskCommand(['roster', 'remove', 'codex'], env, h.io)).toBe(0);
    expect(JSON.parse(String(h.calls[1]?.init?.body))).toEqual({ workers: [roster.workers[1]] });

    const conflict = sequence([
      { status: 200, body: { roster } },
      { status: 409, body: { error: 'provider unavailable' } },
    ]);
    expect(await runTaskCommand(['roster', 'add', 'opencode'], env, conflict.io)).toBe(1);
    expect(conflict.err[0]).toContain('roster add refused (conflict) — provider unavailable');
    const invalid = sequence([
      { status: 200, body: { roster } },
      { status: 400, body: { error: 'bad worker entry' } },
    ]);
    expect(await runTaskCommand(['roster', 'add', 'opencode'], env, invalid.io)).toBe(1);
    expect(invalid.err[0]).toContain('roster add refused (invalid roster) — bad worker entry');

    const single = harness({ status: 200, body: { roster: { manager: roster.manager, workers: [roster.workers[0]] } } });
    expect(await runTaskCommand(['roster', 'remove', 'codex'], env, single.io)).toBe(1);
    expect(single.err[0]).toContain('the roster must keep at least one worker');
    expect(single.calls).toHaveLength(1);
  });

  it('reads a 404 on a route the running server lacks as a version mismatch (H4)', async () => {
    const h = harness({ status: 404, body: { error: 'not found' } });
    expect(await runTaskCommand(['report', '--status', 'done', '--result', 'r'], env, h.io)).toBe(1);
    expect(h.err[0]).toContain('server does not support this command yet — restart Onni (CLI and server versions differ)');
    expect(h.err[0]).not.toContain('not found');
  });

  it('keeps a 403 or 409 refusal prefixed with what was attempted', async () => {
    const forbidden = harness({ status: 403, body: { error: 'only the manager of a manager–worker task can merge' } });
    expect(await runTaskCommand(['merge', 'onni/abc'], env, forbidden.io)).toBe(1);
    expect(forbidden.err[0]).toContain('merge refused — only the manager of a manager–worker task can merge');
    const conflict = harness({ status: 409, body: { error: 'run 1234 belongs to another task tree' } });
    expect(await runTaskCommand(['report', '--status', 'done', '--result', 'r'], env, conflict.io)).toBe(1);
    expect(conflict.err[0]).toContain('report refused — run 1234 belongs to another task tree');
  });

  it('turns an unreachable cockpit into one line, not a raw fetch error', async () => {
    const err: string[] = [];
    const io: TaskCliIo = {
      fetch: (async () => {
        throw new Error('connect ECONNREFUSED');
      }) as typeof fetch,
      log: () => {},
      error: (line) => err.push(line),
    };
    expect(await runTaskCommand(['list'], env, io)).toBe(1);
    expect(err[0]).toBe('onni task: could not reach the cockpit — connect ECONNREFUSED');
  });

  it('report posts the report with array defaults filled and the verdict', async () => {
    const h = harness({ status: 200, body: { ok: true } });
    const code = await runTaskCommand(
      ['report', '--status', 'done', '--result', 'all green', '--evidence', 'npm test → 3 passed', '--evidence', 'src/a.ts:1', '--verdict', 'approve', '--suggestions', 'split billing'],
      env,
      h.io,
    );
    expect(code).toBe(0);
    expect(h.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/report');
    expect(JSON.parse(String(h.calls[0]?.init?.body))).toEqual({
      status: 'done',
      result: 'all green',
      evidence: ['npm test → 3 passed', 'src/a.ts:1'],
      checks: [],
      side_effects: [],
      errors: [],
      suggestions: ['split billing'],
      verdict: 'approve',
    });
  });

  it('sends --check entries, splitting on the last "=" so the command may set variables', async () => {
    const h = harness({ status: 200, body: { ok: true } });
    const code = await runTaskCommand(
      ['report', '--status', 'done', '--result', 'r', '--check', 'npm test=0', '--check', 'FOO=1 npm test=2'],
      env,
      h.io,
    );
    expect(code).toBe(0);
    expect(JSON.parse(String(h.calls[0]?.init?.body)).checks).toEqual([
      { command: 'npm test', exitCode: 0 },
      { command: 'FOO=1 npm test', exitCode: 2 },
    ]);
  });

  it('rejects a malformed --check with a clear error and sends nothing', async () => {
    const h = harness({ status: 200, body: { ok: true } });
    expect(await runTaskCommand(['report', '--status', 'done', '--result', 'r', '--check', 'npm test'], env, h.io)).toBe(1);
    expect(h.err[0]).toContain('--check must be "<command>=<exit code>"');
    const empty = harness({ status: 200, body: { ok: true } });
    expect(await runTaskCommand(['report', '--status', 'done', '--result', 'r', '--check', '=0'], env, empty.io)).toBe(1);
    expect(empty.calls).toHaveLength(0);
    expect(h.calls).toHaveLength(0);
  });

  it('refuses more checks than a report can carry', async () => {
    const h = harness({ status: 200, body: { ok: true } });
    const args = [
      'report', '--status', 'done', '--result', 'r',
      ...Array.from({ length: REPORT_CHECKS_MAX + 1 }, (_, i) => ['--check', `c${i}=0`]).flat(),
    ];
    expect(await runTaskCommand(args, env, h.io)).toBe(1);
    expect(h.err[0]).toContain(`at most ${REPORT_CHECKS_MAX} --check entries`);
    expect(h.calls).toHaveLength(0);
  });

  it('falls back to the unscoped API without a project id, and refuses without a server', async () => {
    const h = harness({ status: 200, body: { ok: true } });
    await runTaskCommand(['report', '--status', 'done', '--result', 'r'], { ONNI_API_URL: 'http://127.0.0.1:1', ONNI_TASK_ID: 'r1' }, h.io);
    expect(h.calls[0]?.url).toBe('http://127.0.0.1:1/api/v1/runs/r1/report');
    const none = harness({ status: 200, body: {} });
    expect(await runTaskCommand(['create', 'x'], { ONNI_TASK_ID: 'r1' }, none.io)).toBe(2);
    expect(none.err[0]).toContain('ONNI_API_URL is not set');
    expect(none.err[0]).toContain('stop and report that dispatch is unavailable');
    expect(none.calls).toHaveLength(0);
    const shell = harness({ status: 200, body: {} });
    expect(await runTaskCommand(['tree', 'r1'], {}, shell.io)).toBe(2);
    expect(shell.err[0]).toContain('ONNI_API_URL=http://127.0.0.1:4321 onni task tree <run id>');
    expect(shell.err[0]).not.toContain('only works inside a task');
    expect(shell.calls).toHaveLength(0);
  });

  it('answers --help on a subcommand instead of refusing it as an unknown option', async () => {
    const h = harness({ status: 200, body: {} });
    expect(await runTaskCommand(['create', '--help'], env, h.io)).toBe(0);
    expect(h.out[0]).toContain('onni task create');
    expect(h.calls).toHaveLength(0);
  });

  it('advertises every supported runner in help as a standalone token', async () => {
    const h = harness({ status: 200, body: {} });
    expect(await runTaskCommand(['help'], {}, h.io)).toBe(0);
    for (const runner of RUNNER_IDS) expect(containsRunnerToken(h.out[0] ?? '', runner)).toBe(true);
  });

  it('budget prints the same line the brief and the settle report use', async () => {
    const h = harness({
      status: 200,
      body: { costUsd: 3.2, tokens: 120_000, minutes: 45, steps: 800, subtasks: 2, subtaskCap: 8, maxDepth: 1, overBudget: false },
    });
    expect(await runTaskCommand(['budget'], env, h.io)).toBe(0);
    expect(h.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/budget');
    expect(h.out[0]).toBe('cost $3.20 · 120k tokens · 45 min · 800 steps · 2 workers left (cap 8)');
  });

  it('peek asks once — compact for --all, with a tail for a named worker — and prints the blocks', async () => {
    const body = {
      workers: [{
        id: 'abcd1234-0000', title: 'A worker', status: 'running', tokensUsed: 0, files: ['src/a.ts'], filesOmitted: 0,
        filesState: 'ok', quietMinutes: 3, tail: ['recent line'], tailTruncated: false,
      }],
      workersOmitted: 1,
    };
    const all = harness({ status: 200, body });
    expect(await runTaskCommand(['peek', '--all'], env, all.io)).toBe(0);
    expect(all.calls).toHaveLength(1);
    expect(all.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/peek?all=1');
    expect(all.out[0]).toContain('abcd1234  running — A worker');
    expect(all.out[0]).toContain('files (1): src/a.ts');
    expect(all.out[0]).toContain('(+1 more worker not shown');
    const one = harness({ status: 200, body });
    expect(await runTaskCommand(['peek', 'abcd1234', '--tail', '5'], env, one.io)).toBe(0);
    expect(one.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/peek?target=abcd1234&tail=5');
    expect(one.out[0]).toContain('recent:\n  | recent line');

    const tr = harness({
      status: 200,
      body: {
        workers: [],
        workersOmitted: 0,
        transcript: { targetId: 'abcd1234-0000', page: 2, totalPages: 3, hasMore: true, bytes: 12, maxBytes: 8192, text: '[user] check' },
      },
    });
    expect(await runTaskCommand(['peek', 'abcd1234', '--transcript', '--page', '2'], env, tr.io)).toBe(0);
    expect(tr.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/peek?target=abcd1234&transcript=1&page=2');
    expect(tr.out[0]).toContain('transcript abcd1234 (page 2/3, 12/8192 bytes)');

    const df = harness({
      status: 200,
      body: {
        workers: [],
        workersOmitted: 0,
        diff: { targetId: 'abcd1234-0000', path: 'src/a.ts', state: 'ok', diff: 'diff --git a/src/a.ts b/src/a.ts', bytes: 32, maxBytes: 16384, truncated: false },
      },
    });
    expect(await runTaskCommand(['peek', 'abcd1234', '--diff', 'src/a.ts'], env, df.io)).toBe(0);
    expect(df.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/peek?target=abcd1234&diff=1&path=src%2Fa.ts');
    expect(df.out[0]).toContain('diff abcd1234 (src/a.ts) (32/16384 bytes)');

    const dfEq = harness({ status: 200, body: { workers: [], workersOmitted: 0, diff: { targetId: 'abcd1234-0000', state: 'ok', diff: '', bytes: 0, maxBytes: 16384, truncated: false } } });
    expect(await runTaskCommand(['peek', 'abcd1234', '--diff=src/b.ts'], env, dfEq.io)).toBe(0);
    expect(dfEq.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/peek?target=abcd1234&diff=1&path=src%2Fb.ts');
  });

  it('message posts one text to the project-scoped manager route and explains its receipt', async () => {
    const h = harness({ status: 200, body: { deliveryId: 'delivery-1234', targetId: 'worker/with space', state: 'acknowledged', capability: 'steer' } });
    expect(await runTaskCommand(['message', 'worker/with space', 'finish the parser'], env, h.io)).toBe(0);
    expect(h.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/worker-message');
    expect(JSON.parse(String(h.calls[0]?.init?.body))).toEqual({ target: 'worker/with space', text: 'finish the parser' });
    expect(h.out[0]).toContain('acknowledged (steer)');
    expect(h.out[0]).toContain('not proof the worker read or understood it');
  });

  it('message rejects malformed local arguments and returns non-zero for rejected or expired receipts', async () => {
    const h = harness({ status: 200, body: { deliveryId: 'd-1', targetId: 'worker', state: 'rejected', capability: 'unsupported', reasonCode: 'backend-unsupported' } });
    for (const args of [['message'], ['message', 'worker'], ['message', 'worker', 'one', 'two'], ['message', 'worker', '--bogus']]) {
      expect(await runTaskCommand(args, env, h.io)).toBe(1);
    }
    expect(h.calls).toHaveLength(0);
    expect(await runTaskCommand(['message', 'worker', 'change direction'], env, h.io)).toBe(3);
    expect(h.calls).toHaveLength(1);
    expect(h.err.at(-1)).toContain('backend-unsupported');
    expect(h.err.at(-1)).toContain('not proof the worker read or understood it');

    const expired = harness({ status: 200, body: { deliveryId: 'd-2', targetId: 'worker', state: 'expired', capability: 'ordered-queue', reasonCode: 'target-settled' } });
    expect(await runTaskCommand(['message', 'worker', 'continue'], env, expired.io)).toBe(3);
    expect(expired.err[0]).toContain('expired');
  });

  it('cancel posts the target and optional reason, and prints the blocked manager report', async () => {
    const h = harness({ status: 200, body: { targetId: 'worker-1', status: 'cancelled', reportStatus: 'blocked', reason: 'scope withdrawn' } });
    expect(await runTaskCommand(['cancel', 'worker-1', '--reason', 'scope withdrawn'], env, h.io)).toBe(0);
    expect(h.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/worker-cancel');
    expect(JSON.parse(String(h.calls[0]?.init?.body))).toEqual({ target: 'worker-1', reason: 'scope withdrawn' });
    expect(h.out[0]).toContain('manager report status blocked');
    expect(h.out[0]).toContain('scope withdrawn');

    const noReason = harness({ status: 200, body: { targetId: 'worker-1', status: 'cancelled', reportStatus: 'blocked' } });
    expect(await runTaskCommand(['cancel', 'worker-1'], env, noReason.io)).toBe(0);
    expect(JSON.parse(String(noReason.calls[0]?.init?.body))).toEqual({ target: 'worker-1' });
  });

  it('cancel validates its target and reason locally, and preserves refusal and version-mismatch output', async () => {
    const h = harness({ status: 200, body: {} });
    for (const args of [['cancel'], ['cancel', 'worker', 'extra'], ['cancel', 'worker', '--nope'], ['cancel', 'worker', '--reason', '   ']]) {
      expect(await runTaskCommand(args, env, h.io)).toBe(1);
    }
    expect(h.calls).toHaveLength(0);
    const refused = harness({ status: 409, body: { error: 'worker is settled' } });
    expect(await runTaskCommand(['cancel', 'worker'], env, refused.io)).toBe(1);
    expect(refused.err[0]).toContain('cancel refused — worker is settled');
    const old = harness({ status: 404, body: { error: 'not found' } });
    expect(await runTaskCommand(['cancel', 'worker'], env, old.io)).toBe(1);
    expect(old.err[0]).toContain('server does not support this command yet');
  });

  it('revise posts only the follow-up and requested order edits, surfacing refusals', async () => {
    const h = harness({ status: 200, body: { targetId: 'worker-1', revision: 2 } });
    expect(await runTaskCommand(['revise', 'worker-1', 'retry', '--scope', 'src', '--success', 'green'], env, h.io)).toBe(0);
    expect(h.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/worker-revise');
    expect(JSON.parse(String(h.calls[0]?.init?.body))).toEqual({ target: 'worker-1', instruction: 'retry', scope: 'src', successCriteria: 'green' });
    expect(h.out[0]).toContain('queued revision 2');
    for (const args of [['worker'], ['worker', ' '], ['worker', 'retry', '--backend', 'other']]) {
      expect(await runTaskCommand(['revise', ...args], env, h.io)).toBe(1);
    }
    expect(h.calls).toHaveLength(1);
    const refused = harness({ status: 409, body: { error: 'worker is busy' } });
    expect(await runTaskCommand(['revise', 'worker', 'retry'], env, refused.io)).toBe(1);
    expect(refused.err[0]).toContain('worker is busy');
  });

  it('redirect posts one instruction and prints the replacement and repointed dependent count', async () => {
    const h = harness({
      status: 200,
      body: {
        cancelledRunId: 'worker-1-full',
        replacement: { id: 'replacement-2-full', branch: 'onni/replacement2' },
        repointedDependents: 3,
        retryAccounting: 'excluded',
      },
    });
    expect(await runTaskCommand(['redirect', 'worker-1', 'Keep the parser streaming'], env, h.io)).toBe(0);
    expect(h.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/worker-redirect');
    expect(JSON.parse(String(h.calls[0]?.init?.body))).toEqual({ target: 'worker-1', instruction: 'Keep the parser streaming' });
    expect(h.out[0]).toContain('replacement replacement-2-full on branch onni/replacement2');
    expect(h.out[0]).toContain('repointed 3 dependents');
    expect(await runTaskCommand(['redirect', 'worker-1', 'Finish the parser', '--backend', 'opencode', '--model', 'test-model'], env, h.io)).toBe(0);
    expect(JSON.parse(String(h.calls[1]?.init?.body))).toEqual({
      target: 'worker-1', instruction: 'Finish the parser', worker: { backend: 'opencode', model: 'test-model' },
    });
  });

  it('redirect validates locally and distinguishes a post-cancel refusal from an ordinary refusal', async () => {
    const h = harness({ status: 200, body: {} });
    for (const args of [['redirect'], ['redirect', 'worker'], ['redirect', 'worker', 'instruction', 'extra'], ['redirect', 'worker', '--bogus'], ['redirect', 'worker', '   '], ['redirect', 'worker', 'x'.repeat(1_001)]]) {
      expect(await runTaskCommand(args, env, h.io)).toBe(1);
    }
    expect(h.calls).toHaveLength(0);

    const refused = harness({ status: 409, body: { error: 'worker is settled' } });
    expect(await runTaskCommand(['redirect', 'worker', 'try again'], env, refused.io)).toBe(1);
    expect(refused.err[0]).toContain('redirect refused — worker is settled');
    expect(refused.err[0]).not.toContain('was cancelled');

    const postCancel = harness({ status: 409, body: { error: 'worker cap reached', cancelledRunId: 'worker-full-id', retryAccounting: 'excluded' } });
    expect(await runTaskCommand(['redirect', 'worker', 'try again'], env, postCancel.io)).toBe(1);
    expect(postCancel.err[0]).toContain('source worker-full-id was cancelled; replacement was refused — worker cap reached');

    const old = harness({ status: 404, body: { error: 'not found' } });
    expect(await runTaskCommand(['redirect', 'worker', 'try again'], env, old.io)).toBe(1);
    expect(old.err[0]).toContain('server does not support this command yet');
  });

  it('verify waits for heavy-slot queue time beyond the verify total timeout on the client too', () => {
    expect(VERIFY_CLIENT_TIMEOUT_MS).toBe(VERIFY_TOTAL_TIMEOUT_MS + VERIFY_QUEUE_WAIT_ALLOWANCE_MS + 30_000);
    expect(VERIFY_QUEUE_WAIT_ALLOWANCE_MS).toBeGreaterThanOrEqual(VERIFY_TOTAL_TIMEOUT_MS);
    expect(VERIFY_CLIENT_TIMEOUT_MS).toBeGreaterThanOrEqual(VERIFY_TOTAL_TIMEOUT_MS * 2 + 30_000);
  });

  it('verify posts the target and --only, prints the verdict and maps the exit code', async () => {
    const result = (state: string) => ({
      state, source: 'required-checks', headCommit: 'abc1234', startedAt: 'now', durationMs: 2000,
      results: [{ command: 'npm test', outcome: state === 'passed' ? 'passed' : 'failed', exitCode: state === 'passed' ? 0 : 1, durationMs: 10, timedOut: false, tail: state === 'passed' ? [] : ['boom'], tailTruncated: false }],
      runsUsed: 2, runsMax: 3, warnings: [],
      ...(state === 'unavailable' ? { reasonCode: 'no-bash', reason: 'bash was not found' } : {}),
    });
    const passed = harness({ status: 200, body: result('passed') });
    expect(await runTaskCommand(['verify', 'abcd1234', '--only', 'npm test', '--only', 'npm run build'], env, passed.io)).toBe(0);
    expect(passed.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/verify/poll');
    expect(JSON.parse(String(passed.calls[0]?.init?.body))).toEqual({ target: 'abcd1234', only: ['npm test', 'npm run build'] });
    expect(passed.out[0]).toContain('PASSED');
    expect(passed.out[0]).toContain('run 2 of 3');
    const failed = harness({ status: 200, body: result('failed') });
    expect(await runTaskCommand(['verify', 'abcd1234'], env, failed.io)).toBe(3);
    expect(JSON.parse(String(failed.calls[0]?.init?.body))).toEqual({ target: 'abcd1234' });
    expect(failed.out[0]).toContain('FAILED');
    expect(failed.out[0]).toContain('| boom');
    const unavailable = harness({ status: 200, body: result('unavailable') });
    expect(await runTaskCommand(['verify', 'abcd1234'], env, unavailable.io)).toBe(4);
    expect(unavailable.out[0]).toContain('UNAVAILABLE');
  });

  it('verify --baseline sends the opt-in, labels the heuristic and uses its verdict for the exit code', async () => {
    const body = {
      state: 'failed', source: 'required-checks', startedAt: 'now', durationMs: 100,
      results: [{ command: 'npm test', outcome: 'failed', exitCode: 1, durationMs: 10, timedOut: false, tail: ['FAIL new test'], tailTruncated: false }],
      runsUsed: 1, runsMax: 3, warnings: [],
      baseline: {
        method: 'heuristic', state: 'compared', baseRef: '123456789abc', verdict: 'new-failures',
        results: [{ command: 'npm test', classification: 'new-signatures', workerExitCode: 1, baselineExitCode: 1, newSignatures: ['FAIL new test'], newSignaturesOmitted: 0 }],
        newCount: 1, preExistingCount: 0, inconclusiveCount: 0, cleanup: 'removed',
      },
    };
    const fresh = harness({ status: 200, body });
    expect(await runTaskCommand(['verify', 'abcd1234', '--baseline'], env, fresh.io)).toBe(3);
    expect(JSON.parse(String(fresh.calls[0]?.init?.body))).toEqual({ target: 'abcd1234', baseline: true });
    expect(fresh.out[0]).toContain('baseline (HEURISTIC, at 123456789abc)');
    expect(fresh.out[0]).toContain('NEW npm test: FAIL new test');
    expect(fresh.out[0]).toContain('a flaky or renamed test can be misclassified');

    const cleanAgainstBase = harness({ status: 200, body: { ...body, baseline: { ...body.baseline, verdict: 'no-new-failures' } } });
    expect(await runTaskCommand(['verify', 'abcd1234', '--baseline'], env, cleanAgainstBase.io)).toBe(0);
    const unclear = harness({ status: 200, body: { ...body, baseline: { ...body.baseline, verdict: 'inconclusive' } } });
    expect(await runTaskCommand(['verify', 'abcd1234', '--baseline'], env, unclear.io)).toBe(4);
  });

  it('verify starts and polls until the job finishes, never holding one long request', async () => {
    const result = {
      state: 'passed', source: 'required-checks', headCommit: 'abc1234', startedAt: 'now', durationMs: 2000,
      results: [{ command: 'npm test', outcome: 'passed', exitCode: 0, durationMs: 10, timedOut: false, tail: [], tailTruncated: false }],
      runsUsed: 2, runsMax: 3, warnings: [],
    };
    const h = sequence([
      { status: 200, body: { state: 'running', jobId: 'job-1' } },
      { status: 200, body: { state: 'running', jobId: 'job-1' } },
      { status: 200, body: result },
    ]);
    expect(await runTaskCommand(['verify', 'abcd1234'], env, h.io)).toBe(0);
    expect(h.calls).toHaveLength(3);
    for (const call of h.calls) {
      expect(call.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/verify/poll');
      expect(JSON.parse(String(call.init?.body))).toEqual(call === h.calls[0] ? { target: 'abcd1234' } : { jobId: 'job-1' });
      expect(call.init?.signal).toBeTruthy();
    }
    expect(h.out).toHaveLength(1);
    expect(h.out[0]).toContain('PASSED');
  });

  it('verify needs one worker id, prints a refusal with its prefix and the version sentence on 404', async () => {
    const none = harness({ status: 200, body: {} });
    expect(await runTaskCommand(['verify'], env, none.io)).toBe(1);
    expect(none.err[0]).toContain('a worker id is required');
    expect(none.calls).toHaveLength(0);
    const refused = harness({ status: 409, body: { error: 'worker abcd1234 is still running' } });
    expect(await runTaskCommand(['verify', 'abcd1234'], env, refused.io)).toBe(1);
    expect(refused.err[0]).toContain('verify refused — worker abcd1234 is still running');
    const old = harness({ status: 404, body: { error: 'x' } });
    expect(await runTaskCommand(['verify', 'abcd1234'], env, old.io)).toBe(1);
    expect(old.err[0]).toContain('server does not support this command yet');
  });

  it('conflicts fetches an advisory report with or without one target and returns success for conflicts', async () => {
    const body = {
      workers: [
        { id: 'worker-a', title: 'A', status: 'done', filesCount: 1, filesTruncated: false, filesState: 'ok', scopeState: 'none', outsideScope: [], outsideScopeOmitted: 0 },
        { id: 'worker-b', title: 'B', status: 'done', filesCount: 1, filesTruncated: false, filesState: 'ok', scopeState: 'none', outsideScope: [], outsideScopeOmitted: 0 },
      ],
      workersOmitted: 0,
      overlaps: [{ a: 'worker-a', b: 'worker-b', files: ['src/shared.ts'], filesOmitted: 0 }],
      overlapsOmitted: 0,
      trialMerges: [],
      trialMergesSkipped: 0,
      trialState: 'ran',
      checkedAt: 'now',
    };
    const all = harness({ status: 200, body });
    expect(await runTaskCommand(['conflicts'], env, all.io)).toBe(0);
    expect(all.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/conflicts');
    expect(all.out[0]).toContain('advisory only');
    expect(all.out[0]).toContain('overlap (1 file): worker-a and worker-b');

    const one = harness({ status: 200, body });
    expect(await runTaskCommand(['conflicts', 'worker-b'], env, one.io)).toBe(0);
    expect(one.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/conflicts?target=worker-b');
  });

  it('conflicts accepts at most one target and reports refusals and version mismatch', async () => {
    const tooMany = harness({ status: 200, body: {} });
    expect(await runTaskCommand(['conflicts', 'a', 'b'], env, tooMany.io)).toBe(1);
    expect(tooMany.err[0]).toContain('usage: onni task conflicts');
    expect(tooMany.calls).toHaveLength(0);
    const refused = harness({ status: 409, body: { error: 'target is outside the task tree' } });
    expect(await runTaskCommand(['conflicts', 'worker-a'], env, refused.io)).toBe(1);
    expect(refused.err[0]).toContain('conflicts refused — target is outside the task tree');
    const old = harness({ status: 404, body: { error: 'x' } });
    expect(await runTaskCommand(['conflicts'], env, old.io)).toBe(1);
    expect(old.err[0]).toContain('server does not support this command yet');
  });

  it('peek refuses a bad tail or an id plus --all without calling the server', async () => {
    const h = harness({ status: 200, body: { workers: [], workersOmitted: 0 } });
    expect(await runTaskCommand(['peek', '--tail', '0'], env, h.io)).toBe(1);
    expect(h.err[0]).toContain('--tail must be 1-');
    expect(await runTaskCommand(['peek', 'abcd1234', '--all'], env, h.io)).toBe(1);
    expect(h.err[1]).toContain('name an id OR pass --all');
    for (const bad of [
      ['peek', '--transcript'],
      ['peek', '--diff'],
      ['peek', 'abcd1234', '--transcript', '--diff'],
      ['peek', 'abcd1234', '--page', '2'],
      ['peek', 'abcd1234', '--transcript', '--page', '0'],
      ['peek', 'abcd1234', '--transcript', '--all'],
      ['peek', 'abcd1234', '--diff', '--tail', '5'],
      ['peek', 'abcd1234', '--diff=src/a.ts', 'extra'],
    ]) {
      expect(await runTaskCommand(bad, env, h.io)).toBe(1);
    }
    expect(h.calls).toHaveLength(0);
  });

  it('ask posts a non-blocking question to this run’s ask route and names the id to watch for', async () => {
    const h = harness({ status: 200, body: { requestId: 'abc-123' } });
    expect(await runTaskCommand(['ask', 'Postgres or SQLite?', '--option', 'Postgres', '--option', 'SQLite', '--timeout', '30'], env, h.io)).toBe(0);
    expect(h.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/ask');
    expect(JSON.parse(String(h.calls[0]?.init?.body))).toEqual({
      question: 'Postgres or SQLite?',
      options: [{ label: 'Postgres' }, { label: 'SQLite' }],
      timeoutMinutes: 30,
    });
    expect(h.out[0]).toContain('asked the user — question abc-123');
    expect(h.out[0]).toContain('Keep working');
  });

  it('ask refuses an empty question or an out-of-range timeout without calling the server', async () => {
    const h = harness({ status: 200, body: { requestId: 'x' } });
    expect(await runTaskCommand(['ask', '   '], env, h.io)).toBe(1);
    expect(h.err[0]).toContain('a question is required');
    expect(await runTaskCommand(['ask', 'why?', '--timeout', '0'], env, h.io)).toBe(1);
    expect(h.err[1]).toContain('--timeout must be 1-');
    expect(h.calls).toHaveLength(0);
  });

  it('ask surfaces the manager’s refusal (a second open question) as "ask refused"', async () => {
    const h = harness({ status: 409, body: { error: 'one open question per task — answer the current one first' } });
    expect(await runTaskCommand(['ask', 'and another thing?'], env, h.io)).toBe(1);
    expect(h.err[0]).toContain('ask refused — one open question per task');
  });

  it('memory add posts the lesson to this run’s memory route and reports the new size', async () => {
    const h = harness({ status: 200, body: { content: '- a lesson\n', bytes: 42, maxBytes: 3072, revision: 'abcd1234' } });
    expect(await runTaskCommand(['memory', 'add', 'build', 'the', 'server', 'first'], env, h.io)).toBe(0);
    expect(h.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/memory');
    expect(JSON.parse(String(h.calls[0]?.init?.body))).toEqual({ entry: 'build the server first' });
    expect(h.out[0]).toBe('memory now 42/3072 bytes');
  });

  it('memory refuses an empty lesson or a subcommand it does not answer, without calling the server', async () => {
    const h = harness({ status: 200, body: {} });
    expect(await runTaskCommand(['memory', 'add', '  '], env, h.io)).toBe(1);
    expect(h.err[0]).toContain('memory add needs a lesson');
    expect(await runTaskCommand(['memory', 'read'], env, h.io)).toBe(1);
    expect(h.err[1]).toContain('usage: onni task memory add');
    expect(await runTaskCommand(['memory'], env, h.io)).toBe(1);
    expect(h.calls).toHaveLength(0);
  });

  it('memory surfaces a full-memory refusal as "could not save memory"', async () => {
    const h = harness({ status: 409, body: { error: 'memory is full — ask the user to prune it in Settings' } });
    expect(await runTaskCommand(['memory', 'add', 'one more'], env, h.io)).toBe(1);
    expect(h.err[0]).toContain('could not save memory — memory is full');
  });

  it('list prints the tree this task belongs to, indented, with status, cost and verdicts', async () => {
    const h = harness({
      status: 200,
      body: [
        { id: 'root-0000', title: 'Root', status: 'running', costUsd: 1.5, dispatch: { rootRunId: 'root-0000' } },
        { id: 'run-1', title: 'Me', status: 'running', costUsd: 0.2, branch: 'onni/run1', dispatch: { rootRunId: 'root-0000', parentRunId: 'root-0000' } },
        { id: 'kid-0000', title: 'Kid', status: 'done', costUsd: 0.1, dispatch: { rootRunId: 'root-0000', parentRunId: 'run-1', kind: 'review', report: { status: 'done', verdict: 'approve' } } },
        { id: 'other', title: 'Unrelated', status: 'done' },
      ],
    });
    expect(await runTaskCommand(['list'], env, h.io)).toBe(0);
    expect(h.out).toEqual([
      'root-000  running $1.50  Root',
      '  run-1  running $0.20  Me  [onni/run1]',
      '    kid-0000  done $0.10  Kid → done (approve)',
    ]);
  });

  it('create --part carries the plan part id in the dispatch body', async () => {
    const h = harness({ status: 201, body: { id: 'child-1' } });
    expect(await runTaskCommand(['create', 'x', '--part', 'p1'], env, h.io)).toBe(0);
    expect(JSON.parse(String(h.calls[0]?.init?.body))).toEqual({ objective: 'x', partId: 'p1' });
  });

  it('plan show prints the plan header and one sanitized line per part', async () => {
    const h = harness({
      status: 200,
      body: {
        parts: [
          { id: 'p1', title: '## Parse the config\nnow', status: 'planned', worker: 'codex', after: ['p0'] },
          { id: 'p2', title: 'Wire the route', status: 'assigned', runId: 'abcd1234-0000' },
        ],
        updatedAt: '2026-11-03T10:00:00.000Z',
        revision: 'rev1',
      },
    });
    expect(await runTaskCommand(['plan', 'show'], env, h.io)).toBe(0);
    expect(h.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/plan');
    expect(h.calls[0]?.init?.method).toBe('GET');
    expect(h.out[0]).toBe('plan: 2 parts · revision rev1 · updated 2026-11-03T10:00:00.000Z');
    expect(h.out[1]).toBe('- [planned] p1: Parse the config now — worker: codex · after: p0');
    expect(h.out[2]).toBe('- [assigned] p2: Wire the route — run: abcd1234');
  });

  it('plan with no subcommand shows the plan, and an empty plan says how to start one', async () => {
    const h = harness({ status: 200, body: { parts: [], updatedAt: '', revision: '0' } });
    expect(await runTaskCommand(['plan'], env, h.io)).toBe(0);
    expect(h.out[0]).toBe('no plan yet — write one with: onni task plan set --json @plan.json');
  });

  it('plan set reads the current revision and then replaces every part', async () => {
    const h = sequence([
      { status: 200, body: { parts: [], updatedAt: '', revision: 'rev0' } },
      { status: 200, body: { parts: [{ id: 'p1', title: 'Ship it', status: 'planned' }], updatedAt: '2026-11-03T10:00:00.000Z', revision: 'rev1' } },
    ]);
    const parts = [{ id: 'p1', title: 'Ship it', status: 'planned' }];
    expect(await runTaskCommand(['plan', 'set', '--json', JSON.stringify(parts)], env, h.io)).toBe(0);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[0]?.init?.method).toBe('GET');
    expect(h.calls[1]?.init?.method).toBe('PUT');
    expect(JSON.parse(String(h.calls[1]?.init?.body))).toEqual({ parts, revision: 'rev0' });
    expect(h.out[0]).toBe('plan saved: 1 part · revision rev1');
  });

  it('plan set accepts an object with "parts" and a @file to avoid quoting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'onni-plan-cli-'));
    try {
      const file = join(dir, 'plan.json');
      const parts = [{ id: 'p1', title: 'Ship it', status: 'planned' }];
      writeFileSync(file, JSON.stringify({ parts }));
      const h = sequence([
        { status: 200, body: { parts: [], updatedAt: '', revision: 'rev0' } },
        { status: 200, body: { parts, updatedAt: '', revision: 'rev1' } },
      ]);
      expect(await runTaskCommand(['plan', 'set', '--json', `@${file}`], env, h.io)).toBe(0);
      expect(JSON.parse(String(h.calls[1]?.init?.body))).toEqual({ parts, revision: 'rev0' });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('plan set refuses bad JSON or a shape without a parts array, without calling the server', async () => {
    const h = sequence([{ status: 200, body: { parts: [], updatedAt: '', revision: '0' } }]);
    expect(await runTaskCommand(['plan', 'set', '--json', '{ nope'], env, h.io)).toBe(1);
    expect(h.err[0]).toContain('--json is not valid JSON');
    expect(await runTaskCommand(['plan', 'set', '--json', '{"parts": "x"}'], env, h.io)).toBe(1);
    expect(h.err[1]).toContain('the plan must be an array of parts');
    expect(await runTaskCommand(['plan', 'set'], env, h.io)).toBe(1);
    expect(h.err[2]).toContain('plan set needs --json');
    expect(h.calls).toHaveLength(0);
  });

  it('plan update PATCHes one part with its status and run', async () => {
    const h = harness({ status: 200, body: { parts: [{ id: 'p1', title: 'Ship it', status: 'done', runId: 'abcd1234-0000' }], updatedAt: '', revision: 'rev2' } });
    expect(await runTaskCommand(['plan', 'update', '--part', 'p1', '--status', 'done', '--run', 'abcd1234'], env, h.io)).toBe(0);
    expect(h.calls[0]?.url).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/plan/parts/p1');
    expect(h.calls[0]?.init?.method).toBe('PATCH');
    expect(JSON.parse(String(h.calls[0]?.init?.body))).toEqual({ status: 'done', runId: 'abcd1234' });
    expect(h.out[0]).toBe('plan part "p1" → [done]');
  });

  it('plan update refuses a missing part or nothing to change, without calling the server', async () => {
    const h = harness({ status: 200, body: { parts: [] } });
    expect(await runTaskCommand(['plan', 'update', '--status', 'done'], env, h.io)).toBe(1);
    expect(h.err[0]).toContain('plan update needs --part');
    expect(await runTaskCommand(['plan', 'update', '--part', 'p1'], env, h.io)).toBe(1);
    expect(h.err[1]).toContain('plan update needs --status and/or --run');
    expect(h.calls).toHaveLength(0);
  });

  it('plan surfaces a stale-revision refusal and an unknown subcommand', async () => {
    const stale = sequence([
      { status: 200, body: { parts: [], updatedAt: '', revision: 'rev0' } },
      { status: 409, body: { error: 'plan changed in another window' } },
    ]);
    expect(await runTaskCommand(['plan', 'set', '--json', '[]'], env, stale.io)).toBe(1);
    expect(stale.err[0]).toContain('could not save the plan — plan changed in another window');
    const unknown = harness({ status: 200, body: {} });
    expect(await runTaskCommand(['plan', 'nope'], env, unknown.io)).toBe(1);
    expect(unknown.err[0]).toContain('usage: onni task plan show');
    expect(unknown.calls).toHaveLength(0);
  });

  it('plan needs ONNI_TASK_ID like the other manager commands', async () => {
    const h = harness({ status: 200, body: {} });
    expect(await runTaskCommand(['plan', 'show'], { ONNI_API_URL: 'http://127.0.0.1:4321' }, h.io)).toBe(1);
    expect(h.err[0]).toContain('ONNI_TASK_ID is not set');
    expect(h.calls).toHaveLength(0);
  });
});
