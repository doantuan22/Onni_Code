import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentModelSettingsStrategy } from './types.ts';

/**
 * Command Code CLI's native-settings policy.
 *
 * The CLI persists its selected provider and model in `~/.commandcode/config.json` (verified on
 * command-code 1.96.2: `{"installed": true, "provider": "command-code", "model": "deepseek/
 * deepseek-v4.1-flash"}`). Command Code documents no project-level config file for the model, so
 * that user file is the only native default read here. An absent/unreadable/malformed file or a
 * non-string `model` reports "no native default" so onni falls back to its own selection.
 */
export const commandcodeModelSettingsStrategy: AgentModelSettingsStrategy = {
  runner: 'commandcode',
  async read(_repoRoot, env) {
    const home = env.HOME || env.USERPROFILE;
    if (!home) return {};
    try {
      const text = await readFile(join(home, '.commandcode', 'config.json'), 'utf8');
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const model = (parsed as { model?: unknown }).model;
        if (typeof model === 'string' && model.trim()) return { model: model.trim() };
      }
    } catch {
      // An absent or unreadable native config is "no opinion".
    }
    return {};
  },
};
