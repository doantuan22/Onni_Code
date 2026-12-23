import { describe, expect, it, vi } from 'vitest';

const { getRepoInfo } = vi.hoisted(() => ({ getRepoInfo: vi.fn(async () => ({ root: '/repo', branch: 'main' })) }));
vi.mock('../../server/git.ts', () => ({ getRepoInfo }));

import type { QueueContext } from './internal-types.ts';
import type { WorkflowDef } from '../types.ts';
import { pump } from './queue.ts';

describe('queue pump git probe', () => {
  it('does not spawn git while the queue is empty', async () => {
    getRepoInfo.mockClear();
    const context = {
      queue: [],
      pumping: false,
      pumpAgain: false,
      repoRoot: '/repo',
      reconcileMonitoringWakeTimers: () => {},
      reconcileAutoResumes: () => {},
    } as unknown as QueueContext<unknown, WorkflowDef>;

    await pump(context);

    expect(getRepoInfo).not.toHaveBeenCalled();
    expect(context.pumping).toBe(false);
  });
});
