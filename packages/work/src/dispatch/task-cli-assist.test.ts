import { describe, expect, it } from 'vitest';
import { runTaskCommand, type TaskCliIo } from './task-cli.ts';

const env = { ONNI_API_URL: 'http://127.0.0.1:4321/', ONNI_PROJECT_ID: 'proj', ONNI_TASK_ID: 'run-1' };
const base = 'http://127.0.0.1:4321/api/v1/p/proj/runs/run-1';

function sequence(replies: Array<{ status: number; body: unknown }>) {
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
}

const request = (extra: Record<string, unknown> = {}) => ({
  id: 'abcd1234', workerId: 'w-1', kind: 'question', state: 'open', text: 'which db?', askedAt: '2026-12-01T00:00:00.000Z', ...extra,
});

describe('onni task manager assist', () => {
  it('ask-manager records the question, waits, and prints the answer', async () => {
    const h = sequence([
      { status: 200, body: { request: request() } },
      { status: 200, body: { request: request({ state: 'answered', answer: 'use sqlite' }) } },
    ]);
    expect(await runTaskCommand(['ask-manager', 'which', 'db?', '--wait', '5'], env, h.io)).toBe(0);
    expect(h.calls[0]?.url).toBe(`${base}/assist`);
    expect(JSON.parse(String(h.calls[0]?.init?.body))).toEqual({ text: 'which db?' });
    expect(h.calls[1]?.url).toBe(`${base}/assist/abcd1234?waitSeconds=5`);
    expect(h.out.at(-1)).toBe('use sqlite');
  });

  it('ask-manager --run sends the command and prints its result; a failed run exits non-zero', async () => {
    const h = sequence([
      { status: 200, body: { request: request({ kind: 'run', command: 'npm test' }) } },
      { status: 200, body: { request: request({ kind: 'run', command: 'npm test', state: 'failed', result: { exitCode: 1, timedOut: false, durationMs: 5, output: 'boom' } }) } },
    ]);
    expect(await runTaskCommand(['ask-manager', 'need tests', '--run', 'npm test'], env, h.io)).toBe(3);
    expect(JSON.parse(String(h.calls[0]?.init?.body))).toEqual({ text: 'need tests', command: 'npm test' });
    expect(h.out.join(' ')).toContain('exit code: 1');
    expect(h.out.at(-1)).toBe('boom');
  });

  it('an unanswered request tells the worker how to keep waiting, and --check does not create a new one', async () => {
    const h = sequence([{ status: 200, body: { request: request() } }]);
    expect(await runTaskCommand(['ask-manager', '--check', 'abcd1234', '--wait', '0'], env, h.io)).toBe(0);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.url).toBe(`${base}/assist/abcd1234?waitSeconds=0`);
    expect(h.out[0]).toContain('onni task ask-manager --check abcd1234');
  });

  it('rejects bad local arguments without calling the server, and shows a refusal', async () => {
    const h = sequence([{ status: 409, body: { error: 'manager assist is off' } }]);
    expect(await runTaskCommand(['ask-manager'], env, h.io)).toBe(1);
    expect(await runTaskCommand(['ask-manager', 'q', '--wait', '500'], env, h.io)).toBe(1);
    expect(h.calls).toHaveLength(0);
    expect(await runTaskCommand(['ask-manager', 'q'], env, h.io)).toBe(1);
    expect(h.err.at(-1)).toContain('manager assist is off');
  });

  it('the manager lists, answers and approves through the assist routes', async () => {
    const list = sequence([{ status: 200, body: { requests: [request({ kind: 'run', command: 'npm test' })] } }]);
    expect(await runTaskCommand(['requests'], env, list.io)).toBe(0);
    expect(list.calls[0]?.url).toBe(`${base}/assist`);
    expect(list.out.join(' ')).toContain('command: npm test');

    const answer = sequence([{ status: 200, body: { request: request({ state: 'declined' }) } }]);
    expect(await runTaskCommand(['answer', 'abcd1234', '--decline'], env, answer.io)).toBe(0);
    expect(answer.calls[0]?.url).toBe(`${base}/assist/abcd1234/answer`);
    expect(JSON.parse(String(answer.calls[0]?.init?.body))).toEqual({ decline: true });
    expect(await runTaskCommand(['answer', 'abcd1234'], env, answer.io)).toBe(1);

    const approve = sequence([{ status: 200, body: { request: request({ kind: 'run', command: 'npm test', state: 'ran', result: { exitCode: 0, timedOut: false, durationMs: 5, output: 'ok' } }) } }]);
    expect(await runTaskCommand(['approve', 'abcd1234'], env, approve.io)).toBe(0);
    expect(approve.calls[0]?.url).toBe(`${base}/assist/abcd1234/approve`);
    expect(approve.calls[0]?.init?.method).toBe('POST');
  });
});

describe('onni task exchange and decision flags', () => {
  const sent = (call: { init?: RequestInit } | undefined) => JSON.parse(String(call?.init?.body)) as Record<string, unknown>;

  it('sends a proposal and returns at once when nothing is blocked', async () => {
    const h = sequence([{ status: 200, body: { request: request({ kind: 'proposal' }) } }]);
    expect(await runTaskCommand(['ask-manager', 'two ways', '--kind', 'proposal', '--option', 'a: one file', '--option', 'b: a folder', '--recommend', 'a'], env, h.io)).toBe(0);
    expect(h.calls).toHaveLength(1);
    expect(sent(h.calls[0])).toEqual({ text: 'two ways', kind: 'proposal', options: [{ id: 'a', title: 'one file' }, { id: 'b', title: 'a folder' }], recommendation: 'a' });
    expect(h.out.join('\n')).toContain('Keep working');
  });

  it('exits non-zero when the item expired unanswered', async () => {
    const h = sequence([
      { status: 200, body: { request: request() } },
      { status: 200, body: { request: request({ state: 'expired', answer: 'Your manager did not answer in time.' }) } },
    ]);
    expect(await runTaskCommand(['ask-manager', 'which db?', '--blocking'], env, h.io)).toBe(3);
  });

  it('answers a proposal by option and judges criteria on a decision', async () => {
    const answered = sequence([{ status: 200, body: { request: request({ state: 'answered' }) } }]);
    expect(await runTaskCommand(['answer', 'abcd1234', '--option', 'b'], env, answered.io)).toBe(0);
    expect(sent(answered.calls[0])).toEqual({ option: 'b' });
    const decided = sequence([{ status: 200, body: { targetId: 'w-1', decision: 'accept', at: 'x', advice: 'Consider an independent review' } }]);
    expect(await runTaskCommand(['decide', 'w-1', 'accept', '--note', 'read the diff by hand', '--criterion', '1=met: ran the test', '--criterion', '2=unchecked'], env, decided.io)).toBe(0);
    expect(sent(decided.calls[0]).criteria).toEqual([{ n: 1, state: 'met', how: 'ran the test' }, { n: 2, state: 'unchecked' }]);
    expect(decided.out.join('\n')).toContain('independent review');
    expect(await runTaskCommand(['decide', 'w-1', 'accept', '--note', 'read the diff by hand', '--criterion', 'done'], env, decided.io)).not.toBe(0);
  });
});
