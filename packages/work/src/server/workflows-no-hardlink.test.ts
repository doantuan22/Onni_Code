import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  link: async () => { throw Object.assign(new Error('links unsupported'), { code: 'EPERM' }); },
}));

it('lets only one of several simultaneous saves create a workflow when hard links are unavailable', async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'onni-no-link-'));
  mkdirSync(join(repoRoot, '.ai/onni'), { recursive: true });
  const store = RunStore.open(join(repoRoot, '.ai/onni'));
  try {
    const app = createApp({ repoRoot, store, manager: {} as RunManager, version: 'test' });
    const results = await Promise.all(['a', 'b', 'c', 'd'].map(async (skill) => ({
      skill,
      status: (await apiRequest(app, '/api/v1/workflows', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Same', skills: [skill] }),
      })).status,
    })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    const dir = join(repoRoot, '.ai/onni/workflows');
    expect(readdirSync(dir)).toEqual(['same.yaml']);
    expect(readFileSync(join(dir, 'same.yaml'), 'utf8')).toContain(`- ${results.find((r) => r.status === 201)!.skill}`);
  } finally {
    store.flush();
    rmSync(repoRoot, { recursive: true, force: true });
  }
});
