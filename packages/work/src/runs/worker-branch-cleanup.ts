// A finished worker of a manager–worker tree leaves one `onni/<id8>` branch behind. Once its
// commits are all in the manager's branch and the manager accepted it, a worker branch carries
// nothing of its own, so the engine removes it — while the manager is still running, or once the
// tree is `done`. Git decides that, never an agent's claim; anything unproven is kept.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isOneAndOneRoster } from '@onni/contract';
import { reapTaskProcesses, taskProcessReapEnabled } from '../core/task-processes.ts';
import { appendLedger } from '../dispatch/tree-fs.ts';
import { isSafeGitRef } from '../git-refs.ts';
import {
  inspectWorktreeStatus,
  isDisposableLeftoverDir,
  isPythonCachePath,
  removeCleanWorktree,
  removeDisposableLeftoverDir,
  removeWorktree,
} from '../git-worktree.ts';
import { isPairRun } from './pair-mutation.ts';
import { withRemovalClaim } from './retention.ts';
import type { RunRecord, RunStatus } from './store.ts';

const FINISHED: ReadonlySet<RunStatus> = new Set<RunStatus>(['done', 'failed', 'cancelled']);
const LIVE_ROOT: ReadonlySet<RunStatus> = new Set<RunStatus>(['running', 'waiting']);
const REMOVAL_RETRY_DELAY_MS = 250;
const REMOVAL_RETRIES = 3;

export interface BranchCleanupStore {
  listRuns(): RunRecord[];
  getRun(id: string): RunRecord | undefined;
  updateRun(id: string, patch: Partial<Pick<RunRecord, 'branchCleanup' | 'worktreeReclaimedAt' | 'baseBranch'>>): unknown;
  appendEvent(id: string, event: { type: 'note'; message: string }): unknown;
}

export interface BranchCleanupOptions {
  dataDir: string;
  isActive: (runId: string) => boolean;
  /** Repositories with worktree scripts: the directory goes through their teardown first. */
  lifecycle?: { requiresGate(runId: string): Promise<boolean>; reclaim(runId: string): Promise<boolean> };
  /** True while a verify or merge is running in this tree: nothing is deleted meanwhile. */
  rootBusy?: (rootId: string) => boolean;
  /** Only sweep this manager tree (a trigger that knows which root it acted for). */
  rootId?: string;
  /** Directory removal — injectable so a locked directory can be exercised in tests. */
  remove?: (repoRoot: string, worktreePath: string) => Promise<void>;
  /** Stop a worker's leftover processes before retrying a locked removal. */
  stopProcesses?: (runId: string) => Promise<void> | void;
  retryDelayMs?: number;
  maxRemovalRetries?: number;
}

interface G { ok: boolean; stdout: string; stderr: string }
const git = (cwd: string, args: string[]): Promise<G> =>
  new Promise((done) => {
    execFile('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 60_000, windowsHide: true },
      (err, stdout, stderr) => done({ ok: !err, stdout: stdout ?? '', stderr: stderr ?? '' }));
  });

const isSymbolicRef = async (repoRoot: string, ref: string): Promise<boolean> =>
  (await git(repoRoot, ['symbolic-ref', '--quiet', ref])).ok;

const tipOf = async (repoRoot: string, branch: string): Promise<string | undefined> => {
  const ref = `refs/heads/${branch}`;
  if (await isSymbolicRef(repoRoot, ref)) return undefined;
  const res = await git(repoRoot, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]);
  return res.ok ? res.stdout.trim() : undefined;
};

const headOf = async (cwd: string): Promise<string | undefined> => {
  const res = await git(cwd, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
  return res.ok ? res.stdout.trim() : undefined;
};

const contains = async (cwd: string, commit: string, ref: string): Promise<boolean> =>
  (await git(cwd, ['merge-base', '--is-ancestor', commit, ref])).ok;

async function isDisposableBlob(cwd: string, mode: string, blobSha: string): Promise<boolean> {
  if (mode !== '100644' && mode !== '100755') return false;
  const size = await git(cwd, ['cat-file', '-s', blobSha]);
  return size.ok && size.stdout.trim() === '0';
}

async function isDisposableCommitPath(cwd: string, filePath: string, mode: string, blobSha: string): Promise<boolean> {
  if (mode !== '100644' && mode !== '100755') return false;
  if (isPythonCachePath(filePath)) return true;
  if (filePath.replace(/\\/g, '/').startsWith('.commandcode/taste/')) {
    return isDisposableBlob(cwd, mode, blobSha);
  }
  return false;
}

async function isDisposableCommit(cwd: string, sha: string): Promise<boolean> {
  const diff = await git(cwd, ['diff-tree', '--no-commit-id', '--raw', '-r', '--root', '-z', sha]);
  if (!diff.ok) return false;
  const tokens = diff.stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const meta = tokens[i];
    if (!meta) continue;
    if (!meta.startsWith(':')) return false;
    const parts = meta.slice(1).split(' ');
    if (parts.length < 5) return false;
    const [oldMode, newMode, oldSha, newSha, status] = parts as [string, string, string, string, string];
    const path1 = tokens[++i];
    if (!path1) return false;
    if (status.startsWith('R') || status.startsWith('C')) {
      const path2 = tokens[++i];
      if (!path2) return false;
      if (!await isDisposableCommitPath(cwd, path1, oldMode, oldSha)) return false;
      if (!await isDisposableCommitPath(cwd, path2, newMode, newSha)) return false;
    } else if (status === 'D') {
      if (!await isDisposableCommitPath(cwd, path1, oldMode, oldSha)) return false;
    } else {
      if (!await isDisposableCommitPath(cwd, path1, newMode, newSha)) return false;
    }
  }
  return true;
}

/**
 * True when every commit in `baseRef..commitRef` holds nothing of unique value: either
 * patch-equivalent (`git cherry` says `-`) or changing only Python cache / empty agent scratch.
 */
async function commitsHoldNoValue(cwd: string, commitRef: string, baseRef: string): Promise<boolean> {
  if (!(await git(cwd, ['merge-base', baseRef, commitRef])).ok) return false;
  const merges = await git(cwd, ['rev-list', '--merges', '-n', '1', `${baseRef}..${commitRef}`]);
  if (!merges.ok || merges.stdout.trim()) return false;
  const cherry = await git(cwd, ['cherry', baseRef, commitRef]);
  if (!cherry.ok) return false;
  for (const line of cherry.stdout.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('- ')) continue;
    if (!line.startsWith('+ ')) return false;
    const sha = line.slice(2).trim();
    if (!/^[0-9a-f]{40,64}$/i.test(sha)) return false;
    if (!await isDisposableCommit(cwd, sha)) return false;
  }
  return true;
}

function isManagerRoot(run: RunRecord): boolean {
  return !!run.roster && !isOneAndOneRoster(run.roster) && run.dispatch?.rootRunId === run.id && !isPairRun(run);
}

const rootSettled = (root: RunRecord | undefined, isActive: (id: string) => boolean): root is RunRecord =>
  !!root && FINISHED.has(root.status) && root.autoResumeAt === undefined && !!root.branch && !isActive(root.id);

/** A live manager still integrating its workers: its accepted, merged workers can go right away. */
const rootLive = (root: RunRecord | undefined): root is RunRecord =>
  !!root && LIVE_ROOT.has(root.status) && !!root.branch;

const rootEligible = (root: RunRecord | undefined, isActive: (id: string) => boolean): root is RunRecord =>
  rootSettled(root, isActive) || rootLive(root);

/** A worker that still owns a branch the engine may judge. Live or resuming workers are not judged. */
function isCandidate(root: RunRecord, run: RunRecord, isActive: (id: string) => boolean): boolean {
  return run.id !== root.id && run.dispatch?.rootRunId === root.id && !isPairRun(run)
    && !!run.branch && run.branch !== root.branch && run.branch !== root.baseBranch && isSafeGitRef(run.branch)
    && run.worktree !== false && !run.inPlaceBranch && run.branchCleanup?.status !== 'deleted'
    && FINISHED.has(run.status) && !isActive(run.id) && run.autoResumeAt === undefined;
}

/** Git's own record that the branch never moved since its creation. No reflog proves nothing. */
async function neverCommitted(repoRoot: string, branch: string): Promise<boolean> {
  const log = await git(repoRoot, ['reflog', 'show', '--format=%gs', `refs/heads/${branch}`]);
  const entries = log.stdout.split(/\r?\n/).filter(Boolean);
  return log.ok && entries.length > 0 && entries.every((entry) => entry.startsWith('branch: Created from'));
}

/** The full commit the branch was created at, from its creation reflog entry; unproven = omitted. */
async function forkPointOf(repoRoot: string, branch: string): Promise<string | undefined> {
  const log = await git(repoRoot, ['reflog', 'show', '--format=%H%x09%gs', `refs/heads/${branch}`]);
  if (!log.ok) return undefined;
  const created = log.stdout.split(/\r?\n/).filter(Boolean)
    .map((line) => {
      const tab = line.indexOf('\t');
      return tab === -1 ? undefined : { sha: line.slice(0, tab).trim(), subject: line.slice(tab + 1) };
    })
    .filter((entry): entry is { sha: string; subject: string } => !!entry?.subject.startsWith('branch: Created from'));
  if (created.length !== 1) return undefined; // no reflog, or recreated: never guess
  const sha = created[0]!.sha;
  return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : undefined;
}

function isReviewOrInvestigate(run: RunRecord): boolean {
  return run.dispatch?.investigate === true
    || run.dispatch?.order?.kind === 'review' || run.dispatch?.kind === 'review';
}

/** A live root cleans only an accepted worker, or a review/investigate worker that left nothing behind. */
async function liveRootEligible(repoRoot: string, worker: RunRecord): Promise<boolean> {
  if (worker.status !== 'done') return false;
  const decision = worker.dispatch?.decision?.decision;
  if (decision === 'accept') return true;
  if (decision !== undefined) return false;
  if (!isReviewOrInvestigate(worker)) return false;
  if (worker.diffStat !== undefined && worker.diffStat.files !== 0) return false;
  return neverCommitted(repoRoot, worker.branch!);
}

function reviewRefs(run: RunRecord): string[] {
  return [...(run.dispatch?.reviewOf ?? []), ...(run.dispatch?.order?.reviewOf ?? [])];
}

function namesWorker(worker: RunRecord, ref: string): boolean {
  return ref === worker.branch || ref === worker.id || ref === worker.id.slice(0, 8)
    || (ref.length >= 6 && worker.id.startsWith(ref));
}

interface KeepVerdict {
  reason: string;
  /** Waiting on the manager or on another live task: a live root retries silently instead of noting it. */
  temporary?: boolean;
  /** Finished root whose branch must stay, while its own clean/disposable worktree dir may go. */
  reclaimDir?: boolean;
}

/** Why this branch must stay, or `undefined` when nothing of it would be lost. */
async function reasonToKeep(
  repoRoot: string,
  store: BranchCleanupStore,
  options: BranchCleanupOptions,
  root: RunRecord,
  worker: RunRecord,
  tip: string,
  rootTip: string,
  live: boolean,
): Promise<KeepVerdict | undefined> {
  if (options.rootBusy?.(root.id)) return { reason: 'a verify or merge is running in this tree', temporary: true };
  // `git rev-parse` resolves MERGE_HEAD through the manager worktree's `.git` file.
  if (root.worktreePath && existsSync(root.worktreePath)
    && (await git(root.worktreePath, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).ok) {
    return { reason: 'a merge is in progress in the manager worktree', temporary: true };
  }
  if (live) {
    const decision = worker.dispatch?.decision?.decision;
    if (decision !== 'accept' && worker.diffStat?.files !== 0 && !await neverCommitted(repoRoot, worker.branch!)) {
      return decision === 'leave-out'
        ? { reason: 'the manager left it out' }
        : { reason: 'the manager did not accept it', temporary: true };
    }
  }
  const commitsMerged = await contains(repoRoot, tip, rootTip) || await commitsHoldNoValue(repoRoot, tip, rootTip);
  if (live && !commitsMerged) return { reason: "not all of its commits are in the manager's branch", temporary: true };
  const runs = store.listRuns();
  const reviewer = runs.find((run) => run.id !== worker.id && !FINISHED.has(run.status)
    && reviewRefs(run).some((ref) => namesWorker(worker, ref)));
  if (reviewer) return { reason: `task ${reviewer.id.slice(0, 8)} is reviewing it`, temporary: true };
  const dependent = runs.find((run) => run.id !== worker.id && !FINISHED.has(run.status)
    && (run.baseBranch === worker.branch || run.dispatch?.after?.includes(worker.id)));
  if (dependent) return { reason: `task ${dependent.id.slice(0, 8)} still builds on it`, temporary: true };
  const path = worker.worktreePath && existsSync(worker.worktreePath) ? worker.worktreePath : undefined;
  const listed = await git(repoRoot, ['worktree', 'list', '--porcelain']);
  if (!listed.ok) return { reason: 'git could not list the worktrees', temporary: true };
  let listedAtOwnPath = false;
  for (const block of listed.stdout.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    if (lines.some((line) => line === 'prunable' || line.startsWith('prunable '))) continue;
    const at = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
    if (at && path && resolve(at).split(/[\\/]/).pop() === worker.id) listedAtOwnPath = true;
    if (!lines.includes(`branch refs/heads/${worker.branch}`)) continue;
    // `<runId>` names the task's own directory whichever way git spells the path.
    if (!at || !path || resolve(at).split(/[\\/]/).pop() !== worker.id) return { reason: 'it is checked out somewhere else' };
  }
  if (path) {
    if (!existsSync(join(path, '.git'))) {
      // Without its own `.git`, git would answer for the main checkout instead of this directory.
      if (listedAtOwnPath || !await isDisposableLeftoverDir(path)) {
        return { reason: 'its directory is no longer a git worktree' };
      }
    } else {
      const status = await inspectWorktreeStatus(path);
      if (!status.ok || status.dirty.length > 0) return { reason: 'its worktree has uncommitted changes' };
      const headTip = await headOf(path);
      const headSafe = !!headTip && (
        await contains(path, headTip, rootTip)
        || await commitsHoldNoValue(path, headTip, rootTip)
        || (!commitsMerged && (await contains(path, headTip, tip) || await commitsHoldNoValue(path, headTip, tip)))
      );
      // A detached or switched HEAD can hold commits the branch never saw.
      if (!headSafe) return { reason: "its worktree HEAD has commits that are not in the manager's branch" };
    }
  }
  if (!commitsMerged) {
    return { reason: "not all of its commits are in the manager's branch", temporary: true, reclaimDir: true };
  }
  return undefined;
}

function noteKept(store: BranchCleanupStore, options: BranchCleanupOptions, root: RunRecord, worker: RunRecord, reason: string): void {
  // Sweeps repeat on every terminal transition and boot: say each reason once.
  if (worker.branchCleanup?.status === 'kept' && worker.branchCleanup.reason === reason) return;
  store.updateRun(worker.id, { branchCleanup: { status: 'kept', at: new Date().toISOString(), reason } });
  const message = `kept branch ${worker.branch} of worker ${worker.id.slice(0, 8)} — ${reason}`;
  store.appendEvent(root.id, { type: 'note', message });
  appendLedger(options.dataDir, root.id, { type: 'branch-cleanup', runId: root.id, targetRunId: worker.id, outcome: 'kept', branch: worker.branch, reason });
}

async function stopWorkerProcesses(runId: string): Promise<void> {
  if (!taskProcessReapEnabled()) return;
  await reapTaskProcesses({ match: (id) => id === runId, stillSettled: () => true }).catch(() => undefined);
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

async function removeWorkerDirectory(
  repoRoot: string,
  options: BranchCleanupOptions,
  workerId: string,
  worktreePath: string,
  keepBranch: boolean,
): Promise<boolean> {
  if (options.lifecycle && await options.lifecycle.requiresGate(workerId)) {
    await options.lifecycle.reclaim(workerId); // the branch goes on the pass after teardown
    return false;
  }
  const remove = async () => {
    if (!existsSync(join(worktreePath, '.git'))) {
      if (options.remove) await options.remove(repoRoot, worktreePath);
      else await removeDisposableLeftoverDir(repoRoot, worktreePath);
      return;
    }
    const fn = options.remove ?? (keepBranch ? removeCleanWorktree : removeWorktree);
    await fn(repoRoot, worktreePath);
  };
  await remove();
  if (existsSync(worktreePath)) {
    // Windows can hold the directory open through a leftover process: stop it, retry a few times.
    await (options.stopProcesses ?? stopWorkerProcesses)(workerId);
    const retries = Math.max(0, options.maxRemovalRetries ?? REMOVAL_RETRIES);
    const delayMs = options.retryDelayMs ?? REMOVAL_RETRY_DELAY_MS;
    for (let attempt = 0; attempt < retries && existsSync(worktreePath); attempt += 1) {
      if (delayMs > 0) await delay(delayMs);
      await remove();
    }
  }
  return !existsSync(worktreePath);
}

async function cleanOne(
  repoRoot: string,
  store: BranchCleanupStore,
  options: BranchCleanupOptions,
  rootId: string,
  workerId: string,
): Promise<boolean> {
  // Re-read right before acting: a Continue since the sweep started must keep its branch.
  const root = store.getRun(rootId);
  const worker = store.getRun(workerId);
  if (!root || !rootEligible(root, options.isActive) || !worker || !isCandidate(root, worker, options.isActive)) return false;
  const live = rootLive(root);
  if (live && !await liveRootEligible(repoRoot, worker)) return false;
  const branch = worker.branch!;
  const tip = await tipOf(repoRoot, branch);
  const rootTip = await tipOf(repoRoot, root.branch!);
  if (!tip || !rootTip) return false;
  const verdict = await reasonToKeep(repoRoot, store, options, root, worker, tip, rootTip, live);
  if (verdict) {
    if (!live && verdict.reclaimDir && worker.worktreePath && existsSync(worker.worktreePath)) {
      const removed = await removeWorkerDirectory(repoRoot, options, worker.id, worker.worktreePath, true);
      if (removed) {
        await git(repoRoot, ['worktree', 'prune']);
        store.updateRun(worker.id, { worktreeReclaimedAt: new Date().toISOString() });
      }
    }
    if (!(live && verdict.temporary)) noteKept(store, options, root, worker, verdict.reason);
    return false;
  }
  if (worker.worktreePath && existsSync(worker.worktreePath)) {
    const removed = await removeWorkerDirectory(repoRoot, options, worker.id, worker.worktreePath, false);
    // Never delete the branch while its directory remains: leave a state the next trigger can finish.
    if (!removed) return false;
    await git(repoRoot, ['worktree', 'prune']);
    store.updateRun(worker.id, { worktreeReclaimedAt: new Date().toISOString() });
  } else {
    await git(repoRoot, ['worktree', 'prune']);
  }
  // Compare-and-delete: a commit that landed since `tip` was read makes git refuse.
  const baseSha = await forkPointOf(repoRoot, branch);
  const deleted = await git(repoRoot, ['update-ref', '--no-deref', '-d', `refs/heads/${branch}`, tip]);
  if (!deleted.ok) {
    noteKept(store, options, root, worker, `git refused to delete it: ${deleted.stderr.trim().slice(0, 200)}`);
    return false;
  }
  const at = new Date().toISOString();
  store.updateRun(worker.id, {
    branchCleanup: { status: 'deleted', at, tip, ...(baseSha ? { baseSha } : {}), mergedInto: root.branch! },
    ...(worker.worktreePath && !worker.worktreeReclaimedAt ? { worktreeReclaimedAt: at } : {}),
  });
  // Finished tasks forked from this branch keep a diff base: the same commit, by id.
  for (const run of store.listRuns()) {
    if (run.id !== worker.id && run.baseBranch === branch) store.updateRun(run.id, { baseBranch: tip });
  }
  const message = `deleted branch ${branch} of worker ${worker.id.slice(0, 8)} — its commits are in ${root.branch} (was ${tip.slice(0, 8)})`;
  store.appendEvent(root.id, { type: 'note', message });
  store.appendEvent(worker.id, { type: 'note', message: `branch ${branch} deleted after the merge; Continue restores it at ${tip.slice(0, 8)}` });
  appendLedger(options.dataDir, root.id, { type: 'branch-cleanup', runId: root.id, targetRunId: worker.id, outcome: 'deleted', branch, tip });
  return true;
}

const sweeps = new Map<string, Promise<unknown>>();

async function sweep(repoRoot: string, store: BranchCleanupStore, options: BranchCleanupOptions): Promise<string[]> {
  const cleaned: string[] = [];
  const runs = store.listRuns();
  const roots = options.rootId ? runs.filter((run) => run.id === options.rootId) : runs;
  for (const root of roots) {
    if (!isManagerRoot(root) || !rootEligible(root, options.isActive)) continue;
    for (const worker of runs) {
      if (!isCandidate(root, worker, options.isActive)) continue;
      try {
        await withRemovalClaim(worker.id, async () => {
          if (await cleanOne(repoRoot, store, options, root.id, worker.id)) cleaned.push(worker.id);
        });
      } catch {
        // best-effort: cleanup never breaks a terminal transition or boot.
      }
    }
  }
  return cleaned;
}

/** Delete merged worker branches of manager trees. Never throws; one sweep per repository at a time. */
export function cleanupWorkerBranches(
  repoRoot: string,
  store: BranchCleanupStore,
  options: BranchCleanupOptions,
): Promise<string[]> {
  const next = (sweeps.get(repoRoot) ?? Promise.resolve()).then(() => sweep(repoRoot, store, options)).catch(() => [] as string[]);
  sweeps.set(repoRoot, next);
  void next.finally(() => { if (sweeps.get(repoRoot) === next) sweeps.delete(repoRoot); });
  return next;
}
