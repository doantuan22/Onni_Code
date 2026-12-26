import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PairStore } from '../../dispatch/pair-store.ts';
import { PAIR_RUN_MUTATION_REFUSAL } from '../../runs/pair-mutation.ts';
import { RunStore } from '../../runs/store.ts';
import { removeTempDir } from '../../test-fixtures/remove-temp-dir.testkit.ts';
import type { SettlementActiveRun, SettlementContext } from './internal-types.ts';
import { maybeRefreshTitle, settleSuccess } from './settlement.ts';

const MANAGER_ID = '11111111-1111-1111-1111-111111111111';
const WORKER_ID = '22222222-2222-2222-2222-222222222222';

let root: string;
let dataDir: string;
let store: RunStore;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'onni-pair-settlement-repo-'));
  dataDir = mkdtempSync(join(tmpdir(), 'onni-pair-settlement-data-'));
  store = RunStore.open(dataDir);
});

afterEach(async () => {
  store.flush();
  await removeTempDir(root);
  await removeTempDir(dataDir);
});

it('settles a reported pair worker without ordinary landing', async () => {
  const pairs = new PairStore(dataDir);
  const now = new Date().toISOString();
  pairs.create({
    pairId: MANAGER_ID,
    managerRunId: MANAGER_ID,
    phase: 'planning',
    workspace: { repoRoot: root, branch: 'dev', baselineSha: 'a'.repeat(40) },
    orderRevision: 0,
    handoffs: 0,
    createdAt: now,
    updatedAt: now,
  });
  pairs.setWorker(MANAGER_ID, WORKER_ID);
  const order = pairs.enqueueOrder(MANAGER_ID, { objective: 'Implement the feature' });
  pairs.markOrderWorking(MANAGER_ID, order.id);
  pairs.reportOrder(MANAGER_ID, order.id, 'Implemented and verified.\nONNI:DONE');

  store.createRun({ id: MANAGER_ID, title: 'Manager', workflow: '(one-and-one)', task: 'Coordinate', steps: [] });
  store.createRun({
    id: WORKER_ID,
    title: 'Worker',
    workflow: '(one-and-one)',
    task: 'Implement',
    autonomous: true,
    worktree: false,
    steps: [],
  });
  store.updateRun(MANAGER_ID, { dispatch: { rootRunId: MANAGER_ID, pair: pairs.readState(MANAGER_ID)! } });
  store.updateRun(WORKER_ID, {
    status: 'running',
    dispatch: {
      rootRunId: MANAGER_ID,
      parentRunId: MANAGER_ID,
      pairMember: { pairId: MANAGER_ID, role: 'worker', peerRunId: MANAGER_ID },
    },
  });
  const owner: SettlementActiveRun = {
    ownerToken: Symbol('worker'),
    cancelled: false,
    interrupt: vi.fn(),
    cwd: root,
    autosaveExcludedPaths: new Map(),
    checkInProgress: false,
    autosaveCheckpointBlocked: false,
  };
  const landBeforeSettle = vi.fn(async () => PAIR_RUN_MUTATION_REFUSAL);
  const reviewGateApplies = vi.fn(async () => false);
  const context = {
    store,
    dataDir,
    repoRoot: root,
    active: new Map([[WORKER_ID, owner]]),
    managerComplexityPolicyEnabled: () => true,
    waiting: new Set<string>(),
    lastNamerKey: new Map<string, string>(),
    queuedImageSeq: new Map<string, number>(),
    landBeforeSettle,
    reviewGateApplies,
  } as unknown as SettlementContext;

  expect(await settleSuccess(context, WORKER_ID, owner)).toBe(true);
  expect(store.getRun(WORKER_ID)).toMatchObject({
    status: 'done',
    finishedAt: expect.any(String),
  });
  expect(store.getRun(WORKER_ID)?.error).toBeUndefined();
  expect(landBeforeSettle).not.toHaveBeenCalled();
  expect(reviewGateApplies).not.toHaveBeenCalled();
  expect(pairs.readState(MANAGER_ID)).toMatchObject({ phase: 'manager_review', workerRunId: WORKER_ID });
  expect(pairs.getOrder(MANAGER_ID, order.id)).toMatchObject({ status: 'reported' });
});

function withLiveNamingEnv<T>(run: () => Promise<T>): Promise<T> {
  const saved = {
    dry: process.env.ONNI_DRY_RUN,
    auto: process.env.ONNI_AUTONAME,
    updates: process.env.ONNI_TITLE_UPDATES,
  };
  delete process.env.ONNI_DRY_RUN;
  delete process.env.ONNI_AUTONAME;
  process.env.ONNI_TITLE_UPDATES = '1';
  return run().finally(() => {
    if (saved.dry === undefined) delete process.env.ONNI_DRY_RUN;
    else process.env.ONNI_DRY_RUN = saved.dry;
    if (saved.auto === undefined) delete process.env.ONNI_AUTONAME;
    else process.env.ONNI_AUTONAME = saved.auto;
    if (saved.updates === undefined) delete process.env.ONNI_TITLE_UPDATES;
    else process.env.ONNI_TITLE_UPDATES = saved.updates;
  });
}

it('skips the live namer for a dispatched tree member whose title comes from its order', async () => {
  await withLiveNamingEnv(async () => {
    store.createRun({ id: WORKER_ID, title: 'Order title', workflow: 'quick-task', task: 'do the piece', steps: [] });
    store.updateRun(WORKER_ID, { status: 'running', dispatch: { rootRunId: MANAGER_ID, parentRunId: MANAGER_ID } });
    const autoNameRun = vi.fn(async () => undefined);
    const lastNamerKey = new Map<string, string>();
    const context = {
      store,
      repoRoot: root,
      managerComplexityPolicyEnabled: () => true,
      lastNamerKey,
      reviveWorkflow: vi.fn(async () => null),
      autoNameRun,
    } as unknown as SettlementContext;

    await maybeRefreshTitle(context, WORKER_ID, 'made progress');

    expect(autoNameRun).not.toHaveBeenCalled();
    expect(lastNamerKey.has(WORKER_ID)).toBe(false);
  });
});

it('still refreshes the live title for a root run', async () => {
  await withLiveNamingEnv(async () => {
    store.createRun({ id: MANAGER_ID, title: 'Root title', workflow: 'quick-task', task: 'coordinate the work', steps: [] });
    store.updateRun(MANAGER_ID, { status: 'running', dispatch: { rootRunId: MANAGER_ID } });
    const autoNameRun = vi.fn(async () => undefined);
    const lastNamerKey = new Map<string, string>();
    const context = {
      store,
      repoRoot: root,
      managerComplexityPolicyEnabled: () => true,
      lastNamerKey,
      reviveWorkflow: vi.fn(async () => null),
      autoNameRun,
    } as unknown as SettlementContext;

    await maybeRefreshTitle(context, MANAGER_ID, 'made progress');

    expect(autoNameRun).toHaveBeenCalledOnce();
    expect(lastNamerKey.has(MANAGER_ID)).toBe(true);
  });
});
