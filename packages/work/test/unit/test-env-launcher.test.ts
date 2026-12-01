import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, test } from 'node:test';
import { BASH_MISSING_MESSAGE, resolveBash, withBashPath } from '../../src/core/bash-path.ts';

// The scripts under test are the REPO's, not this package's: `.ai/` is agent-pipeline tooling
// that spans every workspace, so it stays at the root.
const repoRoot = resolve(import.meta.dirname, '../../../..');
const fixtures: string[] = [];
const launchedPids = new Set<number>();
const bash = resolveBash();
if (!bash) throw new Error(BASH_MISSING_MESSAGE);
const shell = bash.path;
const shellEnv = withBashPath(process.env, bash);

afterEach(() => {
  for (const pid of launchedPids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // The down script already stopped the fixture process.
    }
  }
  launchedPids.clear();
  for (const fixture of fixtures.splice(0)) rmSync(fixture, { recursive: true, force: true });
});

function commandPath(command: string): string {
  const script = process.platform === 'win32'
    ? `p=$(command -v ${command}); case "$p" in /*) cygpath -w "$p" ;; *) printf '%s' "$p" ;; esac`
    : `command -v ${command}`;
  return execFileSync(shell, ['-c', script], { encoding: 'utf8', env: shellEnv }).trim();
}

const hasSetsid = spawnSync(shell, ['-c', 'command -v setsid'], { stdio: 'ignore', env: shellEnv }).status === 0;

function makeFixture(withSetsid: boolean): { root: string; path: string } {
  const root = mkdtempSync(join(tmpdir(), 'onni-test-env-launcher-'));
  fixtures.push(root);
  mkdirSync(join(root, '.ai/scripts'), { recursive: true });
  mkdirSync(join(root, '.ai/browsers'), { recursive: true });
  mkdirSync(join(root, 'bin'), { recursive: true });
  copyFileSync(join(repoRoot, '.ai/scripts/test-env-up.sh'), join(root, '.ai/scripts/test-env-up.sh'));
  copyFileSync(join(repoRoot, '.ai/scripts/test-env-down.sh'), join(root, '.ai/scripts/test-env-down.sh'));
  writeFileSync(join(root, '.ai/browsers/agent-browser.md'), '# test provider\n');
  writeFileSync(join(root, 'package.json'), '{"private":true}\n');
  writeFileSync(join(root, 'package-lock.json'), '{}\n');
  // Both are reuse-check build inputs (`BUILD_INPUT_PATHS`), compared with `find -newermt` against
  // a `startedAt` truncated to whole seconds. Written in the same second the cold boot records,
  // they read as "source changed since boot" on GNU find and the warm run reboots instead of
  // reusing — a CI-only flake (BSD find cannot parse the timestamp, so macOS never sees it).
  const beforeBoot = new Date(Date.now() - 60_000);
  for (const input of ['package.json', 'package-lock.json']) utimesSync(join(root, input), beforeBoot, beforeBoot);

  const commands = ['cat', 'chmod', 'curl', 'date', 'dirname', 'find', 'grep', 'id', 'kill', 'mkdir', 'mv', 'nohup', 'pwd', 'rm', 'sh', 'sleep', 'tail', 'uname'];
  if (withSetsid) commands.push('setsid');
  for (const command of commands) {
    const target = commandPath(command);
    const extension = process.platform === 'win32' && target.endsWith('.exe') ? '.exe' : '';
    symlinkSync(target, join(root, 'bin', `${command}${extension}`));
  }
  // A Windows exe reached through a symlink resolves its DLLs beside the LINK, not the target, and
  // dies with a silent 127 (MSYS) or a hang (curl). Give the fixture's bin the runtime each real
  // command sits next to.
  if (process.platform === 'win32') {
    const dirs = new Set(commands.map((command) => dirname(commandPath(command))));
    for (const dir of dirs) {
      for (const dll of readdirSync(dir).filter((name) => name.toLowerCase().endsWith('.dll'))) {
        copyFileSync(join(dir, dll), join(root, 'bin', dll));
      }
    }
  }
  symlinkSync(process.execPath, join(root, 'bin', process.platform === 'win32' ? 'node.exe' : 'node'));

  writeFileSync(
    join(root, 'bin/npm'),
    // Writes the same artifacts the real preparation chain produces, at the same paths —
    // the up script asserts on them by name (BUILD_ARTIFACTS), so this stub has to follow
    // the workspace layout rather than invent its own.
    `#!/bin/sh
set -eu
mkdir -p node_modules/zod packages/work/dist packages/work/web/dist
printf '{"name":"zod"}' > node_modules/zod/package.json
cat > packages/work/dist/index.js <<'EOF'
const http = require('node:http');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': req.url === '/api/health' ? 'application/json' : 'text/html' });
  res.end(req.url === '/api/health' ? '{"ok":true}' : '<!doctype html>');
}).listen(port, '127.0.0.1');
EOF
printf '<!doctype html>' > packages/work/web/dist/index.html
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(root, 'bin/agent-browser'),
    `#!/bin/sh
case "\${1:-}" in
  doctor) printf '{"ok":true}\\n' ;;
  --version) printf 'test-browser 1\\n' ;;
  *) : ;;
esac
`,
    { mode: 0o755 },
  );
  return { root, path: join(root, 'bin') };
}

function descriptor(root: string): { baseUrl: string; app: { pid: number } } {
  return JSON.parse(readFileSync(join(root, '.ai/qa/test-env.json'), 'utf8')) as {
    baseUrl: string;
    app: { pid: number };
  };
}

for (const withSetsid of [true, false]) {
  test(
    `generated launcher survives its caller and stops by descriptor PID (${withSetsid ? 'setsid' : 'nohup fallback'})`,
    { skip: withSetsid && !hasSetsid ? 'setsid is not available on this platform' : false },
    async () => {
      const fixture = makeFixture(withSetsid);
      const env = { ...process.env, PATH: fixture.path, TEST_ENV_CACHE_TTL_SECONDS: '600' };
      const up = join(fixture.root, '.ai/scripts/test-env-up.sh');
      const down = join(fixture.root, '.ai/scripts/test-env-down.sh');
      const callerPidFile = join(fixture.root, 'caller.pid');

      const coldCommand = withSetsid ? commandPath('setsid') : shell;
      const coldArgs = withSetsid
        ? [shell, '-c', 'echo $$ > "$2"; sh "$1"', 'launcher-parent', up, callerPidFile]
        : ['-c', 'echo $$ > "$2"; sh "$1"', 'launcher-parent', up, callerPidFile];
      const cold = spawnSync(coldCommand, coldArgs, {
        cwd: tmpdir(),
        encoding: 'utf8',
        env,
        timeout: 20_000,
      });
      const appLog = join(fixture.root, '.ai/qa/test-env-app.log');
      assert.equal(cold.status, 0, cold.stderr + (existsSync(appLog) ? readFileSync(appLog, 'utf8') : ''));
      assert.match(cold.stdout, /TEST_ENV_REUSED=0/);

      const first = descriptor(fixture.root);
      launchedPids.add(first.app.pid);
      if (withSetsid) {
        const callerPid = Number(readFileSync(callerPidFile, 'utf8').trim());
        try {
          process.kill(-callerPid, 'SIGTERM');
        } catch (error) {
          assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH');
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      }
      assert.equal(process.kill(first.app.pid, 0), true);
      const health = await fetch(`${first.baseUrl}/api/health`).then((response) => response.json());
      assert.deepEqual(health, { ok: true });

      const warm = spawnSync(shell, [up], { encoding: 'utf8', env, timeout: 20_000 });
      assert.equal(warm.status, 0, warm.stderr);
      assert.match(warm.stdout, /TEST_ENV_REUSED=1/);
      assert.equal(descriptor(fixture.root).app.pid, first.app.pid);

      const stopped = spawnSync(shell, [down], { encoding: 'utf8', env, timeout: 20_000 });
      assert.equal(stopped.status, 0, stopped.stderr);
      assert.match(stopped.stdout, /TEST_ENV_STATUS=stopped/);
      assert.throws(() => process.kill(first.app.pid, 0));
      launchedPids.delete(first.app.pid);
    },
  );
}
