import { spawn, type ChildProcess } from 'node:child_process';
import type { HeavySlotEntry, HeavyStatus } from '@onni/contract';
import { killProcessTree } from '../core/antigravity-runner.ts';

/**
 * `onni task heavy -- <command>` — run one CPU-heavy command inside a shared heavy slot.
 *
 * The CLI asks the cockpit engine for a slot (long-poll; the queue is FIFO across every project
 * and every worker), runs the command in the current directory with inherited stdio while
 * heartbeating the lease, releases it in finally and returns the command's exit code; Ctrl-C or a
 * kill stops the child tree. While waiting it prints a progress line about every 20 s so an agent's
 * idle timer stays alive. After `--wait` seconds (default 90 — agent shell tools often time out at
 * 120 s) it exits 75 with "slots busy: do other work and retry"; the engine keeps the run's queue
 * place for ~3 min so a retry resumes its position. If the engine cannot be reached it warns and
 * runs the command anyway. A nested heavy call (the ONNI_HEAVY_ACTIVE marker is inherited by the
 * command) runs directly, so wrapping never deadlocks.
 */

export const HEAVY_WAIT_DEFAULT_SECONDS = 90;
export const HEAVY_BUSY_EXIT_CODE = 75;
export const HEAVY_ACTIVE_ENV = 'ONNI_HEAVY_ACTIVE';
const HEAVY_PROGRESS_MS = 20_000;
const HEAVY_HEARTBEAT_MS = 10_000;
/** One acquire long-poll stays open at most this long: Node's fetch gives up after ~300 s without
 *  response headers, so a longer `--wait` polls in fresh requests (the server keeps the queue
 *  place for ~3 min across them) instead of mistaking that client timeout for an unreachable engine. */
export const HEAVY_ACQUIRE_CHUNK_MS = 60_000;

export interface HeavyCliEnv {
  ONNI_API_URL?: string;
  ONNI_PROJECT_ID?: string;
  ONNI_TASK_ID?: string;
  ONNI_HEAVY_ACTIVE?: string;
}

export interface HeavyCliIo {
  fetch: typeof fetch;
  log: (line: string) => void;
  error: (line: string) => void;
}

export interface HeavyCliApi {
  url: string;
  scope: string;
}

const HEAVY_USAGE = `usage: onni task heavy -- <command> [args…] [--wait <seconds>]
       onni task heavy --status
       onni task heavy --first <worker id>`;

interface ParsedHeavyArgs {
  status: boolean;
  first: string | undefined;
  firstSeen: boolean;
  waitSeconds: number;
  commandArgs: string[];
}

function parseHeavyArgs(args: string[]): ParsedHeavyArgs {
  const separator = args.indexOf('--');
  const flags = separator >= 0 ? args.slice(0, separator) : args;
  const commandArgs = separator >= 0 ? args.slice(separator + 1) : [];
  let status = false;
  let first: string | undefined;
  let firstSeen = false;
  let waitRaw: string | undefined;
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index]!;
    if (flag === '--status') status = true;
    else if (flag === '--first') {
      first = flags[index + 1];
      firstSeen = true;
      index += 1;
    } else if (flag.startsWith('--first=')) {
      first = flag.slice('--first='.length);
      firstSeen = true;
    } else if (flag === '--wait') {
      waitRaw = flags[index + 1];
      index += 1;
    } else if (flag.startsWith('--wait=')) waitRaw = flag.slice('--wait='.length);
    else throw new Error(`unknown option "${flag}"\n${HEAVY_USAGE}`);
  }
  let waitSeconds = HEAVY_WAIT_DEFAULT_SECONDS;
  if (waitRaw !== undefined) {
    waitSeconds = Number(waitRaw);
    if (!Number.isInteger(waitSeconds) || waitSeconds < 1 || waitSeconds > 3_600) {
      throw new Error('--wait must be a whole number of seconds between 1 and 3600');
    }
  }
  return { status, first, firstSeen, waitSeconds, commandArgs };
}

async function readError(response: Response): Promise<string | null> {
  try {
    const body: unknown = await response.json();
    if (typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string') return body.error;
  } catch {
    // not JSON
  }
  return null;
}

function formatAge(since: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - since) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${String(seconds % 60).padStart(2, '0')}s`;
}

function formatSlot(slot: HeavySlotEntry, prefix: string, now = Date.now()): string {
  const worker = slot.runId ? `${slot.runId.slice(0, 8)}${slot.title ? ` "${slot.title}"` : ''}` : 'engine';
  const retained = slot.retained ? ' (retained)' : '';
  return `${prefix}${worker} — ${slot.command} (${formatAge(slot.since, now)})${retained}`;
}

export function formatHeavyStatus(status: HeavyStatus, now = Date.now()): string {
  const lines = [`heavy slots: ${status.holders.length} of ${status.limit} in use`];
  if (status.holders.length === 0) lines.push('holders: none');
  else {
    lines.push('holders:');
    for (const slot of status.holders) lines.push(formatSlot(slot, '  - ', now));
  }
  if (status.queue.length === 0) lines.push('queue: empty');
  else {
    lines.push('queue:');
    status.queue.forEach((slot, index) => lines.push(formatSlot(slot, `  ${index + 1}. `, now)));
  }
  return lines.join('\n');
}

/** A cmd.exe command line: simple tokens stay bare, anything else is double-quoted. */
function windowsCommandLine(argv: readonly string[]): string {
  return argv
    .map((arg) => (/^[A-Za-z0-9_./:=+-]+$/.test(arg) ? arg : `"${arg.replaceAll('"', '\\"')}"`))
    .join(' ');
}

function spawnCommand(argv: string[], io: HeavyCliIo): Promise<number> {
  return new Promise((resolve) => {
    const [file, ...args] = argv;
    if (!file) {
      io.error(HEAVY_USAGE);
      resolve(2);
      return;
    }
    let child: ChildProcess;
    try {
      // POSIX: own process group so the kill sweeps the tree, args passed verbatim. Windows: build
      // one quoted command line for cmd.exe (npm resolves through npm.cmd; taskkill /T sweeps).
      child = process.platform === 'win32'
        ? spawn(windowsCommandLine(argv), {
            cwd: process.cwd(),
            stdio: 'inherit',
            env: { ...process.env, [HEAVY_ACTIVE_ENV]: '1' },
            shell: true,
            windowsHide: false,
          })
        : spawn(file, args, {
            cwd: process.cwd(),
            stdio: 'inherit',
            env: { ...process.env, [HEAVY_ACTIVE_ENV]: '1' },
            detached: true,
          });
    } catch (error) {
      io.error(`heavy: could not start "${file}" — ${error instanceof Error ? error.message : String(error)}`);
      resolve(127);
      return;
    }
    let signalled: NodeJS.Signals | undefined;
    const forward = (signal: NodeJS.Signals) => {
      signalled ??= signal;
      try {
        killProcessTree(child as unknown as Parameters<typeof killProcessTree>[0], true);
      } catch {
        /* already gone */
      }
    };
    const onSigint = () => forward('SIGINT');
    const onSigterm = () => forward('SIGTERM');
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
    const cleanup = () => {
      process.removeListener('SIGINT', onSigint);
      process.removeListener('SIGTERM', onSigterm);
    };
    child.on('error', (error) => {
      cleanup();
      io.error(`heavy: could not start "${file}" — ${error.message}`);
      resolve(127);
    });
    child.on('close', (code) => {
      cleanup();
      resolve(code ?? (signalled === 'SIGTERM' ? 143 : 130));
    });
  });
}

function runWithoutSlot(commandArgs: string[], io: HeavyCliIo): Promise<number> {
  return spawnCommand(commandArgs, io);
}

function taskUrl(api: HeavyCliApi, env: HeavyCliEnv, suffix: string): string | null {
  if (!env.ONNI_TASK_ID) return null;
  return `${api.scope}/runs/${encodeURIComponent(env.ONNI_TASK_ID)}/heavy${suffix}`;
}

async function heavyStatus(api: HeavyCliApi | null, env: HeavyCliEnv, io: HeavyCliIo): Promise<number> {
  if (!api) {
    io.error('heavy --status needs the cockpit (ONNI_API_URL is not set)');
    return 1;
  }
  const url = taskUrl(api, env, '/status');
  if (!url) {
    io.error('ONNI_TASK_ID is not set — heavy --status needs a running task');
    return 1;
  }
  let response: Response;
  try {
    response = await io.fetch(url, { method: 'GET', signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    io.error(`heavy --status: could not reach the cockpit — ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  if (!response.ok) {
    const message = await readError(response);
    io.error(`heavy --status refused — ${message ?? `${response.status} ${response.statusText}`}`);
    return 1;
  }
  const status = (await response.json()) as HeavyStatus;
  io.log(formatHeavyStatus(status));
  return 0;
}

async function heavyFirst(api: HeavyCliApi | null, env: HeavyCliEnv, io: HeavyCliIo, target: string | undefined): Promise<number> {
  if (!target?.trim()) {
    io.error(`usage: onni task heavy --first <worker id>`);
    return 1;
  }
  if (!api) {
    io.error('heavy --first needs the cockpit (ONNI_API_URL is not set)');
    return 1;
  }
  const url = taskUrl(api, env, '/first');
  if (!url) {
    io.error('ONNI_TASK_ID is not set — only a running manager can reorder the heavy queue');
    return 1;
  }
  let response: Response;
  try {
    response = await io.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: target.trim() }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    io.error(`heavy --first: could not reach the cockpit — ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  if (!response.ok) {
    const message = await readError(response);
    io.error(`heavy --first refused — ${message ?? `${response.status} ${response.statusText}`}`);
    return 1;
  }
  const result = (await response.json()) as { targetId: string; moved: number };
  if (result.moved > 0) io.log(`moved worker ${result.targetId.slice(0, 8)} to the front of the heavy queue (${result.moved} waiting command${result.moved === 1 ? '' : 's'})`);
  else io.log(`worker ${result.targetId.slice(0, 8)} is not waiting for a heavy slot`);
  return 0;
}

export async function runHeavyCommand(
  args: string[],
  env: HeavyCliEnv,
  io: HeavyCliIo,
  api: HeavyCliApi | null,
): Promise<number> {
  const parsed = parseHeavyArgs(args);
  if (parsed.status) return heavyStatus(api, env, io);
  if (parsed.firstSeen) return heavyFirst(api, env, io, parsed.first);
  if (parsed.commandArgs.length === 0) {
    io.error(HEAVY_USAGE);
    return 2;
  }
  // Nested heavy (a heavy command spawning another): run directly, never queue against ourselves.
  if (env[HEAVY_ACTIVE_ENV] === '1') return runWithoutSlot(parsed.commandArgs, io);
  if (!api || !env.ONNI_TASK_ID) {
    io.error('heavy: cockpit unreachable — running without a slot');
    return runWithoutSlot(parsed.commandArgs, io);
  }
  const label = parsed.commandArgs.join(' ');
  const acquireUrl = taskUrl(api, env, '/acquire');
  if (!acquireUrl) {
    io.error('heavy: cockpit unreachable — running without a slot');
    return runWithoutSlot(parsed.commandArgs, io);
  }
  const startedAt = Date.now();
  const deadline = startedAt + parsed.waitSeconds * 1000;
  const progress = setInterval(() => {
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    io.log(`still waiting for a heavy slot (${elapsed}s)…`);
  }, HEAVY_PROGRESS_MS);
  progress.unref?.();
  let leaseId: string | undefined;
  try {
    while (leaseId === undefined) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        io.error('slots busy: do other work and retry');
        return HEAVY_BUSY_EXIT_CODE;
      }
      const controller = new AbortController();
      let chunkExpired = false;
      const chunkTimer = setTimeout(() => {
        chunkExpired = true;
        controller.abort();
      }, Math.min(HEAVY_ACQUIRE_CHUNK_MS, remaining));
      let response: Response;
      try {
        response = await io.fetch(acquireUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ command: label }),
          signal: controller.signal,
        });
      } catch (error) {
        clearTimeout(chunkTimer);
        // Our own chunk boundary, not an engine failure: re-ask within the remaining wait so the
        // retained queue place is adopted (never run uncounted because a long poll timed out).
        if (chunkExpired) {
          if (Date.now() >= deadline) {
            io.error('slots busy: do other work and retry');
            return HEAVY_BUSY_EXIT_CODE;
          }
          continue;
        }
        if (Date.now() >= deadline) {
          io.error('slots busy: do other work and retry');
          return HEAVY_BUSY_EXIT_CODE;
        }
        io.error(`heavy: cockpit unreachable (${error instanceof Error ? error.message : String(error)}) — running without a slot`);
        return runWithoutSlot(parsed.commandArgs, io);
      }
      clearTimeout(chunkTimer);
      if (!response.ok) {
        const message = await readError(response);
        if (response.status === 404 && message === null) {
          io.error('heavy: cockpit does not support heavy slots yet — running without a slot');
          return runWithoutSlot(parsed.commandArgs, io);
        }
        if (response.status >= 500) {
          io.error(`heavy: cockpit error (${response.status}) — running without a slot`);
          return runWithoutSlot(parsed.commandArgs, io);
        }
        const detail = message ?? `${response.status} ${response.statusText}`;
        io.error(message?.startsWith('heavy refused') ? message : `heavy refused — ${detail}`);
        return 1;
      }
      const answer = (await response.json()) as { granted?: boolean; leaseId?: string };
      if (answer.granted && answer.leaseId) {
        leaseId = answer.leaseId;
        break;
      }
      // granted:false: the wait ended (the request/slot was released). Re-ask within the wait; if
      // the run ended the next request is a 409 refusal. A short pause prevents a hot loop.
      if (Date.now() >= deadline) {
        io.error('slots busy: do other work and retry');
        return HEAVY_BUSY_EXIT_CODE;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    clearInterval(progress);
  }
  const heartbeatUrl = taskUrl(api, env, '/heartbeat');
  const releaseUrl = taskUrl(api, env, '/release');
  const heartbeat = setInterval(() => {
    if (!heartbeatUrl) return;
    void io.fetch(heartbeatUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ leaseId }),
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {});
  }, HEAVY_HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    return await spawnCommand(parsed.commandArgs, io);
  } finally {
    clearInterval(heartbeat);
    if (releaseUrl) {
      await io.fetch(releaseUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ leaseId }),
        signal: AbortSignal.timeout(5_000),
      }).catch(() => {});
    }
  }
}
