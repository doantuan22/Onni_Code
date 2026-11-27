import type { ChildProcess, ExecFileOptions } from 'node:child_process';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { collectChanges, FILE_CONTENT_CAP, readImageAtRev } from './git-changes.ts';

const state = vi.hoisted(() => ({
  calls: [] as Array<{ args: string[]; options: ExecFileOptions }>,
  hang: '',
  children: [] as ChildProcess[],
}));

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return {
    execFile: (
      _file: string,
      args: string[],
      options: ExecFileOptions,
      callback: (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void,
    ) => {
      state.calls.push({ args, options });
      if (state.hang === 'process' && args[0] === 'add') {
        const child = original.execFile(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { ...options, cwd: process.cwd() }, callback);
        state.children.push(child);
        return child;
      }
      if (state.hang === args[0] || (state.hang === 'blob' && args[1] === 'blob')) {
        const abort = () => callback(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }), '', '');
        if (options.signal?.aborted) abort();
        else options.signal?.addEventListener('abort', abort, { once: true });
        return;
      }
      if (args[0] === 'cat-file') callback(null, args[1] === '-s' ? '3' : Buffer.from('png'), '');
      else callback(null, '', '');
    },
  };
});

beforeEach(() => {
  state.calls.length = 0;
  state.hang = '';
});
afterEach(() => {
  for (const child of state.children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  vi.restoreAllMocks();
});

it('bounds every Changes subprocess and shares one deadline across the read', async () => {
  await collectChanges('unused', 'main');

  expect(state.calls.length).toBeGreaterThan(3);
  const signal = state.calls[0]!.options.signal;
  expect(signal).toBeInstanceOf(AbortSignal);
  for (const { options } of state.calls) {
    expect(options).toMatchObject({ timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024 });
    expect(options.signal).toBe(signal);
  }
});

it('refuses an already cancelled Changes read without starting Git', async () => {
  const controller = new AbortController();
  controller.abort();

  await expect(collectChanges('unused', 'main', { signal: controller.signal })).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/abort/i) });
  expect(state.calls).toEqual([]);
});

it('expires a stalled Changes read and does not start subsequent subprocesses', async () => {
  state.hang = 'add';
  const result = collectChanges('unused', 'main', { timeoutMs: 20 });
  expect(state.calls[0]!.options.signal).toBeInstanceOf(AbortSignal);

  await expect(result).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/timed out/i) });
  expect(state.calls).toHaveLength(1);
}, 2_000);

it('deduplicates concurrent reads for the same Changes snapshot', async () => {
  state.hang = 'add';
  const firstController = new AbortController();
  const secondController = new AbortController();
  const first = collectChanges('unused', 'main', { timeoutMs: 30, signal: firstController.signal });
  const second = collectChanges('unused', 'main', { timeoutMs: 30, signal: secondController.signal });
  expect(state.calls).toHaveLength(1);

  secondController.abort();
  await expect(second).resolves.toMatchObject({ ok: false, error: 'Git command aborted' });
  await expect(first).resolves.toMatchObject({ ok: false, error: 'Git command timed out; retry the Changes read' });
  expect(state.calls).toHaveLength(1);
}, 2_000);

it('terminates the subprocess it starts when a Changes deadline expires', async () => {
  state.hang = 'process';

  await expect(collectChanges('unused', 'main', { timeoutMs: 100 })).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/timed out/i) });
  const child = state.children[0]!;
  expect(child.pid).toBeGreaterThan(0);
  await vi.waitFor(() => expect(child.exitCode !== null || child.signalCode !== null).toBe(true), { timeout: 1_000 });
  expect(state.calls).toHaveLength(1);
}, 2_000);

it('bounds image metadata and binary blob reads with the same deadline', async () => {
  await expect(readImageAtRev('unused', 'a'.repeat(40), 'image.png')).resolves.toMatchObject({ kind: 'ok', bytes: Buffer.from('png') });

  expect(state.calls).toHaveLength(2);
  expect(state.calls[0]!.options.signal).toBeInstanceOf(AbortSignal);
  expect(state.calls[1]!.options).toMatchObject({ timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: FILE_CONTENT_CAP + 1, signal: state.calls[0]!.options.signal });
});

it('cancels a stalled image blob and returns a readable failure', async () => {
  state.hang = 'blob';
  const controller = new AbortController();
  const result = readImageAtRev('unused', 'a'.repeat(40), 'image.png', { signal: controller.signal });
  await vi.waitFor(() => expect(state.calls).toHaveLength(2), { timeout: 500 });
  expect(state.calls[1]!.options.signal).toBeInstanceOf(AbortSignal);
  controller.abort();

  await expect(result).resolves.toMatchObject({ kind: 'refused', error: expect.stringMatching(/abort/i) });
});

