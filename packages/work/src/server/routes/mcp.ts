import type { Capabilities, SkillToolsSettings } from '@onni/contract';
import { Hono, type Context } from 'hono';
import {
  handleMcpJsonRpc,
  isMcpServerName,
  type McpTokenRegistry,
  type McpTokenResolution,
} from '../../mcp/index.ts';

export interface McpRoutesDeps {
  /** Each server has its own switch: Agent MCP for the workflow ones, the skill tools' for theirs. */
  isMcpServerEnabled: (server: string) => boolean;
  skillTools: () => SkillToolsSettings;
  mcpRegistry: McpTokenRegistry;
  capabilities: () => Capabilities;
  dispatchOff: string;
  version: string;
  env: NodeJS.ProcessEnv;
}

function authenticateMcp(
  c: Context,
  registry: McpTokenRegistry,
): Extract<McpTokenResolution, { ok: true }> | Response {
  const resolved = registry.resolve(c.req.header('authorization'));
  if (!resolved.ok) {
    return c.json(
      { error: 'unauthorized: missing or invalid bearer token' },
      401,
      { 'www-authenticate': 'Bearer' },
    );
  }
  return resolved;
}

/**
 * Streamable HTTP MCP route family (`/api/v1/mcp/:server`).
 * Mounted in `workspaceV1` so every project (boot and non-boot) resolves through the
 * session token registry without a project-scoped URL spelling.
 */
export function createMcpRoutes(deps: McpRoutesDeps) {
  const gateRequest = (c: Context) => {
    const auth = authenticateMcp(c, deps.mcpRegistry);
    if (auth instanceof Response) return auth;
    const server = c.req.param('server');
    if (!server || !isMcpServerName(server)) {
      return c.json({ error: `unknown mcp server: ${server ?? ''}` }, 404);
    }
    // A token without workflow access reads as no token there, so a session cannot probe for it.
    if (server !== 'onni-skills' && auth.entry.role === 'solo') {
      return c.json({ error: 'unauthorized: missing or invalid bearer token' }, 401, { 'www-authenticate': 'Bearer' });
    }
    if (server === 'onni-dispatch' && !deps.capabilities().dispatch) {
      return c.json({ error: deps.dispatchOff }, 409);
    }
    return { entry: auth.entry, server };
  };

  return new Hono()
    .use('/mcp/:server', async (c, next) => deps.isMcpServerEnabled(c.req.param('server')) ? next() : c.notFound())
    .post('/mcp/:server', async (c) => {
      const initial = gateRequest(c);
      if (initial instanceof Response) return initial;
      const rawText = await c.req.text();
      // A cancelled or replaced session must not write into a later revision.
      const gate = gateRequest(c);
      if (gate instanceof Response) return gate;
      const outcome = await handleMcpJsonRpc(rawText, {
        server: gate.server,
        entry: gate.entry,
        version: deps.version,
        env: deps.env,
        signal: c.req.raw.signal,
        dispatchEnabled: deps.capabilities().dispatch,
        skillTools: deps.skillTools(),
      });
      if (outcome.status === 202) return c.body(null, 202);
      return c.json(outcome.body, outcome.status);
    })
    .get('/mcp/:server', (c) => {
      const gate = gateRequest(c);
      if (gate instanceof Response) return gate;
      return c.text('Method Not Allowed', 405, { Allow: 'POST' });
    })
    .delete('/mcp/:server', (c) => {
      const gate = gateRequest(c);
      if (gate instanceof Response) return gate;
      return c.text('Method Not Allowed', 405, { Allow: 'POST' });
    });
}
