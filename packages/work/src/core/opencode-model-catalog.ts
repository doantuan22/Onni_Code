import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { trackChildExit } from './agent-runner.ts';
import { buildChildEnv } from './agent-env.ts';
import type { ModelOption } from './runner-model-catalog.ts';
import { spawnableCommand } from './windows-shim.ts';

export interface OpencodeModelDiscoveryOptions {
  cwd: string;
  bin?: string;
  timeoutMs?: number;
  spawn?: (bin: string, args: readonly string[], cwd: string) => ChildProcessWithoutNullStreams;
}

const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;
/** Grace between the probe's SIGTERM and the SIGKILL that follows it. */
export const KILL_GRACE_MS = 2_000;
const MAX_MODELS = 500;
/** Defensive cap on what we buffer from a misbehaving child (characters of stdout). */
const MAX_OUTPUT_CHARS = 512 * 1_024;
const MAX_STDERR_CHARS = 16 * 1_024;

/**
 * One `provider/model` id per line — the shape `opencode models` prints (#794). Deliberately
 * strict: anything else (a banner, a prompt, a stack trace, a bare model name that OpenCode
 * could not route) is NOT a model id, and silently turning it into a picker entry would
 * recreate the very defect this replaces.
 */
const MODEL_LINE_RE = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:/-]*$/i;

/** SGR/CSI sequences, in case a future CLI colorizes even a piped stdout. */
const ANSI_RE = /\u001B\[[0-9;]*[A-Za-z]/g;

/**
 * OpenCode 2.x answers one-shot commands through a shared background service that it starts itself
 * and that never exits, so a plain `opencode models` leaves an `opencode serve --service` process
 * behind. `--standalone` uses a private server that ends with the command.
 */
export const OPENCODE_MODELS_ARGS = ['models', '--standalone'] as const;
/** OpenCode 1.x has no service and rejects the flag. */
export const OPENCODE_1X_MODELS_ARGS = ['models'] as const;

/**
 * Whether a failed command was refused over `--standalone`. OpenCode 1.x (verified on 1.19.6) exits 1
 * with only its help on stderr; other parsers name the flag. A 2.x failure must not match: asking
 * again without the flag would start the background service.
 */
export function rejectedStandalone(result: { exitCode: number | null; stdout: string; stderr: string }): boolean {
  if (result.exitCode === null || result.exitCode === 0) return false;
  const said = `${result.stderr}\n${result.stdout}`.replace(ANSI_RE, '');
  if (/\b(?:unknown|unrecognized|unexpected|invalid)\b[^\n]*\bstandalone\b/i.test(said)) return true;
  return /^\s*options:\s*$/im.test(said) && !said.includes('--standalone');
}

/** The host binary, resolved exactly like `OpencodeAcpRunner` and the backend probe. */
export function resolveOpencodeExecutable(bin?: string): string {
  return bin ?? process.env.ONNI_OPENCODE_BIN ?? 'opencode';
}

/**
 * Discover the models the host's own OpenCode installation offers, by asking it: `opencode
 * models --standalone` lists every `provider/model` id the configured providers expose, which is the same
 * list OpenCode's own picker routes to.
 *
 * Best-effort by contract — `RunnerModelCatalog` turns any throw here into a cached or
 * `unavailable` answer, and `auto` stays selectable either way. No config is read or written,
 * no session is started; the child is short-lived and bounded by a deadline, a stdout cap and
 * a model cap.
 */
export async function discoverOpencodeModels(
  options: OpencodeModelDiscoveryOptions,
): Promise<ModelOption[]> {
  try {
    return await listModels(options, OPENCODE_MODELS_ARGS);
  } catch (error) {
    if (!(error instanceof StandaloneRejected)) throw error;
    return listModels(options, OPENCODE_1X_MODELS_ARGS);
  }
}

class StandaloneRejected extends Error {}

async function listModels(options: OpencodeModelDiscoveryOptions, args: readonly string[]): Promise<ModelOption[]> {
  const bin = resolveOpencodeExecutable(options.bin);
  const child = (options.spawn ?? spawnOpencode)(bin, args, options.cwd);
  const kill = teardown(child);

  const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  let timeout: NodeJS.Timeout | undefined;

  try {
    return await new Promise<ModelOption[]>((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let overflowed = false;

      const fail = (message: string) => {
        reject(new Error(message));
        kill();
      };

      timeout = setTimeout(() => fail('OpenCode model discovery timed out'), timeoutMs);
      timeout.unref?.();

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (overflowed) return;
        stdout += chunk;
        if (stdout.length > MAX_OUTPUT_CHARS) {
          overflowed = true;
          fail('OpenCode model discovery exceeded the output limit');
        }
      });
      // Provider warnings land here, and an unread pipe would eventually stall the child. Only the
      // start is kept, to recognize a CLI that rejects `--standalone`.
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        if (stderr.length < MAX_STDERR_CHARS) stderr += chunk;
      });

      child.once('error', () => fail('OpenCode model discovery child failed'));
      child.once('close', (code) => {
        if (overflowed) return;
        if (args.includes('--standalone') && rejectedStandalone({ exitCode: code, stdout, stderr })) {
          reject(new StandaloneRejected('OpenCode does not support --standalone'));
          return;
        }
        if (code !== 0) {
          fail(`OpenCode model discovery child exited (${code ?? 'unknown'})`);
          return;
        }
        try {
          resolve(parseOpencodeModels(stdout));
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
  } finally {
    if (timeout) clearTimeout(timeout);
    kill();
  }
}

/**
 * Turn `opencode models` output into picker options, preserving OpenCode's own order.
 *
 * Empty output is a legitimate answer (no provider configured yet) and yields no models, so the
 * picker shows `auto` alone. Output that contains lines but NO recognizable id is treated as a
 * failure instead: the CLI said something we cannot read, and reporting "unavailable" is more
 * honest than an empty catalog that looks like "you have no models".
 */
export function parseOpencodeModels(stdout: string): ModelOption[] {
  const lines = stdout
    .replace(ANSI_RE, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const models: ModelOption[] = [];
  const ids = new Set<string>();
  for (const line of lines) {
    if (!MODEL_LINE_RE.test(line) || ids.has(line)) continue;
    if (models.length >= MAX_MODELS) throw new Error('OpenCode model discovery exceeded the size limit');
    ids.add(line);
    const provider = line.slice(0, line.indexOf('/'));
    models.push({ id: line, label: line, description: `via ${provider}` });
  }

  if (models.length === 0 && lines.length > 0) {
    throw new Error('OpenCode model discovery returned unrecognized output');
  }
  return models;
}

function spawnOpencode(
  bin: string,
  args: readonly string[],
  cwd: string,
): ChildProcessWithoutNullStreams {
  const env = buildChildEnv({ backend: 'opencode' });
  const child = nodeSpawn(...spawnableCommand(bin, args, { env, cwd }), {
    windowsHide: true,
    cwd,
    env,
  });
  // Closing a pipe the child already dropped reports EPIPE as an async 'error' (acfb01e4's
  // crash class); the 'close' handler owns settlement.
  child.stdin.on('error', () => {});
  // Nothing is ever written to it, and an open stdin is what makes a CLI that expects a TTY
  // sit and wait instead of printing its list.
  child.stdin.end();
  return child;
}

/**
 * Returns the probe's teardown: SIGTERM now, SIGKILL once the grace window elapses.
 *
 * Both steps gate on the child's *real* termination, never on `child.killed` — Node flips that
 * flag the moment a signal is delivered, so the old `exitCode === null && !child.killed` test
 * went false the instant our own SIGTERM landed. A probe that installs a SIGTERM handler then
 * survived every teardown, leaking one process per cache refresh (#858, the shape #841 fixed for
 * the Claude probe in `a67b327d`).
 *
 * Called from both the failure path and the `finally`, so the escalation is armed at most once.
 */
function teardown(child: ChildProcessWithoutNullStreams): () => void {
  const hasExited = trackChildExit(child);
  let signalled = false;
  return () => {
    if (signalled || hasExited()) return;
    signalled = true;
    child.kill('SIGTERM');
    const escalation = setTimeout(() => {
      if (hasExited()) return;
      child.kill('SIGKILL');
    }, KILL_GRACE_MS);
    escalation.unref?.();
  };
}
