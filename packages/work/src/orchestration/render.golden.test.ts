import { rosterSchema, type TreePlan } from '@onni/contract';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { oneAndOneManagerPrompt, oneAndOneWorkerPrompt } from '../dispatch/pair-prompts.ts';
import { managerPrompt, workerPrompt, type RemainingBudget } from '../workflows/manager-worker.ts';

/**
 * The full briefs as shipped, byte for byte. A change here is a change to what every manager and
 * worker is told: review the diff of the fixture, never refresh it blind (AGENTS.md).
 */
const roster = rosterSchema.parse({
  manager: { runner: 'claude', model: 'opus' },
  workers: [
    { runner: 'codex', model: 'gpt-5', role: 'backend and tests', tier: 'heavy', kinds: ['implement', 'test'], maxConcurrent: 2 },
    { runner: 'antigravity', role: 'docs', maxConcurrent: 1 },
  ],
});
const left: RemainingBudget = { unlimited: false, costUsd: 5, tokens: 2_000_000, minutes: 120, steps: 200, subtasks: 12, subtaskCap: 20, maxDepth: 1, inFlight: 4 };
const plan: TreePlan = { parts: [{ id: 'api', title: 'API route', status: 'planned', worker: 'codex:gpt-5' }], updatedAt: '2026-12-06T00:00:00.000Z', revision: '1' };
const order = { id: 'order-1', revision: 2, objective: 'Add the route', scope: 'src/server', successCriteria: 'route answers 200', requiredEvidence: 'test output', status: 'working' as const, createdAt: 'x', updatedAt: 'x' };

const cases: Record<string, () => string> = {
  'manager': () => managerPrompt(roster, left),
  'manager-full-access': () => managerPrompt(roster, { ...left, unlimited: true }, { fullAccess: true, complexityPolicy: false, context: { memory: '- run npm run build first', plan, expiredAsk: { question: 'Which port?' } } }),
  'worker-codex': () => workerPrompt(undefined, 'codex'),
  'worker-codex-review': () => workerPrompt('review', 'codex'),
  'worker-antigravity': () => workerPrompt('implement', 'antigravity'),
  'worker-antigravity-review': () => workerPrompt('review', 'antigravity'),
  'pair-manager': () => oneAndOneManagerPrompt(roster.workers[0]!),
  'pair-worker': () => oneAndOneWorkerPrompt(order),
};

describe('full briefs', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('ONNI_MANAGER_ASSIST', '');
    vi.stubEnv('ONNI_EXCHANGE', '');
    vi.stubEnv('ONNI_COMPACT_BRIEF', '0');
  });

  for (const [name, render] of Object.entries(cases)) {
    it(`renders ${name} exactly as recorded`, async () => {
      await expect(render()).toMatchFileSnapshot(`./__fixtures__/${name}.txt`);
    });
  }
});
