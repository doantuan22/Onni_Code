import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assistRequestSchema, isOneAndOneRoster } from '@onni/contract';
import { isAssistId } from '../dispatch/assist.ts';
import { LifecycleStore, LifecycleStoreError } from '../worktree-lifecycle/store.ts';
import { isPairRun } from './pair-mutation.ts';
import { withRemovalClaim } from './retention.ts';
import type { RunPurgeState, RunRecord, RunStatus, StepState } from './store.ts';

const FINISHED: ReadonlySet<RunStatus> = new Set<RunStatus>(['done', 'failed', 'cancelled']);
const TERMINAL_LIFECYCLE_STATES = new Set(['completed', 'bypassed', 'cancelled', 'kept']);
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const FULL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID8_RE = /^[A-Za-z0-9_-]{8}$/;
const ORPHAN_RUN_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.[^/\\]+|-images)$/i;
const DEFAULT_ORPHAN_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const COMPACT_REPORT_RESULT_MAX_CHARS = 2_000;

export interface FsRemovalOps {
  unlink: (path: string) => void;
  rmdir: (path: string) => void;
}

const DEFAULT_FS_OPS: FsRemovalOps = {
  unlink: unlinkSync,
  rmdir: rmdirSync,
};

export function isSafePurgeId(id: string): boolean {
  return typeof id === 'string' && SAFE_ID_RE.test(id) && id !== '.' && !id.includes('..');
}

function isInsideDir(targetPath: string, parentDir: string): boolean {
  const resolvedParent = resolve(parentDir);
  const resolvedTarget = resolve(targetPath);
  if (!resolvedTarget.startsWith(`${resolvedParent}${sep}`)) return false;
  const rel = relative(resolvedParent, resolvedTarget);
  return Boolean(rel) && rel !== '.' && !rel.startsWith('..') && !isAbsolute(rel);
}

/** True when `rootAnchor` or any existing segment along `rootAnchor -> targetPath` is a symlink/junction. */
function hasSymlinkSegment(targetPath: string, rootAnchor: string): boolean {
  const anchor = resolve(rootAnchor);
  const target = resolve(targetPath);
  if (target !== anchor && !isInsideDir(target, anchor)) return true;
  try {
    if (lstatSync(anchor).isSymbolicLink()) return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  const rel = relative(anchor, target);
  if (!rel || rel === '.') return false;
  let cursor = anchor;
  for (const part of rel.split(/[\\/]+/).filter(Boolean)) {
    cursor = join(cursor, part);
    try {
      if (lstatSync(cursor).isSymbolicLink()) return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      return true;
    }
  }
  return false;
}

function isAbsent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function removeLinkEntry(linkPath: string, ops: FsRemovalOps): boolean {
  try {
    ops.unlink(linkPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      // Windows junctions may reject unlink on older runtimes; fall back to rmdir on the link itself.
      try {
        ops.rmdir(linkPath);
      } catch (rmdirErr) {
        if ((rmdirErr as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      }
    }
  }
  return isAbsent(linkPath);
}

function removeDirectorySafely(dirPath: string, ops: FsRemovalOps): boolean {
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }

  let allChildrenOk = true;
  for (const entry of entries) {
    const childPath = join(dirPath, entry.name);
    if (entry.isSymbolicLink()) {
      if (!removeLinkEntry(childPath, ops)) allChildrenOk = false;
      continue;
    }

    let childStat;
    try {
      childStat = lstatSync(childPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') allChildrenOk = false;
      continue;
    }
    if (childStat.isSymbolicLink()) {
      if (!removeLinkEntry(childPath, ops)) allChildrenOk = false;
      continue;
    }
    if (childStat.isDirectory()) {
      if (!removeDirectorySafely(childPath, ops)) allChildrenOk = false;
      continue;
    }
    try {
      ops.unlink(childPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        allChildrenOk = false;
        continue;
      }
    }
    if (!isAbsent(childPath)) allChildrenOk = false;
  }
  if (!allChildrenOk) return false;

  try {
    ops.rmdir(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  return isAbsent(dirPath);
}

/**
 * Remove one file or directory tree without following symlinks or junctions, continuing across
 * siblings when an individual path fails (e.g. a Windows file lock), and confirming absence.
 * Links inside a directory target are unlinked themselves without stat on or entry into their target.
 */
export function removeEntrySafely(
  targetPath: string,
  baseDir: string,
  rootAnchor: string,
  ops: FsRemovalOps = DEFAULT_FS_OPS,
): boolean {
  const resolvedBase = resolve(baseDir);
  const resolvedAnchor = resolve(rootAnchor);
  if (!isInsideDir(targetPath, resolvedBase)) return false;
  if (resolvedBase !== resolvedAnchor && !isInsideDir(resolvedBase, resolvedAnchor)) return false;
  if (hasSymlinkSegment(targetPath, resolvedAnchor)) return false;

  let stat;
  try {
    stat = lstatSync(targetPath);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
  if (stat.isSymbolicLink()) return false;

  if (!stat.isDirectory()) {
    try {
      ops.unlink(targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    return isAbsent(targetPath);
  }

  return removeDirectorySafely(targetPath, ops);
}

/**
 * Per-path removal used by `RunStore.deleteRun` and `pruneOldRuns`: each target is attempted
 * independently so one locked file never prevents deleting the rest. Returns true when every
 * targeted path is verified absent.
 */
export function purgeRunArtifactsSync(
  dataDir: string,
  runId: string,
  options: { removeDispatchRoot?: boolean; fsOps?: FsRemovalOps } = {},
): boolean {
  if (!isSafePurgeId(runId)) return false;
  const ops = options.fsOps ?? DEFAULT_FS_OPS;
  const runsDir = join(dataDir, 'runs');
  const targets: Array<{ path: string; base: string }> = [
    { path: join(runsDir, `${runId}.ndjson`), base: runsDir },
    { path: join(runsDir, `${runId}.handoff.md`), base: runsDir },
    { path: join(runsDir, `${runId}-images`), base: runsDir },
    { path: join(runsDir, `${runId}.deferred-messages`), base: runsDir },
    { path: join(dataDir, 'tmp', runId), base: join(dataDir, 'tmp') },
    { path: join(dataDir, 'drafts', runId), base: join(dataDir, 'drafts') },
    { path: join(dataDir, 'layouts', `${runId}.json`), base: join(dataDir, 'layouts') },
  ];
  if (options.removeDispatchRoot) {
    targets.push({ path: join(dataDir, 'dispatch', runId), base: join(dataDir, 'dispatch') });
  }
  let allClean = true;
  for (const target of targets) {
    if (!removeEntrySafely(target.path, target.base, dataDir, ops)) {
      allClean = false;
    }
  }
  return allClean;
}

function compactStep(step: StepState): StepState {
  return {
    id: step.id,
    name: step.name,
    kind: step.kind,
    status: step.status,
    iterations: step.iterations,
    tokensUsed: step.tokensUsed,
    ...(step.retriesUsed !== undefined ? { retriesUsed: step.retriesUsed } : {}),
    ...(step.inputTokens !== undefined ? { inputTokens: step.inputTokens } : {}),
    ...(step.outputTokens !== undefined ? { outputTokens: step.outputTokens } : {}),
    ...(step.costUsd !== undefined ? { costUsd: step.costUsd } : {}),
    ...(step.startedAt !== undefined ? { startedAt: step.startedAt } : {}),
    ...(step.finishedAt !== undefined ? { finishedAt: step.finishedAt } : {}),
    ...(step.backend !== undefined ? { backend: step.backend } : {}),
    ...(step.modelIdentity !== undefined ? { modelIdentity: step.modelIdentity } : {}),
  };
}

function compactDispatch(dispatch: RunRecord['dispatch']): RunRecord['dispatch'] {
  if (!dispatch) return undefined;
  const report = dispatch.report
    ? {
        status: dispatch.report.status,
        result: dispatch.report.result.length > COMPACT_REPORT_RESULT_MAX_CHARS
          ? `${dispatch.report.result.slice(0, COMPACT_REPORT_RESULT_MAX_CHARS)}…`
          : dispatch.report.result,
        evidence: [],
        side_effects: [],
        errors: [],
        checks: [],
        suggestions: [],
        ...(dispatch.report.confidence !== undefined ? { confidence: dispatch.report.confidence } : {}),
        ...(dispatch.report.verdict !== undefined ? { verdict: dispatch.report.verdict } : {}),
      }
    : undefined;
  const verify = dispatch.verify
    ? {
        runs: dispatch.verify.runs,
        ...(dispatch.verify.last
          ? {
              last: {
                at: dispatch.verify.last.at,
                state: dispatch.verify.last.state,
                source: dispatch.verify.last.source,
                ...(dispatch.verify.last.headCommit !== undefined ? { headCommit: dispatch.verify.last.headCommit } : {}),
                results: [],
              },
            }
          : {}),
      }
    : undefined;
  return {
    rootRunId: dispatch.rootRunId,
    ...(dispatch.parentRunId !== undefined ? { parentRunId: dispatch.parentRunId } : {}),
    ...(dispatch.kind !== undefined ? { kind: dispatch.kind } : {}),
    ...(dispatch.investigate !== undefined ? { investigate: dispatch.investigate } : {}),
    ...(dispatch.workerKey !== undefined ? { workerKey: dispatch.workerKey } : {}),
    ...(dispatch.budgetUsd !== undefined ? { budgetUsd: dispatch.budgetUsd } : {}),
    ...(dispatch.forkCommit !== undefined ? { forkCommit: dispatch.forkCommit } : {}),
    ...(dispatch.after !== undefined ? { after: dispatch.after } : {}),
    ...(dispatch.reviewOf !== undefined ? { reviewOf: dispatch.reviewOf } : {}),
    ...(dispatch.decision !== undefined ? { decision: dispatch.decision } : {}),
    ...(report !== undefined ? { report } : {}),
    ...(verify !== undefined ? { verify } : {}),
    ...(dispatch.managerCancellation !== undefined ? { managerCancellation: dispatch.managerCancellation } : {}),
  };
}

/**
 * Strip prompts, session ids, order bodies, queued messages, and other bulk from a merged
 * worker record while keeping everything limits, scorecards, task trees, git diffs, and the
 * read-only summary UI depend on.
 */
export function compactWorkerRunRecord(run: RunRecord, purge: RunPurgeState): RunRecord {
  const dispatch = compactDispatch(run.dispatch);
  return {
    id: run.id,
    title: run.title,
    ...(run.titleSummary !== undefined ? { titleSummary: run.titleSummary } : {}),
    ...(run.titleOrigin !== undefined ? { titleOrigin: run.titleOrigin } : {}),
    ...(run.diffStat !== undefined ? { diffStat: run.diffStat } : {}),
    workflow: run.workflow,
    task: '',
    ...(run.model !== undefined ? { model: run.model } : {}),
    ...(run.modelIdentity !== undefined ? { modelIdentity: run.modelIdentity } : {}),
    ...(run.runner !== undefined ? { runner: run.runner } : {}),
    ...(run.limits !== undefined ? { limits: run.limits } : {}),
    ...(run.limitUsage !== undefined ? { limitUsage: run.limitUsage } : {}),
    ...(run.limitHit !== undefined ? { limitHit: run.limitHit } : {}),
    ...(run.failureClass !== undefined ? { failureClass: run.failureClass } : {}),
    ...(run.waitExpiredAt !== undefined ? { waitExpiredAt: run.waitExpiredAt } : {}),
    ...(run.automation !== undefined ? { automation: run.automation } : {}),
    ...(run.automationTrigger !== undefined ? { automationTrigger: run.automationTrigger } : {}),
    ...(run.automationTracker !== undefined ? { automationTracker: run.automationTracker } : {}),
    ...(run.prHead !== undefined ? { prHead: run.prHead } : {}),
    ...(run.untrustedHead !== undefined ? { untrustedHead: run.untrustedHead } : {}),
    ...(dispatch !== undefined ? { dispatch } : {}),
    status: run.status,
    createdAt: run.createdAt,
    ...(run.startedAt !== undefined ? { startedAt: run.startedAt } : {}),
    ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
    tokensUsed: run.tokensUsed,
    ...(run.inputTokens !== undefined ? { inputTokens: run.inputTokens } : {}),
    ...(run.outputTokens !== undefined ? { outputTokens: run.outputTokens } : {}),
    ...(run.costUsd !== undefined ? { costUsd: run.costUsd } : {}),
    ...(run.pullRequestUrl !== undefined ? { pullRequestUrl: run.pullRequestUrl } : {}),
    ...(run.referencedPullRequestUrl !== undefined ? { referencedPullRequestUrl: run.referencedPullRequestUrl } : {}),
    ...(run.prNumber !== undefined ? { prNumber: run.prNumber } : {}),
    ...(run.prRefs !== undefined ? { prRefs: run.prRefs } : {}),
    ...(run.issueNumber !== undefined ? { issueNumber: run.issueNumber } : {}),
    ...(run.referencedIssueUrl !== undefined ? { referencedIssueUrl: run.referencedIssueUrl } : {}),
    ...(run.markerRefs !== undefined ? { markerRefs: run.markerRefs } : {}),
    ...(run.worktree !== undefined ? { worktree: run.worktree } : {}),
    ...(run.worktreePath !== undefined ? { worktreePath: run.worktreePath } : {}),
    ...(run.worktreeLifecycle !== undefined ? { worktreeLifecycle: run.worktreeLifecycle } : {}),
    ...(run.branch !== undefined ? { branch: run.branch } : {}),
    ...(run.baseBranch !== undefined ? { baseBranch: run.baseBranch } : {}),
    ...(run.worktreeReclaimedAt !== undefined ? { worktreeReclaimedAt: run.worktreeReclaimedAt } : {}),
    ...(run.branchCleanup !== undefined ? { branchCleanup: run.branchCleanup } : {}),
    ...(run.groupId !== undefined ? { groupId: run.groupId } : {}),
    ...(run.variant !== undefined ? { variant: run.variant } : {}),
    ...(run.peakRssBytes !== undefined ? { peakRssBytes: run.peakRssBytes } : {}),
    ...(run.peakProcCount !== undefined ? { peakProcCount: run.peakProcCount } : {}),
    archived: run.archived,
    ...(run.archivedAt !== undefined ? { archivedAt: run.archivedAt } : {}),
    ...(run.pinned !== undefined ? { pinned: run.pinned } : {}),
    ...(run.pinnedAt !== undefined ? { pinnedAt: run.pinnedAt } : {}),
    ...(run.seenAt !== undefined ? { seenAt: run.seenAt } : {}),
    ...(run.lastViewedSeq !== undefined ? { lastViewedSeq: run.lastViewedSeq } : {}),
    purge,
    steps: run.steps.map(compactStep),
  };
}

export interface PurgeStore {
  listRuns(): RunRecord[];
  getRun(id: string): RunRecord | undefined;
  compactPurgedRun(id: string, purge: RunPurgeState): RunRecord | undefined;
  markPurgeDone(id: string, at: string): RunRecord | undefined;
}

export interface PurgeWorkersOptions {
  dataDir: string;
  isActive: (runId: string) => boolean;
  rootBusy?: (rootId: string) => boolean;
  rootId?: string;
  now?: () => string;
  fsOps?: FsRemovalOps;
}

function isEligibleRoot(root: RunRecord | undefined, options: PurgeWorkersOptions): root is RunRecord {
  if (!root) return false;
  if (root.dispatch?.rootRunId !== root.id || root.dispatch?.parentRunId) return false;
  if (isPairRun(root) || (root.roster && isOneAndOneRoster(root.roster))) return false;
  if (root.status !== 'done' || options.isActive(root.id)) return false;
  if (options.rootBusy?.(root.id)) return false;
  return true;
}

function isEligibleWorker(root: RunRecord, worker: RunRecord, options: PurgeWorkersOptions): boolean {
  if (worker.id === root.id || worker.dispatch?.rootRunId !== root.id) return false;
  if (isPairRun(worker)) return false;
  if (!FINISHED.has(worker.status) || options.isActive(worker.id)) return false;
  if (worker.autoResumeAt !== undefined) return false;
  if (worker.worktreeLifecycle?.activeOperationId) return false;
  if (worker.branchCleanup?.status !== 'deleted') return false;
  if (worker.dispatch?.decision?.decision === 'leave-out') return false;
  return true;
}

function removeClosedAssistForWorker(
  dataDir: string,
  rootId: string,
  workerId: string,
  ops: FsRemovalOps,
): boolean {
  const assistDir = join(dataDir, 'dispatch', rootId, 'assist');
  if (hasSymlinkSegment(assistDir, dataDir)) return false;
  if (!existsSync(assistDir)) return true;
  let names: string[];
  try {
    names = readdirSync(assistDir);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
  let allClean = true;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const assistId = name.slice(0, -'.json'.length);
    if (!isAssistId(assistId)) continue;
    const path = join(assistDir, name);
    let stat;
    try {
      stat = lstatSync(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') allClean = false;
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;

    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') allClean = false;
      continue;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      continue;
    }
    const parsed = assistRequestSchema.safeParse(parsedJson);
    if (!parsed.success) continue;
    if (parsed.data.workerId !== workerId || parsed.data.state === 'open') continue;
    if (!removeEntrySafely(path, assistDir, dataDir, ops)) allClean = false;
  }
  return allClean;
}

async function removeTerminalLifecycleHistory(
  repoRoot: string,
  dataDir: string,
  workerId: string,
  ops: FsRemovalOps,
): Promise<boolean> {
  const lifecycleDir = join(dataDir, 'lifecycle');
  if (hasSymlinkSegment(lifecycleDir, dataDir)) return false;
  if (!existsSync(lifecycleDir)) return true;

  const worktreeRecordPath = join(lifecycleDir, 'worktrees', `${workerId}.json`);
  if (hasSymlinkSegment(worktreeRecordPath, dataDir)) return false;
  if (!existsSync(worktreeRecordPath)) return true;

  const lifecycleStore = new LifecycleStore(dataDir, repoRoot);
  try {
    return await lifecycleStore.withWorktreeLock(workerId, async () => {
      const record = await lifecycleStore.readWorktree(workerId);
      if (!record) return true;
      if (record.activeOperationId) return false;
      if (!isAbsent(record.worktreePath)) return false;
      const { records } = await lifecycleStore.listWorktrees();
      if (records.some((other) => other.runId !== workerId && other.worktreeId === record.worktreeId)) {
        return false;
      }
      const { operations, errors } = await lifecycleStore.listOperationsWithErrors(record.worktreeId);
      if (errors.length > 0) return false;
      if (!operations.every((op) => TERMINAL_LIFECYCLE_STATES.has(op.state))) return false;

      let allClean = true;
      const opsDir = join(lifecycleDir, 'operations');
      const outputDir = join(lifecycleDir, 'output');
      for (const op of operations) {
        if (!removeEntrySafely(join(outputDir, `${op.id}.ndjson`), outputDir, dataDir, ops)) {
          allClean = false;
          continue;
        }
        if (!removeEntrySafely(join(opsDir, `${op.id}.json`), opsDir, dataDir, ops)) {
          allClean = false;
        }
      }
      if (!allClean) return false;
      return removeEntrySafely(worktreeRecordPath, join(lifecycleDir, 'worktrees'), dataDir, ops);
    });
  } catch (err) {
    if (err instanceof LifecycleStoreError) return false;
    return false;
  }
}

async function purgeOneWorker(
  repoRoot: string,
  store: PurgeStore,
  options: PurgeWorkersOptions,
  workerId: string,
): Promise<boolean> {
  if (!isSafePurgeId(workerId)) return false;
  const now = options.now ?? (() => new Date().toISOString());
  const ops = options.fsOps ?? DEFAULT_FS_OPS;

  const worker = store.getRun(workerId);
  if (!worker || worker.purge?.status === 'done') return false;
  if (options.isActive(worker.id)) return false;
  if (worker.branchCleanup?.status !== 'deleted') return false;
  if (worker.dispatch?.decision?.decision === 'leave-out') return false;

  const rootId = worker.dispatch?.rootRunId;
  const root = rootId ? store.getRun(rootId) : undefined;
  if (worker.purge?.status !== 'pending') {
    if (!isEligibleRoot(root, options) || !isEligibleWorker(root, worker, options)) return false;
    if (!store.compactPurgedRun(worker.id, { status: 'pending', at: now() })) return false;
  }

  let allClean = purgeRunArtifactsSync(options.dataDir, worker.id, {
    removeDispatchRoot: false,
    fsOps: ops,
  });

  if (rootId && isSafePurgeId(rootId)) {
    const id8 = worker.id.slice(0, 8);
    if (worker.id.length >= 8 && ID8_RE.test(id8) && id8 !== 'root') {
      const sharedId8 = store.listRuns().some(
        (candidate) =>
          candidate.id !== worker.id
          && (candidate.id === rootId || candidate.dispatch?.rootRunId === rootId)
          && candidate.id.slice(0, 8) === id8,
      );
      if (!sharedId8) {
        const treeDir = join(options.dataDir, 'dispatch', rootId);
        const unitsBase = join(treeDir, 'units');
        const inboxBase = join(treeDir, 'inbox');
        if (!removeEntrySafely(join(unitsBase, id8), unitsBase, options.dataDir, ops)) allClean = false;
        if (!removeEntrySafely(join(inboxBase, id8), inboxBase, options.dataDir, ops)) allClean = false;
      }
    }
    if (!removeClosedAssistForWorker(options.dataDir, rootId, worker.id, ops)) {
      allClean = false;
    }
  }

  if (!await removeTerminalLifecycleHistory(repoRoot, options.dataDir, worker.id, ops)) {
    allClean = false;
  }

  if (!allClean) return false;
  store.markPurgeDone(worker.id, now());
  return true;
}

const sweeps = new Map<string, Promise<unknown>>();

async function runPurgeSweep(
  repoRoot: string,
  store: PurgeStore,
  options: PurgeWorkersOptions,
): Promise<string[]> {
  const purged: string[] = [];
  const runs = store.listRuns();
  const byId = new Map(runs.map((run) => [run.id, run]));
  const candidateIds: string[] = [];

  for (const worker of runs) {
    if (worker.purge?.status === 'done') continue;
    const rootId = worker.dispatch?.rootRunId;
    if (options.rootId && rootId !== options.rootId) continue;
    if (worker.purge?.status === 'pending') {
      if (!options.isActive(worker.id) && worker.branchCleanup?.status === 'deleted'
          && worker.dispatch?.decision?.decision !== 'leave-out') {
        candidateIds.push(worker.id);
      }
      continue;
    }
    if (!rootId || worker.id === rootId) continue;
    const root = byId.get(rootId);
    if (isEligibleRoot(root, options) && isEligibleWorker(root, worker, options)) {
      candidateIds.push(worker.id);
    }
  }

  for (const workerId of candidateIds) {
    try {
      await withRemovalClaim(workerId, async () => {
        if (await purgeOneWorker(repoRoot, store, options, workerId)) {
          purged.push(workerId);
        }
      });
    } catch {
      // Best-effort: never break a terminal transition or boot.
    }
  }
  return purged;
}

/**
 * Purge on-disk artifacts of accepted+merged workers whose manager root is `done`.
 * Never throws; one sweep per repository at a time.
 */
export function purgeMergedWorkers(
  repoRoot: string,
  store: PurgeStore,
  options: PurgeWorkersOptions,
): Promise<string[]> {
  const key = resolve(repoRoot);
  const next = (sweeps.get(key) ?? Promise.resolve())
    .then(() => runPurgeSweep(repoRoot, store, options))
    .catch(() => [] as string[]);
  sweeps.set(key, next);
  void next.finally(() => {
    if (sweeps.get(key) === next) sweeps.delete(key);
  });
  return next;
}

export interface OrphanSweepStore {
  listRuns(): RunRecord[];
  getIndexReadHealth(): { state: 'complete' | 'unavailable'; omittedRuns: number; reason?: string };
  mayOwnWorktree(id: string): boolean;
  hasLoadedIndex(): boolean;
}

export interface OrphanSweepOptions {
  nowMs?: number;
  minAgeMs?: number;
  fsOps?: FsRemovalOps;
}

function isOlderThanAge(targetPath: string, minAgeMs: number, nowMs: number): boolean {
  let stat;
  try {
    stat = lstatSync(targetPath);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink()) return false;
  let newest = stat.mtimeMs;
  if (stat.isDirectory()) {
    const stack = [targetPath];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return false;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) return false;
        const child = join(dir, entry.name);
        let childStat;
        try {
          childStat = lstatSync(child);
        } catch {
          return false;
        }
        if (childStat.isSymbolicLink()) return false;
        if (childStat.mtimeMs > newest) newest = childStat.mtimeMs;
        if (childStat.isDirectory()) stack.push(child);
      }
    }
  }
  return nowMs - newest >= minAgeMs;
}

/**
 * Boot-time orphan GC for `dispatch/<uuid>` and `runs/<uuid>.*` that have no run row.
 * Refuses to run when the index failed to load cleanly, requires full UUID names, skips any
 * id referenced as a run's `id`, `rootRunId`, or `parentRunId`, and spares entries < 24 h old.
 */
export function sweepOrphanRunData(
  dataDir: string,
  store: OrphanSweepStore,
  options: OrphanSweepOptions = {},
): string[] {
  if (store.getIndexReadHealth().state !== 'complete') return [];
  if (!store.hasLoadedIndex() || !existsSync(join(dataDir, 'runs.json'))) return [];
  const nowMs = options.nowMs ?? Date.now();
  const minAgeMs = options.minAgeMs ?? DEFAULT_ORPHAN_MIN_AGE_MS;
  const ops = options.fsOps ?? DEFAULT_FS_OPS;

  const referenced = new Set<string>();
  for (const run of store.listRuns()) {
    referenced.add(run.id);
    if (run.dispatch?.rootRunId) referenced.add(run.dispatch.rootRunId);
    if (run.dispatch?.parentRunId) referenced.add(run.dispatch.parentRunId);
  }

  const canSweepId = (id: string): boolean => {
    if (referenced.has(id)) return false;
    try {
      return !store.mayOwnWorktree(id);
    } catch {
      return false;
    }
  };

  const removed: string[] = [];
  const dispatchDir = join(dataDir, 'dispatch');
  if (!hasSymlinkSegment(dispatchDir, dataDir) && existsSync(dispatchDir)) {
    try {
      for (const entry of readdirSync(dispatchDir, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || !FULL_UUID_RE.test(entry.name)) continue;
        if (!canSweepId(entry.name)) continue;
        const target = join(dispatchDir, entry.name);
        if (!isOlderThanAge(target, minAgeMs, nowMs)) continue;
        if (removeEntrySafely(target, dispatchDir, dataDir, ops)) {
          removed.push(`dispatch/${entry.name}`);
        }
      }
    } catch {
      // Best-effort at boot.
    }
  }

  const runsDir = join(dataDir, 'runs');
  if (!hasSymlinkSegment(runsDir, dataDir) && existsSync(runsDir)) {
    try {
      for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const match = ORPHAN_RUN_FILE_RE.exec(entry.name);
        if (!match) continue;
        const id = match[1]!;
        if (!canSweepId(id)) continue;
        const target = join(runsDir, entry.name);
        if (!isOlderThanAge(target, minAgeMs, nowMs)) continue;
        if (removeEntrySafely(target, runsDir, dataDir, ops)) {
          removed.push(`runs/${entry.name}`);
        }
      }
    } catch {
      // Best-effort at boot.
    }
  }

  return removed;
}
