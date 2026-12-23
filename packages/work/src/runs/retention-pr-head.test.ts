import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunRecord } from './store.ts';

const { prunePrHeadRefs } = vi.hoisted(() => ({ prunePrHeadRefs: vi.fn(async () => {}) }));
vi.mock('../automations/pr-head.ts', () => ({ prunePrHeadRefs }));

import { reclaimWorktrees, type RetentionStore } from './retention.ts';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'onni-retention-pr-head-'));
  prunePrHeadRefs.mockClear();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function fakeStore(runs: RunRecord[]): RetentionStore {
  return {
    listRuns: () => runs,
    updateRun: (id, patch) => {
      const run = runs.find((candidate) => candidate.id === id);
      if (run) Object.assign(run, patch);
      return run;
    },
  };
}

describe('retention PR-head ref pruning', () => {
  it('skips the prune spawn when no run carries a PR head', async () => {
    const store = fakeStore([
      { id: '11111111-1111-4111-8111-111111111111', status: 'done', createdAt: '2026-07-01T00:00:00.000Z', steps: [] } as unknown as RunRecord,
    ]);

    await reclaimWorktrees(root, store, 1, { remove: async () => {} });

    expect(prunePrHeadRefs).not.toHaveBeenCalled();
  });

  it('prunes with the needed set when a run carries a PR head', async () => {
    const worktree = join(root, 'worktree');
    mkdirSync(worktree, { recursive: true });
    const run = {
      id: '22222222-2222-4222-8222-222222222222',
      status: 'done',
      createdAt: '2026-07-01T00:00:00.000Z',
      worktreePath: worktree,
      prHead: { number: 42, repo: 'acme/app', headRepo: 'acme/app', headRef: 'f', headSha: 'a'.repeat(40), baseRef: 'main', ref: 'refs/onni/pr/42' },
      steps: [],
    } as unknown as RunRecord;
    const store = fakeStore([run]);

    // keep=0 reclaims nothing, but the PR head still exists on the run and needs pruning.
    await reclaimWorktrees(root, store, 0);

    expect(existsSync(worktree)).toBe(true);
    expect(prunePrHeadRefs).toHaveBeenCalledWith(root, new Set([42]));
  });
});
