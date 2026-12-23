import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rosterSchema } from '@onni/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reportFullPath, shortId, taskPaths, writeReport, writeReportFull } from '../dispatch/tree-fs.ts';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { callMcpTool } from './tools.ts';
import {
  agentMcpEnabled,
  buildAgentMcpServers,
  handleMcpJsonRpc,
  mcpRoleForRun,
  McpTokenRegistry,
  revokeAgentMcpToken,
} from './index.ts';

describe('agentMcpEnabled', () => {
  it('defaults to OFF without a workspace setting', () => {
    expect(agentMcpEnabled({})).toBe(false);
    expect(agentMcpEnabled({ ONNI_AGENT_MCP: '' })).toBe(false);
    expect(agentMcpEnabled({ ONNI_AGENT_MCP: '0' })).toBe(false);
    expect(agentMcpEnabled({ ONNI_AGENT_MCP: 'true' })).toBe(false);
    expect(agentMcpEnabled({ ONNI_AGENT_MCP: 'yes' })).toBe(false);
    expect(agentMcpEnabled({ ONNI_AGENT_MCP: '1' })).toBe(true);
  });

  it('uses the workspace setting unless explicitly overridden', () => {
    expect(agentMcpEnabled({}, true)).toBe(true);
    expect(agentMcpEnabled({ ONNI_AGENT_MCP: 'false' }, true)).toBe(true);
    expect(agentMcpEnabled({ ONNI_AGENT_MCP: '0' }, true)).toBe(false);
    expect(agentMcpEnabled({ ONNI_AGENT_MCP: '1' }, false)).toBe(true);
  });
});

describe('McpTokenRegistry', () => {
  let repoRoot: string;
  let store: RunStore;
  let registry: McpTokenRegistry;
  let cancelled: Set<string>;

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'onni-mcp-tokens-'));
    mkdirSync(join(repoRoot, '.ai/onni'), { recursive: true });
    store = RunStore.open(join(repoRoot, '.ai/onni'));
    registry = new McpTokenRegistry();
    cancelled = new Set();
  });

  afterEach(() => {
    store.flush();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  const makeProject = () => ({
    repoRoot,
    dataDir: join(repoRoot, '.ai/onni'),
    store,
    manager: {} as RunManager,
    isCancelled: (id: string) => cancelled.has(id),
  });

  it('issues 32-byte tokens, retains only the SHA-256 hash, and resolves live runs', () => {
    const run = store.createRun({ title: 'worker', workflow: 'quick-task', task: 'work', steps: [] });
    store.updateRun(run.id, { status: 'running' });

    const issued = registry.issue({
      runId: run.id,
      rootRunId: 'root-1',
      role: 'worker',
      project: makeProject(),
    });

    expect(issued.token).toMatch(/^[a-f0-9]{64}$/);
    expect(issued.tokenHash).not.toBe(issued.token);
    const { project: _project, ...metadata } = issued.entry;
    expect(JSON.stringify(metadata)).not.toContain(issued.token);
    expect(issued.entry.tokenHash).toBe(issued.tokenHash);

    expect(registry.resolve(undefined)).toEqual({ ok: false, reason: 'missing' });
    expect(registry.resolve('Bearer wrong-token')).toEqual({ ok: false, reason: 'invalid' });
    expect(registry.resolve(`Bearer ${issued.token}`)).toEqual({ ok: true, entry: issued.entry });
  });

  it('suspends waiting runs without losing the token, and revokes on terminal/cancelled runs', () => {
    const run = store.createRun({ title: 'worker', workflow: 'quick-task', task: 'work', steps: [] });
    store.updateRun(run.id, { status: 'running' });
    const issued = registry.issue({
      runId: run.id,
      rootRunId: 'root-1',
      role: 'worker',
      project: makeProject(),
    });

    store.updateRun(run.id, { status: 'waiting' });
    expect(registry.resolve(`Bearer ${issued.token}`)).toEqual({ ok: false, reason: 'waiting' });
    expect(registry.hasRun(run.id)).toBe(true);

    // Resumed by a user reply back to running: the open session keeps working.
    store.updateRun(run.id, { status: 'running' });
    expect(registry.resolve(`Bearer ${issued.token}`)).toEqual({ ok: true, entry: issued.entry });

    // Cancelled during grace window: immediately revoked.
    cancelled.add(run.id);
    expect(registry.resolve(`Bearer ${issued.token}`)).toEqual({ ok: false, reason: 'cancelled' });
    expect(registry.hasRun(run.id)).toBe(false);

    // Terminal status also revokes.
    cancelled.delete(run.id);
    const issued2 = registry.issue({
      runId: run.id,
      rootRunId: 'root-1',
      role: 'worker',
      project: makeProject(),
    });
    store.updateRun(run.id, { status: 'done' });
    expect(registry.resolve(`Bearer ${issued2.token}`)).toEqual({ ok: false, reason: 'expired' });
    expect(registry.hasRun(run.id)).toBe(false);
  });

  it('guards revocation with expectedTokenHash so stale cleanup cannot revoke a newer token', () => {
    const run = store.createRun({ title: 'worker', workflow: 'quick-task', task: 'work', steps: [] });
    store.updateRun(run.id, { status: 'running' });
    const project = makeProject();

    const first = registry.issue({ runId: run.id, rootRunId: 'root-1', role: 'worker', project });
    const second = registry.issue({ runId: run.id, rootRunId: 'root-1', role: 'worker', project });

    expect(registry.resolve(`Bearer ${first.token}`)).toEqual({ ok: false, reason: 'invalid' });
    expect(revokeAgentMcpToken(run.id, first.tokenHash, registry)).toBe(false);
    expect(registry.resolve(`Bearer ${second.token}`)).toEqual({ ok: true, entry: second.entry });

    expect(revokeAgentMcpToken(run.id, second.tokenHash, registry)).toBe(true);
    expect(registry.resolve(`Bearer ${second.token}`)).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('buildAgentMcpServers', () => {
  let repoRoot: string;
  let store: RunStore;
  let registry: McpTokenRegistry;

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'onni-mcp-build-'));
    mkdirSync(join(repoRoot, '.ai/onni'), { recursive: true });
    store = RunStore.open(join(repoRoot, '.ai/onni'));
    registry = new McpTokenRegistry();
  });

  afterEach(() => {
    store.flush();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it('returns undefined when flag is off, dispatch is off, apiUrl is missing, or backend is unsupported', () => {
    const run = store.createRun({ title: 'w', workflow: 'quick-task', task: 'w', runner: 'claude', steps: [] });
    store.updateRun(run.id, { status: 'running', dispatch: { rootRunId: 'root-1', parentRunId: 'root-1' } });
    const updated = store.getRun(run.id)!;
    const base = {
      run: updated,
      apiUrl: 'http://127.0.0.1:4321',
      registry,
      repoRoot,
      dataDir: join(repoRoot, '.ai/onni'),
      store,
      manager: {} as RunManager,
    };

    expect(buildAgentMcpServers({ ...base, env: {} })).toBeUndefined();
    expect(buildAgentMcpServers({ ...base, env: { ONNI_AGENT_MCP: '1', ONNI_DISPATCH: '0' } })).toBeUndefined();
    expect(buildAgentMcpServers({ ...base, apiUrl: undefined, env: { ONNI_AGENT_MCP: '1' } })).toBeUndefined();
    expect(buildAgentMcpServers({ ...base, backend: 'cursor', env: { ONNI_AGENT_MCP: '1' } })).toBeUndefined();
    expect(buildAgentMcpServers({ ...base, backend: 'antigravity', env: { ONNI_AGENT_MCP: '1' } })).toBeUndefined();
    expect(registry.size).toBe(0);
  });

  it('builds http server with Authorization header and registers token secret for redaction', () => {
    const run = store.createRun({ title: 'w', workflow: 'quick-task', task: 'w', runner: 'codex', steps: [] });
    store.updateRun(run.id, { status: 'running', dispatch: { rootRunId: 'root-1', parentRunId: 'root-1' } });
    const updated = store.getRun(run.id)!;

    const servers = buildAgentMcpServers({
      run: updated,
      apiUrl: 'http://127.0.0.1:4321/',
      env: { ONNI_AGENT_MCP: '1' },
      registry,
      repoRoot,
      dataDir: join(repoRoot, '.ai/onni'),
      store,
      manager: {} as RunManager,
    });

    expect(servers?.map(({ name }) => name)).toEqual(['onni-dispatch', 'onni-workspace']);
    const server = servers![0]!;
    expect(server.name).toBe('onni-dispatch');
    expect(server.transport).toBe('http');
    expect(server.url).toBe('http://127.0.0.1:4321/api/v1/mcp/onni-dispatch');
    expect(server.headers.Authorization).toMatch(/^Bearer [a-f0-9]{64}$/);

    const token = server.headers.Authorization!.slice('Bearer '.length);
    expect(store.redactRunText(run.id, `leaked ${token}`)).not.toContain(token);
  });

  it('assigns manager MCP role only to roster roots (never non-roster or One&One pair managers)', () => {
    const roster = rosterSchema.parse({
      manager: { runner: 'claude' },
      workers: [{ runner: 'codex', role: 'worker' }],
    });
    const pairRoster = rosterSchema.parse({
      manager: { runner: 'claude' },
      workers: [{ runner: 'codex', role: 'pair', maxConcurrent: 1 }],
      mode: 'one-and-one',
    });

    expect(mcpRoleForRun({ roster, dispatch: { rootRunId: 'root-1' } })).toBe('manager');
    expect(mcpRoleForRun({ dispatch: { rootRunId: 'root-1' } })).toBeUndefined();
    expect(mcpRoleForRun({ roster: pairRoster, dispatch: { rootRunId: 'root-1' } })).toBeUndefined();
    expect(mcpRoleForRun({ dispatch: { rootRunId: 'root-1', parentRunId: 'root-1' } })).toBe('worker');
    expect(mcpRoleForRun({})).toBeUndefined();

    const nonRosterRoot = store.createRun({ title: 'plain-dispatch', workflow: 'quick-task', task: 'm', runner: 'claude', steps: [] });
    store.updateRun(nonRosterRoot.id, { status: 'running', dispatch: { rootRunId: nonRosterRoot.id } });
    expect(buildAgentMcpServers({
      run: store.getRun(nonRosterRoot.id)!,
      apiUrl: 'http://127.0.0.1:4321',
      env: { ONNI_AGENT_MCP: '1' },
      registry,
      repoRoot,
      dataDir: join(repoRoot, '.ai/onni'),
      store,
      manager: {} as RunManager,
    })).toBeUndefined();
  });
});

describe('MCP JSON-RPC protocol and tools', () => {
  let repoRoot: string;
  let dataDir: string;
  let store: RunStore;
  let registry: McpTokenRegistry;
  let recordedReports: Array<{ runId: string; report: unknown }>;
  let recordResult: boolean | { denied: string };
  let dispatchFromAgentMock: ReturnType<typeof vi.fn>;
  let decideWorkerForMock: ReturnType<typeof vi.fn>;

  const roster = rosterSchema.parse({
    manager: { runner: 'claude' },
    workers: [{ runner: 'codex', role: 'worker' }],
  });

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'onni-mcp-proto-'));
    dataDir = join(repoRoot, '.ai/onni');
    mkdirSync(dataDir, { recursive: true });
    store = RunStore.open(dataDir);
    recordedReports = [];
    recordResult = true;
    dispatchFromAgentMock = vi.fn(async () => ({ id: 'child-123', branch: 'onni/child-12' }));
    decideWorkerForMock = vi.fn(async () => ({ targetId: 'child-123', decision: 'accept', at: '2026-12-23T00:00:00.000Z', verified: 'passed' }));
    registry = new McpTokenRegistry();
  });

  afterEach(() => {
    store.flush();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  const makeEntry = (role: 'worker' | 'manager', runId: string, rootRunId: string) => {
    const manager = {
      recordReport: (id: string, report: unknown, persistDetails?: () => void) => {
        if (recordResult === true) persistDetails?.();
        recordedReports.push({ runId: id, report });
        return recordResult;
      },
      assistCreateFor: vi.fn(),
      assistWaitFor: vi.fn(),
      dispatchFromAgent: dispatchFromAgentMock,
      decideWorkerFor: decideWorkerForMock,
    } as unknown as RunManager;
    return registry.issue({
      runId,
      rootRunId,
      role,
      project: { repoRoot, dataDir, store, manager },
    }).entry;
  };

  it('negotiates protocolVersion, handles ping, notifications, and JSON-RPC errors', async () => {
    const worker = store.createRun({ title: 'w', workflow: 'quick-task', task: 'w', steps: [] });
    store.updateRun(worker.id, { status: 'running', dispatch: { rootRunId: 'root-1', parentRunId: 'root-1' } });
    const entry = makeEntry('worker', worker.id, 'root-1');

    const init = await handleMcpJsonRpc(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
      { server: 'onni-dispatch', entry, version: '1.2.3' },
    );
    expect(init).toEqual({
      status: 200,
      body: {
        jsonrpc: '2.0',
        id: 1,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'onni-dispatch', version: '1.2.3' },
        },
      },
    });

    const fallbackInit = await handleMcpJsonRpc(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } }),
      { server: 'onni-dispatch', entry },
    );
    expect(fallbackInit.status).toBe(200);
    if (fallbackInit.status === 200 && 'result' in fallbackInit.body) {
      expect((fallbackInit.body.result as { protocolVersion: string }).protocolVersion).toBe('2025-11-25');
    }

    const ping = await handleMcpJsonRpc(
      JSON.stringify({ jsonrpc: '2.0', id: 'p1', method: 'ping' }),
      { server: 'onni-dispatch', entry },
    );
    expect(ping).toEqual({ status: 200, body: { jsonrpc: '2.0', id: 'p1', result: {} } });

    const notif = await handleMcpJsonRpc(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      { server: 'onni-dispatch', entry },
    );
    expect(notif).toEqual({ status: 202 });

    const parseErr = await handleMcpJsonRpc('{bad json', { server: 'onni-dispatch', entry });
    expect(parseErr.status).toBe(400);
    if (parseErr.status === 400) expect(parseErr.body.error.code).toBe(-32700);

    const unknownMethod = await handleMcpJsonRpc(
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'server/discover' }),
      { server: 'onni-dispatch', entry },
    );
    expect(unknownMethod.status).toBe(200);
    if (unknownMethod.status === 200 && 'error' in unknownMethod.body) {
      expect(unknownMethod.body.error.code).toBe(-32601);
    }
  });

  it('maps only the token worktree, skips staged and unstaged files, and queues concurrent budgets', async () => {
    const cwd = join(repoRoot, 'worker');
    mkdirSync(join(cwd, 'src'), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd, timeout: 5_000 });
    git('init', '-q');
    writeFileSync(join(cwd, 'src/a.ts'), Array.from({ length: 200 }, (_, i) =>
      `export function symbol${i}() { return "NEVER_INCLUDE"; } // PRIVATE_COMMENT\n`).join(''));
    writeFileSync(join(cwd, 'src/b.ts'), 'export function originalB() {}\n');
    writeFileSync(join(cwd, 'src/c.ts'), 'export function originalC() {}\n');
    git('add', 'src');
    git('-c', 'user.name=Onni', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    const worker = store.createRun({ title: 'w', workflow: 'quick-task', task: 'w', steps: [] });
    const entry = makeEntry('worker', worker.id, 'root');
    const call = async (args: unknown) => {
      const response = await callMcpTool('onni-workspace', entry, 'repo_map', args);
      if (response.kind !== 'result') throw new Error(response.message);
      return JSON.parse(response.result.content[0]!.text);
    };
    expect(await call({})).toEqual({ state: 'unavailable', bytes: 0, map: '' });
    store.updateRun(worker.id, { status: 'running', worktreePath: cwd });
    const [small, large] = await Promise.all([call({}), call({ max_tokens: 1200 })]);
    expect(small.state).toBe('ready');
    expect(small.bytes).toBeLessThanOrEqual(2400);
    expect(large.bytes).toBeGreaterThan(small.bytes);
    expect(large.bytes).toBeLessThanOrEqual(4800);
    expect(large.bytes).toBe(Buffer.byteLength(large.map));
    expect(large.map).not.toMatch(/NEVER_INCLUDE|PRIVATE_COMMENT|return/);
    expect((await call({})).map).toBe(small.map);
    writeFileSync(join(cwd, 'src/b.ts'), 'export function staged() {}\n');
    git('add', 'src/b.ts');
    writeFileSync(join(cwd, 'src/c.ts'), 'export function unstaged() {}\n');
    writeFileSync(join(cwd, 'src/d.ts'), 'export function untracked() {}\n');
    const dirty = await call({});
    expect(dirty).toMatchObject({ state: 'ready', dirty_files_skipped: 2, tree_sha: small.tree_sha });
    expect(dirty.map).toContain('symbol');
    expect(dirty.map).not.toMatch(/original|staged|untracked/);
    const paths = ['src/b.ts', 'src/c.ts'];
    expect(await call({ paths })).toMatchObject({ state: 'unavailable', dirty_files_skipped: 2 });
    git('restore', 'src/c.ts');
    const partial = await call({ paths });
    expect(partial.map).toContain('originalC');
    expect(partial.map).not.toContain('symbol');
    git('restore', '--staged', '--worktree', 'src/b.ts');
    expect((await call({ paths })).map).toContain('originalB');
    expect((await call({ paths: ['src/*.ts'] })).state).toBe('ready');
  });

  it('does not follow a tracked symlink to source outside the manager worktree', async () => {
    const cwd = join(repoRoot, 'manager');
    mkdirSync(cwd);
    writeFileSync(join(repoRoot, 'outside.ts'), 'export function outsideSymbol() {}\n');
    symlinkSync('../outside.ts', join(cwd, 'link.ts'), 'file');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'core.symlinks=true', ...args], { cwd, timeout: 5_000 });
    git('init', '-q');
    git('add', 'link.ts');
    git('-c', 'user.name=Onni', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    const manager = store.createRun({ title: 'm', workflow: 'quick-task', task: 'm', steps: [] });
    store.updateRun(manager.id, { status: 'running', roster, worktreePath: cwd });
    const entry = makeEntry('manager', manager.id, manager.id);
    const response = await callMcpTool('onni-workspace', entry, 'repo_map', { paths: ['link.ts'] });
    if (response.kind !== 'result') throw new Error(response.message);
    expect(JSON.parse(response.result.content[0]!.text)).toMatchObject({ state: 'unavailable', map: '' });
  });

  it('rejects traversal, absolute paths and oversized repo_map requests before mapping', async () => {
    const entry = makeEntry('manager', 'root', 'root');
    for (const args of [
      ...['../outside', 'src\\..\\escape', '/absolute', 'C:\\dir', '\\\\server\\dir', 'x'.repeat(221)]
        .map((path) => ({ paths: [path] })),
      { paths: Array(17).fill('src') }, { max_tokens: 1201 }, { max_tokens: 0 }, { focus_symbols: [] },
    ]) {
      expect(await callMcpTool('onni-workspace', entry, 'repo_map', args)).toMatchObject({ kind: 'invalid-params' });
    }
    expect(await callMcpTool('onni-dispatch', entry, 'repo_map', {})).toMatchObject({ kind: 'invalid-params' });
  });

  it('filters tools/list by role and rejects out-of-role tool calls', async () => {
    const managerRun = store.createRun({ title: 'm', workflow: 'quick-task', task: 'm', steps: [] });
    const workerRun = store.createRun({ title: 'w', workflow: 'quick-task', task: 'w', steps: [] });
    store.updateRun(managerRun.id, { status: 'running', roster, dispatch: { rootRunId: managerRun.id } });
    store.updateRun(workerRun.id, { status: 'running', dispatch: { rootRunId: managerRun.id, parentRunId: managerRun.id } });

    const workerEntry = makeEntry('worker', workerRun.id, managerRun.id);
    const managerEntry = makeEntry('manager', managerRun.id, managerRun.id);

    for (const entry of [workerEntry, managerEntry]) {
      const workspace = await handleMcpJsonRpc(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        { server: 'onni-workspace', entry },
      );
      expect(workspace).toMatchObject({ status: 200, body: { result: { tools: [{ name: 'repo_map' }] } } });
    }

    const workerList = await handleMcpJsonRpc(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      { server: 'onni-dispatch', entry: workerEntry, env: {} },
    );
    expect(workerList.status).toBe(200);
    if (workerList.status === 200 && 'result' in workerList.body) {
      const tools = (workerList.body.result as { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> }).tools;
      expect(tools.map((t) => t.name)).toEqual(['dispatch_report', 'dispatch_ask_manager']);
      expect(tools[1]!.inputSchema.properties.run_command).toBeUndefined();
    }

    const assistList = await handleMcpJsonRpc(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      { server: 'onni-dispatch', entry: workerEntry, env: { ONNI_MANAGER_ASSIST: '1' } },
    );
    if (assistList.status === 200 && 'result' in assistList.body) {
      const tools = (assistList.body.result as { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> }).tools;
      expect(tools[1]!.inputSchema.properties.run_command).toBeDefined();
    }

    const managerList = await handleMcpJsonRpc(
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
      { server: 'onni-dispatch', entry: managerEntry },
    );
    expect(managerList.status).toBe(200);
    if (managerList.status === 200 && 'result' in managerList.body) {
      const result = managerList.body.result as { tools: Array<{ name: string }> };
      expect(result.tools.map((t) => t.name)).toEqual(['dispatch_create', 'dispatch_inspect', 'dispatch_verify', 'dispatch_decide']);
      expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(3_400);
    }

    const outOfRole = await handleMcpJsonRpc(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'dispatch_report', arguments: { status: 'done', result: 'ok' } },
      }),
      { server: 'onni-dispatch', entry: managerEntry },
    );
    expect(outOfRole.status).toBe(200);
    if (outOfRole.status === 200 && 'error' in outOfRole.body) {
      expect(outOfRole.body.error.code).toBe(-32602);
      expect(outOfRole.body.error.message).toContain('role "manager"');
    }

    const workerCallsManagerTool = await handleMcpJsonRpc(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'dispatch_create', arguments: { objective: 'nope' } },
      }),
      { server: 'onni-dispatch', entry: workerEntry },
    );
    expect(workerCallsManagerTool.status).toBe(200);
    if (workerCallsManagerTool.status === 200 && 'error' in workerCallsManagerTool.body) {
      expect(workerCallsManagerTool.body.error.code).toBe(-32602);
      expect(workerCallsManagerTool.body.error.message).toContain('role "worker"');
    }
  });

  it('advertises no ask tool without a roster or an open worker channel', async () => {
    const root = store.createRun({ title: 'm', workflow: 'quick-task', task: 'm', steps: [] });
    const worker = store.createRun({ title: 'w', workflow: 'quick-task', task: 'w', steps: [] });
    const entry = makeEntry('worker', worker.id, root.id);
    const list = (env: NodeJS.ProcessEnv) => handleMcpJsonRpc(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), { server: 'onni-dispatch', entry, env },
    );
    const reportOnly = { body: { result: { tools: [{ name: 'dispatch_report' }] } } };
    expect(await list({})).toMatchObject(reportOnly);
    store.updateRun(root.id, { roster });
    expect(await list({ ONNI_EXCHANGE: '0' })).toMatchObject(reportOnly);
  });

  it('rejects caller and recipient secrets before any dispatch mutation', async () => {
    const root = store.createRun({ title: 'm', workflow: 'quick-task', task: 'm', steps: [] });
    const worker = store.createRun({ title: 'w', workflow: 'quick-task', task: 'w', steps: [] });
    store.updateRun(root.id, { status: 'running', roster, dispatch: { rootRunId: root.id } });
    store.updateRun(worker.id, { status: 'running', dispatch: { rootRunId: root.id, parentRunId: root.id } });
    const manager = makeEntry('manager', root.id, root.id);
    const child = makeEntry('worker', worker.id, root.id);
    const a = 'manager-"secret"';
    const b = 'worker-secret';
    store.registerRunSecrets(root.id, [a], { revocable: true });
    store.registerRunSecrets(worker.id, [b]);
    for (const [entry, name, args] of [
      [manager, 'dispatch_create', { objective: `write ${a}` }],
      [manager, 'dispatch_decide', { target: shortId(worker.id), decision: 'accept', note: 'reviewed the changes', criteria: [{ n: 1, state: 'met', how: b }] }],
      [child, 'dispatch_ask_manager', { action: 'send', text: `question ${a}`, wait_seconds: 0 }],
      [child, 'dispatch_report', { status: 'done', result: 'ok', checks: [{ command: b, exitCode: 0 }] }],
      [child, 'dispatch_report', { status: 'done', result: 'ok', full_details: a }],
    ] as const) {
      expect(await callMcpTool('onni-dispatch', entry, name, args)).toMatchObject({ kind: 'invalid-params', message: expect.stringContaining('secret') });
    }
    expect(dispatchFromAgentMock).not.toHaveBeenCalled();
    expect(decideWorkerForMock).not.toHaveBeenCalled();
    expect(child.project.manager.assistCreateFor).not.toHaveBeenCalled();
    expect(recordedReports).toEqual([]);
    expect(existsSync(reportFullPath(dataDir, root.id, worker.id))).toBe(false);
  });

  it('writes report-full.md on >4000 chars or full_details and preserves it across report.md settle', async () => {
    const root = store.createRun({ title: 'm', workflow: 'quick-task', task: 'm', steps: [] });
    const worker = store.createRun({ title: 'w', workflow: 'quick-task', task: 'w', steps: [] });
    store.updateRun(worker.id, { status: 'running', dispatch: { rootRunId: root.id, parentRunId: root.id } });
    // Unregistered token shapes still receive the existing pattern-based redaction.
    const secret = `ghp_${'a'.repeat(25)}`;
    const entry = makeEntry('worker', worker.id, root.id);

    const longResult = `${'A'.repeat(4_100)} ${secret}`;
    const call = await handleMcpJsonRpc(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'dispatch_report',
          arguments: { status: 'done', result: longResult, full_details: `details with ${secret}` },
        },
      }),
      { server: 'onni-dispatch', entry },
    );

    expect(call.status).toBe(200);
    expect(recordedReports).toHaveLength(1);
    const parentReport = recordedReports[0]!.report as { result: string };
    expect(parentReport.result.length).toBeLessThanOrEqual(4_000);
    expect(parentReport.result).toContain('report-full.md');
    expect(parentReport.result).not.toContain(secret);

    const fullPath = reportFullPath(dataDir, root.id, worker.id);
    expect(existsSync(fullPath)).toBe(true);
    const fullBody = readFileSync(fullPath, 'utf8');
    expect(fullBody).toContain('A'.repeat(4_100));
    expect(fullBody).toContain('details with');
    expect(fullBody).not.toContain(secret);

    if (call.status === 200 && 'result' in call.body) {
      const text = (call.body.result as { content: Array<{ text: string }> }).content[0]!.text;
      const payload = JSON.parse(text) as { recorded: boolean; full_report_bytes: number; truncated_for_parent: boolean };
      expect(payload.recorded).toBe(true);
      expect(payload.truncated_for_parent).toBe(true);
      expect(payload.full_report_bytes).toBeGreaterThan(4_000);
    }

    // Later settle writes units/<id8>/report.md; report-full.md must survive untouched.
    writeReport(dataDir, root.id, worker.id, 'Settle text', parentReport);
    expect(existsSync(taskPaths(dataDir, root.id, worker.id).report)).toBe(true);
    expect(readFileSync(fullPath, 'utf8')).toBe(fullBody);
  });

  it('does not write report-full.md when recordReport denies an investigation without evidence', async () => {
    const root = store.createRun({ title: 'm', workflow: 'quick-task', task: 'm', steps: [] });
    const worker = store.createRun({ title: 'w', workflow: 'quick-task', task: 'w', steps: [] });
    store.updateRun(worker.id, { status: 'running', dispatch: { rootRunId: root.id, parentRunId: root.id, investigate: true } });
    recordResult = { denied: 'an investigation reports its findings with evidence' };
    const entry = makeEntry('worker', worker.id, root.id);

    const call = await handleMcpJsonRpc(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'dispatch_report',
          arguments: { status: 'done', result: 'found it', full_details: 'long details' },
        },
      }),
      { server: 'onni-dispatch', entry },
    );

    expect(call.status).toBe(200);
    if (call.status === 200 && 'result' in call.body) {
      expect((call.body.result as { isError?: boolean }).isError).toBe(true);
    }
    expect(existsSync(reportFullPath(dataDir, root.id, worker.id))).toBe(false);
  });

  it('invalidates completed verification when only the worktree HEAD changes', async () => {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd: repoRoot, timeout: 5_000 });
    git('init', '-q');
    git('commit', '--allow-empty', '-qm', 'initial');
    const root = store.createRun({ title: 'm', workflow: 'quick-task', task: 'm', steps: [] });
    const worker = store.createRun({ title: 'w', workflow: 'quick-task', task: 'w', steps: [] });
    store.updateRun(root.id, { status: 'running', roster });
    store.updateRun(worker.id, { status: 'done', worktreePath: repoRoot, dispatch: { rootRunId: root.id, parentRunId: root.id } });
    const entry = makeEntry('manager', root.id, root.id);
    const verify = vi.fn().mockResolvedValueOnce({ state: 'passed' }).mockResolvedValue({ state: 'failed' });
    Object.assign(entry.project.manager, { verifyFor: verify });
    const call = () => callMcpTool('onni-dispatch', entry, 'dispatch_verify', { target: worker.id });
    await call();
    git('commit', '--allow-empty', '-qm', 'new work');
    expect(await call()).toMatchObject({ result: { content: [{ text: '{"state":"failed"}' }] } });
  });

  it('never restores an obsolete verification after a denied rerun', async () => {
    const root = store.createRun({ title: 'm', workflow: 'quick-task', task: 'm', steps: [] });
    const worker = store.createRun({ title: 'w', workflow: 'quick-task', task: 'w', steps: [] });
    store.updateRun(root.id, { status: 'running', roster });
    store.updateRun(worker.id, { status: 'done', dispatch: { rootRunId: root.id, parentRunId: root.id } });
    const entry = makeEntry('manager', root.id, root.id);
    const verify = vi.fn().mockResolvedValueOnce({ state: 'passed' }).mockResolvedValueOnce({ denied: 'busy' }).mockResolvedValue({ state: 'failed' });
    Object.assign(entry.project.manager, { verifyFor: verify });
    const call = (rerun = false) => callMcpTool('onni-dispatch', entry, 'dispatch_verify', { target: worker.id, rerun });
    await call();
    store.updateRun(worker.id, { dispatch: { ...worker.dispatch!, revision: { count: 1, stepId: 'work', prompt: 'fix' } } });
    expect(await call(true)).toMatchObject({ result: { isError: true } });
    expect(await call()).toMatchObject({ result: { content: [{ text: '{"state":"failed"}' }] } });
    expect(verify).toHaveBeenCalledTimes(3);
  });

  it('keeps one verify attempt through disconnects, prefix polls and completion until explicit rerun or revocation', async () => {
    const root = store.createRun({ title: 'root', workflow: 'quick-task', task: 'm', steps: [] });
    store.updateRun(root.id, { status: 'running', roster });
    const worker = store.createRun({ title: 'worker', workflow: 'quick-task', task: 'w', steps: [] });
    store.updateRun(worker.id, { status: 'done', dispatch: { rootRunId: root.id, parentRunId: root.id } });
    const entry = makeEntry('manager', root.id, root.id);
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => { complete = resolve; });
    const verify = vi.fn(async () => {
      await pending;
      return { state: 'passed', runsUsed: verify.mock.calls.length };
    });
    Object.assign(entry.project.manager, { verifyFor: verify });
    const controller = new AbortController();
    const call = (args = {}) => callMcpTool('onni-dispatch', entry, 'dispatch_verify',
      { target: worker.id, ...args }, { signal: controller.signal });
    vi.useFakeTimers();
    try {
      const initial = call({ target: shortId(worker.id), only: ['npm test'], baseline: true });
      controller.abort();
      const concurrent = call({ rerun: true });
      await vi.advanceTimersByTimeAsync(20_000);
      const running = { kind: 'result', result: { content: [{ text: JSON.stringify({ state: 'running', targetId: worker.id }) }] } };
      expect(await initial).toMatchObject(running);
      expect(await concurrent).toMatchObject(running);
      expect(verify).toHaveBeenCalledWith(root.id, { target: worker.id, only: ['npm test'], baseline: true });
      complete();
      const result = await call();
      expect(result).toMatchObject({ result: { content: [{ text: '{"state":"passed","runsUsed":1}' }] } });
      expect(await call()).toEqual(result);
      expect(verify).toHaveBeenCalledTimes(1);
      expect(await call({ rerun: true })).toMatchObject({ result: { content: [{ text: '{"state":"passed","runsUsed":2}' }] } });
      registry.revokeForRun(root.id);
      expect(entry.verifyJobs.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('validates dispatch_create and dispatch_decide against server schemas and returns exact payloads or isError refusals', async () => {
    const root = store.createRun({ title: 'm', workflow: 'quick-task', task: 'm', steps: [] });
    store.updateRun(root.id, { status: 'running', roster, dispatch: { rootRunId: root.id } });
    const entry = makeEntry('manager', root.id, root.id);

    // Invalid strict field rejected by dispatchInputSchema.
    const badCreate = await handleMcpJsonRpc(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'dispatch_create', arguments: { objective: 'do it', unknown_flag: true } },
      }),
      { server: 'onni-dispatch', entry },
    );
    expect(badCreate.status).toBe(200);
    if (badCreate.status === 200 && 'error' in badCreate.body) {
      expect(badCreate.body.error.code).toBe(-32602);
    }

    const okCreate = await handleMcpJsonRpc(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'dispatch_create', arguments: { objective: 'Add parser', scope: 'src/a.ts' } },
      }),
      { server: 'onni-dispatch', entry },
    );
    expect(dispatchFromAgentMock).toHaveBeenCalledWith(root.id, { objective: 'Add parser', scope: 'src/a.ts' });
    if (okCreate.status === 200 && 'result' in okCreate.body) {
      const payload = JSON.parse((okCreate.body.result as { content: Array<{ text: string }> }).content[0]!.text);
      expect(payload).toEqual({ id: 'child-123', branch: 'onni/child-12' });
    }

    dispatchFromAgentMock.mockResolvedValueOnce({ refused: 'plan part missing' });
    const refusedCreate = await handleMcpJsonRpc(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'dispatch_create', arguments: { objective: 'Add parser' } },
      }),
      { server: 'onni-dispatch', entry },
    );
    expect(refusedCreate.status).toBe(200);
    if (refusedCreate.status === 200 && 'result' in refusedCreate.body) {
      const res = refusedCreate.body.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).toBe('plan part missing');
    }

    // dispatch_decide enforces workerDecisionInputSchema (note >= 10 chars) and forwards exact server output.
    const badDecide = await handleMcpJsonRpc(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'dispatch_decide', arguments: { target: 'child-123', decision: 'accept', note: 'too short' } },
      }),
      { server: 'onni-dispatch', entry },
    );
    if (badDecide.status === 200 && 'error' in badDecide.body) {
      expect(badDecide.body.error.code).toBe(-32602);
    }

    const okDecide = await handleMcpJsonRpc(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'dispatch_decide',
          arguments: { target: 'child-123', decision: 'accept', note: 'Verified tests and diff', manual: true },
        },
      }),
      { server: 'onni-dispatch', entry },
    );
    expect(decideWorkerForMock).toHaveBeenCalledWith(root.id, {
      target: 'child-123',
      decision: 'accept',
      note: 'Verified tests and diff',
      manual: true,
    });
    if (okDecide.status === 200 && 'result' in okDecide.body) {
      const payload = JSON.parse((okDecide.body.result as { content: Array<{ text: string }> }).content[0]!.text);
      expect(payload).toEqual({
        targetId: 'child-123',
        decision: 'accept',
        at: '2026-12-23T00:00:00.000Z',
        verified: 'passed',
      });
    }
  });

  it('enforces target gates, redaction, symlinks, and fallback rules in dispatch_inspect', async () => {
    const root = store.createRun({ title: 'm', workflow: 'quick-task', task: 'm', steps: [] });
    const worker = store.createRun({ title: 'w', workflow: 'quick-task', task: 'w', steps: [] });
    const otherRoot = store.createRun({ title: 'other', workflow: 'quick-task', task: 'other', steps: [] });
    store.updateRun(root.id, { status: 'running', roster, dispatch: { rootRunId: root.id } });
    store.updateRun(worker.id, { status: 'running', dispatch: { rootRunId: root.id, parentRunId: root.id } });
    store.updateRun(otherRoot.id, { status: 'running', roster, dispatch: { rootRunId: otherRoot.id } });

    const secret = 'tok-secret-inspect-123';
    store.registerRunSecrets(worker.id, [secret]);
    store.appendEvent(worker.id, { type: 'tool-call', id: 'c1', tool: 'Bash', input: 'npm test' });
    store.appendEvent(worker.id, { type: 'tool-result', toolCallId: 'c1', result: `failed ${secret}`, isError: true });
    store.appendEvent(worker.id, { type: 'item.completed', item: { id: 'm1', kind: 'message', role: 'assistant', text: `Assistant summary ${secret}` } });

    const entry = makeEntry('manager', root.id, root.id);

    // Cross-tree target is refused.
    const crossTree = await handleMcpJsonRpc(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'dispatch_inspect', arguments: { target: otherRoot.id, mode: 'search_transcript' } },
      }),
      { server: 'onni-dispatch', entry },
    );
    if (crossTree.status === 200 && 'result' in crossTree.body) {
      expect((crossTree.body.result as { isError?: boolean }).isError).toBe(true);
    }

    // search_transcript works while redactable and redacts secrets.
    const search = await handleMcpJsonRpc(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'dispatch_inspect', arguments: { target: shortId(worker.id), mode: 'search_transcript', kinds: ['error'] } },
      }),
      { server: 'onni-dispatch', entry },
    );
    if (search.status === 200 && 'result' in search.body) {
      const text = (search.body.result as { content: Array<{ text: string }> }).content[0]!.text;
      const payload = JSON.parse(text) as { targetId: string; matches: Array<{ kind: string; snippet: string }> };
      expect(payload.targetId).toBe(worker.id);
      expect(payload.matches).toHaveLength(1);
      expect(payload.matches[0]!.kind).toBe('error');
      expect(payload.matches[0]!.snippet).not.toContain(secret);
    }

    // Fallback to last-assistant-message works while redactable.
    const fallback = await handleMcpJsonRpc(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'dispatch_inspect', arguments: { target: worker.id, mode: 'read_full_report' } },
      }),
      { server: 'onni-dispatch', entry },
    );
    if (fallback.status === 200 && 'result' in fallback.body) {
      const payload = JSON.parse((fallback.body.result as { content: Array<{ text: string }> }).content[0]!.text);
      expect(payload.source).toBe('last-assistant-message');
      expect(payload.text).toContain('Assistant summary');
      expect(payload.text).not.toContain(secret);
    }

    // After secret teardown (settled): search_transcript & assistant fallback refuse (409), while report-full.md stays readable!
    store.updateRun(worker.id, { status: 'done' });
    store.clearRunSecrets(worker.id);

    const searchAfterTeardown = await handleMcpJsonRpc(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'dispatch_inspect', arguments: { target: worker.id, mode: 'search_transcript' } },
      }),
      { server: 'onni-dispatch', entry },
    );
    if (searchAfterTeardown.status === 200 && 'result' in searchAfterTeardown.body) {
      expect((searchAfterTeardown.body.result as { isError?: boolean }).isError).toBe(true);
    }

    const fallbackAfterTeardown = await handleMcpJsonRpc(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'dispatch_inspect', arguments: { target: worker.id, mode: 'read_full_report' } },
      }),
      { server: 'onni-dispatch', entry },
    );
    if (fallbackAfterTeardown.status === 200 && 'result' in fallbackAfterTeardown.body) {
      expect((fallbackAfterTeardown.body.result as { isError?: boolean }).isError).toBe(true);
    }

    writeReportFull(dataDir, root.id, worker.id, 'Full settled report body');
    const reportAfterSettle = await handleMcpJsonRpc(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'dispatch_inspect', arguments: { target: worker.id, mode: 'read_full_report', offset: 0, max_bytes: 12 } },
      }),
      { server: 'onni-dispatch', entry },
    );
    if (reportAfterSettle.status === 200 && 'result' in reportAfterSettle.body) {
      const payload = JSON.parse((reportAfterSettle.body.result as { content: Array<{ text: string }> }).content[0]!.text);
      expect(payload.source).toBe('report-full.md');
      expect(payload.text).toBe('Full settled');
      expect(payload.next_offset).toBe(12);
    }

    // Symlinked report-full.md unit dir must be refused.
    const symlinkWorker = store.createRun({ title: 'sym', workflow: 'quick-task', task: 'sym', steps: [] });
    store.updateRun(symlinkWorker.id, { status: 'done', dispatch: { rootRunId: root.id, parentRunId: root.id } });
    const outside = mkdtempSync(join(tmpdir(), 'onni-mcp-sym-'));
    try {
      writeFileSync(join(outside, 'report-full.md'), 'outside secret', 'utf8');
      mkdirSync(join(dataDir, 'dispatch', root.id, 'units'), { recursive: true });
      symlinkSync(outside, join(dataDir, 'dispatch', root.id, 'units', shortId(symlinkWorker.id)), process.platform === 'win32' ? 'junction' : 'dir');
      const symCall = await handleMcpJsonRpc(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'dispatch_inspect', arguments: { target: symlinkWorker.id, mode: 'read_full_report' } },
        }),
        { server: 'onni-dispatch', entry },
      );
      if (symCall.status === 200 && 'result' in symCall.body) {
        expect((symCall.body.result as { isError?: boolean }).isError).toBe(true);
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
