import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { jobKeyForEnv, processJobs } from './process-jobs.ts';
import { spawnableCommand } from './windows-shim.ts';
import { assertWindowsCommandLine } from './windows-command-line.ts';

const INTERNAL_JOB_PAYLOAD = 'ONNI_INTERNAL_TASK_JOB_PAYLOAD';
const WINDOWS_JOB_SPAWN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/windows-job-spawn.ps1');

export function lowerPriority(child: Pick<ChildProcessWithoutNullStreams, 'pid'>, env = process.env): void {
  if (!child.pid || (env.ONNI_CPU_LIMITS ?? process.env.ONNI_CPU_LIMITS) === '0') return;
  try {
    os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // A short-lived child may already be gone, or the OS may deny the change.
  }
}

/**
 * Launch a task child inside a kill-on-close Job Object on Windows.
 *
 * Every Windows spawn is also assigned to the engine's own job (C-05): the wrapper's job covers a
 * run's leftovers, but it dies with the wrapper, and a wrapper outlives the engine as an orphan.
 * Membership is inherited, so the CLI and everything it starts die when the engine does — and
 * `jobKeyForEnv` keeps one job per run so a run's turns share it. Callers await
 * `processJobs.ready()` once before the first spawn of a run: on a cold keeper the assignment
 * could otherwise lose the race with the child the wrapper is already starting.
 */
export function spawnTaskProcess(
  file: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio = {},
): ChildProcessWithoutNullStreams {
  const env = options.env ?? process.env;
  const child = spawnOwned(file, args, options, env);
  if (child.pid !== undefined) void processJobs.job(jobKeyForEnv(env)).assign(child.pid);
  return child;
}

function spawnOwned(
  file: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio,
  env: NodeJS.ProcessEnv,
): ChildProcessWithoutNullStreams {
  if (process.platform !== 'win32' || !env.ONNI_TASK_ID) {
    // Model discovery has no task id, but still runs behind the Windows desktop.
    // Force `detached: false` on Windows so callers cannot override `CREATE_NO_WINDOW` with `DETACHED_PROCESS`.
    if (process.platform === 'win32') assertWindowsCommandLine(file, args);
    const child = nodeSpawn(file, [...args], {
      ...options,
      ...(process.platform === 'win32' ? { detached: false } : {}),
      windowsHide: true,
    });
    lowerPriority(child, env);
    return child;
  }

  const cwd = options.cwd instanceof URL ? fileURLToPath(options.cwd) : options.cwd ?? process.cwd();
  // spec 2026-11-20-windows-agent-launch-audit: explicit CreateProcessW application
  // names do not get Node's PATH search. Normalize at the shared task boundary too.
  const [executable, argv] = spawnableCommand(file, args, { env, cwd });
  assertWindowsCommandLine(executable, argv);
  const payload = Buffer.from(JSON.stringify({ file: executable, args: argv, cwd: path.resolve(cwd) })).toString('base64');
  const wrapperEnv = {
    ...env,
    ONNI_CPU_LIMITS: env.ONNI_CPU_LIMITS ?? process.env.ONNI_CPU_LIMITS,
    [INTERNAL_JOB_PAYLOAD]: payload,
  };
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows';
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return nodeSpawn(
    powershell,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WINDOWS_JOB_SPAWN],
    { ...options, env: wrapperEnv, shell: false, detached: false, windowsHide: true },
  );
}
