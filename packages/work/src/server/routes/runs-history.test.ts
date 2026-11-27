import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunStore } from '../../runs/store.ts';
import { readRunHistoryPage } from '../../runs/event-history.ts';
import type { RunManager } from '../../workflows/run.ts';
import { createApp } from '../server.ts';
import { apiRequest } from '../loopback-request.testkit.ts';

vi.mock('../../runs/event-history.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../runs/event-history.ts')>(),
  readRunHistoryPage: vi.fn(),
}));

describe('GET /runs/:id/history cancellation', () => {
  let repoRoot: string;
  let store: RunStore;

  afterEach(() => {
    store?.flush();
    if (repoRoot) rmSync(repoRoot, { recursive: true, force: true });
    vi.resetAllMocks();
  });

  it.each(['/api/v1', '/api/v1/p/default'])('passes request cancellation to the reader at %s', async (prefix) => {
    repoRoot = mkdtempSync(join(tmpdir(), 'onni-history-abort-'));
    store = RunStore.open(join(repoRoot, '.ai/onni'));
    const run = store.createRun({ title: 'test', workflow: 'test', task: 'test', steps: [] });
    const app = createApp({ repoRoot, store, manager: {} as RunManager, version: '0.0.0-test' });
    vi.mocked(readRunHistoryPage).mockResolvedValue({
      events: [], itemCount: 0, asOfSeq: 0, hasOlder: false, liveCursor: 'test',
    });
    const controller = new AbortController();
    const response = await apiRequest(app, `${prefix}/runs/${run.id}/history`, { signal: controller.signal });
    expect(response.status).toBe(200);
    const passedSignal = vi.mocked(readRunHistoryPage).mock.calls[0]?.[3];
    expect(passedSignal).toBeInstanceOf(AbortSignal);
    controller.abort();
    expect(passedSignal?.aborted).toBe(true);
  });
});
