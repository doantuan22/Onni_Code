import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ exec: vi.fn(), spawn: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const execFile = (...args: unknown[]) => {
    calls.exec(...args);
    const callback = args.at(-1) as (error: null, stdout: string, stderr: string) => void;
    callback(null, '1.2.3\n', '');
  };
  Object.defineProperty(execFile, promisify.custom, {
    value: async (...args: unknown[]) => {
      calls.exec(...args);
      return { stdout: '1.2.3\n', stderr: '' };
    },
  });
  return {
    ...actual,
    execFile,
    spawn: (...args: unknown[]) => {
      calls.spawn(...args);
      throw new Error('CLI launch stopped by test');
    },
  };
});

import { detectEnvironment } from './backend-detect.ts';
import { discoverClaudeModels } from './claude-model-catalog.ts';
import { discoverClineModels } from './cline-model-catalog.ts';
import { spawnCodexAppServer } from './codex-app-server-transport.ts';
import { discoverCursorModels } from './cursor-model-catalog.ts';
import { discoverOpencodeModels } from './opencode-model-catalog.ts';
import { spawnTaskProcess } from './task-process-spawn.ts';
import { localBranchExists, worktreeChangedFilesReadOnly } from '../git-worktree.ts';
import { fetchGithubChecks } from '../server/forge/github.ts';
import { getDiff } from '../server/git.ts';
import { collectChanges } from '../server/git-changes.ts';
import { repoSyncStatus } from '../server/repo-sync.ts';
import { processSnapshot, resetProcessSnapshot } from '../server/terminal/foreground.ts';

beforeEach(() => {
  calls.exec.mockClear();
  calls.spawn.mockClear();
  vi.stubEnv('ONNI_DRY_RUN', '0');
  vi.stubEnv('ONNI_TASK_ID', '');
});
afterEach(() => vi.unstubAllEnvs());

// A desktop sidecar has no console to inherit; even a short read-only probe can open one.
describe('background CLI commands stay hidden on Windows', () => {
  it.each([
    ['environment detection', () => detectEnvironment()],
    ['repository diff', () => getDiff(process.cwd())],
    ['repository changes', () => collectChanges(process.cwd(), 'HEAD')],
    ['repository sync status', () => repoSyncStatus(process.cwd())],
    ['task branch probe', () => localBranchExists(process.cwd(), 'task')],
    ['read-only task changes', () => worktreeChangedFilesReadOnly(process.cwd(), 'HEAD')],
    ['Cursor model discovery', () => discoverCursorModels({ bin: 'cursor-test' })],
    ['GitHub forge query', () => fetchGithubChecks(process.cwd(), [1])],
  ] as const)('%s hides every subprocess', async (_name, run) => {
    await run().catch(() => undefined);
    expect(calls.exec.mock.calls.length).toBeGreaterThan(0);
    for (const args of calls.exec.mock.calls) {
      expect((args[2] as { windowsHide?: boolean }).windowsHide).toBe(true);
    }
  });

  it('terminal foreground scan skips ps on Windows and hides it elsewhere', async () => {
    resetProcessSnapshot();
    await processSnapshot();
    if (process.platform === 'win32') {
      expect(calls.exec).not.toHaveBeenCalled();
    } else {
      expect(calls.exec).toHaveBeenCalledOnce();
      expect((calls.exec.mock.calls[0]?.[2] as { windowsHide?: boolean }).windowsHide).toBe(true);
    }
  });

  it.each([
    ['Claude models', () => discoverClaudeModels({ cwd: process.cwd(), bin: 'claude-test' })],
    ['Cline models', () => discoverClineModels({ cwd: process.cwd(), bin: 'cline-test' })],
    ['OpenCode models', () => discoverOpencodeModels({ cwd: process.cwd(), bin: 'opencode-test' })],
    ['Codex discovery transport', () => spawnCodexAppServer('codex-test', process.cwd())],
    ['task process without a task id', () => spawnTaskProcess('agent-test', [], { cwd: process.cwd() })],
  ] as const)('%s hides its launcher', async (_name, run) => {
    await Promise.resolve().then(async () => { await run(); }).catch(() => undefined);
    expect(calls.spawn).toHaveBeenCalledOnce();
    expect((calls.spawn.mock.calls[0]?.[2] as { windowsHide?: boolean }).windowsHide).toBe(true);
  });

  it.each([
    ['Claude', (cwd: string, bin: string) => discoverClaudeModels({ cwd, bin })],
    ['Cline', (cwd: string, bin: string) => discoverClineModels({ cwd, bin })],
    ['OpenCode', (cwd: string, bin: string) => discoverOpencodeModels({ cwd, bin })],
    ['Codex', (cwd: string, bin: string) => spawnCodexAppServer(bin, cwd)],
  ] as const)('%s discovery resolves relative Windows shims against the child cwd', async (_name, run) => {
    if (process.platform !== 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'onni-model-cwd-'));
    try {
      const cwd = join(root, 'project');
      mkdirSync(cwd);
      const script = join(cwd, 'entry.js');
      writeFileSync(script, '');
      writeFileSync(join(cwd, 'probe.cmd'), '"%dp0%\\entry.js" %*');
      await Promise.resolve().then(async () => { await run(cwd, './probe.cmd'); }).catch(() => undefined);
      expect(calls.spawn).toHaveBeenCalledOnce();
      const [file, args, options] = calls.spawn.mock.calls[0] ?? [];
      expect(file).toBe(process.execPath);
      expect((args as string[])[0]).toBe(script);
      expect((options as { cwd: string }).cwd).toBe(cwd);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves discovery cwd, environment and process options while hiding the launcher', () => {
    const env = { PATH: '/tools', ONNI_TASK_ID: '' };
    expect(() => spawnTaskProcess('agent-test', ['models'], {
      cwd: process.cwd(), env, detached: true, windowsHide: false,
    })).toThrow('CLI launch stopped by test');
    const [file, args, options] = calls.spawn.mock.calls[0] ?? [];
    expect(file).toBe('agent-test');
    expect(args).toEqual(['models']);
    expect(options).toEqual({
      cwd: process.cwd(),
      env,
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
  });
});
