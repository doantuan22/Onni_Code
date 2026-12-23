import { isOneAndOneRoster } from '@onni/contract';
import type { RunnerId } from '../core/agent-runner.ts';
import { supportsPrivateMcp, type PrivateMcpServer } from '../core/private-mcp.ts';
import { resolveCapabilities } from '../server/capabilities.ts';
import type { RunRecord, RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { agentMcpEnabled } from './flag.ts';
import { defaultMcpTokenRegistry, type McpRole, type McpTokenRegistry } from './tokens.ts';
import { listToolsForRole } from './tools.ts';

export interface AgentMcpBuildOptions {
  run: RunRecord;
  backend?: RunnerId;
  apiUrl: string | undefined;
  env?: NodeJS.ProcessEnv;
  agentMcp?: boolean;
  registry?: McpTokenRegistry;
  projectId?: string;
  repoRoot: string;
  dataDir: string;
  store: RunStore;
  manager: RunManager;
  isCancelled?: (runId: string) => boolean;
  onTokenIssued?: (tokenHash: string) => void;
}

export function mcpRoleForRun(run: Pick<RunRecord, 'dispatch' | 'roster'>): McpRole | undefined {
  if (run.dispatch?.parentRunId) return 'worker';
  if (run.roster && !isOneAndOneRoster(run.roster) && !run.dispatch?.pair) return 'manager';
  return undefined;
}

/**
 * Issue a session token for `options.run` and build Streamable HTTP `PrivateMcpServer[]`
 * entries when agent MCP and dispatch are enabled, `apiUrl` is present, and the
 * backend supports launch-time MCP injection. Returns `undefined` when disabled or empty.
 */
export function buildAgentMcpServers(options: AgentMcpBuildOptions): PrivateMcpServer[] | undefined {
  const env = options.env ?? process.env;
  if (!agentMcpEnabled(env, options.agentMcp)) return undefined;
  if (!resolveCapabilities(env).dispatch) return undefined;

  const baseUrl = options.apiUrl?.replace(/\/+$/, '');
  if (!baseUrl) return undefined;

  const backend = options.backend ?? options.run.runner;
  if (!backend || !supportsPrivateMcp(backend)) return undefined;

  const role = mcpRoleForRun(options.run);
  if (!role) return undefined;

  const dispatchTools = listToolsForRole('onni-dispatch', role, env);
  const workspaceTools = listToolsForRole('onni-workspace', role, env);
  if (dispatchTools.length === 0 && workspaceTools.length === 0) return undefined;

  const registry = options.registry ?? defaultMcpTokenRegistry;
  const rootRunId = options.run.dispatch?.rootRunId ?? options.run.id;
  const issued = registry.issue({
    runId: options.run.id,
    rootRunId,
    role,
    project: {
      projectId: options.projectId,
      repoRoot: options.repoRoot,
      dataDir: options.dataDir,
      store: options.store,
      manager: options.manager,
      isCancelled: options.isCancelled,
    },
  });
  options.store.registerRunSecrets(options.run.id, [issued.token], { revocable: true });
  options.onTokenIssued?.(issued.tokenHash);

  const headers = { Authorization: `Bearer ${issued.token}` };
  const servers: PrivateMcpServer[] = [];
  if (dispatchTools.length > 0) {
    servers.push({
      name: 'onni-dispatch',
      onni: true,
      transport: 'http',
      url: `${baseUrl}/api/v1/mcp/onni-dispatch`,
      args: [],
      env: {},
      headers,
    });
  }
  if (workspaceTools.length > 0) {
    servers.push({
      name: 'onni-workspace',
      onni: true,
      transport: 'http',
      url: `${baseUrl}/api/v1/mcp/onni-workspace`,
      args: [],
      env: {},
      headers,
    });
  }
  return servers.length > 0 ? servers : undefined;
}

export function revokeAgentMcpToken(
  runId: string,
  expectedTokenHash?: string,
  registry: McpTokenRegistry = defaultMcpTokenRegistry,
): boolean {
  return registry.revokeForRun(runId, expectedTokenHash);
}
