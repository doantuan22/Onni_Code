import { once } from 'node:events';
import { mkdirSync, mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readyResponseSchema, type ReadyResponse } from '@onni/contract';
import { hc, type InferResponseType } from 'hono/client';
import { expect, expectTypeOf, it, vi } from 'vitest';
import * as backend from '../core/backend-detect.ts';
import { ProviderAuthService } from '../core/provider-auth.ts';
import { RunStore } from '../runs/store.ts';
import { removeTempDir } from '../test-fixtures/remove-temp-dir.testkit.ts';
import type { RunManager } from '../workflows/run.ts';
import type { AppType } from './app-type.ts';
import { startServer } from './server.ts';

it('serves only the version while the banner and health share one pending probe, then warms auth', async () => {
  const root = mkdtempSync(join(tmpdir(), 'onni-ready-'));
  vi.stubEnv('ONNI_HOME', join(root, 'home'));
  vi.stubEnv('ONNI_DRY_RUN', '1');
  const repoRoot = join(root, 'project');
  const dir = join(repoRoot, '.ai/onni');
  mkdirSync(dir, { recursive: true });
  const store = RunStore.open(dir);
  const providerAuth = new ProviderAuthService();
  const status = vi.spyOn(providerAuth, 'status');
  const banner = vi.fn();
  let release!: (rows: backend.BackendCheck[]) => void;
  const pending = new Promise<backend.BackendCheck[]>((resolve) => { release = resolve; });
  const detect = vi.spyOn(backend, 'detectEnvironment').mockReturnValue(pending);
  const server = startServer({
    repoRoot, store, manager: { isActive: () => false } as unknown as RunManager,
    version: 'test', env: { ONNI_AUTH_TOKEN: 'secret' }, providerAuth, onChecksDone: banner,
  }, 0) as Server;
  try {
    expect(detect).not.toHaveBeenCalled();
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing port');
    const base = `http://127.0.0.1:${address.port}/api/v1`;
    const client = hc<AppType>(`http://127.0.0.1:${address.port}`);
    expectTypeOf<InferResponseType<typeof client.api.v1.ready.$get, 200>>().toEqualTypeOf<ReadyResponse>();
    const get = (path: string, method = 'GET') => fetch(base + path, { method, signal: AbortSignal.timeout(3000) });
    expect(detect).toHaveBeenCalledTimes(1);
    const ready = await get('/ready');
    expect(ready.status).toBe(200);
    expect(readyResponseSchema.parse(await ready.json())).toEqual({ version: 'test' });
    expect((await get('/projects')).status).toBe(401);
    expect((await get('/ready', 'POST')).status).toBe(401);
    expect(status).not.toHaveBeenCalled();
    expect(banner).not.toHaveBeenCalled();
    const rows: backend.BackendCheck[] = [{ name: 'git', available: true }];
    release(rows);
    expect(await (await get('/health')).json()).toMatchObject({ version: 'test', checks: rows });
    expect(banner).toHaveBeenCalledWith(rows);
    expect(status).toHaveBeenCalledTimes(1);
    expect(detect).toHaveBeenCalledTimes(1);
  } finally {
    release([]);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.flush();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await removeTempDir(root);
  }
});

it('only holds back Copilot when live status is requested during its version probe', async () => {
  const commands: string[] = [];
  const auth = new ProviderAuthService({ runCommand: async (bin) => {
    commands.push(bin);
    return { stdout: '', stderr: '', exitCode: null, errorCode: 'ENOENT' };
  } });
  let release!: () => void;
  auth.waitForCopilotVersion(new Promise<void>((resolve) => { release = resolve; }));
  const result = auth.status();
  expect(commands.length).toBeGreaterThan(0);
  expect(commands).not.toContain('copilot');
  release();
  await result;
  expect(commands).toContain('copilot');
});
