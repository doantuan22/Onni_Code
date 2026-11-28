import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { discoverCodexModels } from './codex-model-catalog.ts';

const fixtures = fileURLToPath(new URL('__fixtures__/codex/', import.meta.url));

function fixture(name: string): unknown[] {
  return readFileSync(`${fixtures}${name}.ndjson`, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as unknown);
}

function fakeChild(responses: unknown[] = [], startupStderr = ''): {
  child: ChildProcessWithoutNullStreams;
  requests: Array<Record<string, unknown>>;
  emitExit(code: number): void;
} {
  const process = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough({ highWaterMark: 64 });
  const requests: Array<Record<string, unknown>> = [];
  const queued = [...responses];
  let input = '';
  stdin.setEncoding('utf8');
  stdin.on('data', (chunk: string) => {
    input += chunk;
    let newline: number;
    while ((newline = input.indexOf('\n')) >= 0) {
      const line = input.slice(0, newline);
      input = input.slice(newline + 1);
      if (!line) continue;
      requests.push(JSON.parse(line) as Record<string, unknown>);
      const response = queued.shift();
      if (response !== undefined) queueMicrotask(() => {
        const send = () => { stdout.write(`${JSON.stringify(response)}\n`); };
        if (startupStderr) {
          const diagnostics = startupStderr;
          startupStderr = '';
          // Startup cannot answer initialize until its diagnostic write has drained.
          stderr.write(diagnostics, (error) => { if (!error) send(); });
        } else {
          send();
        }
      });
    }
  });
  Object.assign(process, {
    stdin,
    stdout,
    stderr,
    exitCode: null,
    killed: false,
    kill: () => true,
    pid: 123,
  });
  return {
    child: process as unknown as ChildProcessWithoutNullStreams,
    requests,
    emitExit(code: number) {
      Object.assign(process, { exitCode: code });
      process.emit('exit', code);
      stdout.end();
    },
  };
}

describe('Codex model discovery', () => {
  it('drains startup stderr before the CLI can answer initialize', async () => {
    const fake = fakeChild([
      { id: 1, result: {} },
      { id: 2, result: { data: [{ model: 'gpt-test' }], nextCursor: null } },
    ], 'startup warning\n'.repeat(256));
    try {
      await expect(discoverCodexModels({ cwd: '/repo', timeoutMs: 1_000, spawn: () => fake.child }))
        .resolves.toEqual([{ id: 'gpt-test', label: 'gpt-test', description: '' }]);
      expect(fake.child.stderr.readableLength).toBe(0);
    } finally {
      fake.emitExit(0);
      fake.child.stderr.destroy();
    }
  });

  it('ignores stderr stream errors during discovery teardown', async () => {
    const fake = fakeChild([{ id: 1, result: {} }, { id: 2, result: { data: [] } }]);
    try {
      await expect(discoverCodexModels({ cwd: '/repo', spawn: () => fake.child })).resolves.toEqual([]);
      expect(() => fake.child.stderr.emit('error', new Error('diagnostic pipe failed'))).not.toThrow();
    } finally {
      fake.emitExit(0);
      fake.child.stderr.destroy();
    }
  });

  it('validates a wire response and keeps the first visible, non-blank model in server order', async () => {
    const fake = fakeChild(fixture('model-list-success'));
    await expect(discoverCodexModels({ cwd: '/repo', spawn: () => fake.child })).resolves.toEqual([
      { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', description: 'Frontier coding model' },
      { id: 'gpt-5.4-mini', label: 'gpt-5.4-mini', description: 'Fast model' },
    ]);
    expect(fake.requests).toEqual([
      expect.objectContaining({ id: 1, method: 'initialize' }),
      { method: 'initialized', params: {} },
      { id: 2, method: 'model/list', params: { cursor: null, includeHidden: false } },
    ]);
  });

  it('follows every pagination cursor without reordering pages', async () => {
    const fake = fakeChild(fixture('model-list-pagination'));
    await expect(discoverCodexModels({ cwd: '/repo', spawn: () => fake.child })).resolves.toEqual([
      { id: 'first', label: 'First', description: 'First page' },
      { id: 'second', label: 'Second', description: 'Second page' },
    ]);
    expect(fake.requests.at(-1)).toEqual({
      id: 3,
      method: 'model/list',
      params: { cursor: 'page-2', includeHidden: false },
    });
  });

  it('rejects an old app-server without model/list', async () => {
    const fake = fakeChild([
      { id: 1, result: {} },
      { id: 2, error: { code: -32601, message: 'Method not found' } },
    ]);
    await expect(discoverCodexModels({ cwd: '/repo', spawn: () => fake.child })).rejects.toThrow('Method not found');
  });

  it('rejects malformed model pages and malformed NDJSON', async () => {
    const invalidPage = fakeChild([{ id: 1, result: {} }, { id: 2, result: { data: [{ model: 42 }] } }]);
    await expect(discoverCodexModels({ cwd: '/repo', spawn: () => invalidPage.child })).rejects.toThrow('malformed model data');

    const invalidJson = fakeChild([{ id: 1, result: {} }]);
    invalidJson.child.stdin.on('data', () => queueMicrotask(() => (invalidJson.child.stdout as PassThrough).write('{broken\n')));
    await expect(discoverCodexModels({ cwd: '/repo', spawn: () => invalidJson.child })).rejects.toThrow('malformed NDJSON');
  });

  it('rejects cursor loops instead of returning an incomplete catalog', async () => {
    const fake = fakeChild([
      { id: 1, result: {} },
      { id: 2, result: { data: [], nextCursor: 'again' } },
      { id: 3, result: { data: [], nextCursor: 'again' } },
    ]);
    await expect(discoverCodexModels({ cwd: '/repo', spawn: () => fake.child })).rejects.toThrow('cursor loop');
  });

  it('rejects oversized catalogs and excessive pagination', async () => {
    const tooMany = fakeChild([
      { id: 1, result: {} },
      {
        id: 2,
        result: {
          data: Array.from({ length: 501 }, (_, index) => ({ model: `model-${index}` })),
          nextCursor: null,
        },
      },
    ]);
    await expect(discoverCodexModels({ cwd: '/repo', spawn: () => tooMany.child })).rejects.toThrow('size limit');

    const tooManyPages = fakeChild([
      { id: 1, result: {} },
      ...Array.from({ length: 25 }, (_, index) => ({
        id: index + 2,
        result: { data: [], nextCursor: `page-${index + 2}` },
      })),
    ]);
    await expect(discoverCodexModels({ cwd: '/repo', spawn: () => tooManyPages.child })).rejects.toThrow('page limit');
  });

  it('accepts a healthy catalog after a startup longer than five seconds', async () => {
    vi.useFakeTimers();
    const fake = fakeChild();
    try {
      const result = discoverCodexModels({ cwd: '/repo', spawn: () => fake.child })
        .then((models) => ({ models }), (error: Error) => ({ error: error.message }));
      setTimeout(() => (fake.child.stdout as PassThrough).write(`${JSON.stringify({ id: 1, result: {} })}\n`), 6_000);
      setTimeout(() => (fake.child.stdout as PassThrough).write(`${JSON.stringify({
        id: 2, result: { data: [{ model: 'gpt-test' }], nextCursor: null },
      })}\n`), 7_000);

      await vi.advanceTimersByTimeAsync(7_000);
      expect(await result).toEqual({ models: [{ id: 'gpt-test', label: 'gpt-test', description: '' }] });
    } finally {
      fake.emitExit(0);
      vi.useRealTimers();
    }
  });

  it('honors an explicit timeout instead of the default discovery budget', async () => {
    vi.useFakeTimers();
    const fake = fakeChild();
    try {
      const result = discoverCodexModels({ cwd: '/repo', timeoutMs: 10, spawn: () => fake.child })
        .catch((error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(10);
      expect(await result).toBe('Codex model discovery timed out');
    } finally {
      fake.emitExit(0);
      vi.useRealTimers();
    }
  });

  it('rejects when the child exits while a request is pending', async () => {
    const fake = fakeChild();
    const discovery = discoverCodexModels({ cwd: '/repo', spawn: () => fake.child });
    queueMicrotask(() => fake.emitExit(7));
    await expect(discovery).rejects.toThrow('exited (7)');
  });
});
