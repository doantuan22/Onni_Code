import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { isWorkVolumePath, measureOwnWork, measureOwnWorkSync } from './own-work.ts';

const run = promisify(execFile);
const GIT_ID = ['-c', 'user.name=test', '-c', 'user.email=test@local'];

const roots: string[] = [];

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  return env;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', args, {
    cwd,
    env: cleanEnv(),
    windowsHide: true,
    timeout: 10_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

async function writeFiles(cwd: string, files: Record<string, string | Buffer>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const full = join(cwd, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

async function commit(cwd: string, message: string, files?: Record<string, string | Buffer>): Promise<string> {
  if (files) await writeFiles(cwd, files);
  await git(cwd, ['add', '-A']);
  await git(cwd, [...GIT_ID, 'commit', '-q', '-m', message]);
  return (await git(cwd, ['rev-parse', 'HEAD'])).trim();
}

async function newRepo(): Promise<{ dir: string; base: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'onni-own-work-'));
  roots.push(dir);
  await git(dir, ['init', '-q', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'test']);
  await git(dir, ['config', 'user.email', 'test@local']);
  await git(dir, ['config', 'commit.gpgsign', 'false']);
  await git(dir, ['config', 'core.autocrlf', 'false']);
  const base = await commit(dir, 'base', { 'base.txt': 'base\n' });
  return { dir, base };
}

afterEach(() => {
  for (const dir of roots.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe('isWorkVolumePath', () => {
  it('keeps source paths and drops lockfiles, snapshots, minified, generated and build output', () => {
    const counted = [
      'src/app.ts',
      'README.md',
      'docs/guide.md',
      'src/domain.ts',
      'src/build-utils.ts',
      'src/build/x.ts',
      'out/helpers.ts',
      'target/config.ts',
      'coverage/model.ts',
      'generated/types.ts',
      'src/outbound.ts',
      'packages/work/src/orchestration/own-work.ts',
    ];
    for (const path of counted) expect(isWorkVolumePath(path), path).toBe(true);

    const skipped = [
      'package-lock.json',
      'apps/web/package-lock.json',
      'npm-shrinkwrap.json',
      'pnpm-lock.yaml',
      'yarn.lock',
      'Cargo.lock',
      'crates/x/Cargo.lock',
      'bun.lockb',
      'go.sum',
      'Package.resolved',
      'poetry.lock',
      '__snapshots__/button.test.ts.snap',
      'src/__snapshots__/x.snap',
      'src/view.snap',
      'assets/app.min.js',
      'assets/app.min',
      'dist/index.js',
      'packages/web/dist/main.js',
      'node_modules/pkg/index.js',
      'src/foo.generated.ts',
      'src/api.generated.json',
    ];
    for (const path of skipped) expect(isWorkVolumePath(path), path).toBe(false);
  });
});

describe('measureOwnWork', () => {
  it('measures linked worktrees with both drivers, including a dirty tracked deletion', async () => {
    const { dir, base } = await newRepo();
    const cwd = join(dir, 'linked');
    await git(dir, ['worktree', 'add', '-q', '-b', 'task', cwd, base]);
    const head = await commit(cwd, 'source', { 'src/build/x.ts': 'a\nb\n' });
    rmSync(join(cwd, 'base.txt'));
    const input = { cwd, base, workers: [] };
    const expected = { own: { files: 2, lines: 3 }, delivered: { files: 0, lines: 0 }, head, mergePending: false };
    expect(measureOwnWorkSync(input)).toEqual(expected);
    expect(await measureOwnWork(input)).toEqual(expected);
    expect((await git(cwd, ['diff', '--name-status'])).trim()).toBe('D\tbase.txt');
    expect(await git(cwd, ['diff', '--cached', '--name-only'])).toBe('');
  });

  it('counts only the manager own commits, with unique paths and summed lines', async () => {
    const { dir, base } = await newRepo();
    const first = await commit(dir, 'own first', { 'src/a.ts': 'a1\na2\na3\n', 'src/b.ts': 'b1\nb2\n' });
    const head = await commit(dir, 'own second', { 'src/a.ts': 'b1\nb2\n' });
    expect(first).toMatch(/^[0-9a-f]{40,64}$/);

    const facts = await measureOwnWork({ cwd: dir, base, workers: [] });
    expect(facts).toEqual({
      own: { files: 2, lines: 10 },
      delivered: { files: 0, lines: 0 },
      head,
      mergePending: false,
    });
    expect(measureOwnWorkSync({ cwd: dir, base, workers: [] })).toEqual(facts);
  });

  it('adds dirty and untracked work while leaving the real index untouched', async () => {
    const { dir, base } = await newRepo();
    await writeFiles(dir, { 'base.txt': 'replaced\n', 'src/untracked.ts': 'u1\nu2\n' });
    await git(dir, ['add', 'base.txt']);
    const indexPath = join(dir, '.git', 'index');
    const before = readFileSync(indexPath);

    const facts = await measureOwnWork({ cwd: dir, base, workers: [] });
    expect(facts).toEqual({
      own: { files: 2, lines: 4 },
      delivered: { files: 0, lines: 0 },
      head: base,
      mergePending: false,
    });
    expect(readFileSync(indexPath).equals(before)).toBe(true);
    expect(existsSync(join(dir, '.git', 'index.lock'))).toBe(false);
    expect(measureOwnWorkSync({ cwd: dir, base, workers: [] })).toEqual(facts);
  });

  it('counts a worker merged with --no-ff as delivered, not own', async () => {
    const { dir, base } = await newRepo();
    const wip = await commit(dir, 'manager wip', { 'src/own.ts': 'o1\no2\n' });
    await git(dir, ['checkout', '-q', '-b', 'worker']);
    const tip = await commit(dir, 'worker change', { 'src/worker.ts': 'w1\nw2\nw3\nw4\n' });
    await git(dir, ['checkout', '-q', 'main']);
    await commit(dir, 'manager follow-up', { 'src/own2.ts': 'f1\nf2\nf3\n' });
    await git(dir, ['merge', '-q', '--no-ff', 'worker', '-m', 'merge worker']);
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();

    const facts = await measureOwnWork({
      cwd: dir,
      base,
      workers: [{ id: 'w1', tip, fork: wip }],
    });
    expect(facts).toEqual({
      own: { files: 2, lines: 5 },
      delivered: { files: 1, lines: 4 },
      head,
      mergePending: false,
    });
  });

  it('credits a merged --no-ff worker through accepted when its branch is already gone, in both drivers', async () => {
    const { dir, base } = await newRepo();
    const wip = await commit(dir, 'manager wip', { 'src/own.ts': 'o1\no2\n' });
    await git(dir, ['checkout', '-q', '-b', 'worker']);
    const tip = await commit(dir, 'worker change', { 'src/worker.ts': 'w1\nw2\nw3\nw4\n' });
    await git(dir, ['checkout', '-q', 'main']);
    await commit(dir, 'manager follow-up', { 'src/own2.ts': 'f1\nf2\nf3\n' });
    await git(dir, ['merge', '-q', '--no-ff', 'worker', '-m', 'merge worker']);
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    await git(dir, ['branch', '-D', 'worker']);
    await expect(git(dir, ['rev-parse', '--verify', '--quiet', 'worker^{commit}'])).rejects.toThrow();

    const input = { cwd: dir, base, workers: [{ id: 'w1', tip: 'worker', fork: wip, accepted: tip }] };
    const expected = {
      own: { files: 2, lines: 5 },
      delivered: { files: 1, lines: 4 },
      head,
      mergePending: false,
    };
    expect(await measureOwnWork(input)).toEqual(expected);
    expect(measureOwnWorkSync(input)).toEqual(expected);
  });

  it('counts a fast-forward merged worker as delivered and subtracts its commits from own', async () => {
    const { dir, base } = await newRepo();
    const wip = await commit(dir, 'manager wip', { 'src/own.ts': 'o1\no2\n' });
    await git(dir, ['checkout', '-q', '-b', 'worker']);
    const tip = await commit(dir, 'worker change', { 'src/worker.ts': 'w1\nw2\nw3\nw4\n' });
    await git(dir, ['checkout', '-q', 'main']);
    await git(dir, ['merge', '-q', '--ff-only', 'worker']);
    await commit(dir, 'manager follow-up', { 'src/own2.ts': 'f1\nf2\nf3\n' });
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();

    const facts = await measureOwnWork({
      cwd: dir,
      base,
      workers: [{ id: 'w1', tip, fork: wip }],
    });
    expect(facts).toEqual({
      own: { files: 2, lines: 5 },
      delivered: { files: 1, lines: 4 },
      head,
      mergePending: false,
    });
    expect(measureOwnWorkSync({ cwd: dir, base, workers: [{ id: 'w1', tip, fork: wip }] })).toEqual(facts);
  });

  it('keeps a manager WIP commit made before the worker forked as own, deriving the fork', async () => {
    const { dir, base } = await newRepo();
    const wip = await commit(dir, 'manager wip', { 'src/own.ts': 'o1\no2\n' });
    await git(dir, ['checkout', '-q', '-b', 'worker']);
    const tip = await commit(dir, 'worker change', { 'src/worker.ts': 'w1\nw2\nw3\nw4\n' });
    await git(dir, ['checkout', '-q', 'main']);
    await git(dir, ['merge', '-q', '--no-ff', 'worker', '-m', 'merge worker']);
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    expect(wip).toMatch(/^[0-9a-f]{40,64}$/);

    const facts = await measureOwnWork({ cwd: dir, base, workers: [{ id: 'w1', tip }] });
    expect(facts).toEqual({
      own: { files: 1, lines: 2 },
      delivered: { files: 1, lines: 4 },
      head,
      mergePending: false,
    });
  });

  it('exempts a conflict-resolution merge commit from own', async () => {
    const { dir } = await newRepo();
    await writeFiles(dir, { 'conflict.txt': 'base\n' });
    const seed = await commit(dir, 'seed conflict');

    await git(dir, ['checkout', '-q', '-b', 'worker']);
    const tip = await commit(dir, 'worker change', { 'conflict.txt': 'worker\n', 'src/worker.ts': 'w1\nw2\nw3\nw4\n' });
    await git(dir, ['checkout', '-q', 'main']);
    const manager = await commit(dir, 'manager change', { 'conflict.txt': 'manager\n', 'src/own.ts': 'o1\no2\n' });
    await git(dir, ['merge', '-q', '--no-ff', 'worker', '-m', 'merge worker']).catch(() => undefined);
    await writeFiles(dir, { 'conflict.txt': 'r1\nr2\nr3\nr4\nr5\n' });
    await git(dir, ['add', 'conflict.txt']);
    await git(dir, [...GIT_ID, 'commit', '-q', '-m', 'resolve conflict']);
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    expect(manager).toMatch(/^[0-9a-f]{40,64}$/);
    const parents = (await git(dir, ['rev-list', '--parents', '-n', '1', 'HEAD'])).trim().split(/\s+/);
    expect(parents).toHaveLength(3);

    const facts = await measureOwnWork({
      cwd: dir,
      base: seed,
      workers: [{ id: 'w1', tip, fork: seed }],
    });
    expect(facts).toEqual({
      own: { files: 2, lines: 4 },
      delivered: { files: 2, lines: 6 },
      head,
      mergePending: false,
    });
  });

  it('exempts base merged into the task branch', async () => {
    const { dir } = await newRepo();
    await git(dir, ['checkout', '-q', '-b', 'task']);
    await commit(dir, 'task own', { 'src/own.ts': 'o1\no2\n' });
    await git(dir, ['checkout', '-q', 'main']);
    await commit(dir, 'base advance', { 'src/base2.ts': 'b\n'.repeat(10) });
    await git(dir, ['checkout', '-q', 'task']);
    await git(dir, ['merge', '-q', '--no-ff', 'main', '-m', 'merge base']);
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();

    const facts = await measureOwnWork({ cwd: dir, base: 'main', workers: [] });
    expect(facts).toEqual({
      own: { files: 1, lines: 2 },
      delivered: { files: 0, lines: 0 },
      head,
      mergePending: false,
    });
  });

  it('uses since to cut earlier own and delivered work', async () => {
    const { dir, base } = await newRepo();
    const commitA = await commit(dir, 'own A', { 'src/a.ts': 'a1\na2\n' });
    await git(dir, ['checkout', '-q', '-b', 'worker1']);
    const tip1 = await commit(dir, 'worker1 work', { 'src/w1.ts': 'w1\nw2\nw3\nw4\n' });
    await git(dir, ['checkout', '-q', 'main']);
    await git(dir, ['merge', '-q', '--no-ff', 'worker1', '-m', 'merge worker1']);
    const since = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    const commitB = await commit(dir, 'own B', { 'src/b.ts': 'b1\nb2\nb3\n' });
    await git(dir, ['checkout', '-q', '-b', 'worker2']);
    const tip2 = await commit(dir, 'worker2 work', { 'src/w2.ts': 'x1\nx2\nx3\nx4\nx5\n' });
    await git(dir, ['checkout', '-q', 'main']);
    await git(dir, ['merge', '-q', '--no-ff', 'worker2', '-m', 'merge worker2']);
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    const workers = [
      { id: 'w1', tip: tip1, fork: commitA },
      { id: 'w2', tip: tip2, fork: commitB },
    ];

    const all = await measureOwnWork({ cwd: dir, base, workers });
    expect(all).toEqual({
      own: { files: 2, lines: 5 },
      delivered: { files: 2, lines: 9 },
      head,
      mergePending: false,
    });

    const cut = await measureOwnWork({ cwd: dir, base, since, workers });
    expect(cut).toEqual({
      own: { files: 1, lines: 3 },
      delivered: { files: 1, lines: 5 },
      head,
      mergePending: false,
    });
  });

  it('ignores a since that does not resolve or is not an ancestor of HEAD', async () => {
    const { dir, base } = await newRepo();
    await commit(dir, 'own A', { 'src/a.ts': 'a1\na2\n' });
    await git(dir, ['checkout', '-q', '-b', 'other', base]);
    const unrelated = await commit(dir, 'other work', { 'src/other.ts': 'x\n' });
    await git(dir, ['checkout', '-q', 'main']);
    await commit(dir, 'own B', { 'src/b.ts': 'b1\nb2\nb3\n' });

    for (const since of ['no-such-ref', unrelated]) {
      const facts = await measureOwnWork({ cwd: dir, base, since, workers: [] });
      expect(facts?.own).toEqual({ files: 2, lines: 5 });
    }
  });

  it('gives no delivered volume for an unmerged worker', async () => {
    const { dir, base } = await newRepo();
    await commit(dir, 'own', { 'src/own.ts': 'o1\no2\n' });
    await git(dir, ['checkout', '-q', '-b', 'worker']);
    const tip = await commit(dir, 'worker work', { 'src/w.ts': 'w1\nw2\nw3\nw4\nw5\n' });
    await git(dir, ['checkout', '-q', 'main']);

    const facts = await measureOwnWork({ cwd: dir, base, workers: [{ id: 'w1', tip, fork: base }] });
    expect(facts?.own).toEqual({ files: 1, lines: 2 });
    expect(facts?.delivered).toEqual({ files: 0, lines: 0 });
  });

  it('ignores lockfiles, snapshots, minified, generated, dist and binary files on both sides', async () => {
    const { dir, base } = await newRepo();
    const noise = await commit(dir, 'noise', {
      'package-lock.json': 'x\n'.repeat(50),
      'Cargo.lock': 'y\n'.repeat(40),
      'src/app.ts': 'app1\napp2\napp3\n',
      '__snapshots__/view.test.ts.snap': 'snap\n'.repeat(10),
      'dist/bundle.js': 'bundle\n'.repeat(20),
      'node_modules/pkg/index.js': 'nm\n'.repeat(5),
      'assets/app.min.js': 'min\n'.repeat(5),
      'src/foo.generated.ts': 'gen\n'.repeat(6),
      'logo.png': Buffer.from([0, 137, 80, 78, 71, 0, 1, 2, 3]),
    });
    await git(dir, ['checkout', '-q', '-b', 'worker']);
    const tip = await commit(dir, 'worker noise', {
      'yarn.lock': 'a\n'.repeat(30),
      'src/worker.ts': 'w1\nw2\n',
    });
    await git(dir, ['checkout', '-q', 'main']);
    await git(dir, ['merge', '-q', '--no-ff', 'worker', '-m', 'merge worker']);
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();

    const facts = await measureOwnWork({
      cwd: dir,
      base,
      workers: [{ id: 'w1', tip, fork: noise }],
    });
    expect(facts).toEqual({
      own: { files: 1, lines: 3 },
      delivered: { files: 1, lines: 2 },
      head,
      mergePending: false,
    });
  });

  it('flags a pending merge and skips the dirty overlay', async () => {
    const { dir } = await newRepo();
    await writeFiles(dir, { 'conflict.txt': 'base\n' });
    const seed = await commit(dir, 'seed conflict');

    await git(dir, ['checkout', '-q', '-b', 'worker']);
    const tip = await commit(dir, 'worker change', { 'conflict.txt': 'worker\n' });
    await git(dir, ['checkout', '-q', 'main']);
    const manager = await commit(dir, 'manager own', { 'conflict.txt': 'manager\n', 'src/own.ts': 'o1\no2\n' });
    await writeFiles(dir, { 'src/untracked-dirty.ts': 'd1\nd2\nd3\n' });
    await git(dir, ['merge', '-q', '--no-ff', 'worker', '-m', 'merge worker']).catch(() => undefined);
    expect((await git(dir, ['rev-parse', '--verify', 'MERGE_HEAD'])).trim()).toMatch(/^[0-9a-f]{40,64}$/);

    const facts = await measureOwnWork({
      cwd: dir,
      base: seed,
      workers: [{ id: 'w1', tip, fork: seed }],
    });
    expect(facts).toEqual({
      own: { files: 2, lines: 4 },
      delivered: { files: 0, lines: 0 },
      head: manager,
      mergePending: true,
    });
    await git(dir, ['merge', '--abort']).catch(() => undefined);
  });

  it('returns undefined for an unresolvable base or a non-repository', async () => {
    const { dir } = await newRepo();
    expect(await measureOwnWork({ cwd: dir, base: 'no-such-branch', workers: [] })).toBeUndefined();
    expect(measureOwnWorkSync({ cwd: dir, base: 'no-such-branch', workers: [] })).toBeUndefined();
    expect(await measureOwnWork({ cwd: dir, base: '--output=x', workers: [] })).toBeUndefined();

    const plain = mkdtempSync(join(tmpdir(), 'onni-own-work-plain-'));
    roots.push(plain);
    expect(await measureOwnWork({ cwd: plain, base: 'main', workers: [] })).toBeUndefined();
    expect(measureOwnWorkSync({ cwd: plain, base: 'main', workers: [] })).toBeUndefined();
  });

  it('skips unresolvable workers without failing', async () => {
    const { dir, base } = await newRepo();
    const wip = await commit(dir, 'own', { 'src/own.ts': 'o1\no2\n' });
    await git(dir, ['checkout', '-q', '-b', 'worker']);
    const tip = await commit(dir, 'worker work', { 'src/w.ts': 'w1\nw2\nw3\n' });
    await git(dir, ['checkout', '-q', 'main']);
    await git(dir, ['merge', '-q', '--no-ff', 'worker', '-m', 'merge worker']);
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();

    const facts = await measureOwnWork({
      cwd: dir,
      base,
      workers: [
        { id: 'missing-tip', tip: 'no-such-worker', fork: wip },
        { id: 'missing-fork', tip, fork: 'no-such-fork' },
        { id: 'unsafe-tip', tip: '--output=x', fork: wip },
        { id: 'ok', tip, fork: wip },
      ],
    });
    expect(facts).toEqual({
      own: { files: 1, lines: 2 },
      delivered: { files: 1, lines: 3 },
      head,
      mergePending: false,
    });
  });
});
