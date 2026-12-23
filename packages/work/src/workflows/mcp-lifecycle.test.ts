import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { McpTokenRegistry } from '../mcp/index.ts';
import { RunStore } from '../runs/store.ts';
import { RunManager } from './run.ts';

describe('MCP session token lifecycle integration', () => {
  let repoRoot: string;
  let store: RunStore;
  let manager: RunManager;
  let registry: McpTokenRegistry;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'onni-mcp-lifecycle-'));
    mkdirSync(join(repoRoot, '.ai/onni'), { recursive: true });
    store = RunStore.open(join(repoRoot, '.ai/onni'));
    registry = new McpTokenRegistry();
    env = {
      ONNI_DRY_RUN: '1',
      ONNI_DISPATCH: '1',
      ONNI_AGENT_MCP: '1',
      ONNI_API_URL: 'http://127.0.0.1:4321',
    };
    manager = new RunManager(store, repoRoot, { env: () => env, mcpRegistry: registry });
  });

  afterEach(() => {
    manager.dispose();
    store.flush();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  const makeWorker = () => {
    const run = store.createRun({ title: 'worker', workflow: 'quick-task', task: 'work', runner: 'claude', steps: [] });
    store.updateRun(run.id, { status: 'running', dispatch: { rootRunId: 'root-1', parentRunId: 'root-1' } });
    return run;
  };

  it('revokes on dropActive and ignores stale cleanup when a continuation replaced the ActiveRun', () => {
    const run = makeWorker();
    const internals = manager as unknown as {
      active: Map<string, { ownerToken: symbol; cancelled: boolean; interrupt: () => void; autosaveExcludedPaths: Map<string, string>; checkInProgress: boolean; autosaveCheckpointBlocked: boolean; mcpTokenHash?: string }>;
      dropActive: (id: string, expected?: object) => void;
    };

    const oldState = {
      ownerToken: Symbol('old'),
      cancelled: false,
      interrupt: () => undefined,
      autosaveExcludedPaths: new Map<string, string>(),
      checkInProgress: false,
      autosaveCheckpointBlocked: false,
    };
    internals.active.set(run.id, oldState);
    const oldToken = manager.agentMcpServersFor(run.id, 'claude')![0]!.headers.Authorization!.slice('Bearer '.length);
    expect(registry.resolve(`Bearer ${oldToken}`).ok).toBe(true);

    // Continuation takes over the active slot and issues a fresh token.
    const newState = {
      ownerToken: Symbol('new'),
      cancelled: false,
      interrupt: () => undefined,
      autosaveExcludedPaths: new Map<string, string>(),
      checkInProgress: false,
      autosaveCheckpointBlocked: false,
    };
    internals.active.set(run.id, newState);
    const newToken = manager.agentMcpServersFor(run.id, 'claude')![0]!.headers.Authorization!.slice('Bearer '.length);
    expect(registry.resolve(`Bearer ${oldToken}`)).toEqual({ ok: false, reason: 'invalid' });
    expect(registry.resolve(`Bearer ${newToken}`).ok).toBe(true);

    // Stale dropActive(run.id, oldState) must NOT revoke newState's token.
    internals.dropActive(run.id, oldState);
    expect(registry.resolve(`Bearer ${newToken}`).ok).toBe(true);

    // Real dropActive(run.id, newState) revokes it.
    internals.dropActive(run.id, newState);
    expect(registry.resolve(`Bearer ${newToken}`)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('revokes immediately in cancelOne during the cancellation grace window', () => {
    const run = makeWorker();
    const internals = manager as unknown as {
      active: Map<string, {
        ownerToken: symbol;
        cancelled: boolean;
        interrupt: () => void;
        sessionEverOpened?: boolean;
        session?: { result: Promise<unknown>; hardStop?: () => void };
        autosaveExcludedPaths: Map<string, string>;
        checkInProgress: boolean;
        autosaveCheckpointBlocked: boolean;
      }>;
    };

    const state = {
      ownerToken: Symbol('live'),
      cancelled: false,
      interrupt: () => undefined,
      sessionEverOpened: true,
      session: { result: new Promise(() => undefined) },
      autosaveExcludedPaths: new Map<string, string>(),
      checkInProgress: false,
      autosaveCheckpointBlocked: false,
    };
    internals.active.set(run.id, state);
    const token = manager.agentMcpServersFor(run.id, 'claude')![0]!.headers.Authorization!.slice('Bearer '.length);
    expect(registry.resolve(`Bearer ${token}`).ok).toBe(true);

    expect(manager.cancel(run.id)).toBe(true);
    // Still in active during CANCEL_GRACE_MS, yet token is already revoked.
    expect(internals.active.has(run.id)).toBe(true);
    expect(registry.resolve(`Bearer ${token}`).ok).toBe(false);
    expect(registry.hasRun(run.id)).toBe(false);
  });

  it('revokes active tokens when RunManager is disposed', () => {
    const run = makeWorker();
    const internals = manager as unknown as {
      active: Map<string, { ownerToken: symbol; cancelled: boolean; interrupt: () => void; autosaveExcludedPaths: Map<string, string>; checkInProgress: boolean; autosaveCheckpointBlocked: boolean }>;
    };
    internals.active.set(run.id, {
      ownerToken: Symbol('live'),
      cancelled: false,
      interrupt: () => undefined,
      autosaveExcludedPaths: new Map<string, string>(),
      checkInProgress: false,
      autosaveCheckpointBlocked: false,
    });
    const token = manager.agentMcpServersFor(run.id, 'claude')![0]!.headers.Authorization!.slice('Bearer '.length);
    expect(registry.resolve(`Bearer ${token}`).ok).toBe(true);

    manager.dispose();
    expect(registry.resolve(`Bearer ${token}`).ok).toBe(false);
  });
});
