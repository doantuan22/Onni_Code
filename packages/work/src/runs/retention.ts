// Count-based worktree retention (#483). A busy cockpit leaves one full repo
// checkout per finished task under `.ai/onni/worktrees/<runId>`; nothing bounds
// the total, so disk saturates. This module decides *which* finished worktrees
// to reclaim (directory only — the `onni/<id8>` branch is kept, so the work stays
// recoverable) and the thin I/O enforcer that performs the reclaim. The selector
// is pure and unit-testable; the enforcer never throws (helper discipline).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { autosaveCommit, branchFor, createBranchAt, createWorktree, localBranchExists, removeWorktree } from '../git-worktree.ts';
import { prunePrHeadRefs } from '../automations/pr-head.ts';
import type { RunRecord, RunStatus } from './store.ts';

/** The "finished" status set — mirrors `RunStore.archiveFinished`. A run at the
 *  `review` gate is deliberately excluded: it still needs its worktree to render
 *  the diff and open a draft PR, so reclaiming it would break the gate. */
const FINISHED: ReadonlySet<RunStatus> = new Set<RunStatus>(['done', 'failed', 'cancelled']);

/** Recency key for retention ordering: when a run finished, falling back to when
 *  it was created (a finished run should always have `finishedAt`, but old
 *  records may not). Lexicographic compare is correct for ISO-8601 timestamps. */
function recencyKey(run: RunRecord): string {
  return run.finishedAt ?? run.createdAt;
}

/**
 * A dispatched worker whose tree's ROOT has not reached a final state (docs/design/manager-worker.md):
 * its manager may still be merging `onni/<id8>`, and the worktree is where a failed merge is
 * inspected. Retention and manual removal both leave it alone until the root settles.
 */
export function protectedByLiveTree(run: RunRecord, runs: readonly RunRecord[]): boolean {
  const rootId = run.dispatch?.rootRunId;
  if (!rootId || rootId === run.id) return false;
  const root = runs.find((candidate) => candidate.id === rootId);
  return root !== undefined && !FINISHED.has(root.status);
}

/** A run is reclaimable when it is finished, still has a materialized worktree
 *  directory, and has not already been reclaimed. */
export function isReclaimable(run: RunRecord): boolean {
  return FINISHED.has(run.status) && !!run.worktreePath && !run.worktreeReclaimedAt;
}

/**
 * Given every run and the keep-count `keep`, return the ids of the finished
 * worktrees whose *directory* should be reclaimed: keep the `keep`
 * most-recently-finished reclaimable worktrees, reclaim the rest.
 *
 * `keep === 0` means "unlimited — never auto-reclaim" and returns `[]`.
 * Pure: no I/O, no mutation of the input.
 */
export function selectReclaimableWorktrees(runs: readonly RunRecord[], keep: number): string[] {
  if (!Number.isFinite(keep) || keep <= 0) return [];
  const reclaimable = runs
    .filter((run) => isReclaimable(run) && !protectedByLiveTree(run, runs))
    .sort((a, b) => (recencyKey(a) < recencyKey(b) ? 1 : recencyKey(a) > recencyKey(b) ? -1 : 0));
  return reclaimable.slice(keep).map((r) => r.id);
}

/** The slice of the runs store the enforcer needs. Kept structural so the
 *  enforcer stays easy to test and never imports the concrete store. */
export interface RetentionStore {
  listRuns(): RunRecord[];
  updateRun(id: string, patch: { worktreeReclaimedAt?: string }): unknown;
}

/** The slice of the store the re-materializer needs. */
export interface RematerializeStore {
  getRun(id: string): RunRecord | undefined;
  updateRun(id: string, patch: { worktreeReclaimedAt?: string; branchCleanup?: RunRecord['branchCleanup'] }): unknown;
}

/**
 * A resume and a reclaim pass race on one directory (27d2e432): the pass snapshots the runs, then
 * spends seconds per `git worktree remove`, so a run Continued meanwhile was spawned in a tree the
 * pass then deleted. A resume claims its run before reading it, and awaits a reclaim already in
 * flight; the pass re-reads each run right before removing it and skips a claimed one. The claim
 * only has to outlive the resume's switch to `running`, after which the run is not reclaimable.
 */
const RESUME_CLAIM_MS = 10 * 60_000;
const resumeClaims = new Map<string, number>();
const reclaimsInFlight = new Map<string, Promise<unknown>>();

function claimedForResume(runId: string, now = Date.now()): boolean {
  const at = resumeClaims.get(runId);
  if (at === undefined) return false;
  if (now - at < RESUME_CLAIM_MS) return true;
  resumeClaims.delete(runId);
  return false;
}

/** Run a removal under the same fence retention uses, so a resume waits for it and a resumed run is skipped. */
export async function withRemovalClaim(runId: string, remove: () => Promise<void>): Promise<void> {
  if (claimedForResume(runId) || reclaimsInFlight.has(runId)) return;
  let settle!: () => void;
  reclaimsInFlight.set(runId, new Promise<void>((resolve) => { settle = resolve; }));
  try {
    await remove();
  } finally {
    reclaimsInFlight.delete(runId);
    settle();
  }
}

/** The branch a new task may fork from: none once cleanup deleted it (its commits are in the manager's). */
export function liveBranchOf(run: Pick<RunRecord, 'branch' | 'branchCleanup'> | undefined): string | undefined {
  return run?.branchCleanup?.status === 'deleted' ? undefined : run?.branch;
}

/**
 * Recreate a worker branch the post-merge cleanup deleted, at the commit it held. Call it before a
 * resumed run gets a worktree: without the branch, one would be forked fresh off the base.
 * Returns false only when a deleted branch could not be brought back.
 */
export async function restoreCleanedBranch(
  repoRoot: string,
  store: RematerializeStore,
  runId: string,
): Promise<boolean> {
  resumeClaims.set(runId, Date.now());
  await reclaimsInFlight.get(runId)?.catch(() => undefined);
  const run = store.getRun(runId);
  if (run?.branchCleanup?.status !== 'deleted') return true;
  const { tip } = run.branchCleanup;
  if (!run.branch || !tip) return false;
  try {
    if (!await localBranchExists(repoRoot, run.branch)) await createBranchAt(repoRoot, run.branch, tip);
    store.updateRun(runId, { branchCleanup: undefined });
    return true;
  } catch {
    return false;
  }
}

/**
 * If retention (#483) reclaimed this run's worktree — branch kept, directory
 * gone, `worktreeReclaimedAt` stamped — re-materialize the directory (via the
 * idempotent `createWorktree`, which reattaches the surviving `onni/<id8>`
 * branch) and CLEAR the stamp. Called on the resume/continue path so a resumed
 * run regains its isolated tree and becomes eligible for retention again;
 * without it the run would keep a directory on disk while staying invisible to
 * the enforcer forever (a leak). Returns true when it re-materialized.
 * Best-effort: never throws (the caller falls back to the repo root).
 */
export async function rematerializeReclaimedWorktree(
  repoRoot: string,
  store: RematerializeStore,
  runId: string,
): Promise<boolean> {
  if (!await restoreCleanedBranch(repoRoot, store, runId)) return false;
  const run = store.getRun(runId);
  if (!run?.worktreePath || existsSync(run.worktreePath)) return false;
  try {
    // A directory removed outside onni comes back the same way, but only onto its own surviving
    // branch: a fresh tree off the base would silently stand in for the task's work (27d2e432).
    if (!run.worktreeReclaimedAt && !await localBranchExists(repoRoot, run.branch ?? branchFor(runId))) return false;
    await createWorktree(repoRoot, runId, run.baseBranch ?? 'HEAD', { branch: run.branch });
    store.updateRun(runId, { worktreeReclaimedAt: undefined });
    return true;
  } catch {
    return false;
  }
}

/**
 * Enforce the retention budget: reclaim the *directory* of every over-limit
 * finished worktree (branch kept via `removeWorktree` without the branch arg),
 * stamping `worktreeReclaimedAt` on each run actually reclaimed. Returns the
 * reclaimed run ids (for logging/SSE).
 *
 * Never throws (helper discipline). `removeWorktree` is best-effort and does not
 * report failure, so a run is stamped only once its directory is confirmed gone
 * — a locked/permission failure leaves the stamp unset so the next pass retries.
 * Idempotent under races: `removeWorktree` is `--force` + `prune` and a repeated
 * stamp is harmless.
 */
export interface ReclaimOptions {
  /** Timestamp source for the stamp — injectable for deterministic tests. */
  now?: () => string;
  lifecycle?: { requiresGate(runId: string): Promise<boolean>; reclaim(runId: string): Promise<boolean> };
  /** Directory reclaimer — defaults to the real `removeWorktree` (branch kept).
   *  Injectable so tests can exercise the "removal failed" branch without brittle
   *  filesystem-permission tricks. */
  remove?: (repoRoot: string, worktreePath: string) => Promise<void>;
}

export async function reclaimWorktrees(
  repoRoot: string,
  store: RetentionStore,
  keep: number,
  opts: ReclaimOptions = {},
): Promise<string[]> {
  const now = opts.now ?? (() => new Date().toISOString());
  const remove = opts.remove ?? ((root, path) => removeWorktree(root, path)); // branch kept
  const runs = store.listRuns();
  const byId = new Map(runs.map((r) => [r.id, r]));
  const reclaimed: string[] = [];
  for (const id of selectReclaimableWorktrees(runs, keep)) {
    // The snapshot above is seconds old by now; a run Continued since must keep its tree.
    const run = store.listRuns().find((candidate) => candidate.id === id) ?? byId.get(id);
    if (!run?.worktreePath || !isReclaimable(run) || protectedByLiveTree(run, store.listRuns()) || claimedForResume(id)) continue;
    let settle!: () => void;
    reclaimsInFlight.set(id, new Promise<void>((resolve) => { settle = resolve; }));
    try {
      if (opts.lifecycle && await opts.lifecycle.requiresGate(id)) {
        await opts.lifecycle.reclaim(id);
        continue;
      }
      // The removal is forced, so whatever is uncommitted goes onto the branch first; a tree that
      // cannot be saved (mid-merge, locked index) is kept. Without its own `.git` the directory would
      // resolve to the MAIN checkout, and the commit would land there.
      if (existsSync(join(run.worktreePath, '.git'))) {
        const saved = await autosaveCommit(run.worktreePath, 'run finalize');
        if (saved === 'refused' || saved === 'failed') continue;
      }
      await remove(repoRoot, run.worktreePath);
      if (existsSync(run.worktreePath)) continue; // reclaim failed; retry next pass
      store.updateRun(id, { worktreeReclaimedAt: now() });
      reclaimed.push(id);
    } catch {
      // best-effort: never let retention crash a terminal transition or startup.
    } finally {
      reclaimsInFlight.delete(id);
      settle();
    }
  }
  // A reclaimed pull-request head run no longer needs its `refs/onni/pr/<n>` (spec
  // 2026-10-06-agentic-e2e-checks Phase 3). Swept here because this runs at startup (after the
  // orphan prune) and after every terminal transition — the paths a worktree disappears by.
  // Gated on a run still carrying a PR head: a workspace that has none skips the `for-each-ref`
  // git spawn on every settle. Deleting the last such run sweeps through `sweepPrHeadRefs`.
  const current = store.listRuns();
  let hasPrHead = false;
  const needed = new Set<number>();
  for (const run of current) {
    if (!run.prHead) continue;
    hasPrHead = true;
    if (run.worktreePath && !run.worktreeReclaimedAt && existsSync(run.worktreePath)) {
      needed.add(run.prHead.number);
    }
  }
  if (hasPrHead) await prunePrHeadRefs(repoRoot, needed).catch(() => undefined);
  return reclaimed;
}
