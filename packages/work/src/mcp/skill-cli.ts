import { dirname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { enabledSkillTools, resolveSkillTools, type SkillToolsSettings } from '@onni/contract';
import type { RunnerId } from '../core/agent-runner.ts';
import { supportsPrivateMcp } from '../core/private-mcp.ts';
import { loadWorkspaceConfig } from '../workspace/config.ts';
import { callSkillTool, skillToolDefinitions } from './skill-tools.ts';

/**
 * The skill tools for a backend that takes no MCP servers at launch: the same tools as shell
 * commands. Antigravity is left out — its permission rules allow git and the repository's own
 * checks only, so it would be told about a command it may not run.
 */
export function skillToolsCliPrompt(
  backend: RunnerId, settings: SkillToolsSettings, env: NodeJS.ProcessEnv | undefined, baseBranch?: string,
): string | undefined {
  const tools = enabledSkillTools(settings);
  if (!tools.length || !env?.ONNI_BIN || supportsPrivateMcp(backend) || backend === 'antigravity') return undefined;
  const base = baseBranch ? ` base=${baseBranch}` : '';
  const usage = {
    find_impact: `find_impact paths=<file,file>  who imports these files and which tests cover them (without paths: your diff${base ? `, add${base}` : ''})`,
    trace_history: 'trace_history path=<file> [lines=10-40 | text="<exact text>"]  commits that changed it',
    review_changes: `review_changes${base}  leftovers and regressions in your diff; once before you report code as done`,
    use_skill: 'use_skill [query="<words>" | name=<skill>]  search or load a playbook',
  };
  return `Skill tools (optional, read-only). Use one when it saves you work; skip them for trivial edits. Run node "$ONNI_BIN" skill <tool>:\n${tools.map((id) => `- ${usage[id]}`).join('\n')}`;
}

/** `key=value` words → tool arguments; `paths` is a comma list. */
export function parseSkillArgs(words: readonly string[]): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const word of words) {
    const cut = word.indexOf('=');
    if (cut < 1) throw new Error(`expected key=value, got "${word}"`);
    const key = word.slice(0, cut);
    const value = word.slice(cut + 1);
    args[key] = key === 'paths' ? value.split(',').map((path) => path.trim()).filter(Boolean) : value;
  }
  return args;
}

export async function runSkillCommand(argv: readonly string[]): Promise<number> {
  const settings = resolveSkillTools((await loadWorkspaceConfig()).skillTools);
  const [tool, ...words] = argv;
  if (!tool || tool === '--help' || tool === '-h') {
    console.log('onni skill <tool> [key=value …]\n');
    for (const { name, description } of skillToolDefinitions(settings)) console.log(`  ${name}  ${description}`);
    return 0;
  }
  const git = async (...args: string[]) => (await promisify(execFile)('git', args, { windowsHide: true })).stdout.trim();
  try {
    const args = parseSkillArgs(words);
    const cwd = await git('rev-parse', '--show-toplevel');
    // A task worktree shares the skill catalog of the checkout it was made from.
    const common = await git('rev-parse', '--path-format=absolute', '--git-common-dir');
    const outcome = await callSkillTool(tool, args, { cwd, repoRoot: /[\\/]\.git$/.test(common) ? dirname(common) : cwd }, settings);
    if (outcome.ok) {
      console.log(outcome.text);
      return 0;
    }
    console.error(`onni skill: ${outcome.error}`);
    return outcome.invalid ? 2 : 1;
  } catch (error) {
    console.error(`onni skill: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
    return 2;
  }
}
