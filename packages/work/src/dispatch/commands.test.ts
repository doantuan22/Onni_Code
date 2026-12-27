import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TASK_COMMANDS,
  briefCommands,
  clampLines,
  managerCommandsBlock,
  taskCommand,
  taskUsage,
  workerCommandsBlock,
} from './commands.ts';
import { MANAGER_ASSIST_COMMANDS_EXTRA_CHARS, MANAGER_COMMANDS_MAX_CHARS, MANAGER_EXCHANGE_COMMANDS_EXTRA_CHARS } from './prompt-budget.ts';

/** The subcommands `runTaskCommand` actually answers; a command missing from the table is invisible
 *  to both help and the briefs (plan v2 §5 H5). */
const CLI_COMMANDS = ['create', 'ask', 'solo', 'ask-manager', 'requests', 'answer', 'approve', 'report', 'pair', 'merge', 'list', 'budget', 'roster', 'peek', 'message', 'cancel', 'redirect', 'revise', 'verify', 'heavy', 'decide', 'conflicts', 'memory', 'plan', 'tree'];

describe('the command table is the one source of help and briefs', () => {
  it('holds every command the CLI answers, with a usage line and a one-line description', () => {
    expect(TASK_COMMANDS.map((command) => command.name)).toEqual(CLI_COMMANDS);
    for (const command of TASK_COMMANDS) {
      expect(command.usage).toContain(`onni task ${command.name}`);
      expect(command.oneLine.trim()).not.toBe('');
      expect(taskUsage()).toContain(command.usage);
    }
  });

  it('shows a command in the brief of the role that may use it, and not the other role’s', () => {
    expect(managerCommandsBlock()).toContain('onni task create');
    expect(managerCommandsBlock()).toContain('onni task ask');
    expect(managerCommandsBlock()).toContain('onni task solo');
    expect(managerCommandsBlock()).toContain('onni task merge');
    expect(managerCommandsBlock()).toContain('onni task peek');
    const peekCmd = taskCommand('peek');
    expect(peekCmd?.brief).not.toContain('\n');
    expect(peekCmd?.brief).toContain('--transcript');
    expect(peekCmd?.brief).toContain('--diff');
    expect(managerCommandsBlock()).toContain('onni task message');
    expect(managerCommandsBlock()).toContain('onni task cancel');
    expect(managerCommandsBlock()).toContain('onni task redirect <worker> "<instruction>"');
    expect(managerCommandsBlock()).toContain('onni task verify');
    expect(managerCommandsBlock()).toContain('onni task conflicts');
    expect(managerCommandsBlock()).toContain('onni task memory add');
    expect(managerCommandsBlock()).toContain('do NOT poll');
    expect(managerCommandsBlock()).not.toContain('onni task report');
    expect(workerCommandsBlock()).toContain('onni task report');
    expect(workerCommandsBlock()).not.toContain('onni task create');
    for (const command of TASK_COMMANDS.filter((c) => c.brief && !c.optIn)) {
      expect(briefCommands(command.role === 'both' ? 'manager' : command.role)).toContain(command.brief!);
    }
  });

  it('keeps every brief block inside its own budget', () => {
    expect(managerCommandsBlock().length).toBeLessThanOrEqual(MANAGER_COMMANDS_MAX_CHARS + MANAGER_EXCHANGE_COMMANDS_EXTRA_CHARS);
    expect(workerCommandsBlock().length).toBeLessThanOrEqual(MANAGER_COMMANDS_MAX_CHARS);
    // The block clamps tail lines, so a new command must not silently cost the manager one that was there.
    expect(managerCommandsBlock()).toContain('onni task tree');
    for (const command of TASK_COMMANDS.filter((c) => c.role === 'manager' && c.brief && !c.optIn)) {
      expect(managerCommandsBlock()).toContain(command.brief!);
    }
  });

  it('advertises --wait before -- in the heavy usage text', () => {
    expect(taskUsage()).toContain('onni task heavy [--wait <seconds>] -- <command> [args…]');
    expect(taskUsage()).not.toContain('onni task heavy -- <command> [args…] [--wait');
  });

  it('looks a command up by name', () => {
    expect(taskCommand('merge')?.role).toBe('manager');
    expect(taskCommand('pair')?.role).toBe('both');
    expect(taskCommand('nope')).toBeUndefined();
  });
});

describe('worker exchange and assist commands', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('briefs the exchange by default and keeps command running out', () => {
    expect(workerCommandsBlock()).toContain('onni task ask-manager');
    expect(workerCommandsBlock()).not.toContain('--run');
    for (const name of ['requests', 'answer']) expect(managerCommandsBlock()).toContain(`onni task ${name}`);
    expect(managerCommandsBlock()).not.toContain('onni task approve');
    expect(taskUsage()).toContain('onni task approve');
    for (const command of TASK_COMMANDS.filter((c) => c.role !== 'manager' && c.brief)) {
      expect(workerCommandsBlock()).toContain(command.brief!);
    }
  });

  it('drops all of it from both briefs with ONNI_EXCHANGE=0', () => {
    vi.stubEnv('ONNI_EXCHANGE', '0');
    for (const name of ['ask-manager', 'requests', 'answer', 'approve']) {
      expect(managerCommandsBlock()).not.toContain(`onni task ${name}`);
      expect(workerCommandsBlock()).not.toContain(`onni task ${name}`);
      expect(taskUsage()).toContain(`onni task ${name}`);
    }
  });

  it('adds command running, inside the budget, when ONNI_MANAGER_ASSIST=1', () => {
    vi.stubEnv('ONNI_MANAGER_ASSIST', '1');
    expect(workerCommandsBlock()).toContain('--run');
    expect(workerCommandsBlock()).not.toContain('onni task approve');
    for (const name of ['requests', 'answer', 'approve']) expect(managerCommandsBlock()).toContain(`onni task ${name}`);
    expect(managerCommandsBlock()).toContain('onni task tree');
    expect(managerCommandsBlock().length).toBeLessThanOrEqual(MANAGER_COMMANDS_MAX_CHARS + MANAGER_EXCHANGE_COMMANDS_EXTRA_CHARS + MANAGER_ASSIST_COMMANDS_EXTRA_CHARS);
    for (const command of TASK_COMMANDS.filter((c) => c.role !== 'manager' && c.brief)) {
      expect(workerCommandsBlock()).toContain(command.assistBrief ?? command.brief!);
    }
  });
});

describe('clampLines', () => {
  it('keeps a block that fits exactly as it was', () => {
    expect(clampLines('a\nb', 10)).toBe('a\nb');
  });

  it('drops whole tail lines, never half a line', () => {
    expect(clampLines('aaaa\nbbbb\ncccc', 10)).toBe('aaaa\nbbbb');
    expect(clampLines('aaaa\nbbbb\ncccc', 9)).toBe('aaaa');
  });

  it('does not affect the sibling blocks — each one clamps on its own', () => {
    const long = `${'x'.repeat(50)}\nkept`;
    expect(clampLines(long, 54)).toBe('x'.repeat(50));
    expect(clampLines('short', 54)).toBe('short');
  });
});
