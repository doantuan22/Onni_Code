import { enabledSkillTools, isOneAndOneRoster, type SkillToolsSettings } from '@onni/contract';
import type { RunnerId } from '../core/agent-runner.ts';
import { supportsPrivateMcp, type PrivateMcpServer } from '../core/private-mcp.ts';
import { resolveCapabilities } from '../server/capabilities.ts';
import type { RunRecord, RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { agentMcpEnabled } from './flag.ts';
import { defaultMcpTokenRegistry, type McpRole, type McpTokenRegistry } from './tokens.ts';
import { listToolsForRole, type McpServerName } from './tools.ts';

export interface AgentMcpBuildOptions {
  run: RunRecord;
  backend?: RunnerId;
  apiUrl: string | undefined;
  env?: NodeJS.ProcessEnv;
  agentMcp?: boolean;
  /** Attach the workflow servers; false while the session was given no MCP brief. Default true. */
  workflow?: boolean;
  /** Absent = none, so a caller that does not know the setting attaches nothing extra. */
  skillTools?: SkillToolsSettings;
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
 * entries: the workflow servers for a manager or worker while agent MCP and dispatch are on, and
 * `onni-skills` for any task while one of its tools is on. Returns `undefined` when none applies,
 * `apiUrl` is absent, or the backend takes no MCP servers at launch.
 */
export function buildAgentMcpServers(options: AgentMcpBuildOptions): PrivateMcpServer[] | undefined {
  const env = options.env ?? process.env;
  const baseUrl = options.apiUrl?.replace(/\/+$/, '');
  if (!baseUrl) return undefined;

  const backend = options.backend ?? options.run.runner;
  if (!backend || !supportsPrivateMcp(backend)) return undefined;

  const workflowOn = options.workflow !== false && agentMcpEnabled(env, options.agentMcp) && resolveCapabilities(env).dispatch;
  const role: McpRole = (workflowOn ? mcpRoleForRun(options.run) : undefined) ?? 'solo';
  const names: McpServerName[] = (['onni-dispatch', 'onni-workspace'] as const).filter((name) => listToolsForRole(name, role, env).length > 0);
  if (options.skillTools && enabledSkillTools(options.skillTools).length > 0) names.push('onni-skills');
  if (names.length === 0) return undefined;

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
  return names.map((name) => ({
    name,
    onni: true,
    transport: 'http',
    url: `${baseUrl}/api/v1/mcp/${name}`,
    args: [],
    env: {},
    headers,
  }));
}

export function revokeAgentMcpToken(
  runId: string,
  expectedTokenHash?: string,
  registry: McpTokenRegistry = defaultMcpTokenRegistry,
): boolean {
  return registry.revokeForRun(runId, expectedTokenHash);
}
