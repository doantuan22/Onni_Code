import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunRecord } from '../../runs/store.ts';
import type { DispatchContext } from './internal-types.ts';

const { changedFiles, headShort } = vi.hoisted(() => ({
  changedFiles: vi.fn(async () => ({ files: ['a.ts'], omitted: 0, state: 'ok' as const })),
  headShort: vi.fn(async () => 'abc1234'),
}));
vi.mock('../../git-worktree.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../git-worktree.ts')>();
  return { ...actual, worktreeChangedFilesReadOnly: changedFiles, worktreeHeadShort: headShort };
});

import { reportSettledChildToParent } from './dispatch.ts';

const PARENT_ID = '11111111-1111-4111-8111-111111111111';
const CHILD_ID = '22222222-2222-4222-8222-222222222222';
const ROOT_ID = '33333333-3333-4333-8333-333333333333';

let dataDir: string;

afterEach(() => {
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  changedFiles.mockClear();
  headShort.mockClear();
});

describe('report settle git probe', () => {
  it('bounds both git probes to about 500ms before delivering to the parent', async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'onni-report-probe-'));
    const worktreePath = join(dataDir, 'worktree');
    const child = {
      id: CHILD_ID,
      title: 'Take the flank',
      status: 'done',
      runner: 'claude',
      task: 'do it',
      steps: [],
      worktreePath,
      worktree: true,
      dispatch: { rootRunId: ROOT_ID, parentRunId: PARENT_ID },
    } as unknown as RunRecord;
    const parent = {
      id: PARENT_ID,
      title: 'Manager',
      status: 'running',
      task: 'coordinate',
      steps: [],
      dispatch: { rootRunId: ROOT_ID },
    } as unknown as RunRecord;
    const runs = new Map<string, RunRecord>([
      [PARENT_ID, parent],
      [CHILD_ID, child],
    ]);
    const deliverMessage = vi.fn(() => true);
    const context = {
      dataDir,
      active: new Map(),
      store: {
        getRun: (id: string) => runs.get(id),
        listRuns: () => [...runs.values()],
        readEventsTail: () => [],
        redactRunText: (_id: string, text: string) => text,
        appendEvent: () => {},
      },
      updateDispatch: (id: string, patch: (dispatch: NonNullable<RunRecord['dispatch']>) => NonNullable<RunRecord['dispatch']>) => {
        const run = runs.get(id);
        if (run?.dispatch) run.dispatch = patch(run.dispatch);
      },
      dispatchBudgetFor: () => undefined,
      dispatchEnabled: () => true,
      notifyTreeInboxes: () => {},
      ackPendingReport: () => {},
      deliverMessage,
      enqueueMessage: () => null,
      deferMessage: () => false,
      continueRun: () => ({ ok: true }),
      pump: async () => {},
    } as unknown as DispatchContext;

    await reportSettledChildToParent(context, CHILD_ID);

    expect(deliverMessage).toHaveBeenCalledOnce();
    const filesCall = changedFiles.mock.calls[0] as unknown as [string, string, { max?: number; timeoutMs?: number }?] | undefined;
    expect(filesCall?.[2]?.timeoutMs).toBeLessThanOrEqual(500);
    const headCall = headShort.mock.calls[0] as unknown as [string, { timeoutMs?: number }?] | undefined;
    expect(headCall?.[1]?.timeoutMs).toBeLessThanOrEqual(500);
  });
});
