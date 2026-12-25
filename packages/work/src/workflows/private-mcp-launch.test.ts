import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, AgentRunResult, AgentRunSpec } from '../core/agent-runner.ts';
import { privateMcpPath } from '../core/private-mcp.ts';
import { composeDispatchPrompt } from '../dispatch/prompts.ts';
import { renderWorkerBrief } from '../orchestration/render.ts';
import { RunStore } from '../runs/store.ts';
import { RunManager } from './run.ts';
import type { WorkflowDef } from './types.ts';

const run = promisify(execFile);
const GIT_ID = ['-c', 'user.name=test', '-c', 'user.email=test@local'];

/** Every spec a (mocked) runner's `startSession` receives, in spawn order. */
const captured = vi.hoisted(() => ({ specs: [] as AgentRunSpec[] }));

// Same capture stub as `continuation-tools.test.ts`: the seam under test is what the engine puts
// INTO the spec; each runner's spec → wire mapping is `private-mcp.test.ts`'s business.
vi.mock('../core/runner-factory.ts', () => ({
  createRunner: () => ({
    backend: 'claude' as const,
    run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }),
    startSession: (spec: AgentRunSpec, onEvent?: (event: AgentEvent) => void) => {
      captured.specs.push(spec);
      const sessionId = `sess-${captured.specs.length}`;
      return {
        result: new Promise<AgentRunResult>((resolve) => {
          setTimeout(() => {
            onEvent?.({ type: 'session', sessionId });
            resolve({ text: 'ok', toolCalls: [], tokensUsed: 0 });
          }, 0);
        }),
        sendMessage: () => false,
        end: () => {},
        interrupt: () => {},
        open: false,
      };
    },
    interrupt: async () => {},
  }),
}));

const TASK: WorkflowDef = {
  name: 'one-step',
  source: 'file',
  steps: [{ id: 'work', name: 'Work', prompt: '{{task}}' }],
};

/** Spec 2026-10-07-private-project-mcp: the project's private servers reach every agent session. */
// Real runs: well under a second alone, past the 5 s default under the full parallel suite.
describe('private MCP servers at launch', { timeout: 20_000 }, () => {
  let repoRoot: string;
  let store: RunStore;
  let manager: RunManager | undefined;

  beforeEach(async () => {
    captured.specs.length = 0;
    repoRoot = mkdtempSync(join(tmpdir(), 'onni-private-mcp-launch-'));
    await run('git', ['init', '-q', '-b', 'main'], { cwd: repoRoot });
    writeFileSync(join(repoRoot, 'a.txt'), 'one\n');
    await run('git', ['add', '-A'], { cwd: repoRoot });
    await run('git', [...GIT_ID, 'commit', '-q', '-m', 'base'], { cwd: repoRoot });
    store = RunStore.open(join(repoRoot, '.ai/onni'));
    manager = new RunManager(store, repoRoot);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    manager?.dispose();
    manager = undefined;
    store.flush();
    rmSync(repoRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function writePrivateMcp(servers: Record<string, unknown>): void {
    mkdirSync(join(repoRoot, '.ai', 'onni'), { recursive: true });
    writeFileSync(privateMcpPath(repoRoot), JSON.stringify({ mcpServers: servers }));
  }

  async function specAt(index: number): Promise<AgentRunSpec> {
    await expect.poll(() => captured.specs.length, { timeout: 15_000 }).toBeGreaterThan(index);
    return captured.specs[index] as AgentRunSpec;
  }

  async function settled(runId: string): Promise<void> {
    await expect
      .poll(() => store.getRun(runId)?.status, { timeout: 15_000 })
      .toSatisfy((status) => ['done', 'review', 'failed', 'cancelled'].includes(String(status)));
  }

  function notes(runId: string): string[] {
    return store
      .readEvents(runId)
      .filter((e) => e.type === 'note')
      .map((e) => String((e as { message?: unknown }).message));
  }

  it('the opening session and its Continue both carry the servers, read fresh each launch', async () => {
    writePrivateMcp({ tracker: { command: 'tracker-mcp', env: { TOKEN: 't' } } });
    const record = manager!.startRun(TASK, { task: 'do it', worktree: false, runner: 'claude' });
    const opening = await specAt(0);
    expect(opening.mcpServers?.map((s) => s.name)).toEqual(['tracker']);
    await settled(record.id);
    expect(notes(record.id)).toContain('private MCP servers from .ai/onni/mcp.local.json: tracker');

    // An edit between sessions applies to the next one — no restart, no cache.
    writePrivateMcp({ tracker: { command: 'tracker-mcp' }, docs: { type: 'http', url: 'https://mcp.example.com/mcp' } });
    expect(manager!.continueRun(record.id, { text: 'more', runner: 'claude' })).toEqual({ ok: true });
    const resumed = await specAt(1);
    expect(resumed.mcpServers?.map((s) => s.name)).toEqual(['tracker', 'docs']);
    await settled(record.id);
  });

  it('rechecks workspace MCP and reserved names between agent sessions', async () => {
    vi.stubEnv('ONNI_AGENT_MCP', undefined);
    vi.stubEnv('ONNI_API_URL', 'http://127.0.0.1:4321');
    const setting = vi.spyOn(manager!.semaphore, 'agentMcp');
    writePrivateMcp({ 'onni-dispatch': { command: 'private' } });
    for (const [index, enabled] of [false, true, false].entries()) {
      setting.mockReturnValue(enabled);
      const record = manager!.startRun(TASK, {
        task: 'do it', worktree: false, runner: 'claude', dispatch: { rootRunId: 'root', parentRunId: 'root' },
      });
      const spec = await specAt(index);
      await settled(record.id);
      if (enabled) {
        expect(spec.mcpServers?.map((s) => s.name)).toEqual(['onni-dispatch', 'onni-workspace', 'onni-skills']);
        expect(spec.systemPrompt).toContain('dispatch_report');
      } else {
        expect(spec.mcpServers).toMatchObject([{ name: 'onni-dispatch', command: 'private' }, { name: 'onni-skills' }]);
        expect(spec.systemPrompt).not.toContain('dispatch_report');
      }
    }
  });

  it('keeps private names and CLI prompts with agent MCP off', async () => {
    vi.stubEnv('ONNI_AGENT_MCP', '0');
    vi.stubEnv('ONNI_API_URL', 'http://127.0.0.1:4321');
    writePrivateMcp({ 'onni-dispatch': { command: 'private' } });
    const record = manager!.startRun(TASK, { task: 'do it', worktree: false, runner: 'claude', dispatch: { rootRunId: 'root', parentRunId: 'root' } });
    const spec = await specAt(0);
    await settled(record.id);
    expect(spec.mcpServers).toMatchObject([{ name: 'onni-dispatch', command: 'private' }, { name: 'onni-skills' }]);
    expect(spec.systemPrompt).not.toContain('dispatch_report');
  });

  it('replaces a non-roster CLI seed once on open and Continue without advertising ask', async () => {
    vi.stubEnv('ONNI_AGENT_MCP', '1');
    vi.stubEnv('ONNI_API_URL', 'http://127.0.0.1:4321');
    const record = manager!.startRun(TASK, {
      task: 'do it', worktree: false, runner: 'claude', systemPrompt: `guidance\n${composeDispatchPrompt('implement')}`,
      dispatch: { rootRunId: 'root', parentRunId: 'root' },
    });
    const opening = await specAt(0);
    await settled(record.id);
    expect(manager!.continueRun(record.id, { text: 'more', runner: 'claude' })).toEqual({ ok: true });
    const resumed = await specAt(1);
    await settled(record.id);
    for (const spec of [opening, resumed]) {
      expect(spec.systemPrompt).toContain('guidance');
      expect(spec.systemPrompt).toContain('dispatch_report');
      expect(spec.systemPrompt).not.toContain('dispatch_ask_manager');
      expect(spec.systemPrompt).not.toContain('Reporting. When YOUR assignment');
      expect(spec.systemPrompt?.match(/Dispatching tasks\./g)).toHaveLength(1);
    }
  });

  it('omits ask from compact and legacy MCP briefs with exchange and assist disabled', () => {
    vi.stubEnv('ONNI_EXCHANGE', '0');
    vi.stubEnv('ONNI_MANAGER_ASSIST', '0');
    for (const compact of ['0', '1']) {
      const prompt = renderWorkerBrief({ runner: 'claude', kind: 'implement', mcp: true }, { ...process.env, ONNI_COMPACT_BRIEF: compact });
      expect(prompt).not.toMatch(/dispatch_ask_manager|ask-manager/);
      expect(prompt).toContain('dispatch_report');
    }
  });

  it('selects the worker prompt and rotates the reserved server on Continue while retaining the CLI', async () => {
    vi.stubEnv('ONNI_AGENT_MCP', '1');
    vi.stubEnv('ONNI_API_URL', 'http://127.0.0.1:4321');
    vi.stubEnv('ONNI_BIN', 'onni.js');
    writePrivateMcp({
      tracker: { command: 'tracker' },
      'onni-dispatch': { command: 'fake' },
      'onni-workspace': { command: 'fake' },
    });
    const root = store.createRun({ title: 'manager', workflow: 'one-step', task: 'manage', runner: 'claude', steps: [] });
    store.updateRun(root.id, {
      status: 'running', dispatch: { rootRunId: root.id },
      roster: { manager: { runner: 'claude' }, workers: [{ runner: 'claude', role: 'worker', maxConcurrent: 1 }] },
    });
    const record = manager!.startRun(TASK, {
      task: 'do it', worktree: false, runner: 'claude',
      dispatch: { rootRunId: root.id, parentRunId: root.id, workerKey: 'claude' },
    });
    const opening = await specAt(0);
    await settled(record.id);
    expect(manager!.continueRun(record.id, { text: 'more', runner: 'claude' })).toEqual({ ok: true });
    const resumed = await specAt(1);
    await settled(record.id);
    for (const spec of [opening, resumed]) {
      expect(spec.mcpServers?.map(s => s.name)).toEqual(['tracker', 'onni-dispatch', 'onni-workspace', 'onni-skills']);
      expect(spec.mcpServers?.[1]?.url).toBe('http://127.0.0.1:4321/api/v1/mcp/onni-dispatch');
      expect(spec.systemPrompt).toContain('dispatch_ask_manager');
      expect(spec.systemPrompt).toContain('If dispatch_report is not in your tool list');
      expect(spec.systemPrompt).toContain('node "$ONNI_BIN" task report');
      expect(spec.env).toMatchObject({ ONNI_BIN: 'onni.js', ONNI_API_URL: 'http://127.0.0.1:4321' });
    }
    expect(opening.mcpServers?.[1]?.headers.Authorization).not.toBe(resumed.mcpServers?.[1]?.headers.Authorization);
  });

  it('keeps the worker CLI when Onni MCP setup fails', async () => {
    vi.stubEnv('ONNI_AGENT_MCP', '1');
    vi.stubEnv('ONNI_API_URL', 'http://127.0.0.1:4321');
    vi.spyOn(manager!, 'agentMcpServersFor').mockImplementation(() => { throw Error('unavailable'); });
    const record = manager!.startRun(TASK, {
      task: 'do it', worktree: false, runner: 'claude', dispatch: { rootRunId: 'root', parentRunId: 'root' },
    });
    const spec = await specAt(0);
    await settled(record.id);
    expect(spec.systemPrompt).toContain('onni task report');
    expect(spec.systemPrompt).not.toContain('dispatch_report');
    expect(notes(record.id)).toContain('Onni MCP unavailable; using task CLI.');
  });

  it('attaches onni-dispatch and trims compact manager prompt for roster managers, and leaves flag OFF / non-roster / One&One unchanged', async () => {
    vi.stubEnv('ONNI_API_URL', 'http://127.0.0.1:4321');
    vi.stubEnv('ONNI_BIN', 'onni.js');
    const roster = {
      manager: { runner: 'claude' as const },
      workers: [{ runner: 'codex' as const, role: 'worker', maxConcurrent: 1 }],
    };

    // Flag OFF: no onni-dispatch server and full compact CLI block.
    vi.stubEnv('ONNI_AGENT_MCP', '0');
    const offRun = manager!.startRun(TASK, { task: 'manage', worktree: false, runner: 'claude', roster });
    const offSpec = await specAt(0);
    await settled(offRun.id);
    expect(offSpec.mcpServers?.map((s) => s.name)).toEqual(['onni-skills']);
    expect(offSpec.systemPrompt).toContain('  create "<objective>" --backend');
    expect(offSpec.systemPrompt).toContain('  decide <worker> accept|leave-out');
    expect(offSpec.systemPrompt).not.toContain('dispatch_create');

    // Flag ON for roster manager: attaches onni-dispatch on both open and Continue, trims create/decide flags.
    vi.stubEnv('ONNI_AGENT_MCP', '1');
    const onRun = manager!.startRun(TASK, { task: 'manage', worktree: false, runner: 'claude', roster });
    const onOpen = await specAt(1);
    await settled(onRun.id);
    expect(manager!.continueRun(onRun.id, { text: 'next', runner: 'claude' })).toEqual({ ok: true });
    const onResume = await specAt(2);
    await settled(onRun.id);
    for (const spec of [onOpen, onResume]) {
      expect(spec.mcpServers?.map((s) => s.name)).toEqual(['onni-dispatch', 'onni-workspace', 'onni-skills']);
      expect(spec.systemPrompt).toContain('dispatch_create');
      expect(spec.systemPrompt).toContain('dispatch_inspect');
      expect(spec.systemPrompt).toContain('dispatch_decide');
      expect(spec.systemPrompt).toContain('if missing, run node "$ONNI_BIN" task create|decide');
      expect(spec.systemPrompt).not.toContain('  create "<objective>" --backend');
      expect(spec.systemPrompt).not.toContain('  decide <worker> accept|leave-out');
      expect(spec.systemPrompt).toContain('ONNI:MONITORING');
    }

    // Non-roster dispatch root keeps the CLI and gets the skill tools only.
    const nonRoster = manager!.startRun(TASK, { task: 'split', worktree: false, runner: 'claude', dispatchIntent: {} });
    const nonRosterSpec = await specAt(3);
    await settled(nonRoster.id);
    expect(nonRosterSpec.mcpServers?.map((s) => s.name)).toEqual(['onni-skills']);
    expect(nonRosterSpec.systemPrompt).toContain('onni task create');
    expect(nonRosterSpec.systemPrompt).not.toContain('dispatch_create');

    // One&One pair manager keeps the CLI and gets the skill tools only (parks at waiting after a turn).
    const pairRun = manager!.startRun(TASK, {
      task: 'pair',
      worktree: false,
      runner: 'claude',
      roster: { ...roster, mode: 'one-and-one' },
    });
    const pairSpec = await specAt(4);
    await expect.poll(() => store.getRun(pairRun.id)?.status, { timeout: 15_000 }).toBe('waiting');
    expect(pairSpec.mcpServers?.map((s) => s.name)).toEqual(['onni-skills']);
    expect(pairSpec.systemPrompt).toContain('onni task create');
    expect(pairSpec.systemPrompt).not.toContain('dispatch_create');
  });

  it('keeps the CLI manager brief when Onni MCP setup fails for a roster manager', async () => {
    vi.stubEnv('ONNI_AGENT_MCP', '1');
    vi.stubEnv('ONNI_API_URL', 'http://127.0.0.1:4321');
    vi.spyOn(manager!, 'agentMcpServersFor').mockImplementation(() => { throw Error('unavailable'); });
    const record = manager!.startRun(TASK, {
      task: 'manage',
      worktree: false,
      runner: 'claude',
      roster: { manager: { runner: 'claude' }, workers: [{ runner: 'codex', role: 'worker', maxConcurrent: 1 }] },
    });
    const spec = await specAt(0);
    await settled(record.id);
    expect(spec.systemPrompt).toContain('  create "<objective>" --backend');
    expect(spec.systemPrompt).not.toContain('dispatch_create');
    expect(notes(record.id)).toContain('Onni MCP unavailable; using task CLI.');
  });

  it('gives a plain task the skill tools, a shell line instead for cursor, and nothing when switched off', async () => {
    vi.stubEnv('ONNI_API_URL', 'http://127.0.0.1:4321');
    vi.stubEnv('ONNI_BIN', 'onni.js');
    vi.stubEnv('ONNI_AGENT_MCP', undefined);
    const start = async (index: number, runner: 'claude' | 'cursor') => {
      const record = manager!.startRun(TASK, { task: 'do it', worktree: false, runner });
      const spec = await specAt(index);
      await settled(record.id);
      return spec;
    };
    const claude = await start(0, 'claude');
    expect(claude.mcpServers?.map((s) => s.name)).toEqual(['onni-skills']);
    expect(claude.systemPrompt).not.toContain('Skill tools (optional');
    const cursor = await start(1, 'cursor');
    expect(cursor.mcpServers).toBeUndefined();
    expect(cursor.systemPrompt).toContain('- find_impact paths=');
    vi.spyOn(manager!.semaphore, 'skillTools').mockReturnValue({ enabled: false, tools: { review_changes: true, find_impact: true, trace_history: true, use_skill: true } });
    expect((await start(2, 'claude')).mcpServers).toBeUndefined();
    expect((await start(3, 'cursor')).systemPrompt).not.toContain('Skill tools (optional');
  });

  it('no file → no servers and no note', async () => {
    const record = manager!.startRun(TASK, { task: 'do it', worktree: false, runner: 'claude' });
    expect((await specAt(0)).mcpServers).toBeUndefined();
    await settled(record.id);
    expect(notes(record.id).some((n) => n.includes('MCP'))).toBe(false);
  });

  it('a runner with no launch-time channel gets a note instead of silence', async () => {
    writePrivateMcp({ tracker: { command: 'tracker-mcp' } });
    const record = manager!.startRun(TASK, { task: 'do it', worktree: false, runner: 'cursor' });
    expect((await specAt(0)).mcpServers).toBeUndefined();
    await settled(record.id);
    expect(notes(record.id)).toContain('private MCP: cursor cannot attach tracker — cursor has no launch-time MCP channel');
  });

  it('a broken file is a note, never a failed run', async () => {
    mkdirSync(join(repoRoot, '.ai', 'onni'), { recursive: true });
    writeFileSync(privateMcpPath(repoRoot), '{not json');
    const record = manager!.startRun(TASK, { task: 'do it', worktree: false, runner: 'claude' });
    expect((await specAt(0)).mcpServers).toBeUndefined();
    await settled(record.id);
    expect(store.getRun(record.id)?.status).not.toBe('failed');
    expect(notes(record.id).some((n) => n.startsWith('private MCP: mcp.local.json is not valid JSON'))).toBe(true);
  });
});
