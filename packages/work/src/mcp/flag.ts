/** Only exact environment overrides lock the workspace switch. */
export function agentMcpState(env: NodeJS.ProcessEnv, setting = false) {
  const override = env.ONNI_AGENT_MCP;
  const locked = override === '1' || override === '0';
  return { enabled: locked ? override === '1' : setting, locked };
}

export function agentMcpEnabled(env: NodeJS.ProcessEnv = process.env, setting = false): boolean {
  return agentMcpState(env, setting).enabled;
}
