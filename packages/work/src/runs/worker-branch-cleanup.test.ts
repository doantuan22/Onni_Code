import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rosterSchema } from '@onni/contract';
import { autosaveCommit, branchFor, createWorktree, localBranchExists, removeWorktree } from '../git-worktree.ts';
import { collectChanges } from '../server/git-changes.ts';
import { liveBranchOf, rematerializeReclaimedWorktree } from './retention.ts';
import type { RunRecord } from './store.ts';
import { cleanupWorkerBranches, type BranchCleanupOptions, type BranchCleanupStore } from './worker-branch-cleanup.ts';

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
  const sweep = (isActive: (id: string) => boolean = () => false, extra: Partial<BranchCleanupOptions> = {}) =>
    cleanupWorkerBranches(repo, store, { dataDir: join(repo, '.ai/onni'), isActive, ...extra });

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
    const base = await git(repo, 'rev-parse', branchFor(ROOT));
    const worker = await addWorker(WORKER);
    const tip = await commit(worker, 'w.txt');
    await merge(worker.branch!);
    const path = worker.worktreePath!;

    expect(await sweep()).toEqual([WORKER]);
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(false);
    expect(existsSync(path)).toBe(false);
    expect(get(WORKER).branchCleanup).toMatchObject({ status: 'deleted', tip, baseSha: base, mergedInto: branchFor(ROOT) });
    expect(get(WORKER).worktreeReclaimedAt).toBeDefined();
    expect(liveBranchOf(get(WORKER))).toBeUndefined();
    expect(await localBranchExists(repo, branchFor(ROOT))).toBe(true);
    expect(await sweep()).toEqual([]);
  });

  it('records the fork point as baseSha, and the diff read through it is only the worker changes', async () => {
    const base = await git(repo, 'rev-parse', branchFor(ROOT));
    const worker = await addWorker(WORKER);
    const tip = await commit(worker, 'w.txt');
    // A manager commit made after the fork must not leak into the worker's diff.
    writeFileSync(join(get(ROOT).worktreePath!, 'manager.txt'), 'manager\n');
    await git(get(ROOT).worktreePath!, 'add', '-A');
    await git(get(ROOT).worktreePath!, 'commit', '-q', '-m', 'manager');
    await merge(worker.branch!);

    expect(await sweep()).toEqual([WORKER]);
    const cleanup = get(WORKER).branchCleanup!;
    expect(cleanup).toMatchObject({ status: 'deleted', tip, baseSha: base, mergedInto: branchFor(ROOT) });
    const result = await collectChanges(repo, cleanup.baseSha!, { tip: cleanup.tip! });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.changes.files.map((file) => file.path)).toEqual(['w.txt']);
    expect(result.changes.stat).toEqual({ files: 1, adds: 1, dels: 0 });
    expect(result.changes.files[0]!.patch).toContain('+w.txt');
  });

  it('records baseSha on a fast-forward merge where the worker tip equals the manager tip', async () => {
    get(ROOT).status = 'running';
    const base = await git(repo, 'rev-parse', branchFor(ROOT));
    const worker = await addWorker(WORKER);
    const tip = await commit(worker, 'w.txt');
    await git(get(ROOT).worktreePath!, 'merge', '--ff-only', worker.branch!);
    expect(await git(repo, 'rev-parse', branchFor(ROOT))).toBe(tip);

    expect(await sweep()).toEqual([WORKER]);
    expect(get(WORKER).branchCleanup).toMatchObject({ status: 'deleted', tip, baseSha: base });
    expect(get(WORKER).branchCleanup!.baseSha).not.toBe(tip);
  });

  it('omits baseSha when the branch creation reflog cannot prove the fork point', async () => {
    const worker = await addWorker(WORKER);
    const tip = await commit(worker, 'w.txt');
    await merge(worker.branch!);
    await git(repo, 'reflog', 'expire', '--expire=now', '--all');

    expect(await sweep()).toEqual([WORKER]);
    expect(get(WORKER).branchCleanup).toMatchObject({ status: 'deleted', tip });
    expect(get(WORKER).branchCleanup).not.toHaveProperty('baseSha');
  });

  it('deletes a worker that made no commit, without needing a decision', async () => {
    await addWorker(WORKER, { diffStat: { files: 0, adds: 0, dels: 0 } }, null);
    expect(await sweep()).toEqual([WORKER]);
  });

  // A finished root sweeps undecided workers whose work is already in the manager branch.
  it('deletes an undecided worker that never committed and an undecided merged worker under a done root', async () => {
    await addWorker(WORKER, {}, null);
    await commit(await add(OTHER, branchFor(ROOT)), 'o.txt');
    await merge(branchFor(OTHER));
    expect((await sweep()).sort()).toEqual([WORKER, OTHER].sort());
    expect(await localBranchExists(repo, branchFor(OTHER))).toBe(false);
  });

  const scratch = (run: RunRecord, body: string, name = 'taste.md') => {
    const dir = join(run.worktreePath!, '.commandcode', 'taste');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), body);
  };

  it('neither autosaves nor keeps a worker over an empty Command Code scratch file', async () => {
    const worker = await addWorker(WORKER);
    scratch(worker, '');
    expect(await autosaveCommit(worker.worktreePath!, 'run finalize')).toBe('nothing-to-do');
    expect(await sweep()).toEqual([WORKER]);
  });

  it('deletes a merged worker whose empty Command Code scratch file is intent-to-add (git add -N .)', async () => {
    const worker = await addWorker(WORKER);
    await commit(worker, 'w.txt');
    await merge(worker.branch!);
    scratch(worker, '');
    await git(worker.worktreePath!, 'add', '-N', '.');

    expect(await sweep()).toEqual([WORKER]);
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(false);
    expect(existsSync(worker.worktreePath!)).toBe(false);
  });

  it('handles special/non-ASCII scratch filenames for untracked and intent-to-add entries via porcelain -z', async () => {
    const worker = await addWorker(WORKER);
    await commit(worker, 'w.txt');
    await merge(worker.branch!);
    scratch(worker, '', 'café taste file.md');
    await git(worker.worktreePath!, 'add', '-N', '.');

    expect(await sweep()).toEqual([WORKER]);
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(false);
    expect(existsSync(worker.worktreePath!)).toBe(false);
  });

  it('keeps a worker whose intent-to-add Command Code scratch file is non-empty', async () => {
    const worker = await addWorker(WORKER);
    await commit(worker, 'w.txt');
    await merge(worker.branch!);
    scratch(worker, 'prefers tabs\n');
    await git(worker.worktreePath!, 'add', '-N', '.');

    expect(await sweep()).toEqual([]);
    expect(get(WORKER).branchCleanup?.reason).toContain('uncommitted');
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(true);
    expect(existsSync(worker.worktreePath!)).toBe(true);
  });

  it('still autosaves a scratch file that has content', async () => {
    const worker = await addWorker(WORKER);
    scratch(worker, 'prefers tabs\n');
    expect(await autosaveCommit(worker.worktreePath!, 'run finalize')).toBe('committed');
  });

  it('deletes a worker whose unmerged commit is patch-equivalent (git cherry -) and records the true tip', async () => {
    const id = '70000000-0000-4000-8000-000000000000';
    const worker = await addWorker(id);
    writeFileSync(join(worker.worktreePath!, 'feature.txt'), 'line 1\n');
    await git(worker.worktreePath!, 'add', '-A');
    await git(worker.worktreePath!, 'commit', '-q', '-m', 'worker feature');
    const tip = await git(worker.worktreePath!, 'rev-parse', 'HEAD');

    // Manager cherry-picks with `-x` so the SHA genuinely differs and ancestor check alone cannot pass.
    await git(get(ROOT).worktreePath!, 'cherry-pick', '-x', tip);
    writeFileSync(join(get(ROOT).worktreePath!, 'feature.txt'), 'line 1 refined\n');
    await git(get(ROOT).worktreePath!, 'add', '-A');
    await git(get(ROOT).worktreePath!, 'commit', '-q', '-m', 'refine feature');
    const isAncestor = await git(repo, 'merge-base', '--is-ancestor', tip, branchFor(ROOT)).then(() => true, () => false);
    expect(isAncestor).toBe(false);

    expect(await sweep()).toEqual([id]);
    expect(await localBranchExists(repo, branchFor(id))).toBe(false);
    expect(existsSync(worker.worktreePath!)).toBe(false);
    expect(get(id).branchCleanup).toMatchObject({ status: 'deleted', tip });
    expect(await rematerializeReclaimedWorktree(repo, store, id)).toBe(true);
    expect(await git(repo, 'rev-parse', branchFor(id))).toBe(tip);
  });

  it('deletes a worker whose unmerged commit only touches Python cache and empty scratch, recording the true tip', async () => {
    const id = '80000000-0000-4000-8000-000000000000';
    const worker = await addWorker(id);
    await commit(worker, 'w.txt');
    await merge(worker.branch!);

    mkdirSync(join(worker.worktreePath!, 'src', '__pycache__'), { recursive: true });
    writeFileSync(join(worker.worktreePath!, 'src', '__pycache__', 'mod.cpython-314.pyc'), 'pyc-bytes');
    writeFileSync(join(worker.worktreePath!, 'root.pyc'), 'pyc');
    scratch(worker, '');
    await git(worker.worktreePath!, 'add', '-A');
    await git(worker.worktreePath!, 'commit', '-q', '-m', 'onni autosave (run finalize)');
    const tip = await git(worker.worktreePath!, 'rev-parse', 'HEAD');

    expect(await sweep()).toEqual([id]);
    expect(await localBranchExists(repo, branchFor(id))).toBe(false);
    expect(get(id).branchCleanup).toMatchObject({ status: 'deleted', tip });
    expect(await rematerializeReclaimedWorktree(repo, store, id)).toBe(true);
    expect(await git(repo, 'rev-parse', branchFor(id))).toBe(tip);
  });

  it('ignores uncommitted Python cache (__pycache__/, *.pyc) while keeping real uncommitted source changes', async () => {
    const cacheOnly = await addWorker(WORKER);
    await commit(cacheOnly, 'w.txt');
    await merge(cacheOnly.branch!);
    mkdirSync(join(cacheOnly.worktreePath!, 'src', '__pycache__'), { recursive: true });
    writeFileSync(join(cacheOnly.worktreePath!, 'src', '__pycache__', 'a.pyc'), 'pyc');
    writeFileSync(join(cacheOnly.worktreePath!, 'top.pyc'), 'pyc');
    await git(cacheOnly.worktreePath!, 'add', '-N', '.');

    const realDirty = await addWorker(OTHER);
    await commit(realDirty, 'o.txt');
    await merge(realDirty.branch!);
    mkdirSync(join(realDirty.worktreePath!, 'src', '__pycache__'), { recursive: true });
    writeFileSync(join(realDirty.worktreePath!, 'src', '__pycache__', 'b.pyc'), 'pyc');
    writeFileSync(join(realDirty.worktreePath!, 'src', 'real.py'), 'print(1)\n');

    expect(await sweep()).toEqual([WORKER]);
    expect(await localBranchExists(repo, branchFor(OTHER))).toBe(true);
    expect(get(OTHER).branchCleanup?.reason).toContain('uncommitted');
  });

  it('keeps a worker whose unmerged commit touches a real source file or non-empty taste file alongside cache', async () => {
    const realCommit = await addWorker(WORKER);
    mkdirSync(join(realCommit.worktreePath!, 'src', '__pycache__'), { recursive: true });
    writeFileSync(join(realCommit.worktreePath!, 'src', '__pycache__', 'a.pyc'), 'pyc');
    writeFileSync(join(realCommit.worktreePath!, 'src', 'app.py'), 'x = 1\n');
    await git(realCommit.worktreePath!, 'add', '-A');
    await git(realCommit.worktreePath!, 'commit', '-q', '-m', 'real and cache');

    const tasteCommit = await addWorker(OTHER);
    scratch(tasteCommit, 'non-empty preference\n');
    await git(tasteCommit.worktreePath!, 'add', '-A');
    await git(tasteCommit.worktreePath!, 'commit', '-q', '-m', 'non-empty taste');

    expect(await sweep()).toEqual([]);
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(true);
    expect(await localBranchExists(repo, branchFor(OTHER))).toBe(true);
  });

  it('keeps accepted work the manager has not merged, and says why once', async () => {
    await commit(await addWorker(WORKER), 'w.txt');
    expect(await sweep()).toEqual([]);
    expect(await sweep()).toEqual([]);
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(true);
    expect(get(WORKER).branchCleanup).toMatchObject({ status: 'kept', reason: expect.stringContaining('not all of its commits') });
    expect(notes.filter((n) => n.startsWith('kept branch'))).toHaveLength(1);
  });

  it('reclaims clean worktree dirs while keeping unmerged branches on a finished root, and preserves dirty ones', async () => {
    const unmerged = await addWorker(WORKER, {}, null);
    await commit(unmerged, 'w.txt');
    const leftOutId = '90000000-0000-4000-8000-000000000000';
    const leftOut = await add(leftOutId, branchFor(ROOT), {
      dispatch: { rootRunId: ROOT, parentRunId: ROOT, decision: { decision: 'leave-out', note: 'skip', at: 'now' } },
    });
    await commit(leftOut, 'lo.txt');
    const dirtyId = '50000000-0000-4000-8000-000000000000';
    const dirty = await addWorker(dirtyId);
    await commit(dirty, 'd.txt');
    writeFileSync(join(dirty.worktreePath!, 'unsaved.txt'), 'x\n');

    expect(await sweep()).toEqual([]);
    expect(get(WORKER).branchCleanup?.reason).toContain('not all of its commits');
    expect(get(leftOutId).branchCleanup?.reason).toContain('not all of its commits');
    expect(get(dirtyId).branchCleanup?.reason).toContain('uncommitted');

    // Clean unmerged worktrees had their directory reclaimed while keeping branches; dirty stayed intact.
    expect(existsSync(unmerged.worktreePath!)).toBe(false);
    expect(existsSync(leftOut.worktreePath!)).toBe(false);
    expect(get(WORKER).worktreeReclaimedAt).toBeDefined();
    expect(get(leftOutId).worktreeReclaimedAt).toBeDefined();
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(true);
    expect(await localBranchExists(repo, branchFor(leftOutId))).toBe(true);
    expect(existsSync(join(dirty.worktreePath!, 'unsaved.txt'))).toBe(true);
    expect(get(dirtyId).worktreeReclaimedAt).toBeUndefined();
    expect(await rematerializeReclaimedWorktree(repo, store, leftOutId)).toBe(true);
    expect(existsSync(join(leftOut.worktreePath!, 'lo.txt'))).toBe(true);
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

  it('removes a leftover directory without .git when it holds only disposable content, and deletes its merged branch', async () => {
    const worker = await addWorker(WORKER);
    await commit(worker, 'w.txt');
    await merge(worker.branch!);
    const wt = worker.worktreePath!;
    rmSync(wt, { recursive: true, force: true });
    await git(repo, 'worktree', 'prune');
    mkdirSync(join(wt, 'node_modules', '.pnpm'), { recursive: true });
    writeFileSync(join(wt, 'node_modules', '.pnpm', 'pkg.js'), 'x');
    mkdirSync(join(wt, '.tmp', 'desktop-builds'), { recursive: true });
    writeFileSync(join(wt, '.tmp', 'desktop-builds', 'a.html'), 'html');
    mkdirSync(join(wt, 'src', '__pycache__'), { recursive: true });
    writeFileSync(join(wt, 'src', '__pycache__', 'm.pyc'), 'pyc');
    mkdirSync(join(wt, 'empty-dir', 'nested'), { recursive: true });

    expect(await sweep()).toEqual([WORKER]);
    expect(existsSync(wt)).toBe(false);
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(false);
  });

  it('never follows symlinks or junctions out of a leftover directory without .git', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'onni-outside-target-'));
    try {
      writeFileSync(join(outside, 'secret.txt'), 'preserve\n');
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';

      // Case A: top-level symlink/junction -> entire leftover dir stays, external target untouched.
      const w1 = await addWorker(WORKER);
      await commit(w1, 'w1.txt');
      await merge(w1.branch!);
      rmSync(w1.worktreePath!, { recursive: true, force: true });
      await git(repo, 'worktree', 'prune');
      mkdirSync(w1.worktreePath!, { recursive: true });
      symlinkSync(outside, join(w1.worktreePath!, 'external-link'), linkType);

      // Case B: junction inside node_modules -> dir removed, link unlinked, external target untouched.
      const w2 = await addWorker(OTHER);
      await commit(w2, 'w2.txt');
      await merge(w2.branch!);
      rmSync(w2.worktreePath!, { recursive: true, force: true });
      await git(repo, 'worktree', 'prune');
      mkdirSync(join(w2.worktreePath!, 'node_modules'), { recursive: true });
      symlinkSync(outside, join(w2.worktreePath!, 'node_modules', 'linked-pkg'), linkType);

      expect(await sweep()).toEqual([OTHER]);
      expect(existsSync(w1.worktreePath!)).toBe(true);
      expect(existsSync(w2.worktreePath!)).toBe(false);
      expect(existsSync(join(outside, 'secret.txt'))).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('re-judges a previously kept worker on the next sweep so existing leftovers clear at boot', async () => {
    const w1 = await addWorker(WORKER);
    await commit(w1, 'w1.txt');
    await merge(w1.branch!);
    scratch(w1, '');
    await git(w1.worktreePath!, 'add', '-N', '.');
    w1.branchCleanup = { status: 'kept', at: '2026-01-01T00:00:00.000Z', reason: 'its worktree has uncommitted changes' };

    const w2 = await addWorker(OTHER);
    await commit(w2, 'w2.txt');
    await merge(w2.branch!);
    rmSync(w2.worktreePath!, { recursive: true, force: true });
    await git(repo, 'worktree', 'prune');
    mkdirSync(join(w2.worktreePath!, '.tmp'), { recursive: true });
    writeFileSync(join(w2.worktreePath!, '.tmp', 'junk.txt'), 'junk');
    w2.branchCleanup = { status: 'kept', at: '2026-01-01T00:00:00.000Z', reason: 'its directory is no longer a git worktree' };

    expect((await sweep()).sort()).toEqual([WORKER, OTHER].sort());
    expect(get(WORKER).branchCleanup?.status).toBe('deleted');
    expect(get(OTHER).branchCleanup?.status).toBe('deleted');
    expect(existsSync(w1.worktreePath!)).toBe(false);
    expect(existsSync(w2.worktreePath!)).toBe(false);
  });

  it('touches nothing while the manager is review', async () => {
    await addWorker(WORKER);
    get(ROOT).status = 'review';
    expect(await sweep()).toEqual([]);
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(true);
    expect(get(WORKER).branchCleanup).toBeUndefined();
  });

  it.each(['failed', 'cancelled'] as const)('sweeps a finished %s manager tree without losing unique work', async (status) => {
    get(ROOT).status = status;
    const cancelledNoCommit = await addWorker(WORKER, { status: 'cancelled' }, null);
    const mergedLeftOut = await add(OTHER, branchFor(ROOT), {
      status: 'done',
      dispatch: { rootRunId: ROOT, parentRunId: ROOT, decision: { decision: 'leave-out', note: 'n', at: 'now' } },
    });
    await commit(mergedLeftOut, 'merged.txt');
    await merge(mergedLeftOut.branch!);
    const unmergedId = '60000000-0000-4000-8000-000000000000';
    const unmerged = await addWorker(unmergedId);
    await commit(unmerged, 'unique.txt');

    expect((await sweep()).sort()).toEqual([cancelledNoCommit.id, mergedLeftOut.id].sort());
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(false);
    expect(await localBranchExists(repo, branchFor(OTHER))).toBe(false);
    expect(await localBranchExists(repo, branchFor(unmergedId))).toBe(true);
    expect(existsSync(unmerged.worktreePath!)).toBe(false);
    expect(get(unmergedId).branchCleanup?.status).toBe('kept');
  });

  it.each(['running', 'waiting'] as const)('deletes an accepted, merged worker while the manager is %s', async (status) => {
    get(ROOT).status = status;
    const worker = await addWorker(WORKER);
    const tip = await commit(worker, 'w.txt');
    await merge(worker.branch!);

    expect(await sweep()).toEqual([WORKER]);
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(false);
    expect(existsSync(worker.worktreePath!)).toBe(false);
    expect(get(WORKER).branchCleanup).toMatchObject({ status: 'deleted', tip });
    expect(get(ROOT).status).toBe(status);
  });

  it('cleans an accepted worker only after its commits are merged (decide then merge)', async () => {
    get(ROOT).status = 'running';
    const worker = await addWorker(WORKER);
    const tip = await commit(worker, 'w.txt');

    expect(await sweep()).toEqual([]);
    expect(get(WORKER).branchCleanup).toBeUndefined(); // temporary: retry silently on the live tree
    expect(notes).toEqual([]);
    await merge(worker.branch!);
    expect(await sweep()).toEqual([WORKER]);
    expect(get(WORKER).branchCleanup).toMatchObject({ status: 'deleted', tip });
  });

  it('keeps a merged, undecided worker until the decision is recorded (merge then decide)', async () => {
    get(ROOT).status = 'waiting';
    const worker = await addWorker(WORKER, {}, null);
    await commit(worker, 'w.txt');
    await merge(worker.branch!);

    expect(await sweep()).toEqual([]);
    expect(get(WORKER).branchCleanup).toBeUndefined();
    get(WORKER).dispatch!.decision = ACCEPT;
    expect(await sweep()).toEqual([WORKER]);
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(false);
  });

  it('keeps left-out and failed workers untouched while the root is live', async () => {
    get(ROOT).status = 'running';
    const leftOut = await addWorker(WORKER);
    get(WORKER).dispatch!.decision = { decision: 'leave-out', note: 'not needed', at: 'now' };
    await commit(leftOut, 'w.txt');
    await merge(leftOut.branch!);
    const failed = await addWorker(OTHER, { status: 'failed' });
    await commit(failed, 'f.txt');
    await merge(failed.branch!);

    expect(await sweep()).toEqual([]);
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(true);
    expect(await localBranchExists(repo, branchFor(OTHER))).toBe(true);
    expect(get(WORKER).branchCleanup).toBeUndefined();
    expect(get(OTHER).branchCleanup).toBeUndefined();
  });

  it('notes a real reason once for a live root (uncommitted changes)', async () => {
    get(ROOT).status = 'running';
    const worker = await addWorker(WORKER);
    await commit(worker, 'w.txt');
    await merge(worker.branch!);
    writeFileSync(join(worker.worktreePath!, 'unsaved.txt'), 'x\n');

    expect(await sweep()).toEqual([]);
    expect(await sweep()).toEqual([]);
    expect(get(WORKER).branchCleanup).toMatchObject({ status: 'kept', reason: expect.stringContaining('uncommitted') });
    expect(notes.filter((n) => n.startsWith('kept branch'))).toHaveLength(1);
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(true);
  });

  it('deletes a review/investigate worker that changed nothing while the root is live, but keeps an undecided implement worker', async () => {
    get(ROOT).status = 'running';
    await addWorker(WORKER, {
      dispatch: { rootRunId: ROOT, parentRunId: ROOT, investigate: true },
      diffStat: { files: 0, adds: 0, dels: 0 },
    });
    await addWorker(OTHER, { dispatch: { rootRunId: ROOT, parentRunId: ROOT } }, null);

    expect(await sweep()).toEqual([WORKER]);
    expect(await localBranchExists(repo, branchFor(OTHER))).toBe(true);
    expect(get(OTHER).branchCleanup).toBeUndefined();
  });

  it.each(['branch', 'id', 'id8'] as const)('keeps a branch while an unfinished review names it (%s)', async (kind) => {
    get(ROOT).status = 'running';
    const worker = await addWorker(WORKER);
    await commit(worker, 'w.txt');
    await merge(worker.branch!);
    const ref = kind === 'branch' ? worker.branch! : kind === 'id' ? WORKER : WORKER.slice(0, 8);
    const reviewer = {
      id: OTHER, status: 'queued', steps: [],
      dispatch: {
        rootRunId: ROOT, parentRunId: ROOT,
        ...(kind === 'id' ? { reviewOf: [ref] } : { order: { reviewOf: [ref] } }),
      },
    } as unknown as RunRecord;
    runs.push(reviewer);

    expect(await sweep()).toEqual([]);
    expect(get(WORKER).branchCleanup).toBeUndefined(); // temporary: retry silently
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(true);
    reviewer.status = 'done';
    expect(await sweep()).toEqual([WORKER]);
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(false);
  });

  it('keeps branches while a verify or merge is in flight in the tree', async () => {
    get(ROOT).status = 'running';
    const worker = await addWorker(WORKER);
    await commit(worker, 'w.txt');
    await merge(worker.branch!);

    expect(await sweep(() => false, { rootBusy: (id) => id === ROOT })).toEqual([]);
    expect(get(WORKER).branchCleanup).toBeUndefined();
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(true);
    expect(await sweep()).toEqual([WORKER]);
  });

  it('keeps branches while the manager worktree has a merge in progress (MERGE_HEAD)', async () => {
    get(ROOT).status = 'running';
    const worker = await addWorker(WORKER);
    await commit(worker, 'w.txt');
    await merge(worker.branch!);
    const rootWt = get(ROOT).worktreePath!;
    writeFileSync(join(rootWt, 'base.txt'), 'manager\n');
    await git(rootWt, 'add', '-A');
    await git(rootWt, 'commit', '-q', '-m', 'manager change');
    // A conflicting branch leaves MERGE_HEAD behind, like a raw `git merge` the manager ran.
    const otherPath = mkdtempSync(join(tmpdir(), 'onni-branch-cleanup-other-'));
    try {
      await git(repo, 'worktree', 'add', '-q', '-b', 'other', otherPath, 'main');
      writeFileSync(join(otherPath, 'base.txt'), 'other\n');
      await git(otherPath, 'add', '-A');
      await git(otherPath, 'commit', '-q', '-m', 'other change');
      await git(repo, 'worktree', 'remove', '--force', otherPath);
      const merged = await git(rootWt, 'merge', '--no-ff', '--no-edit', 'other').then(() => true, () => false);
      expect(merged).toBe(false);

      expect(await sweep()).toEqual([]);
      expect(get(WORKER).branchCleanup).toBeUndefined();
      expect(await localBranchExists(repo, branchFor(WORKER))).toBe(true);
      await git(rootWt, 'merge', '--abort');
      expect(await sweep()).toEqual([WORKER]);
      expect(await localBranchExists(repo, branchFor(WORKER))).toBe(false);
    } finally {
      rmSync(otherPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('stops the worker processes and retries a locked directory, then deletes it', async () => {
    get(ROOT).status = 'running';
    const worker = await addWorker(WORKER);
    const path = worker.worktreePath!;
    await commit(worker, 'w.txt');
    await merge(worker.branch!);
    let attempts = 0;
    const stopped: string[] = [];
    const remove = async (root: string, wt: string) => {
      attempts += 1;
      if (attempts === 1) return; // first removal is locked
      await removeWorktree(root, wt);
    };

    expect(await sweep(() => false, { remove, stopProcesses: (id) => { stopped.push(id); }, retryDelayMs: 0 })).toEqual([WORKER]);
    expect(stopped).toEqual([WORKER]);
    expect(attempts).toBe(2);
    expect(existsSync(path)).toBe(false);
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(false);
  });

  it('never deletes the branch while the directory stays locked, and a later trigger finishes', async () => {
    get(ROOT).status = 'running';
    const worker = await addWorker(WORKER);
    const path = worker.worktreePath!;
    await commit(worker, 'w.txt');
    await merge(worker.branch!);
    let locked = true;
    const stopped: string[] = [];
    const remove = async (root: string, wt: string) => {
      if (!locked) await removeWorktree(root, wt);
    };

    expect(await sweep(() => false, { remove, stopProcesses: (id) => { stopped.push(id); }, retryDelayMs: 0, maxRemovalRetries: 2 })).toEqual([]);
    expect(stopped).toEqual([WORKER]);
    expect(existsSync(path)).toBe(true);
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(true);
    expect(get(WORKER).branchCleanup).toBeUndefined();
    expect(get(WORKER).worktreeReclaimedAt).toBeUndefined();

    locked = false;
    expect(await sweep(() => false, { remove })).toEqual([WORKER]);
    expect(await localBranchExists(repo, branchFor(WORKER))).toBe(false);
    expect(existsSync(path)).toBe(false);
  });

  it('restores branch and worktree on Continue while the root is live', async () => {
    const resumed = '40000000-0000-4000-8000-000000000000';
    get(ROOT).status = 'running';
    const worker = await addWorker(resumed);
    const tip = await commit(worker, 'w.txt');
    await merge(worker.branch!);
    expect(await sweep()).toEqual([resumed]);

    expect(await rematerializeReclaimedWorktree(repo, store, resumed)).toBe(true);
    expect(await git(repo, 'rev-parse', branchFor(resumed))).toBe(tip);
    expect(existsSync(join(get(resumed).worktreePath!, 'w.txt'))).toBe(true);
    expect(get(resumed).branchCleanup).toBeUndefined();
    expect(get(resumed).worktreeReclaimedAt).toBeUndefined();
    expect(get(ROOT).status).toBe('running');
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

  it('keeps a symbolic worker branch and never deletes its target branch', async () => {
    const symId = 'a0000000-0000-4000-8000-000000000000';
    await git(repo, 'branch', 'target-branch', 'main');
    const worker = await addWorker(symId);
    rmSync(worker.worktreePath!, { recursive: true, force: true });
    await git(repo, 'worktree', 'prune');
    await git(repo, 'symbolic-ref', `refs/heads/${worker.branch}`, 'refs/heads/target-branch');

    expect(await sweep()).toEqual([]);
    expect(await localBranchExists(repo, 'target-branch')).toBe(true);
    expect(await git(repo, 'symbolic-ref', '--quiet', `refs/heads/${worker.branch}`)).toBe('refs/heads/target-branch');
  });

  it('touches nothing when a failed root has autoResumeAt set (restarts by itself)', async () => {
    const noCommitId = 'b0000000-0000-4000-8000-000000000000';
    const unmergedId = 'c0000000-0000-4000-8000-000000000000';
    get(ROOT).status = 'failed';
    get(ROOT).autoResumeAt = '2026-12-29T00:00:00.000Z';
    const noCommit = await addWorker(noCommitId, {}, null);
    const unmerged = await addWorker(unmergedId);
    await commit(unmerged, 'o.txt');

    expect(await sweep()).toEqual([]);
    expect(await localBranchExists(repo, branchFor(noCommitId))).toBe(true);
    expect(existsSync(noCommit.worktreePath!)).toBe(true);
    expect(existsSync(unmerged.worktreePath!)).toBe(true);
    expect(get(noCommitId).branchCleanup).toBeUndefined();
    expect(get(unmergedId).branchCleanup).toBeUndefined();

    get(ROOT).autoResumeAt = undefined;
    expect(await sweep()).toEqual([noCommitId]);
    expect(await localBranchExists(repo, branchFor(noCommitId))).toBe(false);
    expect(existsSync(unmerged.worktreePath!)).toBe(false);
  });
});
