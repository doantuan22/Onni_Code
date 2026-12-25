import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reportFullPath, taskPaths } from '../dispatch/tree-fs.ts';
import { McpTokenRegistry } from '../mcp/index.ts';
import { RunStore } from '../runs/store.ts';
import { removeTempDir } from '../test-fixtures/remove-temp-dir.testkit.ts';
import { RunManager } from '../workflows/run.ts';
import { loadWorkspaceConfig } from '../workspace/config.ts';
import { clearProjectProbeCache, listProjects, registerProject } from '../workspace/projects.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { ProjectContexts } from './project-context.ts';
import { connectedProviderAuth } from './provider-auth.testkit.ts';
import { createApp } from './server.ts';

describe('MCP HTTP routes (/api/v1/mcp/:server)', () => {
  const savedHome = process.env.ONNI_HOME;
  const savedDryRun = process.env.ONNI_DRY_RUN;
  let home: string;
  let bootRoot: string;
  let otherRoot: string;
  let bootStore: RunStore;
  let bootManager: RunManager;
  let contexts: ProjectContexts;
  let mcpRegistry: McpTokenRegistry;
  let serverEnv: NodeJS.ProcessEnv;
  let app: Hono;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'onni-mcp-api-home-'));
    bootRoot = mkdtempSync(join(tmpdir(), 'onni-mcp-api-boot-'));
    otherRoot = mkdtempSync(join(tmpdir(), 'onni-mcp-api-other-'));
    process.env.ONNI_HOME = home;
    process.env.ONNI_DRY_RUN = '1';
    for (const root of [bootRoot, otherRoot]) {
      mkdirSync(join(root, '.ai/onni'), { recursive: true });
      writeFileSync(join(root, '.ai/onni', 'config.json'), '{"skillsRepos": []}\n', 'utf8');
    }
    clearProjectProbeCache();
    mcpRegistry = new McpTokenRegistry();
    serverEnv = {
      ONNI_DRY_RUN: '1',
      ONNI_DISPATCH: '1',
      ONNI_AGENT_MCP: '1',
      ONNI_API_URL: 'http://127.0.0.1:4321',
    };
    bootStore = RunStore.open(join(bootRoot, '.ai/onni'), { keepLive: true });
    bootManager = new RunManager(bootStore, bootRoot, { env: () => serverEnv, mcpRegistry });
    contexts = new ProjectContexts({ listProjects, semaphore: bootManager.semaphore, mcpRegistry, env: () => serverEnv });
    await registerProject(bootRoot);
    app = createApp({
      repoRoot: bootRoot,
      store: bootStore,
      manager: bootManager,
      version: '0.0.0-test',
      env: serverEnv,
      contexts,
      mcpRegistry,
      providerAuth: connectedProviderAuth(),
    });
  });

  afterEach(async () => {
    contexts.disposeAll();
    bootManager.dispose();
    bootStore.flush();
    for (const dir of [home, bootRoot, otherRoot]) await removeTempDir(dir);
    if (savedHome === undefined) delete process.env.ONNI_HOME;
    else process.env.ONNI_HOME = savedHome;
    if (savedDryRun === undefined) delete process.env.ONNI_DRY_RUN;
    else process.env.ONNI_DRY_RUN = savedDryRun;
  });

  const postMcp = (server: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) =>
    apiRequest(app, `/api/v1/mcp/${server}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal,
    });

  function setupTree(store: RunStore, manager: RunManager) {
    const root = store.createRun({ title: 'manager', workflow: 'quick-task', task: 'manage', runner: 'claude', steps: [] });
    store.updateRun(root.id, {
      status: 'running',
      dispatch: { rootRunId: root.id },
      roster: { manager: { runner: 'claude' }, workers: [{ runner: 'codex', role: 'worker', maxConcurrent: 1 }] },
    });
    const worker = store.createRun({ title: 'worker', workflow: 'quick-task', task: 'implement', runner: 'codex', steps: [] });
    store.updateRun(worker.id, {
      status: 'running',
      dispatch: { rootRunId: root.id, parentRunId: root.id, workerKey: 'codex' },
    });
    const servers = manager.agentMcpServersFor(worker.id, 'codex');
    const token = servers![0]!.headers.Authorization!.slice('Bearer '.length);
    return { root, worker, token };
  }

  it('leaves cockpit auth and no MCP mount when disabled', async () => {
    app = createApp({
      repoRoot: bootRoot, store: bootStore, manager: bootManager, version: 'test',
      env: { ONNI_AUTH_TOKEN: 'cockpit-secret' }, contexts, mcpRegistry, providerAuth: connectedProviderAuth(),
    });
    expect((await postMcp('onni-dispatch', {})).status).toBe(401);
    expect((await postMcp('onni-dispatch', {}, { authorization: 'Bearer cockpit-secret' })).status).toBe(404);
  });

  it('switches attachments, route and bearer exemption together without restarting', async () => {
    delete serverEnv.ONNI_AGENT_MCP;
    serverEnv.ONNI_AUTH_TOKEN = 'cockpit-secret';
    const cockpit = { authorization: 'Bearer cockpit-secret' };
    const setMcp = async (agentMcp: boolean) => {
      const response = await apiRequest(app, '/api/v1/workspace/config', {
        method: 'PUT', headers: { ...cockpit, 'content-type': 'application/json' },
        body: JSON.stringify({ agentMcp }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ agentMcp: { enabled: agentMcp, locked: false } });
      expect((await loadWorkspaceConfig()).agentMcp).toBe(agentMcp);
    };
    expect((await postMcp('onni-dispatch', {}, cockpit)).status).toBe(404);
    await setMcp(true);
    const { worker, token } = setupTree(bootStore, bootManager);
    const headers = { authorization: `Bearer ${token}` };
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    expect((await postMcp('onni-dispatch', list, headers)).status).toBe(200);
    await setMcp(false);
    // The open session keeps the skill tools it has; the workflow tools are gone for good.
    expect((await postMcp('onni-dispatch', list, headers)).status).toBe(401);
    expect((await postMcp('onni-skills', list, headers)).status).toBe(200);
    expect((await postMcp('onni-dispatch', list, cockpit)).status).toBe(404);
    await setMcp(true);
    expect((await postMcp('onni-dispatch', list, headers)).status).toBe(401);
    expect(bootManager.agentMcpServersFor(worker.id, 'codex')).toHaveLength(3);
  });

  it('serves the skill tools to a plain task and applies each switch to the open session', async () => {
    delete serverEnv.ONNI_AGENT_MCP;
    const put = async (skillTools: unknown) => (await apiRequest(app, '/api/v1/workspace/config', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ skillTools }),
    })).json();
    const run = bootStore.createRun({ title: 'solo', workflow: 'quick-task', task: 'x', runner: 'claude', steps: [] });
    bootStore.updateRun(run.id, { status: 'running' });
    const servers = bootManager.agentMcpServersFor(run.id, 'claude');
    expect(servers?.map(({ name }) => name)).toEqual(['onni-skills']);
    const headers = { authorization: servers![0]!.headers.Authorization! };
    const rpc = async (method: string, params?: unknown) => {
      const response = await postMcp('onni-skills', { jsonrpc: '2.0', id: 1, method, params }, headers);
      return { status: response.status, body: (response.ok ? await response.json() : {}) as { result?: { tools?: { name: string }[]; isError?: boolean; instructions?: string } } };
    };
    expect((await rpc('initialize', {})).body.result?.instructions).toContain('find_impact');
    expect((await rpc('tools/list')).body.result?.tools?.map(({ name }) => name)).toEqual(['review_changes', 'find_impact', 'trace_history', 'use_skill']);
    expect((await postMcp('onni-dispatch', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, headers)).status).toBe(404);

    expect(await put({ tools: { trace_history: false } })).toMatchObject({ skillTools: { enabled: true, tools: { trace_history: false, use_skill: true } } });
    expect((await rpc('tools/list')).body.result?.tools?.map(({ name }) => name)).toEqual(['review_changes', 'find_impact', 'use_skill']);
    expect((await rpc('tools/call', { name: 'trace_history', arguments: { path: 'a' } })).body.result?.isError).toBe(true);

    // The master switch keeps the choice made for each tool.
    expect(await put({ enabled: false })).toMatchObject({ skillTools: { enabled: false, tools: { trace_history: false } } });
    expect((await rpc('tools/list')).status).toBe(404);
    expect(bootManager.agentMcpServersFor(run.id, 'claude')).toBeUndefined();
  });

  it.each(['0', '1'])('reports and enforces ONNI_AGENT_MCP=%s without overwriting the preference', async (value) => {
    serverEnv.ONNI_AGENT_MCP = value;
    const path = '/api/v1/workspace/config';
    expect(await (await apiRequest(app, path)).json()).toMatchObject({ agentMcp: { enabled: value === '1', locked: true } });
    const response = await apiRequest(app, path, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentMcp: true }),
    });
    expect(response.status).toBe(400);
    expect((await loadWorkspaceConfig()).agentMcp).toBe(false);
  });

  it('rejects a report when a new launch replaces the token during body read', async () => {
    const { worker, token } = setupTree(bootStore, bootManager);
    const bytes = new TextEncoder().encode(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'dispatch_report', arguments: { status: 'done', result: 'late' } },
    }));
    const body = new ReadableStream({
      pull(controller) {
        bootManager.agentMcpServersFor(worker.id, 'codex');
        controller.enqueue(bytes);
        controller.close();
      },
    }, { highWaterMark: 0 });
    // A known length lets Hono's bodyLimit pass the stream through to the route.
    const init = { method: 'POST', body, duplex: 'half' as const, headers: { 'content-length': String(bytes.length), authorization: `Bearer ${token}` } };
    expect((await apiRequest(app, '/api/v1/mcp/onni-dispatch', init)).status).toBe(401);
    expect(bootStore.getRun(worker.id)?.dispatch?.report).toBeUndefined();
  });

  it('surfaces full report write failure before recording a pointer', async () => {
    const { root, worker, token } = setupTree(bootStore, bootManager);
    mkdirSync(reportFullPath(join(bootRoot, '.ai/onni'), root.id, worker.id), { recursive: true });
    const res = await postMcp('onni-dispatch', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'dispatch_report', arguments: { status: 'done', result: 'x'.repeat(4100) } },
    }, { authorization: `Bearer ${token}` });
    expect(await res.json()).toMatchObject({ result: { isError: true } });
    expect(bootStore.getRun(worker.id)?.dispatch?.report).toBeUndefined();
  });

  it('treats prototype properties as unknown tools', async () => {
    const { token } = setupTree(bootStore, bootManager);
    const res = await postMcp('onni-dispatch', {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'constructor' },
    }, { authorization: `Bearer ${token}` });
    expect(await res.json()).toMatchObject({ error: { code: -32602 } });
  });

  it('requires a valid session token (401), exempts /api/v1/mcp/* from ONNI_AUTH_TOKEN, and keeps Host/Origin guards', async () => {
    serverEnv.ONNI_AUTH_TOKEN = 'cockpit-secret';
    const { token } = setupTree(bootStore, bootManager);

    expect((await postMcp('onni-dispatch', { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
    expect((await postMcp('onni-dispatch', { jsonrpc: '2.0', id: 1, method: 'ping' }, { authorization: 'Bearer cockpit-secret' })).status).toBe(401);
    expect((await apiRequest(app, '/api/v1/mcp/onni-dispatch')).status).toBe(401);
    expect((await apiRequest(app, '/api/v1/mcp/onni-dispatch', { method: 'DELETE' })).status).toBe(401);

    // Other /api/* routes still require ONNI_AUTH_TOKEN.
    expect((await apiRequest(app, '/api/v1/runs', { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);

    // Valid MCP session token works even while ONNI_AUTH_TOKEN is set.
    const ok = await postMcp('onni-dispatch', { jsonrpc: '2.0', id: 1, method: 'ping' }, { authorization: `Bearer ${token}` });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} });

    // Host and Origin guards remain active on /api/v1/mcp/*.
    const badHost = await app.request('/api/v1/mcp/onni-dispatch', {
      method: 'POST',
      headers: { host: 'evil.com', authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(badHost.status).toBe(403);

    const badOrigin = await app.request('/api/v1/mcp/onni-dispatch', {
      method: 'POST',
      headers: {
        host: '127.0.0.1:4321',
        origin: 'http://evil.com',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(badOrigin.status).toBe(403);
  });

  it('returns 405 for GET/DELETE, 404 for unknown server, and 409 for onni-dispatch when ONNI_DISPATCH=0', async () => {
    const { token } = setupTree(bootStore, bootManager);
    const auth = { authorization: `Bearer ${token}` };

    const getRes = await apiRequest(app, '/api/v1/mcp/onni-dispatch', { headers: auth });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST');

    const delRes = await apiRequest(app, '/api/v1/mcp/onni-workspace', { method: 'DELETE', headers: auth });
    expect(delRes.status).toBe(405);
    // DELETE is refused as a method; it must not act as a session revoke.
    expect((await postMcp('onni-dispatch', { jsonrpc: '2.0', id: 9, method: 'ping' }, auth)).status).toBe(200);

    const unknownRes = await postMcp('nope', { jsonrpc: '2.0', id: 1, method: 'ping' }, auth);
    expect(unknownRes.status).toBe(404);

    serverEnv.ONNI_DISPATCH = '0';
    const disabledRes = await postMcp('onni-dispatch', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, auth);
    expect(disabledRes.status).toBe(409);
    expect(((await disabledRes.json()) as { error: string }).error).toContain('ONNI_DISPATCH=0');

    // Workspace server remains unaffected by ONNI_DISPATCH=0.
    const wsRes = await postMcp('onni-workspace', { jsonrpc: '2.0', id: 2, method: 'tools/list' }, auth);
    expect(wsRes.status).toBe(200);
    expect(await wsRes.json()).toMatchObject({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'repo_map' }] } });
  });

  it('routes dispatch_report and dispatch_ask_manager for non-boot projects and preserves report-full.md on settle', async () => {
    const other = await registerProject(otherRoot);
    const otherCtx = await contexts.context(other.id);
    const { root, worker, token } = setupTree(otherCtx.store, otherCtx.manager);
    const auth = { authorization: `Bearer ${token}` };

    // 1. dispatch_ask_manager send (non-blocking proposal/question with wait_seconds=0) + manager answer + check
    const sendRes = await postMcp(
      'onni-dispatch',
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'dispatch_ask_manager',
          arguments: { action: 'send', text: 'Which schema version?', wait_seconds: 0 },
        },
      },
      auth,
    );
    expect(sendRes.status).toBe(200);
    const sendBody = (await sendRes.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(sendBody.result.isError).toBeUndefined();
    const sent = JSON.parse(sendBody.result.content[0]!.text) as { request_id: string; state: string };
    expect(sent.state).toBe('open');

    // AbortSignal cancels a long-poll cleanly without hanging.
    const abortController = new AbortController();
    setTimeout(() => abortController.abort(), 30);
    const abortedCheck = await postMcp(
      'onni-dispatch',
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'dispatch_ask_manager',
          arguments: { action: 'check', request_id: sent.request_id, wait_seconds: 10 },
        },
      },
      auth,
      abortController.signal,
    );
    expect(abortedCheck.status).toBe(200);

    // Manager answers via the same server assist store on the non-boot project.
    const answered = otherCtx.manager.assistAnswerFor(root.id, sent.request_id, { text: 'Use v2' });
    expect('request' in answered).toBe(true);

    const checkRes = await postMcp(
      'onni-dispatch',
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'dispatch_ask_manager',
          arguments: { action: 'check', request_id: sent.request_id, wait_seconds: 0 },
        },
      },
      auth,
    );
    const checkBody = (await checkRes.json()) as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(checkBody.result.content[0]!.text)).toEqual({
      request_id: sent.request_id,
      state: 'answered',
      answer: 'Use v2',
    });

    // 2. dispatch_report with full_details + settle preserves report-full.md alongside report.md
    const reportRes = await postMcp(
      'onni-dispatch',
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'dispatch_report',
          arguments: {
            status: 'done',
            result: 'Implemented v2 parser',
            full_details: 'Full stack trace and benchmarks',
            evidence: ['parser.test.ts: 12 passed'],
          },
        },
      },
      auth,
    );
    expect(reportRes.status).toBe(200);
    const reportBody = (await reportRes.json()) as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(reportBody.result.content[0]!.text)).toMatchObject({
      recorded: true,
      status: 'done',
      truncated_for_parent: true,
    });
    expect(bootStore.getRun(worker.id)).toBeUndefined();
    expect(otherCtx.store.getRun(worker.id)?.dispatch?.report?.result).toBe('Implemented v2 parser');

    otherCtx.store.updateRun(worker.id, { status: 'done' });
    const internals = otherCtx.manager as unknown as { reportSettledChildToParent: (id: string) => Promise<void> };
    await internals.reportSettledChildToParent(worker.id);

    const dataDir = join(otherRoot, '.ai/onni');
    expect(existsSync(taskPaths(dataDir, root.id, worker.id).report)).toBe(true);
    expect(readFileSync(reportFullPath(dataDir, root.id, worker.id), 'utf8')).toContain('Full stack trace and benchmarks');
  });

  it('limits dispatch_verify to the manager, CLI checks, settled same-tree workers and the shared attempt budget', async () => {
    const { root, worker, token } = setupTree(bootStore, bootManager);
    const auth = bootManager.agentMcpServersFor(root.id, 'claude')![0]!.headers.Authorization!;
    const verify = async (args = {}, authorization = auth) => (await postMcp('onni-dispatch', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'dispatch_verify', arguments: { target: worker.id, ...args } },
    }, { authorization })).json();
    expect(await verify({}, `Bearer ${token}`)).toMatchObject({ error: { message: expect.stringContaining('403') } });
    expect(await verify({ command: 'npm test' })).toMatchObject({ error: { code: -32602 } });
    const denied = (reason: string) => ({ result: { isError: true, content: [{ text: expect.stringContaining(reason) }] } });
    expect(await verify()).toMatchObject(denied('settled worker'));
    expect(await verify({ target: root.id })).toMatchObject(denied('not the manager'));
    const other = setupTree(bootStore, bootManager);
    expect(await verify({ target: other.worker.id })).toMatchObject(denied('another task tree'));
    const dispatch = bootStore.getRun(worker.id)!.dispatch!;
    bootStore.updateRun(worker.id, { status: 'done', dispatch: { ...dispatch, verify: { runs: 3 } } });
    expect(await verify()).toMatchObject(denied('3 of 3'));
    bootStore.updateRun(worker.id, { dispatch });
    expect(await verify({ only: ['arbitrary command'] })).toMatchObject({ result: { isError: true } });
    expect(await verify()).toMatchObject({ result: { content: [{ text: expect.stringContaining('"reasonCode":"dry-run"') }] } });
  });

  it('routes manager dispatch_create, dispatch_inspect, and dispatch_decide end-to-end with server gates', async () => {
    const root = bootStore.createRun({ title: 'manager', workflow: 'quick-task', task: 'manage', runner: 'claude', steps: [] });
    bootStore.updateRun(root.id, {
      status: 'running',
      dispatch: { rootRunId: root.id },
      roster: { manager: { runner: 'claude' }, workers: [{ runner: 'codex', role: 'worker', maxConcurrent: 1 }] },
    });
    const servers = bootManager.agentMcpServersFor(root.id, 'claude');
    expect(servers?.map((s) => s.name)).toEqual(['onni-dispatch', 'onni-workspace', 'onni-skills']);
    const auth = { authorization: servers![0]!.headers.Authorization! };

    // 1. tools/list returns manager tools within ~850 tokens.
    const listRes = await postMcp('onni-dispatch', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, auth);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listBody.result.tools.map((t) => t.name)).toEqual(['dispatch_create', 'dispatch_inspect', 'dispatch_verify', 'dispatch_decide']);

    // 2. dispatch_create creates a child through dispatchFromAgent (refuses missing implement criteria, admits investigate).
    const badCreate = await postMcp('onni-dispatch', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'dispatch_create', arguments: { objective: 'Write code', backend: 'codex' } },
    }, auth);
    expect((await badCreate.json()) as unknown).toMatchObject({ result: { isError: true } });

    const okCreate = await postMcp('onni-dispatch', {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'dispatch_create',
        arguments: {
          objective: 'Implement feature',
          kind: 'implement',
          backend: 'codex',
          scope: 'src/a.ts',
          success_criteria: '1. unit tests pass',
          required_evidence: 'vitest output',
        },
      },
    }, auth);
    expect(okCreate.status).toBe(200);
    const okCreateJson = (await okCreate.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(okCreateJson.result.isError).toBeUndefined();
    const created = JSON.parse(okCreateJson.result.content[0]!.text) as { id: string; branch?: string };
    expect(created.id).toBeTruthy();

    // 3. Cancel/settle child with a tool-error event and report, then inspect and decide via MCP.
    bootManager.cancel(created.id);
    await expect.poll(() => {
      const r = bootStore.getRun(created.id);
      const isActive = (bootManager as unknown as { active: Map<string, unknown> }).active.has(created.id);
      return Boolean(r && ['done', 'review', 'failed', 'cancelled'].includes(r.status) && !isActive);
    }).toBe(true);
    bootStore.appendEvent(created.id, { type: 'tool-call', id: 'tc1', tool: 'Bash', input: 'npm test' });
    bootStore.appendEvent(created.id, { type: 'tool-result', toolCallId: 'tc1', result: 'test failed once', isError: true });
    bootStore.updateRun(created.id, {
      status: 'done',
      dispatch: {
        ...bootStore.getRun(created.id)!.dispatch!,
        report: { status: 'done', result: 'fixed', evidence: ['npm test'], checks: [], side_effects: [], errors: [], suggestions: [] },
      },
    });
    const inspectSearch = await postMcp('onni-dispatch', {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'dispatch_inspect', arguments: { target: created.id, mode: 'search_transcript', kinds: ['error'] } },
    }, auth);
    const searchPayload = JSON.parse(((await inspectSearch.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text);
    expect(searchPayload.matches).toHaveLength(1);
    expect(searchPayload.matches[0].kind).toBe('error');

    // 4. dispatch_decide enforces verify/manual and per-criterion gates.
    const refusedDecide = await postMcp('onni-dispatch', {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'dispatch_decide', arguments: { target: created.id, decision: 'accept', note: 'Checked manually without flags' } },
    }, auth);
    expect(await refusedDecide.json()).toMatchObject({ result: { isError: true } });

    const okDecide = await postMcp('onni-dispatch', {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'dispatch_decide',
        arguments: {
          target: created.id,
          decision: 'accept',
          note: 'Reviewed diff and tests carefully',
          manual: true,
          criteria: [{ n: 1, state: 'met', how: 'reviewed test output' }],
        },
      },
    }, auth);
    const decideBody = (await okDecide.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(decideBody.result.isError).toBeUndefined();
    expect(JSON.parse(decideBody.result.content[0]!.text)).toMatchObject({
      targetId: created.id,
      decision: 'accept',
      verified: 'manual',
    });
  });
});
