import { describe, expect, it } from 'vitest';
import { RUNNER_IDS } from '../core/agent-runner.ts';
import { DISPATCH_POINTER, DISPATCH_PROMPT, INVESTIGATE_PROMPT, MCP_WORKER_ASK, MCP_WORKER_REPORT, REVIEW_PROMPT, composeDispatchPrompt, dispatchIntentPrompt } from './prompts.ts';
import { workerPrompt } from '../workflows/manager-worker.ts';

function containsRunnerToken(text: string, runner: string): boolean {
  return new RegExp(`(?:^|[^A-Za-z0-9_-])${runner}(?=$|[^A-Za-z0-9_-])`).test(text);
}

/** The prompt is the ONLY place an agent learns the CLI, so it must name every flag the
 *  contract accepts and the rules the engine enforces. */
describe('the dispatch prompt', () => {
  it('teaches the CLI with every task-order flag the contract accepts', () => {
    for (const flag of ['--title', '--kind', '--review-of', '--scope', '--budget', '--success', '--evidence', '--tools', '--backend', '--model']) {
      expect(DISPATCH_PROMPT).toContain(flag);
    }
    expect(DISPATCH_PROMPT).toContain('onni task create');
    // The first live run found an older `onni` on the agents' PATH: the prompt must route through
    // the cockpit's own entrypoint.
    expect(DISPATCH_PROMPT).toContain('node "$ONNI_BIN" task');
    expect(DISPATCH_PROMPT).toContain('onni task report');
    expect(DISPATCH_PROMPT).toContain('--verdict');
    expect(DISPATCH_PROMPT).toContain('--suggestions');
  });

  it('warns against leaving processes behind and against pkill -f on a generic pattern (#1411)', () => {
    expect(DISPATCH_PROMPT).toContain('timeout 300');
    expect(DISPATCH_PROMPT).toContain('never with pkill -f');
    expect(DISPATCH_PROMPT).toContain('check ps');
  });

  it('tells the parent how to pick a backend and model for a child, and that omitted means inherited', () => {
    expect(DISPATCH_PROMPT).toContain('--backend and --model choose who runs the child; omitted, it inherits yours');
    expect(DISPATCH_PROMPT).toContain("If the user's instructions name a runner or model, use that");
    expect(DISPATCH_PROMPT).toContain('cheaper or faster model');
    for (const runner of RUNNER_IDS) expect(containsRunnerToken(DISPATCH_PROMPT, runner)).toBe(true);
  });

  it('keeps --budget optional so an uncapped parent does not invent a cap for its children', () => {
    expect(DISPATCH_PROMPT).toContain('--budget is optional: OMIT it unless the user asked for a cost limit');
    expect(DISPATCH_PROMPT).toContain('Never invent a figure');
    expect(DISPATCH_PROMPT).not.toContain('each with its own budget');
  });

  it('says when NOT to dispatch — the task-shape gate the evidence demands', () => {
    expect(DISPATCH_PROMPT).toMatch(/genuinely INDEPENDENT/);
    expect(DISPATCH_PROMPT).toMatch(/NOT for one tightly coupled change/);
    expect(DISPATCH_PROMPT).toMatch(/When in doubt, do it yourself/);
  });

  it('states the mechanics no code enforces: commit before dispatching, disjoint scopes, merge into own branch only', () => {
    expect(DISPATCH_PROMPT).toMatch(/COMMIT before dispatching/);
    expect(DISPATCH_PROMPT).toMatch(/DISJOINT scope/);
    expect(DISPATCH_PROMPT).toContain('git merge --no-ff');
    expect(DISPATCH_PROMPT).toMatch(/Never merge into the repository's base branch/);
    expect(DISPATCH_PROMPT).toMatch(/At most 50 children in flight/);
  });

  it('treats a report as a claim and keeps the Guard and the tree directory', () => {
    expect(DISPATCH_PROMPT).toMatch(/A report is a CLAIM/);
    expect(DISPATCH_PROMPT).toContain('ONNI:ASK');
    expect(DISPATCH_PROMPT).toContain('ONNI:MONITORING');
    expect(DISPATCH_PROMPT).toContain('brief.md');
    expect(DISPATCH_PROMPT).toContain('inbox/root/');
    expect(DISPATCH_PROMPT).toContain('ONNI_TREE_DIR');
    expect(DISPATCH_PROMPT).not.toContain('four times the configured waiting-session idle timeout');
  });

  it('composes the review addendum only for a review task, and gives non-roster investigate a slim brief', () => {
    expect(composeDispatchPrompt(undefined)).toBe(DISPATCH_PROMPT);
    expect(composeDispatchPrompt('implement')).toBe(DISPATCH_PROMPT);
    const review = composeDispatchPrompt('review');
    expect(review.startsWith(DISPATCH_PROMPT)).toBe(true);
    expect(review).toContain(REVIEW_PROMPT);
    expect(REVIEW_PROMPT).toMatch(/FALSIFY/);
    expect(REVIEW_PROMPT).toMatch(/The verdict is required/);

    const investigate = composeDispatchPrompt('investigate');
    expect(investigate).toContain(INVESTIGATE_PROMPT);
    expect(investigate).toContain('onni task report');
    expect(investigate).toContain('--evidence');
    expect(investigate).not.toContain('onni task create');
    expect(investigate).not.toContain('git merge --no-ff');

    expect(INVESTIGATE_PROMPT).toMatch(/Search first/i);
    expect(INVESTIGATE_PROMPT).toMatch(/file:line/);
    expect(INVESTIGATE_PROMPT).toMatch(/Direct answer/i);
    expect(INVESTIGATE_PROMPT).toMatch(/Numbered findings/i);
    expect(INVESTIGATE_PROMPT).toMatch(/What stayed unverified/i);
    expect(INVESTIGATE_PROMPT).toMatch(/Next-step options/i);
    expect(INVESTIGATE_PROMPT.length).toBeLessThanOrEqual(750);
  });

  describe('the intent block (the composer’s Dispatch toggle)', () => {
    it('is appended to the root’s prompt only when an intent is given', () => {
      expect(composeDispatchPrompt(undefined)).not.toContain('Dispatch mode.');
      const withIntent = composeDispatchPrompt(undefined, {});
      expect(withIntent.startsWith(DISPATCH_PROMPT)).toBe(true);
      expect(withIntent).toContain('Dispatch mode. The user started this task expecting it to be split.');
      expect(withIntent).toContain('ONNI:MONITORING');
    });

    it('turns the user’s limits and child defaults into sentences the agent can plan by', () => {
      const block = dispatchIntentPrompt({ maxSubtasks: 10, inFlight: 2, runner: 'claude', model: 'sonnet', budgetUsd: 2 });
      expect(block).toContain('at most 10 subtasks in total and 2 in flight at once; a dispatch past them is refused');
      expect(block).toContain('--backend claude --model sonnet --budget 2');
      // The bare toggle names no limits and no defaults — and says nothing about either.
      const bare = dispatchIntentPrompt({});
      expect(bare).not.toContain('Limits set by the user');
      expect(bare).not.toContain('Subtasks run with');
    });
  });
});

describe('the MCP worker prompt', () => {
  it('replaces the CLI report block with dispatch_report and keeps the CLI fallback', () => {
    const mcp = composeDispatchPrompt('implement', undefined, true);
    expect(mcp).not.toContain(MCP_WORKER_ASK);
    expect(mcp).toContain(MCP_WORKER_REPORT);
    expect(mcp).toContain('If dispatch_report is not in your tool list');
    expect(mcp).toContain('node "$ONNI_BIN" task report');
    expect(mcp).not.toContain('Reporting. When YOUR assignment is settled');
    expect(mcp).toContain('Be honest:');
  });

  it('stays byte-identical when the flag is off or the runner has no MCP channel', () => {
    expect(composeDispatchPrompt('implement')).toBe(composeDispatchPrompt('implement', undefined, false));
    expect(composeDispatchPrompt('implement')).not.toContain('dispatch_ask_manager');
    expect(workerPrompt('implement', 'claude')).toBe(workerPrompt('implement', 'claude', false));
    expect(workerPrompt('implement', 'antigravity')).toBe(workerPrompt('implement', 'antigravity', false));
    expect(workerPrompt('implement', 'antigravity')).not.toContain('dispatch_report');
  });

  it('moves roster workers off the CLI report block onto the MCP tools', () => {
    for (const runner of ['claude', 'codex', 'opencode', 'copilot', 'commandcode']) {
      const prompt = workerPrompt('implement', runner, true);
      expect(prompt).toContain(MCP_WORKER_REPORT);
      expect(prompt).toContain(MCP_WORKER_ASK);
      expect(prompt).toContain('If dispatch_report is not in your tool list');
      expect(prompt).not.toContain('Your task commands run through the cockpit');
      expect(prompt).toContain('node "$ONNI_BIN" task heavy -- <command>');
      expect(prompt).toContain('node "$env:ONNI_BIN" task heavy -- <command>');
    }
  });

  it('teaches the full node "$ONNI_BIN" heavy form to workers, reviewers and MCP seats', () => {
    const full = 'node "$ONNI_BIN" task heavy -- <command>';
    const ps = 'node "$env:ONNI_BIN" task heavy -- <command>';
    for (const prompt of [
      DISPATCH_PROMPT,
      composeDispatchPrompt('implement'),
      composeDispatchPrompt('review'),
      composeDispatchPrompt('investigate'),
      composeDispatchPrompt('implement', undefined, true),
      workerPrompt('implement', 'claude'),
      workerPrompt('review', 'codex'),
      workerPrompt('review', 'claude', true),
    ]) {
      expect(prompt).toContain(full);
      expect(prompt).toContain(ps);
    }
    expect(workerPrompt('review', 'antigravity')).not.toContain('task heavy');
    expect(workerPrompt('implement', 'antigravity')).not.toContain('task heavy');
  });
});

describe('the dispatch pointer for an ordinary task', () => {
  it('names the capability and where the rules are, without carrying them', () => {
    expect(DISPATCH_POINTER).toContain('node "$ONNI_BIN" task --help');
    expect(DISPATCH_POINTER).toMatch(/only when the user asks/);
    expect(DISPATCH_POINTER).toMatch(/never on your own initiative/);
    expect(DISPATCH_POINTER.length).toBeLessThan(DISPATCH_PROMPT.length / 10);
  });
});
