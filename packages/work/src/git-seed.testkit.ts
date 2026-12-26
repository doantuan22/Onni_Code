import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export interface SeedRepoOptions {
  /** Local config entries written into the template (e.g. the committer identity). */
  config?: Record<string, string>;
  /** Remote added to the template. Its URL must not point inside the template directory. */
  remote?: { name: string; url: string };
  /** Commit message of the seeded commit. Defaults to "base". */
  message?: string;
  /** Set false to leave the repository with no commit at all. */
  commit?: boolean;
  /** Branch checked out after the seeded commit. Defaults to "main". */
  branch?: string;
  /** Run `git update-index --refresh` after copying. Defaults to true. */
  refreshIndex?: boolean;
}

const templates = new Map<string, string>();
let cleanupRegistered = false;

function registerCleanup(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  process.on('exit', () => {
    for (const template of templates.values()) {
      try {
        rmSync(template, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // Best-effort cleanup: a template still held by a child must not fail the run.
      }
    }
  });
}

function buildTemplate(files: Record<string, string>, options: SeedRepoOptions): string {
  const template = mkdtempSync(join(tmpdir(), 'onni-seed-'));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: template, stdio: 'ignore', windowsHide: true });
  git('init', '-q', '-b', 'main');
  for (const [key, value] of Object.entries(options.config ?? {})) git('config', key, value);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(template, name)), { recursive: true });
    writeFileSync(join(template, name), body);
  }
  if (options.commit !== false) {
    if (Object.keys(files).length > 0) git('add', '-A');
    git('-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-q', '--allow-empty', '-m', options.message ?? 'base');
    if (options.branch && options.branch !== 'main') git('checkout', '-q', '-b', options.branch);
  }
  if (options.remote) git('remote', 'add', options.remote.name, options.remote.url);
  return template;
}

/**
 * A fresh repository holding one commit ("base") of `files` on `main` (optionally with config,
 * a remote, or a different checked-out branch). The first call per distinct shape in a worker
 * builds a template with real git; later calls copy it, so a test pays a file copy instead of the
 * init/config/add/commit spawns (~0.4s each on Windows). A plain repo stores no absolute path;
 * pass only absolute-path-free options, and rewrite any copies yourself when a fixture does
 * contain one.
 */
export function seedRepo(dir: string, files: Record<string, string> = { 'a.txt': 'one\n' }, options: SeedRepoOptions = {}): void {
  const key = JSON.stringify({
    files: Object.entries(files).sort(([a], [b]) => a.localeCompare(b)),
    config: Object.entries(options.config ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    remote: options.remote ?? null,
    message: options.message ?? 'base',
    commit: options.commit !== false,
    branch: options.branch ?? 'main',
  });
  let template = templates.get(key);
  if (!template) {
    registerCleanup();
    template = buildTemplate(files, options);
    templates.set(key, template);
  }
  cpSync(template, dir, { recursive: true });
  if (options.refreshIndex !== false && options.commit !== false) {
    // The copy has new inodes/ctimes; refresh once so the first `git status` doesn't rewrite the index.
    execFileSync('git', ['update-index', '-q', '--refresh'], { cwd: dir, stdio: 'ignore', windowsHide: true });
  }
}
