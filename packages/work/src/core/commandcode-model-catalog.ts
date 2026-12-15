import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { z } from 'zod';
import { trackChildExit } from './agent-runner.ts';
import { AcpClient } from './acp-client.ts';
import { buildChildEnv } from './agent-env.ts';
import { resolveCommandCodeBin } from './commandcode-bin.ts';
import type { ModelOption } from './runner-model-catalog.ts';
import { spawnableCommand } from './windows-shim.ts';

export interface CommandCodeModelDiscoveryOptions {
  cwd: string;
  bin?: string;
  timeoutMs?: number;
  spawn?: (bin: string, args: readonly string[], cwd: string) => ChildProcessWithoutNullStreams;
}

const DEFAULT_DISCOVERY_TIMEOUT_MS = 15_000;
/** Grace between the probe's SIGTERM and the SIGKILL that follows it. */
const KILL_GRACE_MS = 2_000;
const MAX_MODELS = 500;

/** The host binary, resolved the same way the Command Code runner resolves it. */
export function resolveCommandCodeExecutable(bin?: string): string {
  return bin ?? resolveCommandCodeBin();
}

const sessionSchema = z
  .object({
    models: z
      .object({
        availableModels: z.array(
          z
            .object({
              modelId: z.string(),
              name: z.string().optional(),
              description: z.string().optional(),
            })
            .passthrough(),
        ),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

/**
 * Discover the models the host's Command Code installation offers by asking the CLI over ACP: a
 * short-lived `command-code acp` child whose `session/new` answer carries `models.availableModels`
 * — the same list Command Code's own picker routes to. No login is performed and no session is
 * kept; the child is bounded by a deadline and killed on the way out.
 *
 * Best-effort by contract — `RunnerModelCatalog` turns any throw here into a cached or
 * `unavailable` answer, and `auto` stays selectable either way.
 */
export async function discoverCommandCodeModels(options: CommandCodeModelDiscoveryOptions): Promise<ModelOption[]> {
  const bin = resolveCommandCodeExecutable(options.bin);
  const child = (options.spawn ?? spawnCommandCode)(bin, ['--no-auto-update', 'acp'], options.cwd);
  const kill = teardown(child);
  const client = new AcpClient(child.stdin, child.stdout);
  const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  let timeout: NodeJS.Timeout | undefined;

  const reading = client.run();
  void reading.catch(() => undefined);

  try {
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        client.close('Command Code model discovery timed out');
        reject(new Error('Command Code model discovery timed out'));
      }, timeoutMs);
      timeout.unref?.();
    });
    const exited = new Promise<never>((_, reject) => {
      child.once('error', () => {
        client.close('Command Code model discovery child failed');
        reject(new Error('Command Code model discovery child failed'));
      });
      child.once('exit', (code) => {
        client.close('Command Code model discovery child exited');
        reject(new Error(`Command Code model discovery child exited (${code ?? 'unknown'})`));
      });
    });
    const discovered = (async (): Promise<ModelOption[]> => {
      await client.initialize(timeoutMs);
      const session = await client.newSession(options.cwd, timeoutMs);
      return parseCommandCodeModels(session);
    })();
    return await Promise.race([discovered, deadline, exited]);
  } finally {
    if (timeout) clearTimeout(timeout);
    kill();
    client.close('discovery finished');
  }
}

/**
 * Turn a `session/new` result into picker options, preserving Command Code's own order. A missing
 * `models` block (a CLI that answered in a dialect onni cannot read) is a failure, not an empty
 * catalog: reporting "unavailable" is more honest than "you have no models".
 */
export function parseCommandCodeModels(session: unknown): ModelOption[] {
  const parsed = sessionSchema.safeParse(session);
  if (!parsed.success || !parsed.data.models) {
    throw new Error('Command Code model discovery returned no model list');
  }
  const available = parsed.data.models.availableModels ?? [];
  if (available.length > MAX_MODELS) throw new Error('Command Code model discovery exceeded the size limit');
  const seen = new Set<string>();
  return available.flatMap((entry) => {
    const id = entry.modelId.trim();
    if (!id || seen.has(id)) return [];
    seen.add(id);
    const desc = entry.description?.trim();
    const provider = id.includes('/') ? id.slice(0, id.indexOf('/')) : '';
    return [{ id, label: entry.name?.trim() || id, description: desc || (provider ? `via ${provider}` : '') }];
  });
}

function spawnCommandCode(
  bin: string,
  args: readonly string[],
  cwd: string,
): ChildProcessWithoutNullStreams {
  const env = buildChildEnv({ backend: 'commandcode' });
  const child = nodeSpawn(...spawnableCommand(bin, args, { env, cwd }), {
    windowsHide: true,
    cwd,
    env,
  });
  child.stdin.on('error', () => {});
  child.stderr.resume();
  return child;
}

/** SIGTERM now, SIGKILL once the grace window elapses — gated on real termination, never on
 *  `child.killed`. */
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
