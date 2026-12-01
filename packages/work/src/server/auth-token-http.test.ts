import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { removeTempDir } from '../test-fixtures/remove-temp-dir.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';

// ONNI_AUTH_TOKEN gate on /api/* (opt-in; health stays open).
describe('ONNI_AUTH_TOKEN HTTP gate', () => {
  let repoRoot: string;
  let store: RunStore;
  const build = (env: NodeJS.ProcessEnv): Hono =>
    createApp({ repoRoot, store, manager: { isActive: () => false } as unknown as RunManager, version: '0.0.0-test', env });

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'onni-auth-'));
    mkdirSync(join(repoRoot, '.ai/onni'), { recursive: true });
    writeFileSync(join(repoRoot, '.ai/onni', 'config.json'), '{"skillsRepos": []}\n', 'utf8');
    store = RunStore.open(join(repoRoot, '.ai/onni'), { keepLive: true });
  });
  afterEach(async () => {
    store.flush();
    await removeTempDir(repoRoot);
  });

  it('answers 401 without a valid bearer, reads and writes alike', async () => {
    const app = build({ ONNI_AUTH_TOKEN: 's3cret', ONNI_DRY_RUN: '1' });
    const noHeader = await apiRequest(app, '/api/v1/runs');
    expect(noHeader.status).toBe(401);
    expect(noHeader.headers.get('www-authenticate')).toBe('Bearer');
    const wrong = await apiRequest(app, '/api/v1/runs', { headers: { authorization: 'Bearer nope' } });
    expect(wrong.status).toBe(401);
    const write = await apiRequest(app, '/api/v1/runs', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    expect(write.status).toBe(401);
  });

  it('lets a correct bearer through and keeps health open', async () => {
    const app = build({ ONNI_AUTH_TOKEN: 's3cret', ONNI_DRY_RUN: '1' });
    const ok = await apiRequest(app, '/api/v1/runs', { headers: { authorization: 'Bearer s3cret' } });
    expect(ok.status).not.toBe(401);
    const health = await apiRequest(app, '/api/v1/health');
    expect(health.status).not.toBe(401);
  });

  it('is off when the variable is unset', async () => {
    const app = build({ ONNI_DRY_RUN: '1' });
    const res = await apiRequest(app, '/api/v1/runs');
    expect(res.status).not.toBe(401);
  });
});
