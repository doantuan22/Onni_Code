import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as config from '../../config.ts';
import * as runners from '../../core/runner-factory.ts';
import * as retention from '../../runs/retention.ts';
import { RunStore } from '../../runs/store.ts';
import * as git from '../../server/git.ts';
import { removeTempDir } from '../../test-fixtures/remove-temp-dir.testkit.ts';
import { RunManager } from '../run.ts';
import type { WorkflowDef } from '../types.ts';
import { runAgentStep } from './agent-step.ts';
import { runContinuation } from './continuation.ts';
import { executeRun } from './execute.ts';
import type { AgentStepContext, ContinuationContext, ExecuteContext } from './internal-types.ts';

const workflow: WorkflowDef = { name: 'startup', source: 'built-in', steps: [{ id: 'task', prompt: '{{task}}' }] };

describe('run startup ownership', { timeout: 15_000 }, () => {
  let root: string;
  let store: RunStore;
  let manager: RunManager;
  let execute: ExecuteContext;
  let continuation: ContinuationContext;
  let agent: AgentStepContext;
  let id: string;
  let path: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'onni-startup-'));
    store = RunStore.open(join(root, '.ai/onni'));
    manager = new RunManager(store, root);
    const seam = manager as unknown as {
      executeContext(): ExecuteContext;
      continuationContext(): ContinuationContext;
      agentStepContext(): AgentStepContext;
    };
    execute = seam.executeContext();
    continuation = seam.continuationContext();
    agent = seam.agentStepContext();
    id = store.createRun({
      title: 'startup', workflow: workflow.name, task: 'startup',
      steps: [{ id: 'task', name: 'Task', kind: 'agent' }],
    }).id;
    path = join(root, '.ai/onni/worktrees', id);
    vi.spyOn(runners, 'createRunner').mockImplementation(() => { throw new Error('unexpected launch'); });
  });

  afterEach(async () => {
    manager.dispose();
    store.flush();
    vi.restoreAllMocks();
    await removeTempDir(root);
  });

  it.each(['missing', 'failed', 'gated', 'aliased'] as const)('fails Continue without launching in main when restoration is %s', async (mode) => {
    store.updateRun(id, { status: 'done', worktreePath: mode === 'aliased' ? `${root}/.` : path, branch: 'task' });
    store.updateStep(id, 'task', { status: 'done', sessionId: 'session' });
    vi.spyOn(manager.lifecycle, 'requiresGate').mockResolvedValue(mode === 'gated');
    const prepare = vi.spyOn(manager.lifecycle, 'prepare').mockResolvedValue({ ready: true, path, branch: 'task', baseBranch: 'main' });
    vi.spyOn(retention, 'rematerializeReclaimedWorktree').mockImplementation(async () => {
      if (mode === 'failed') mkdirSync(path, { recursive: true });
      return mode !== 'failed';
    });

    expect(manager.continueRun(id, { text: 'again' })).toEqual({ ok: true });
    await vi.waitFor(() => expect(manager.isActive(id)).toBe(false), { timeout: 5000 });
    expect(store.getRun(id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/worktree/i) });
    expect(prepare).not.toHaveBeenCalled();
    expect(runners.createRunner).not.toHaveBeenCalled();
  });

  it('refuses a usage-limit resume in main when both the repo and isolated tree are unavailable', async () => {
    vi.spyOn(git, 'getRepoInfo').mockResolvedValue(null);
    store.updateRun(id, { worktreePath: path, branch: 'task' });
    execute.interruptedWorkflowStep = run => run.steps[0];
    const graph = vi.spyOn(execute, 'executeGraph').mockResolvedValue(null);
    await executeRun(execute, id, workflow, { task: 'startup', usageLimitResume: true });
    expect(store.getRun(id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/worktree/i) });
    expect(manager.isActive(id)).toBe(false);
    expect(graph).not.toHaveBeenCalled();
  });

  it.each(['config', 'model'] as const)('keeps cancellation final while loading %s', async (phase) => {
    let resume!: () => void;
    const pending = new Promise<void>(resolve => { resume = resolve; });
    const load = config.loadConfig;
    const delayed = phase === 'config'
      ? vi.spyOn(config, 'loadConfig').mockImplementationOnce(async cwd => { await pending; return load(cwd); })
      : vi.spyOn(execute, 'configuredModelProvider').mockImplementation(async () => { await pending; return undefined; });
    const requeue = vi.spyOn(execute, 'requeueWhileHeld');
    const running = executeRun(execute, id, workflow, { task: 'startup' });
    await vi.waitFor(() => expect(delayed).toHaveBeenCalled());
    expect(manager.cancel(id)).toBe(true);
    resume();
    await running;
    expect(store.getRun(id)?.status).toBe('cancelled');
    expect(manager.isActive(id)).toBe(false);
    if (phase === 'config') expect(requeue).not.toHaveBeenCalled();
  });

  it.each(['continue skills', 'continue permissions', 'step permissions'] as const)(
    'does not launch after cancellation during %s', async phase => {
      let resume!: () => void;
      const pending = new Promise<void>(resolve => { resume = resolve; });
      const startSession = vi.fn(() => { throw new Error('unexpected launch'); });
      vi.mocked(runners.createRunner).mockReturnValue({ backend: 'claude', startSession, run: vi.fn(), interrupt: vi.fn() });
      const inbox = ['pending message'];
      const reports = ['pending report'];
      continuation.flushInbox = () => inbox.shift();
      continuation.flushPendingReports = () => reports.shift();
      const step = phase === 'step permissions';
      const ctx = step ? agent : continuation;
      ctx.privateMcpForLaunch = async () => undefined;
      ctx.agentEnvForStep = async () => ({ profileId: 'default', env: {} });
      const skills = vi.fn(async () => {
        if (phase === 'continue skills') await pending;
        return [];
      });
      ctx.provisionTaskSkills = skills;
      ctx.agentPermissionSpec = vi.fn(async () => { await pending; return {}; });
      store.updateRun(id, { readOnly: true, status: 'running' });
      store.updateStep(id, 'task', { status: 'running' });
      const state = {
        ownerToken: Symbol(), cancelled: false, interrupt: vi.fn(), cwd: root, readOnly: true,
        autosaveExcludedPaths: new Map(), checkInProgress: false, autosaveCheckpointBlocked: false,
        autonomous: false, autoContinues: 0,
      };
      if (step) continuation.active.set(id, state);
      const running = step
        ? runAgentStep(agent, id, state, { id: 'task' }, { task: 'startup' }, [], null, true, vi.fn(), undefined, 'claude', undefined, undefined)
        : runContinuation(continuation, id, 'task', 'session', 'claude', 'again');
      await vi.waitFor(() => expect(phase === 'continue skills' ? skills : ctx.agentPermissionSpec).toHaveBeenCalled(), { timeout: 5000 });
      expect(manager.cancel(id)).toBe(true);
      resume();
      const result = await running;
      expect(startSession).not.toHaveBeenCalled();
      expect(store.getRun(id)?.status).toBe('cancelled');
      expect(store.getRun(id)?.steps[0]?.status).toBe('cancelled');
      expect(store.getRun(id)?.steps[0]?.usageInvocationsStarted).toBeUndefined();
      expect(manager.isActive(id)).toBe(false);
      if (step) expect(result).toBe('cancelled');
      else {
        expect(inbox).toEqual(['pending message']);
        expect(reports).toEqual(['pending report']);
        if (phase === 'continue skills') expect(ctx.agentPermissionSpec).not.toHaveBeenCalled();
      }
    },
  );

  it.each(['initial', 'resume', 'continue'] as const)('releases a late %s lease after cancellation', async (mode) => {
    vi.spyOn(git, 'getRepoInfo').mockResolvedValue({ root, branch: 'main', remote: undefined });
    mkdirSync(path, { recursive: true });
    store.updateRun(id, { branch: 'task', baseBranch: 'main', worktreePath: mode === 'initial' ? undefined : path });
    execute.interruptedWorkflowStep = run => run.steps[0];
    vi.spyOn(manager.lifecycle, 'prepare').mockResolvedValue({ ready: true, path, branch: 'task', baseBranch: 'main' });
    const release = vi.fn();
    let grant!: () => void;
    const acquire = vi.spyOn(manager.lifecycle, 'acquireAgentLease').mockImplementation(
      () => new Promise(resolve => { grant = () => resolve(release); }),
    );
    const autosave = vi.spyOn(mode === 'continue' ? continuation : execute, 'armAutosave').mockImplementation(() => {});
    const running = mode === 'continue'
      ? runContinuation(continuation, id, 'continue', 'session', 'claude', 'again')
      : executeRun(execute, id, workflow, { task: 'startup', worktree: true, usageLimitResume: mode === 'resume' });
    await vi.waitFor(() => expect(acquire).toHaveBeenCalled(), { timeout: 5000 });
    expect(manager.cancel(id)).toBe(true);
    grant();
    await running;
    expect(release).toHaveBeenCalledTimes(1);
    expect(autosave).not.toHaveBeenCalled();
    expect(manager.isActive(id)).toBe(false);
    expect(store.getRun(id)?.status).toBe('cancelled');
  });
});
