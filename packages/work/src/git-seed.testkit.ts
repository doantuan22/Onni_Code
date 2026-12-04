import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const templates = new Map<string, string>();

/**
 * A fresh `main` repo holding one commit ("base") of `files`. The first call per distinct file set
 * in a worker builds a template with real git; later calls copy it, so a test pays a file copy
 * instead of the init/add/commit spawns (~0.4s each on Windows). A plain repo stores no absolute path.
 */
export function seedRepo(dir: string, files: Record<string, string> = { 'a.txt': 'one\n' }): void {
  const key = JSON.stringify(files);
  let template = templates.get(key);
  if (!template) {
    template = mkdtempSync(join(tmpdir(), 'onni-seed-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: template, stdio: 'ignore', windowsHide: true });
    git('init', '-q', '-b', 'main');
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(template, name)), { recursive: true });
      writeFileSync(join(template, name), body);
    }
    git('add', '-A');
    git('-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-q', '-m', 'base');
    templates.set(key, template);
  }
  cpSync(template, dir, { recursive: true });
  // The copy has new inodes/ctimes; refresh once so the first `git status` doesn't rewrite the index.
  execFileSync('git', ['update-index', '-q', '--refresh'], { cwd: dir, stdio: 'ignore', windowsHide: true });
}
