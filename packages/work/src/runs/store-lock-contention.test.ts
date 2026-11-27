import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir, hostname, uptime } from 'node:os';
import { join, basename } from 'node:path';
import { threadId } from 'node:worker_threads';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RunStore } from './store.ts';

const renameFailure = vi.hoisted(() => ({ suffix: '' }));
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return {
    ...original,
    renameSync: (...args: Parameters<typeof original.renameSync>) => {
      if (renameFailure.suffix && String(args[1]).endsWith(renameFailure.suffix)) {
        throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
      }
      return original.renameSync(...args);
    },
  };
});

let directory: string;
let ticket: string;

beforeEach(() => {
  renameFailure.suffix = '';
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(Atomics, 'wait').mockImplementation(() => { throw new Error('synchronous lock wait'); });
  directory = mkdtempSync(join(tmpdir(), 'onni-index-contention-'));
  const tickets = join(directory, 'runs', '.index-writers');
  mkdirSync(tickets, { recursive: true });
  ticket = join(tickets, `${process.pid}-${threadId + 1}-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.ticket`);
  writeFileSync(ticket, JSON.stringify({ n: 0, host: hostname() + '-peer', boot: '~' + Math.round(Date.now() / 1000 - uptime()) }));
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

it('rejects a contended strict creation without waiting or acknowledging it', () => {
  const store = RunStore.open(directory, { keepLive: true });
  const run = store.createRun({ title: 'strict', workflow: 'test', task: 'strict', steps: [] });

  expect(() => store.flushCreatedRun(run)).toThrow(/Could not persist.*Run-index writer busy.*Retry the launch/);
  expect(store.getRun(run.id)).toBeUndefined();
  expect(Atomics.wait).not.toHaveBeenCalled();
  expect(readdirSync(join(directory, 'runs', '.index-writers'))).toEqual([basename(ticket)]);
});

it.each(['flush', 'debounce'])('retries a contended %s on a timer and persists after release', async (operation) => {
  const store = RunStore.open(directory, { keepLive: true });
  const run = store.createRun({ title: 'retained', workflow: 'test', task: 'retained', steps: [] });

  if (operation === 'flush') store.flush();
  else await vi.advanceTimersByTimeAsync(1_000);
  expect(store.getRun(run.id)).toBe(run);
  expect(Atomics.wait).not.toHaveBeenCalled();
  rmSync(ticket);
  await vi.advanceTimersByTimeAsync(1_000);

  expect(JSON.parse(readFileSync(join(directory, 'runs.json'), 'utf8')).map((record: { id: string }) => record.id)).toContain(run.id);
  expect(readdirSync(join(directory, 'runs', '.index-writers'))).toEqual([]);
});

it('keeps an ordinary retry scheduled when a later strict creation is rejected', async () => {
  const store = RunStore.open(directory, { keepLive: true });
  const ordinary = store.createRun({ title: 'ordinary', workflow: 'test', task: 'retained', steps: [] });
  store.flush();
  const strict = store.createRun({ title: 'strict', workflow: 'test', task: 'rejected', steps: [] });

  expect(() => store.flushCreatedRun(strict)).toThrow(/Run-index writer busy.*Retry/);
  rmSync(ticket);
  await vi.advanceTimersByTimeAsync(1_000);

  expect(JSON.parse(readFileSync(join(directory, 'runs.json'), 'utf8')).map((record: { id: string }) => record.id)).toEqual([ordinary.id]);
});

it.each(['.ticket', 'runs.json'])('retries a sharing violation on %s without blocking or replacing the last snapshot', async (suffix) => {
  rmSync(ticket);
  const store = RunStore.open(directory, { keepLive: true });
  const run = store.createRun({ title: 'before', workflow: 'test', task: 'retained', steps: [] });
  store.flush({ throwOnError: true });
  store.updateRun(run.id, { title: 'after' });
  renameFailure.suffix = suffix;

  store.flush();
  expect(JSON.parse(readFileSync(join(directory, 'runs.json'), 'utf8'))[0].title).toBe('before');
  expect(Atomics.wait).not.toHaveBeenCalled();
  renameFailure.suffix = '';
  await vi.advanceTimersByTimeAsync(1_000);

  expect(JSON.parse(readFileSync(join(directory, 'runs.json'), 'utf8'))[0].title).toBe('after');
  if (process.platform !== 'win32') expect(statSync(join(directory, 'runs.json')).mode & 0o777).toBe(0o600);
});

