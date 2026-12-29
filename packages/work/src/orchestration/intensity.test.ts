import { rosterSchema } from '@onni/contract';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemainingBudget } from '../workflows/manager-worker.ts';
import { intensityLines, intensitySection } from './intensity.ts';
import { renderManagerBrief, renderWorkerBrief, type ManagerSeat, type WorkerSeat } from './render.ts';

const roster = rosterSchema.parse({ manager: { runner: 'claude', model: 'opus' }, workers: [{ runner: 'codex', model: 'gpt-5', maxConcurrent: 2 }] });
const left: RemainingBudget = { unlimited: false, costUsd: 5, tokens: 2_000_000, minutes: 120, steps: 200, subtasks: 12, subtaskCap: 20, maxDepth: 1, inFlight: 4 };
const seat: ManagerSeat = { roster, left, complexityPolicy: true, fullAccess: false, context: {}, scorecard: '' };
const worker: WorkerSeat = { kind: undefined, runner: 'codex', tree: 'abcd1234', userRequest: 'Fix it', left: '$2.00 left' };
const LEGACY = { ONNI_COMPACT_BRIEF: '0' };

describe('work mode in the briefs (docs/design/work-intensity-modes.md §7)', () => {
  beforeEach(() => vi.unstubAllEnvs());

  it('no intensity renders exactly the brief it rendered before, in both paths', () => {
    for (const env of [LEGACY, {}]) {
      expect(renderManagerBrief({ ...seat, intensity: undefined }, env)).toBe(renderManagerBrief(seat, env));
      expect(renderManagerBrief(seat, env)).not.toContain('Work mode');
      expect(renderWorkerBrief({ ...worker, intensity: undefined }, env)).toBe(renderWorkerBrief(worker, env));
      expect(renderWorkerBrief(worker, env)).not.toContain('Work mode');
    }
    expect(intensityLines('manager', undefined)).toEqual([]);
    expect(intensitySection('worker', undefined)).toBe('');
  });

  it('adds the mode to the long and the compact manager brief', () => {
    for (const env of [LEGACY, {}]) {
      const fast = renderManagerBrief({ ...seat, intensity: 'fast' }, env);
      expect(fast).toContain('Work mode');
      expect(fast).toContain('@nhanh');
      const deep = renderManagerBrief({ ...seat, intensity: 'deep' }, env);
      expect(deep).toContain('@chuyensau');
      expect(deep).toContain('--extend');
      expect(deep).not.toContain('@nhanh');
    }
  });

  it('adds the mode to the worker brief, and the compact manager brief stays under its target', () => {
    for (const env of [LEGACY, {}]) {
      expect(renderWorkerBrief({ ...worker, intensity: 'deep' }, env)).toContain('Manager directive');
      expect(renderWorkerBrief({ ...worker, intensity: 'fast' }, env)).toContain('expires in 5 minutes');
    }
    expect(renderManagerBrief({ ...seat, intensity: 'deep' }, {}).length).toBeLessThanOrEqual(5_000);
  });

  it('states the same sizing in every mode, with small work left to the manager', () => {
    for (const intensity of [undefined, 'fast', 'deep'] as const) {
      const brief = renderManagerBrief({ ...seat, ...(intensity ? { intensity } : {}) }, {});
      expect(brief).toContain('For 6+ files');
      expect(brief).toContain('up to 5 files, about 150 lines');
    }
  });
});
