/** The Command Code CLI binary: `ONNI_COMMANDCODE_BIN` overrides `command-code` on PATH. */
export function resolveCommandCodeBin(env: NodeJS.ProcessEnv = process.env): string {
  return env.ONNI_COMMANDCODE_BIN?.trim() || 'command-code';
}
