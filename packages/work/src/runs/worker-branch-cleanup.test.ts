import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rosterSchema } from '@onni/contract';
import { autosaveCommit, branchFor, createWorktree, localBranchExists } from '../git-worktree.ts';
import { liveBranchOf, rematerializeReclaimedWorktree } from './retention.ts';
import type { RunRecord } from './store.ts';
import { cleanupWorkerBranches, type BranchCleanupStore } from './worker-branch-cleanup.ts';

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (await exec('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', ...args], { cwd })).stdout.trim();

const ROOT = '10000000-0000-4000-8000-000000000000';
const WORKER = '20000000-0000-4000-8000-000000000000';
const OTHER = '30000000-0000-4000-8000-000000000000';
const ROSTER = rosterSchema.parse({ manager: { runner: 'claude' }, workers: [{ runner: 'opencode' }] });
const ACCEPT = { decision: 'accept' as const, note: 'checked', at: 'now' };

describe('cleanupWorkerBranches (real git)', () => {
  let repo: string;
  let runs: RunRecord[];
  let notes: string[];
  let store: BranchCleanupStore;

  const get = (id: string) => runs.find((r) => r.id === id)!;
  const sweep = (isActive: (id: string) => boolean = () => false) =>
    cleanupWorkerBranches(repo, store, { dataDir: join(repo, '.ai/onni'), isActive });

  const add = async (id: string, base: string, extra: Partial<RunRecord> = {}) => {
    const wt = await createWorktree(repo, id, base);
    const record = {
      id, title: id.slice(0, 8), status: 'done', createdAt: '2026-01-01T00:00:00.000Z', steps: [],
      worktreePath: wt.path, branch: wt.branch, baseBranch: base, dispatch: { rootRunId: ROOT }, ...extra,
    } as unknown as RunRecord;
    runs.push(record);
    return record;
  };
  const addWorker = (id: string, extra: Partial<RunRecord> = {}, decision: typeof ACCEPT | null = ACCEPT) =>
    add(id, branchFor(ROOT), { dispatch: { rootRunId: ROOT, parentRunId: ROOT, ...(decision ? { decision } : {}) }, ...extra });
  const commit = async (run: RunRecord, file: string) => {
    writeFileSync(join(run.worktreePath!, file), `${file}\n`);
    await git(run.worktreePath!, 'add', '-A');
    await git(run.worktreePath!, 'commit', '-q', '-m', file);
    return git(run.worktreePath!, 'rev-parse', 'HEAD');
  };
  const merge = (branch: string) => git(get(ROOT).worktreePath!, 'merge', '--no-ff', '--no-edit', branch);

  beforeEach(async () => {
    repo = mkdtempSync(join(tmpdir(), 'onni-branch-cleanup-'));
    await git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'base');
    runs = [];
    notes = [];
    store = {
      listRuns: () => runs,
      getRun: (id) => runs.find((r) => r.id === id),
      updateRun: (id, patch) => Object.assign(get(id), patch),
      appendEvent: (_id, event) => notes.push(event.message),
    };
    await add(ROOT, 'main', { roster: ROSTER });
  });

  afterEach(() => rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  it('deletes an accepted, merged worker: branch and directory gone, commit recorded', async () => {
    const worker = await addWorker(WORKER);
    const tip = await commit(worker, 'w.txt');
    await merge(worker.branch!);
    const path = worker.worktreePath!;

    expect(await sweep()).toEqual([WORKER]);
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(false);
    expect(existsSync(path)).toBe(false);
    expect(get(WORKER).branchCleanup).toMatchObject({ status: 'deleted', tip, mergedInto: branchFor(ROOT) });
    expect(get(WORKER).worktreeReclaimedAt).toBeDefined();
    expect(liveBranchOf(get(WORKER))).toBeUndefined();
    expect(await localBranchExists(repo, branchFor(ROOT))).toBe(true);
    expect(await sweep()).toEqual([]);
  });

  it('deletes a worker that made no commit, without needing a decision', async () => {
    await addWorker(WORKER, { diffStat: { files: 0, adds: 0, dels: 0 } }, null);
    expect(await sweep()).toEqual([WORKER]);
  });

  // A worker that settled before its diff stat was written has none: git has to answer.
  it('deletes an undecided worker that never committed, with no diff stat recorded', async () => {
    await addWorker(WORKER, {}, null);
    await commit(await add(OTHER, branchFor(ROOT)), 'o.txt');
    await merge(branchFor(OTHER));
    expect((await sweep()).sort()).toEqual([WORKER]);
    expect(get(OTHER).branchCleanup?.reason).toContain('did not accept');
  });

  const scratch = (run: RunRecord, body: string) => {
    const dir = join(run.worktreePath!, '.commandcode', 'taste');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'taste.md'), body);
  };

  it('neither autosaves nor keeps a worker over an empty Command Code scratch file', async () => {
    const worker = await addWorker(WORKER);
    scratch(worker, '');
    expect(await autosaveCommit(worker.worktreePath!, 'run finalize')).toBe('nothing-to-do');
    expect(await sweep()).toEqual([WORKER]);
  });

  it('still autosaves a scratch file that has content', async () => {
    const worker = await addWorker(WORKER);
    scratch(worker, 'prefers tabs\n');
    expect(await autosaveCommit(worker.worktreePath!, 'run finalize')).toBe('committed');
  });

  it('keeps accepted work the manager has not merged, and says why once', async () => {
    await commit(await addWorker(WORKER), 'w.txt');
    expect(await sweep()).toEqual([]);
    expect(await sweep()).toEqual([]);
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(true);
    expect(get(WORKER).branchCleanup).toMatchObject({ status: 'kept', reason: expect.stringContaining('not all of its commits') });
    expect(notes.filter((n) => n.startsWith('kept branch'))).toHaveLength(1);
  });

  it('keeps work that was left out, never accepted, or left uncommitted', async () => {
    await commit(await addWorker(WORKER, {}, null), 'w.txt');
    const dirty = await addWorker(OTHER);
    writeFileSync(join(dirty.worktreePath!, 'unsaved.txt'), 'x\n');
    expect(await sweep()).toEqual([]);
    expect(get(WORKER).branchCleanup?.reason).toContain('did not accept');
    expect(get(OTHER).branchCleanup?.reason).toContain('uncommitted');
    expect(existsSync(join(dirty.worktreePath!, 'unsaved.txt'))).toBe(true);
  });

  it('keeps a directory that lost its .git file, with the files in it', async () => {
    const worker = await addWorker(WORKER);
    await git(repo, 'config', 'status.showUntrackedFiles', 'no');
    writeFileSync(join(repo, '.git/info/exclude'), '.ai/\n');
    rmSync(join(worker.worktreePath!, '.git'));
    writeFileSync(join(worker.worktreePath!, 'unsaved.txt'), 'x\n');
    expect(await sweep()).toEqual([]);
    expect(get(WORKER).branchCleanup?.reason).toContain('no longer a git worktree');
    expect(existsSync(join(worker.worktreePath!, 'unsaved.txt'))).toBe(true);
  });

  it.each(['running', 'review', 'failed', 'cancelled'] as const)('touches nothing while the manager is %s', async (status) => {
    await addWorker(WORKER);
    get(ROOT).status = status;
    expect(await sweep()).toEqual([]);
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(true);
  });

  it('skips a live worker and keeps a branch another unfinished task builds on', async () => {
    await addWorker(WORKER);
    expect(await sweep((id) => id === WORKER)).toEqual([]);
    runs.push({ id: OTHER, status: 'queued', baseBranch: branchFor(WORKER), steps: [] } as unknown as RunRecord);
    expect(await sweep()).toEqual([]);
    expect(get(WORKER).branchCleanup?.reason).toContain('still builds on it');
  });

  it('gives a finished dependent the same commit as its diff base', async () => {
    const worker = await addWorker(WORKER);
    const tip = await commit(worker, 'w.txt');
    await merge(worker.branch!);
    runs.push({ id: OTHER, status: 'done', baseBranch: worker.branch, steps: [] } as unknown as RunRecord);
    await sweep();
    expect(get(OTHER).baseBranch).toBe(tip);
  });

  it('a resumed worker gets its branch and directory back at the recorded commit', async () => {
    const worker = await addWorker(WORKER);
    const tip = await commit(worker, 'w.txt');
    await merge(worker.branch!);
    await sweep();

    expect(await rematerializeReclaimedWorktree(repo, store, WORKER)).toBe(true);
    expect(await git(repo, 'rev-parse', branchFor(WORKER))).toBe(tip);
    expect(existsSync(join(get(WORKER).worktreePath!, 'w.txt'))).toBe(true);
    expect(get(WORKER).branchCleanup).toBeUndefined();
    expect(get(WORKER).worktreeReclaimedAt).toBeUndefined();
  });
});
