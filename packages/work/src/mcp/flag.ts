/**
 * Feature flag for Phase 0 per-run agent MCP servers (`docs/design/agent-mcp.md` §5).
 * Off by default; only exact `'1'` enables it. Read through this single helper so the
 * server, runner wiring, and tests cannot disagree on the activation rule.
 */
export function agentMcpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ONNI_AGENT_MCP === '1';
}
