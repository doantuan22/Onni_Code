import { execFile, execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isSafeGitRef } from '../git-refs.ts';

export interface WorkVolume {
  files: number;
  lines: number;
}

export interface OwnWorkFacts {
  own: WorkVolume;
  delivered: WorkVolume;
  head: string;
  mergePending: boolean;
}

export interface OwnWorkInput {
  cwd: string;
  base: string;
  since?: string;
  workers: readonly { id: string; tip: string; fork?: string }[];
}

const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{40,64}$/i;

const LOCKFILE_NAMES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'bun.lockb',
  'go.sum',
  'package.resolved',
  'flake.lock',
]);

const SKIPPED_SEGMENTS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.output',
  '.cache',
  '.turbo',
  'target',
  '__snapshots__',
  'generated',
]);

/**
 * Paths that do not count toward a work volume on either side: lockfiles, snapshots, generated,
 * minified, build output and dependency directories. Binary files are handled by the numstat
 * parser instead (git reports `-` for both counters).
 */
export function isWorkVolumePath(path: string): boolean {
  // In-place runs can see the engine's own ledger, even the approval prompt itself.
  if (/^\.ai[\\/]onni[\\/]/.test(path)) return false;
  const segments = path.replace(/\\/g, '/').split('/').filter(Boolean);
  if (segments.length === 0) return false;
  if (segments.some((segment) => SKIPPED_SEGMENTS.has(segment.toLowerCase()))) return false;
  const name = (segments[segments.length - 1] ?? '').toLowerCase();
  if (name.endsWith('.lock') || LOCKFILE_NAMES.has(name)) return false;
  if (name.endsWith('.snap') || /\.min(?:\.[^/]+)?$/.test(name)) return false;
  if (/(?:^|[._-])generated(?:[._-]|$)/.test(name)) return false;
  return true;
}

interface GitResult {
  ok: boolean;
  stdout: string;
}

interface NumstatEntry {
  path: string;
  adds: number;
  dels: number;
  binary: boolean;
}

interface CommitNumstat {
  sha: string;
  entries: NumstatEntry[];
}

interface VolumeBuilder {
  paths: Set<string>;
  lines: number;
}

/** Monotonic suffix for scratch index files; every call removes its own in `finally`. */
let scratchSeq = 0;

function cleanGitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  return { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', ...extra };
}

function runGitSync(cwd: string, args: string[], extraEnv?: Record<string, string>): GitResult {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: cleanGitEnv(extraEnv),
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function runGit(cwd: string, args: string[], extraEnv?: Record<string, string>): Promise<GitResult> {
  return new Promise((resolve) => {
    try {
      execFile(
        'git',
        args,
        {
          cwd,
          encoding: 'utf8',
          env: cleanGitEnv(extraEnv),
          timeout: GIT_TIMEOUT_MS,
          maxBuffer: GIT_MAX_BUFFER,
          windowsHide: true,
        },
        (error, stdout) => resolve({ ok: !error, stdout: error ? '' : (stdout ?? '') }),
      );
    } catch {
      resolve({ ok: false, stdout: '' });
    }
  });
}

function removeScratchSync(path: string): void {
  for (const file of [path, `${path}.lock`]) {
    try {
      rmSync(file, { force: true });
    } catch {
      // Best effort cleanup only.
    }
  }
}

async function removeScratch(path: string): Promise<void> {
  await Promise.all([path, `${path}.lock`].map((file) => rm(file, { force: true }))).catch(() => undefined);
}

function commitArgs(ref: string): string[] {
  return ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`];
}

function logArgs(tip: string, excluded: readonly string[]): string[] {
  return ['log', '--first-parent', '--no-merges', '--format=@%H', '--numstat', '-z', '--no-renames', tip, '--not', ...excluded];
}

function workerCommitsArgs(fork: string, tip: string): string[] {
  return ['rev-list', '--first-parent', '--no-merges', `${fork}..${tip}`];
}

function bringingMergeArgs(tip: string, head: string): string[] {
  return ['rev-list', '--first-parent', '--merges', '--topo-order', '--reverse', `${tip}..${head}`];
}

function ancestorArgs(tip: string, head: string): string[] {
  return ['merge-base', '--is-ancestor', tip, head];
}

function createVolume(): VolumeBuilder {
  return { paths: new Set(), lines: 0 };
}

function addEntries(volume: VolumeBuilder, entries: readonly NumstatEntry[]): void {
  for (const entry of entries) {
    if (entry.binary || !isWorkVolumePath(entry.path)) continue;
    volume.paths.add(entry.path.replace(/\\/g, '/'));
    volume.lines += entry.adds + entry.dels;
  }
}

function finishVolume(volume: VolumeBuilder): WorkVolume {
  return { files: volume.paths.size, lines: volume.lines };
}

function parseNumstatEntry(text: string): NumstatEntry | undefined {
  const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(text);
  if (!match) return undefined;
  const addsRaw = match[1] ?? '';
  const delsRaw = match[2] ?? '';
  const path = match[3] ?? '';
  const binary = addsRaw === '-' || delsRaw === '-';
  return {
    path,
    binary,
    adds: addsRaw === '-' ? 0 : Number(addsRaw),
    dels: delsRaw === '-' ? 0 : Number(delsRaw),
  };
}

function parseLogNumstatZ(out: string): CommitNumstat[] {
  const commits: CommitNumstat[] = [];
  let current: CommitNumstat | undefined;
  for (const raw of out.split('\0')) {
    const token = raw.startsWith('\n') ? raw.slice(1) : raw;
    if (!token) continue;
    const header = /^@([0-9a-f]{40,64})$/i.exec(token);
    if (header) {
      current = { sha: (header[1] ?? '').toLowerCase(), entries: [] };
      commits.push(current);
      continue;
    }
    const entry = parseNumstatEntry(token);
    if (entry && current) current.entries.push(entry);
  }
  return commits;
}

function parseNumstatZ(out: string): NumstatEntry[] {
  const entries: NumstatEntry[] = [];
  for (const raw of out.split('\0')) {
    const token = raw.startsWith('\n') ? raw.slice(1) : raw;
    if (!token) continue;
    const entry = parseNumstatEntry(token);
    if (entry) entries.push(entry);
  }
  return entries;
}

export function measureOwnWorkSync(input: OwnWorkInput): OwnWorkFacts | undefined {
  const git = (args: string[], env?: Record<string, string>) => runGitSync(input.cwd, args, env);

  const headRes = git(commitArgs('HEAD'));
  const head = headRes.ok ? headRes.stdout.trim() : '';
  if (!SHA_RE.test(head)) return undefined;

  if (!isSafeGitRef(input.base)) return undefined;
  const baseRes = git(commitArgs(input.base));
  const base = baseRes.ok ? baseRes.stdout.trim() : '';
  if (!SHA_RE.test(base)) return undefined;

  let since: string | undefined;
  if (input.since !== undefined && isSafeGitRef(input.since)) {
    const sinceRes = git(commitArgs(input.since));
    const candidate = sinceRes.ok ? sinceRes.stdout.trim() : '';
    if (SHA_RE.test(candidate) && git(ancestorArgs(candidate, head)).ok) since = candidate;
  }

  const ownLog = git(logArgs(head, since ? [base, since] : [base]));
  if (!ownLog.ok) return undefined;

  const mergePending = git(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']).ok;

  const workerShas = new Set<string>();
  const delivered = createVolume();
  for (const worker of input.workers) {
    if (!isSafeGitRef(worker.tip)) continue;
    if (worker.fork !== undefined && !isSafeGitRef(worker.fork)) continue;

    const tipRes = git(commitArgs(worker.tip));
    const tip = tipRes.ok ? tipRes.stdout.trim() : '';
    if (!SHA_RE.test(tip)) continue;

    const ancestor = git(ancestorArgs(tip, head)).ok;
    if (!ancestor) continue;

    let fork: string | undefined;
    if (worker.fork !== undefined) {
      const forkRes = git(commitArgs(worker.fork));
      const candidate = forkRes.ok ? forkRes.stdout.trim() : '';
      if (!SHA_RE.test(candidate)) continue;
      fork = candidate;
    } else {
      const mergeRes = git(bringingMergeArgs(tip, head));
      if (!mergeRes.ok) continue;
      const mergeCommit = mergeRes.stdout.trim().split(/\r?\n/)[0] ?? '';
      if (!SHA_RE.test(mergeCommit)) continue;
      const parentRes = git(['rev-parse', '--verify', '--quiet', `${mergeCommit}^1`]);
      const firstParent = parentRes.ok ? parentRes.stdout.trim() : '';
      if (!SHA_RE.test(firstParent)) continue;
      const mergeBaseRes = git(['merge-base', tip, firstParent]);
      const mergeBase = mergeBaseRes.ok ? mergeBaseRes.stdout.trim() : '';
      if (!SHA_RE.test(mergeBase)) continue;
      fork = mergeBase;
    }

    const commitsRes = git(workerCommitsArgs(fork, tip));
    if (!commitsRes.ok) continue;
    for (const line of commitsRes.stdout.split(/\r?\n/)) {
      const sha = line.trim().toLowerCase();
      if (sha) workerShas.add(sha);
    }

    const deliveredLog = git(logArgs(tip, since ? [fork, base, since] : [fork, base]));
    if (!deliveredLog.ok) continue;
    for (const commit of parseLogNumstatZ(deliveredLog.stdout)) addEntries(delivered, commit.entries);
  }

  const own = createVolume();
  for (const commit of parseLogNumstatZ(ownLog.stdout)) {
    if (workerShas.has(commit.sha)) continue;
    addEntries(own, commit.entries);
  }

  if (!mergePending) {
    const scratch = join(tmpdir(), `onni-own-work-index-${process.pid}-${scratchSeq++}`);
    const env = { GIT_INDEX_FILE: scratch };
    try {
      if (!git(['read-tree', 'HEAD'], env).ok) return undefined;
      if (!git(['add', '-N', '.'], env).ok) return undefined;
      const dirty = git(['diff', '--numstat', '-z', '--no-renames', 'HEAD'], env);
      if (!dirty.ok) return undefined;
      addEntries(own, parseNumstatZ(dirty.stdout));
    } finally {
      removeScratchSync(scratch);
    }
  }

  return { own: finishVolume(own), delivered: finishVolume(delivered), head, mergePending };
}

export async function measureOwnWork(input: OwnWorkInput): Promise<OwnWorkFacts | undefined> {
  const git = (args: string[], env?: Record<string, string>) => runGit(input.cwd, args, env);

  const headRes = await git(commitArgs('HEAD'));
  const head = headRes.ok ? headRes.stdout.trim() : '';
  if (!SHA_RE.test(head)) return undefined;

  if (!isSafeGitRef(input.base)) return undefined;
  const baseRes = await git(commitArgs(input.base));
  const base = baseRes.ok ? baseRes.stdout.trim() : '';
  if (!SHA_RE.test(base)) return undefined;

  let since: string | undefined;
  if (input.since !== undefined && isSafeGitRef(input.since)) {
    const sinceRes = await git(commitArgs(input.since));
    const candidate = sinceRes.ok ? sinceRes.stdout.trim() : '';
    if (SHA_RE.test(candidate) && (await git(ancestorArgs(candidate, head))).ok) since = candidate;
  }

  const ownLog = await git(logArgs(head, since ? [base, since] : [base]));
  if (!ownLog.ok) return undefined;

  const mergePending = (await git(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])).ok;

  const workerShas = new Set<string>();
  const delivered = createVolume();
  for (const worker of input.workers) {
    if (!isSafeGitRef(worker.tip)) continue;
    if (worker.fork !== undefined && !isSafeGitRef(worker.fork)) continue;

    const tipRes = await git(commitArgs(worker.tip));
    const tip = tipRes.ok ? tipRes.stdout.trim() : '';
    if (!SHA_RE.test(tip)) continue;

    const ancestor = (await git(ancestorArgs(tip, head))).ok;
    if (!ancestor) continue;

    let fork: string | undefined;
    if (worker.fork !== undefined) {
      const forkRes = await git(commitArgs(worker.fork));
      const candidate = forkRes.ok ? forkRes.stdout.trim() : '';
      if (!SHA_RE.test(candidate)) continue;
      fork = candidate;
    } else {
      const mergeRes = await git(bringingMergeArgs(tip, head));
      if (!mergeRes.ok) continue;
      const mergeCommit = mergeRes.stdout.trim().split(/\r?\n/)[0] ?? '';
      if (!SHA_RE.test(mergeCommit)) continue;
      const parentRes = await git(['rev-parse', '--verify', '--quiet', `${mergeCommit}^1`]);
      const firstParent = parentRes.ok ? parentRes.stdout.trim() : '';
      if (!SHA_RE.test(firstParent)) continue;
      const mergeBaseRes = await git(['merge-base', tip, firstParent]);
      const mergeBase = mergeBaseRes.ok ? mergeBaseRes.stdout.trim() : '';
      if (!SHA_RE.test(mergeBase)) continue;
      fork = mergeBase;
    }

    const commitsRes = await git(workerCommitsArgs(fork, tip));
    if (!commitsRes.ok) continue;
    for (const line of commitsRes.stdout.split(/\r?\n/)) {
      const sha = line.trim().toLowerCase();
      if (sha) workerShas.add(sha);
    }

    const deliveredLog = await git(logArgs(tip, since ? [fork, base, since] : [fork, base]));
    if (!deliveredLog.ok) continue;
    for (const commit of parseLogNumstatZ(deliveredLog.stdout)) addEntries(delivered, commit.entries);
  }

  const own = createVolume();
  for (const commit of parseLogNumstatZ(ownLog.stdout)) {
    if (workerShas.has(commit.sha)) continue;
    addEntries(own, commit.entries);
  }

  if (!mergePending) {
    const scratch = join(tmpdir(), `onni-own-work-index-${process.pid}-${scratchSeq++}`);
    const env = { GIT_INDEX_FILE: scratch };
    try {
      if (!(await git(['read-tree', 'HEAD'], env)).ok) return undefined;
      if (!(await git(['add', '-N', '.'], env)).ok) return undefined;
      const dirty = await git(['diff', '--numstat', '-z', '--no-renames', 'HEAD'], env);
      if (!dirty.ok) return undefined;
      addEntries(own, parseNumstatZ(dirty.stdout));
    } finally {
      await removeScratch(scratch);
    }
  }

  return { own: finishVolume(own), delivered: finishVolume(delivered), head, mergePending };
}
