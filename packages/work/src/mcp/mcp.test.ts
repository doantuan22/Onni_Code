import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reportFullPath, taskPaths, writeReport } from '../dispatch/tree-fs.ts';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import {
  agentMcpEnabled,
  buildAgentMcpServers,
  handleMcpJsonRpc,
  McpTokenRegistry,
  revokeAgentMcpToken,
} from './index.ts';

describe('agentMcpEnabled', () => {
  it('defaults to OFF and activates only on exact "1"', () => {
    expect(agentMcpEnabled({})).toBe(false);
    expect(agentMcpEnabled({ ONNI_AGENT_MCP: '' })).toBe(false);
    expect(agentMcpEnabled({ ONNI_AGENT_MCP: '0' })).toBe(false);
    expect(agentMcpEnabled({ ONNI_AGENT_MCP: 'true' })).toBe(false);
    expect(agentMcpEnabled({ ONNI_AGENT_MCP: 'yes' })).toBe(false);
    expect(agentMcpEnabled({ ONNI_AGENT_MCP: '1' })).toBe(true);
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

    expect(servers).toHaveLength(1);
    const server = servers![0]!;
    expect(server.name).toBe('onni-dispatch');
    expect(server.transport).toBe('http');
    expect(server.url).toBe('http://127.0.0.1:4321/api/v1/mcp/onni-dispatch');
    expect(server.headers.Authorization).toMatch(/^Bearer [a-f0-9]{64}$/);

    const token = server.headers.Authorization!.slice('Bearer '.length);
    expect(store.redactRunText(run.id, `leaked ${token}`)).not.toContain(token);
  });
});

describe('MCP JSON-RPC protocol and tools', () => {
  let repoRoot: string;
  let dataDir: string;
  let store: RunStore;
  let registry: McpTokenRegistry;
  let recordedReports: Array<{ runId: string; report: unknown }>;
  let recordResult: boolean | { denied: string };

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'onni-mcp-proto-'));
    dataDir = join(repoRoot, '.ai/onni');
    mkdirSync(dataDir, { recursive: true });
    store = RunStore.open(dataDir);
    recordedReports = [];
    recordResult = true;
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

  it('filters tools/list by role and rejects out-of-role tool calls', async () => {
    const managerRun = store.createRun({ title: 'm', workflow: 'quick-task', task: 'm', steps: [] });
    const workerRun = store.createRun({ title: 'w', workflow: 'quick-task', task: 'w', steps: [] });
    store.updateRun(managerRun.id, { status: 'running', dispatch: { rootRunId: managerRun.id } });
    store.updateRun(workerRun.id, { status: 'running', dispatch: { rootRunId: managerRun.id, parentRunId: managerRun.id } });

    const workerEntry = makeEntry('worker', workerRun.id, managerRun.id);
    const managerEntry = makeEntry('manager', managerRun.id, managerRun.id);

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
    expect(managerList).toEqual({ status: 200, body: { jsonrpc: '2.0', id: 3, result: { tools: [] } } });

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
    if (outOfRole.status === 200) {
      expect('error' in outOfRole.body).toBe(true);
      if ('error' in outOfRole.body) {
        expect(outOfRole.body.error.code).toBe(-32602);
        expect(outOfRole.body.error.message).toContain('role "manager"');
      }
    }
  });

  it('writes redacted report-full.md on >4000 chars or full_details and preserves it across report.md settle', async () => {
    const root = store.createRun({ title: 'm', workflow: 'quick-task', task: 'm', steps: [] });
    const worker = store.createRun({ title: 'w', workflow: 'quick-task', task: 'w', steps: [] });
    store.updateRun(worker.id, { status: 'running', dispatch: { rootRunId: root.id, parentRunId: root.id } });
    const secret = 'super-secret-mcp-token-xyz';
    store.registerRunSecrets(worker.id, [secret]);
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
});
