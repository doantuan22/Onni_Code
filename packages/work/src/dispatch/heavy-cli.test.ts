import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { HeavyStatus } from '@onni/contract';
import { buildCommandLine, formatHeavyStatus, HEAVY_ACQUIRE_CHUNK_MS, HEAVY_RETRY_5XX_MS } from './heavy-cli.ts';
import { runTaskCommand, type TaskCliEnv, type TaskCliIo } from './task-cli.ts';

const env: TaskCliEnv = { ONNI_API_URL: 'http://127.0.0.1:4321', ONNI_PROJECT_ID: 'proj', ONNI_TASK_ID: 'run-1' };
const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>;

function harness(handler: FetchHandler) {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const out: string[] = [];
  const err: string[] = [];
  const io: TaskCliIo = {
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      let body: unknown;
      if (typeof init?.body === 'string') body = JSON.parse(init.body);
      calls.push({ url: String(url), method: init?.method ?? 'GET', body });
      return handler(String(url), init);
    }) as typeof fetch,
    log: (line) => out.push(line),
    error: (line) => err.push(line),
  };
  return { calls, out, err, io };
}

const nodeExit = (code: number) => [process.execPath, '-e', `process.exit(${code})`];

describe('onni task heavy -- <command>', () => {
  it('asks for a slot, runs the command with inherited stdio, releases, and returns its exit code', async () => {
    const h = harness((url) => {
      if (url.endsWith('/heavy/acquire')) return jsonResponse({ granted: true, leaseId: 'lease-1', limit: 2 });
      if (url.endsWith('/heavy/release')) return jsonResponse({ ok: true });
      return jsonResponse({ ok: true });
    });
    const command = nodeExit(7);
    const code = await runTaskCommand(['heavy', '--', ...command], env, h.io);
    expect(code).toBe(7);
    expect(h.calls[0]).toMatchObject({
      url: 'http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/heavy/acquire',
      method: 'POST',
      body: { command: buildCommandLine(command) },
    });
    const release = h.calls.find((call) => call.url.endsWith('/heavy/release'));
    expect(release).toMatchObject({ method: 'POST', body: { leaseId: 'lease-1' } });
    expect(h.err).toEqual([]);
  }, 30_000);

  it('never runs the command when the engine refuses a slot', async () => {
    const h = harness(() => jsonResponse({ error: 'heavy refused — this task is read-only — it may not run shell commands' }, 403));
    const code = await runTaskCommand(['heavy', '--', ...nodeExit(9)], env, h.io);
    expect(code).toBe(1);
    expect(code).not.toBe(9);
    expect(h.err.join('\n')).toMatch(/heavy refused/);
    expect(h.err.join('\n')).toContain('read-only');
    expect(h.calls).toHaveLength(1);
  }, 30_000);

  it('exits 75 with "slots busy: do other work and retry" after --wait seconds and does not run', async () => {
    const h = harness(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          if (signal?.aborted) fail();
          else signal?.addEventListener('abort', fail, { once: true });
        }),
    );
    const code = await runTaskCommand(['heavy', '--wait', '1', '--', ...nodeExit(42)], env, h.io);
    expect(code).toBe(75);
    expect(h.err).toEqual(['slots busy: do other work and retry']);
    expect(h.calls).toHaveLength(1);
  }, 30_000);

  it('polls in shorter requests when the long-poll chunk ends, and never runs uncounted', async () => {
    vi.useFakeTimers();
    try {
      let acquires = 0;
      const h = harness((url, init) => {
        if (url.endsWith('/heavy/acquire')) {
          acquires += 1;
          if (acquires === 1) {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
            });
          }
          return jsonResponse({ granted: true, leaseId: 'lease-poll', limit: 1 });
        }
        return jsonResponse({ ok: true });
      });
      const pending = runTaskCommand(['heavy', '--wait', '120', '--', ...nodeExit(8)], env, h.io);
      await vi.advanceTimersByTimeAsync(HEAVY_ACQUIRE_CHUNK_MS);
      vi.useRealTimers();
      expect(await pending).toBe(8);
      expect(acquires).toBe(2);
      const acquireBodies = h.calls.filter((call) => call.url.endsWith('/heavy/acquire')).map((call) => call.body as { waiterId?: string });
      expect(acquireBodies).toHaveLength(2);
      expect(acquireBodies[0]!.waiterId).toBeTruthy();
      expect(acquireBodies[1]!.waiterId).toBe(acquireBodies[0]!.waiterId);
      expect(h.calls.find((call) => call.url.endsWith('/heavy/release'))?.body).toEqual({ leaseId: 'lease-poll' });
      expect(h.err).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it('never runs the command on a 5xx: retries within --wait, then exits 75', async () => {
    const h = harness((url) => {
      if (url.endsWith('/heavy/acquire')) return jsonResponse({ error: 'engine unavailable' }, 503);
      return jsonResponse({ ok: true });
    });
    const code = await runTaskCommand(['heavy', '--wait', '1', '--', ...nodeExit(42)], env, h.io);
    expect(code).toBe(75);
    expect(h.err).toEqual(['slots busy: do other work and retry']);
    expect(h.calls.filter((call) => call.url.endsWith('/heavy/acquire')).length).toBeGreaterThanOrEqual(2);
    expect(h.err.join('\n')).not.toContain('running without a slot');
    expect(HEAVY_RETRY_5XX_MS).toBeLessThanOrEqual(1_000);
  }, 30_000);

  it('retries a 5xx within --wait and runs once a slot is granted', async () => {
    let acquires = 0;
    const h = harness((url) => {
      if (url.endsWith('/heavy/acquire')) {
        acquires += 1;
        return acquires === 1
          ? jsonResponse({ error: 'engine unavailable' }, 503)
          : jsonResponse({ granted: true, leaseId: 'lease-after-5xx', limit: 1 });
      }
      return jsonResponse({ ok: true });
    });
    const code = await runTaskCommand(['heavy', '--wait', '5', '--', ...nodeExit(7)], env, h.io);
    expect(code).toBe(7);
    expect(acquires).toBe(2);
    expect(h.err).toEqual([]);
    expect(h.calls.find((call) => call.url.endsWith('/heavy/release'))?.body).toEqual({ leaseId: 'lease-after-5xx' });
  }, 30_000);

  it('sends the faithful quoted argv form to the engine and executes the same text', async () => {
    const h = harness((url) => {
      if (url.endsWith('/heavy/acquire')) return jsonResponse({ granted: true, leaseId: 'lease-quote', limit: 1 });
      return jsonResponse({ ok: true });
    });
    const args = [process.execPath, '-e', 'process.exit(process.argv.slice(1).includes("a b") ? 0 : 9)', 'a b'];
    expect(await runTaskCommand(['heavy', '--', ...args], env, h.io)).toBe(0);
    const acquire = h.calls.find((call) => call.url.endsWith('/heavy/acquire'));
    expect((acquire?.body as { command: string }).command).toBe(buildCommandLine(args));
    expect((acquire?.body as { command: string }).command).not.toBe(args.join(' '));
    expect(buildCommandLine(['npm', 'test'], 'win32')).toBe('npm test');
    expect(buildCommandLine(['npm', 'test'], 'linux')).toBe('npm test');
    expect(buildCommandLine(['node', '-e', 'a "b"'], 'win32')).toBe('node -e "a \\"b\\""');
  }, 30_000);

  it.skipIf(process.platform !== 'win32')('preserves Windows argv through real node and npm launches', async () => {
    vi.stubEnv('REVIEW_SAMPLE', 'blue');
    const values = ['--match="foo|bar"', '%REVIEW_SAMPLE%', 'a"b^c"d', 'two words', ''];
    vi.stubEnv('EXPECTED_ARGS', JSON.stringify(values));
    try {
      const h = harness(() => jsonResponse({}));
      const args = [
        'node',
        '-e',
        `const a = JSON.stringify(process.argv.slice(1)); console.log(a); process.exit(a === process.env.EXPECTED_ARGS ? 0 : 9)`,
        '--', ...values,
      ];
      const code = await runTaskCommand(['heavy', '--', ...args], { ...env, ONNI_HEAVY_ACTIVE: '1' }, h.io);
      expect(code).toBe(0);
      expect(buildCommandLine(args, 'win32')).toContain('"%REVIEW_SAMPLE%"');
      for (const program of ['npm', 'npx']) {
        expect(await runTaskCommand(['heavy', '--', program, '--version'], { ...env, ONNI_HEAVY_ACTIVE: '1' }, h.io)).toBe(0);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it.skipIf(process.platform !== 'win32')('refuses unsafe arguments for unresolved Windows batch files', async () => {
    const h = harness(() => jsonResponse({}));
    const dir = mkdtempSync(join(tmpdir(), 'heavy batch-'));
    try {
      const batch = join(dir, 'opaque.cmd');
      writeFileSync(batch, '@exit /b 7\r\n');
      const run = (arg: string) => runTaskCommand(['heavy', '--', batch, arg], { ...env, ONNI_HEAVY_ACTIVE: '1' }, h.io);
      expect(await run('two words')).toBe(7);
      expect(await run('--match="foo|bar"')).toBe(2);
      expect(h.err.join(' ')).toContain('Windows batch file');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('heartbeats with the command and stops the child tree when the engine answers that the run ended', async () => {
    vi.useFakeTimers();
    try {
      const h = harness((url) => {
        if (url.endsWith('/heavy/acquire')) return jsonResponse({ granted: true, leaseId: 'lease-beat', limit: 1 });
        if (url.endsWith('/heavy/heartbeat')) return jsonResponse({ ok: false, ended: true });
        return jsonResponse({ ok: true });
      });
      const args = [process.execPath, '-e', 'setTimeout(() => {}, 30000)'];
      const pending = runTaskCommand(['heavy', '--', ...args], env, h.io);
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(10_000);
      vi.useRealTimers();
      const code = await pending;
      expect(code).not.toBe(0);
      const beat = h.calls.find((call) => call.url.endsWith('/heavy/heartbeat'));
      expect(beat?.body).toMatchObject({ leaseId: 'lease-beat', command: buildCommandLine(args) });
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it('keeps the child running on a failed heartbeat and on an unknown lease', async () => {
    vi.useFakeTimers();
    try {
      let beats = 0;
      const h = harness((url) => {
        if (url.endsWith('/heavy/acquire')) return jsonResponse({ granted: true, leaseId: 'lease-net', limit: 1 });
        if (url.endsWith('/heavy/heartbeat')) {
          beats += 1;
          if (beats > 1) return jsonResponse({ ok: false });
          return Promise.reject(new TypeError('fetch failed'));
        }
        return jsonResponse({ ok: true });
      });
      const pending = runTaskCommand(['heavy', '--', process.execPath, '-e', 'setTimeout(() => process.exit(4), 1000)'], env, h.io);
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(20_000);
      vi.useRealTimers();
      expect(await pending).toBe(4);
      expect(beats).toBeGreaterThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it('keeps polling across chunk boundaries and exits 75 when --wait runs out', async () => {
    vi.useFakeTimers();
    try {
      let acquires = 0;
      const h = harness((url, init) => {
        if (url.endsWith('/heavy/acquire')) {
          acquires += 1;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
          });
        }
        return jsonResponse({ ok: true });
      });
      const pending = runTaskCommand(['heavy', '--wait', '65', '--', ...nodeExit(42)], env, h.io);
      await vi.advanceTimersByTimeAsync(65_000);
      expect(await pending).toBe(75);
      expect(acquires).toBe(2);
      expect(h.err).toEqual(['slots busy: do other work and retry']);
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it('nested heavy (env marker) runs the command directly and never asks the engine', async () => {
    const h = harness(() => {
      throw new Error('the engine must not be asked for a nested heavy command');
    });
    const code = await runTaskCommand(['heavy', '--', ...nodeExit(5)], { ...env, ONNI_HEAVY_ACTIVE: '1' }, h.io);
    expect(code).toBe(5);
    expect(h.calls).toHaveLength(0);
    expect(h.out).toEqual([]);
  }, 30_000);

  it('warns and runs anyway when the engine is unreachable or no cockpit address exists', async () => {
    const unreachable = harness(() => {
      throw new TypeError('fetch failed');
    });
    const code = await runTaskCommand(['heavy', '--', ...nodeExit(3)], env, unreachable.io);
    expect(code).toBe(3);
    expect(unreachable.calls).toHaveLength(1);
    expect(unreachable.err.join('\n')).toContain('running without a slot');

    const noCockpit = harness(() => jsonResponse({}));
    expect(await runTaskCommand(['heavy', '--', ...nodeExit(4)], {}, noCockpit.io)).toBe(4);
    expect(noCockpit.calls).toHaveLength(0);
    expect(noCockpit.err.join('\n')).toContain('running without a slot');

    const noTaskId = harness(() => jsonResponse({}));
    expect(await runTaskCommand(['heavy', '--', ...nodeExit(6)], { ONNI_API_URL: 'http://127.0.0.1:4321' }, noTaskId.io)).toBe(6);
    expect(noTaskId.calls).toHaveLength(0);
  }, 30_000);

  it('prints usage for a missing command or unknown flag', async () => {
    const h = harness(() => jsonResponse({}));
    expect(await runTaskCommand(['heavy'], env, h.io)).toBe(2);
    expect(await runTaskCommand(['heavy', '--'], env, h.io)).toBe(2);
    expect(await runTaskCommand(['heavy', '--bogus', '--', 'echo', 'x'], env, h.io)).toBe(1);
    expect(h.err.join('\n')).toContain('usage: onni task heavy [--wait <seconds>] -- <command>');
    expect(h.calls).toHaveLength(0);
  });
});

describe('onni task heavy --status / --first', () => {
  const status: HeavyStatus = {
    limit: 2,
    holders: [
      { id: 'l1', runId: 'ab12cd34-0000', title: 'Fix the bug', command: 'npm test', since: 1_000_000, kind: 'cli' },
      { id: 'l2', runId: 'mgr1', title: 'Manager', command: 'verify ef56a7b8', since: 1_000_000, kind: 'engine' },
    ],
    queue: [
      { id: 'w1', runId: 'ef56a7b8-0000', title: 'Write docs', command: 'npm run build', since: 950_000, kind: 'cli', retained: false },
      { id: 'w2', runId: '99999999-0000', title: 'Dead waiter', command: 'npm run lint', since: 900_000, kind: 'cli', retained: true },
    ],
  };

  it('formats limit, holders, and the queue with worker titles and retention', () => {
    const text = formatHeavyStatus(status, 1_012_000);
    expect(text).toBe([
      'heavy slots: 2 of 2 in use',
      'holders:',
      '  - ab12cd34 "Fix the bug" — npm test (12s)',
      '  - mgr1 "Manager" — verify ef56a7b8 (12s)',
      'queue:',
      '  1. ef56a7b8 "Write docs" — npm run build (1m02s)',
      '  2. 99999999 "Dead waiter" — npm run lint (1m52s) (retained)',
    ].join('\n'));
    expect(formatHeavyStatus({ limit: 1, holders: [], queue: [] }, 0)).toBe('heavy slots: 0 of 1 in use\nholders: none\nqueue: empty');
  });

  it('--status asks the engine for the queue view and prints it', async () => {
    const h = harness(() => jsonResponse(status));
    expect(await runTaskCommand(['heavy', '--status'], env, h.io)).toBe(0);
    expect(h.calls).toEqual([{
      url: 'http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/heavy/status',
      method: 'GET',
      body: undefined,
    }]);
    const output = h.out.join('\n');
    expect(output).toContain('heavy slots: 2 of 2 in use');
    expect(output).toContain('Fix the bug');
    expect(output).toContain('Write docs');
    expect(output).toContain('(retained)');
  });

  it('--status without a cockpit or task id explains what is missing', async () => {
    const h = harness(() => jsonResponse(status));
    expect(await runTaskCommand(['heavy', '--status'], {}, h.io)).toBe(1);
    expect(h.err.join('\n')).toContain('needs the cockpit');
    const noId = harness(() => jsonResponse(status));
    expect(await runTaskCommand(['heavy', '--status'], { ONNI_API_URL: 'http://127.0.0.1:4321' }, noId.io)).toBe(1);
    expect(noId.err.join('\n')).toContain('ONNI_TASK_ID');
  });

  it('--first posts the target through the manager’s run and prints the outcome', async () => {
    const h = harness(() => jsonResponse({ targetId: 'worker-2222', moved: 1 }));
    expect(await runTaskCommand(['heavy', '--first', 'worker-2'], env, h.io)).toBe(0);
    expect(h.calls).toEqual([{
      url: 'http://127.0.0.1:4321/api/v1/p/proj/runs/run-1/heavy/first',
      method: 'POST',
      body: { target: 'worker-2' },
    }]);
    expect(h.out[0]).toContain('moved worker worker-2 to the front');

    const none = harness(() => jsonResponse({ targetId: 'worker-2222', moved: 0 }));
    expect(await runTaskCommand(['heavy', '--first', 'worker-2'], env, none.io)).toBe(0);
    expect(none.out[0]).toContain('is not waiting for a heavy slot');

    const refused = harness(() => jsonResponse({ error: 'only the manager of a manager–worker task can reorder the heavy-command queue' }, 403));
    expect(await runTaskCommand(['heavy', '--first', 'worker-2'], env, refused.io)).toBe(1);
    expect(refused.err.join('\n')).toContain('only the manager');

    const missing = harness(() => jsonResponse({}));
    expect(await runTaskCommand(['heavy', '--first'], env, missing.io)).toBe(1);
    expect(missing.calls).toHaveLength(0);
  });
});
