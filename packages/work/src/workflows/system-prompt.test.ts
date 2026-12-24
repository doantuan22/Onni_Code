import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AUTOMATIONS_POINTER } from '../automations/prompts.ts';
import { composeDispatchPrompt, DISPATCH_POINTER } from '../dispatch/prompts.ts';
import { handoffInstructions, HANDOFF_INSTRUCTIONS } from '../handoff.ts';
import { RunStore } from '../runs/store.ts';
import { WorkspaceSemaphore } from '../workspace/semaphore.ts';
import { appendClaudeSystemPrompt, CLAUDE_HEADLESS_GUIDANCE } from '../core/claude-cli-runner.ts';
import { promptBlockHashes } from '../core/agent-runner.ts';
import { removeTempDir, stopRuns } from '../test-fixtures/remove-temp-dir.testkit.ts';
import type { WorkflowDef } from './types.ts';
import {
  RunManager,
  GLOBAL_INSTRUCTIONS_HEADING,
  PROJECT_INSTRUCTIONS_HEADING,
  composeSystemPrompt,
  dispatchPromptPart,
  makeRunTitle,
  resolveExtraSystemPrompt,
  skillSystemPrompt,
} from './run.ts';

const run = promisify(execFile);
const GIT_ID = ['-c', 'user.name=test', '-c', 'user.email=test@local'];

/** Precedence table (R2 2.3): per-run override REPLACES the config default. */
describe('resolveExtraSystemPrompt', () => {
  it.each([
    ['neither set', undefined, undefined, undefined],
    ['config only', undefined, 'Config prompt', 'Config prompt'],
    ['override only', 'Override prompt', undefined, 'Override prompt'],
    ['both set — override wins outright', 'Override prompt', 'Config prompt', 'Override prompt'],
    ['blank override does not shadow the config default', '   ', 'Config prompt', 'Config prompt'],
    ['override is trimmed', '  Override prompt  ', undefined, 'Override prompt'],
    ['both blank', '', '   ', undefined],
  ] as const)('%s', (_name, override, configDefault, expected) => {
    expect(resolveExtraSystemPrompt(override, configDefault)).toBe(expected);
  });

  it('global instructions alone ride along unlabelled', () => {
    expect(resolveExtraSystemPrompt(undefined, undefined, '  Global rule  ')).toBe('Global rule');
    expect(resolveExtraSystemPrompt(undefined, '   ', 'Global rule')).toBe('Global rule');
  });

  it('merges global FIRST and the project prompt after it, labelled as winning', () => {
    const merged = resolveExtraSystemPrompt(undefined, 'Project rule', 'Global rule');
    expect(merged).toBe(
      `${GLOBAL_INSTRUCTIONS_HEADING}\n\nGlobal rule\n\n---\n\n${PROJECT_INSTRUCTIONS_HEADING}\n\nProject rule`,
    );
  });

  it('a per-run override replaces the project prompt but keeps the global one', () => {
    const merged = resolveExtraSystemPrompt('Override', 'Project rule', 'Global rule');
    expect(merged).toContain('Global rule');
    expect(merged).toContain('Override');
    expect(merged).not.toContain('Project rule');
  });

  it('a dispatched child keeps ONE copy of the dispatch prompt when global instructions wrap it', () => {
    const seed = composeDispatchPrompt('implement');
    const extra = resolveExtraSystemPrompt(seed, 'Project rule', 'Global rule');
    expect(dispatchPromptPart(seed, extra)).toBeUndefined();
    expect(composeSystemPrompt(dispatchPromptPart(seed, extra), extra)!.split(seed).length - 1).toBe(1);
    expect(dispatchPromptPart(seed, 'Unrelated extra')).toBe(seed);
  });
});

/** Fixed part order: skill body → extra prompt → handoff contract. */
describe('composeSystemPrompt', () => {
  const H = 'HANDOFF CONTRACT';
  it.each([
    ['contract only', [undefined, undefined, H], H],
    ['skill + contract (the pre-2.3 composition, unchanged)', ['SKILL BODY', undefined, H], `SKILL BODY\n\n---\n\n${H}`],
    ['extra + contract', [undefined, 'EXTRA', H], `EXTRA\n\n---\n\n${H}`],
    ['skill + extra + contract', ['SKILL BODY', 'EXTRA', H], `SKILL BODY\n\n---\n\nEXTRA\n\n---\n\n${H}`],
    ['blank parts drop out', ['', '   ', H], H],
  ] as const)('%s', (_name, parts, expected) => {
    expect(composeSystemPrompt(...parts)).toBe(expected);
  });
});

describe('handoff contract markers', () => {
  it('teaches the ONNI:ASK structured-question marker with its schema (#473)', () => {
    expect(HANDOFF_INSTRUCTIONS).toContain('ONNI:ASK');
    expect(HANDOFF_INSTRUCTIONS).toContain('"questions"');
    expect(HANDOFF_INSTRUCTIONS).toContain('"multiSelect"');
  });
});

describe('skill-aware task naming (#432)', () => {
  const skillWorkflow: WorkflowDef = {
    name: '(planned)',
    source: 'built-in',
    steps: [{ id: 'task', name: 'om-auto-review-pr', skill: 'om-auto-review-pr', prompt: '{{task}}' }],
  };

  it('leads with the number for argument-only tasks (task auto-naming spec)', () => {
    expect(makeRunTitle('432', skillWorkflow)).toBe('432: /om-auto-review-pr');
  });

  it('rewrites a user-supplied skill command with a numeric argument to number-first', () => {
    expect(makeRunTitle('/om-auto-review-pr 432', skillWorkflow)).toBe('432: /om-auto-review-pr');
    // A non-numeric argument keeps the full command, number still leads.
    expect(makeRunTitle('/om-auto-review-pr 432 and check CI', skillWorkflow)).toBe(
      '432: /om-auto-review-pr 432 and check CI',
    );
  });

  it('keeps the legacy task-only fallback when no skill is selected', () => {
    const workflow: WorkflowDef = {
      name: 'quick-task',
      source: 'built-in',
      steps: [{ id: 'task', prompt: '{{task}}' }],
    };
    expect(makeRunTitle('Fix the login bug', workflow)).toBe('Fix the login bug');
    // A referenced PR/issue leads the title even without a skill.
    expect(makeRunTitle('review pr 437 with autofix', workflow)).toBe('437: review pr 437 with autofix');
    // A bare number without a skill stays bare — no `469: 469`.
    expect(makeRunTitle('469', workflow)).toBe('469');
    expect(makeRunTitle('#469', workflow)).toBe('#469');
    // An attachment-only task (telemetry 18c930de) is named after its attachments.
    expect(makeRunTitle('', workflow, 1)).toBe('Task from 1 attachment');
    expect(makeRunTitle('', workflow, 2)).toBe('Task from 2 attachments');
    expect(makeRunTitle('', workflow)).toBe('(untitled task)');
  });
});

/**
 * End-to-end through the real engine with ONNI_DRY_RUN=1: the config default
 * and the per-run override must reach the claude CLI's argv verbatim
 * (`--append-system-prompt`, captured via the mock's ONNI_MOCK_ARGS_FILE hook)
 * and be echoed on the RunRecord.
 */
describe('systemPrompt end-to-end (dry run)', () => {
  const CONFIG_PROMPT = 'CONFIG-DEFAULT: always write tests first.';
  const OVERRIDE_PROMPT = 'PER-RUN OVERRIDE: answer in bullet points.';
  const SKILL_DESCRIPTION = 'Review a pull request by number and report actionable findings.';
  const SKILL_BODY = 'Inspect the selected pull request and review its diff.';
  let repoRoot: string;
  let argsFile: string;
  let store: RunStore;
  let manager: RunManager;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    repoRoot = mkdtempSync(join(tmpdir(), 'onni-sysprompt-'));
    argsFile = join(repoRoot, 'mock-args.ndjson');
    savedEnv.ONNI_DRY_RUN = process.env.ONNI_DRY_RUN;
    savedEnv.ONNI_MOCK_ARGS_FILE = process.env.ONNI_MOCK_ARGS_FILE;
    savedEnv.ONNI_AUTONAME = process.env.ONNI_AUTONAME;
    savedEnv.ONNI_DISPATCH = process.env.ONNI_DISPATCH;
    savedEnv.ONNI_AUTOMATIONS = process.env.ONNI_AUTOMATIONS;
    // The dispatch and automations tests below set and clear this; restore whatever the outer process had.
    savedEnv.ONNI_API_URL = process.env.ONNI_API_URL;
    process.env.ONNI_DRY_RUN = '1';
    // Dispatch is on by default (spec 2026-09-10-dispatch A2) and composes its own prompt part
    // ahead of everything asserted here. These goldens are about the BASE composition, so they
    // run with it off; the default-on part is pinned by its own test below.
    process.env.ONNI_DISPATCH = '0';
    // GitHub automations are opt-in (#801) and compose their own prompt part when on AND
    // reachable (spec 2026-09-13-automations-from-prompt); the goldens run without it and the
    // part is pinned by its own tests below.
    delete process.env.ONNI_AUTOMATIONS;
    // Dry-run skips naming by default (canned titles would clobber honest
    // heuristics in demos/e2e); '1' forces the mock path for these tests.
    process.env.ONNI_AUTONAME = '1';
    process.env.ONNI_MOCK_ARGS_FILE = argsFile;
    await run('git', ['init', '-q', '-b', 'main'], { cwd: repoRoot });
    writeFileSync(join(repoRoot, 'a.txt'), 'one\n');
    await run('git', ['add', '-A'], { cwd: repoRoot });
    await run('git', [...GIT_ID, 'commit', '-q', '-m', 'base'], { cwd: repoRoot });
    mkdirSync(join(repoRoot, '.ai/onni'), { recursive: true });
    mkdirSync(join(repoRoot, '.ai/skills/om-auto-review-pr'), { recursive: true });
    writeFileSync(
      join(repoRoot, '.ai/skills/om-auto-review-pr/SKILL.md'),
      `---\nname: om-auto-review-pr\ndescription: ${SKILL_DESCRIPTION}\n---\n${SKILL_BODY}\n`,
      'utf8',
    );
    writeFileSync(
      join(repoRoot, '.ai/onni', 'config.json'),
      JSON.stringify({ systemPrompt: CONFIG_PROMPT }),
      'utf8',
    );
    store = RunStore.open(join(repoRoot, '.ai/onni'));
    // Cap 1 (workspace-level since step 2.5) serializes the suite's runs.
    manager = new RunManager(store, repoRoot, {
      semaphore: new WorkspaceSemaphore({ initial: { maxParallel: 1 } }),
    });
  });

  afterAll(async () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await stopRuns(manager, store);
    store.flush();
    await removeTempDir(repoRoot);
  }, 60_000);

  // Agent step + trailing check so the agent step is non-interactive — the
  // session auto-ends after the mock's turn and the run reaches a terminal
  // status instead of parking at `waiting`.
  const workflow: WorkflowDef = {
    name: 'sysprompt-test',
    source: 'built-in',
    steps: [
      { id: 'work', prompt: '{{task}}' },
      { id: 'verify', command: 'true' },
    ],
  };

  const skillWorkflow: WorkflowDef = {
    name: '(planned)',
    source: 'built-in',
    steps: [
      { id: 'review', name: 'om-auto-review-pr', skill: 'om-auto-review-pr', prompt: '{{task}}' },
      { id: 'verify', command: 'true' },
    ],
  };

  async function runToEnd(
    input: { task: string; systemPrompt?: string; images?: Array<{ type: 'image'; source: { type: 'base64'; media_type: string; data: string } }> },
    selectedWorkflow: WorkflowDef = workflow,
  ): Promise<string> {
    writeFileSync(argsFile, '', 'utf8'); // fresh capture per run
    const record = manager.startRun(selectedWorkflow, input);
    const terminal = new Set(['done', 'review', 'failed', 'cancelled']);
    const deadline = Date.now() + 50_000; // a loaded CI box needs far more than an idle one
    while (!terminal.has(store.getRun(record.id)?.status ?? '')) {
      if (Date.now() > deadline) throw new Error('run did not finish in time');
      await new Promise((r) => setTimeout(r, 100));
    }
    return record.id;
  }

  it('records on the step what its session was told', async () => {
    const id = await runToEnd({ task: 'record the prompt' });
    const recorded = store.getRun(id)?.steps[0]?.promptBlocks;
    const appended = appendClaudeSystemPrompt();
    const composed = capturedSystemPrompt().replace(`\n\n---\n\n${appended}`, '');
    expect(recorded).toEqual(promptBlockHashes(composed));
  });

  function capturedSystemPrompt(index = 0): string {
    const lines = readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(lines.length).toBeGreaterThan(index);
    const argv = JSON.parse(lines[index] as string) as string[];
    const idx = argv.indexOf('--append-system-prompt');
    expect(idx).toBeGreaterThanOrEqual(0);
    const prompt = argv[idx + 1] as string;
    // The Claude runner owns a backend-local suffix for denied-tool guidance;
    // these tests assert workflow composition before that transport decoration.
    const suffix = `\n\n---\n\n${CLAUDE_HEADLESS_GUIDANCE}`;
    return prompt.endsWith(suffix) ? prompt.slice(0, -suffix.length) : prompt;
  }

  it('dispatch on (the default): an ordinary task gets the short pointer, not the full CLI brief', async () => {
    delete process.env.ONNI_DISPATCH;
    // The flag alone is not enough — the prompt needs the TRANSPORT the cockpit publishes (spec
    // 2026-09-10-dispatch A2). `serveCommand` sets this; these suites have no server.
    process.env.ONNI_API_URL = 'http://127.0.0.1:4321';
    try {
      await runToEnd({ task: 'do the thing mock:done' });
    } finally {
      process.env.ONNI_DISPATCH = '0';
      delete process.env.ONNI_API_URL;
    }
    const prompt = capturedSystemPrompt();
    expect(prompt).toContain(DISPATCH_POINTER);
    expect(prompt).not.toContain('onni task create');
    expect(prompt).toContain(CONFIG_PROMPT);
  });

  // The headless hole: `onni run` builds its own RunManager and never sets ONNI_API_URL/ONNI_BIN, so
  // `onni task create` can only ever fail — and its refusal tells the agent to STOP and report
  // rather than do the work itself. A run that cannot dispatch must not be taught to (A2).
  it('dispatch on but unreachable (no cockpit, as in headless `onni run`): no task is taught the CLI', async () => {
    delete process.env.ONNI_DISPATCH;
    delete process.env.ONNI_API_URL;
    try {
      await runToEnd({ task: 'do the thing mock:done' });
    } finally {
      process.env.ONNI_DISPATCH = '0';
    }
    const prompt = capturedSystemPrompt();
    expect(prompt).not.toContain('onni task create');
    expect(prompt).toContain(CONFIG_PROMPT);
  });

  // The automations twin of the two dispatch cases above (spec 2026-09-13-automations-from-prompt):
  // the part rides only when the flag is on AND the cockpit is reachable, at the same session
  // sites as the dispatch prompt — so a Continue keeps it too.
  it('automations on and reachable: an ordinary task gets the short pointer to the automation CLI', async () => {
    process.env.ONNI_AUTOMATIONS = '1';
    process.env.ONNI_API_URL = 'http://127.0.0.1:4321';
    try {
      await runToEnd({ task: 'do the thing mock:done' });
    } finally {
      delete process.env.ONNI_AUTOMATIONS;
      delete process.env.ONNI_API_URL;
    }
    const prompt = capturedSystemPrompt();
    expect(prompt).toContain('node "$ONNI_BIN" automation --help');
    expect(prompt).toContain(CONFIG_PROMPT);
    // Dispatch is off in this suite, so the automations part is the only cockpit part composed —
    // ahead of the extra prompt, which may amend it.
    expect(prompt).toBe(composeSystemPrompt(AUTOMATIONS_POINTER, CONFIG_PROMPT, handoffInstructions({ hasAttachments: false })));
  });

  it('dispatched children do not get AUTOMATIONS_POINTER, and roster workers get scoped handoff instructions', async () => {
    process.env.ONNI_AUTOMATIONS = '1';
    process.env.ONNI_API_URL = 'http://127.0.0.1:4321';
    delete process.env.ONNI_DISPATCH;
    try {
      const root = manager.startRun(workflow, {
        task: 'mock:monitoring manage',
        roster: { manager: { runner: 'claude' }, workers: [{ runner: 'claude', role: 'worker', maxConcurrent: 1 }] },
      });
      const deadline = Date.now() + 50_000;
      while (store.getRun(root.id)?.activity !== 'monitoring') {
        if (Date.now() > deadline) throw new Error('manager did not park');
        await new Promise((r) => setTimeout(r, 100));
      }
      writeFileSync(argsFile, '', 'utf8');
      const dispatched = await manager.dispatchFromAgent(root.id, {
        objective: 'mock:done worker task',
        backend: 'claude',
        scope: 'a.txt',
        success_criteria: 'done',
        required_evidence: 'ok',
      });
      if ('refused' in dispatched) throw new Error(dispatched.refused);
      while (!['done', 'review', 'failed', 'cancelled'].includes(store.getRun(dispatched.id)?.status ?? '')) {
        if (Date.now() > deadline) throw new Error('worker did not finish');
        await new Promise((r) => setTimeout(r, 100));
      }
      const workerPromptText = capturedSystemPrompt();
      expect(workerPromptText).not.toContain('onni automation');
      expect(workerPromptText).not.toContain('ONNI:MONITORING');
      expect(workerPromptText).not.toContain('ONNI:PR=');
      expect(workerPromptText).not.toContain('## Pasted attachments');
      expect(workerPromptText).toContain('ONNI:ASK');
      expect(workerPromptText).toContain('ONNI:DONE');
      manager.cancel(root.id);
      while ((manager.isActive(root.id) || manager.isActive(dispatched.id)) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      process.env.ONNI_DISPATCH = '0';
      delete process.env.ONNI_AUTOMATIONS;
      delete process.env.ONNI_API_URL;
    }
  }, 60_000);

  it('automations on but unreachable (headless), or opted out: no task is taught the CLI', async () => {
    delete process.env.ONNI_AUTOMATIONS;
    delete process.env.ONNI_API_URL;
    await runToEnd({ task: 'do the thing mock:done' });
    expect(capturedSystemPrompt()).not.toContain('onni automation');
    process.env.ONNI_AUTOMATIONS = '0';
    process.env.ONNI_API_URL = 'http://127.0.0.1:4321';
    try {
      await runToEnd({ task: 'do the thing mock:done' });
    } finally {
      delete process.env.ONNI_AUTOMATIONS;
      delete process.env.ONNI_API_URL;
    }
    expect(capturedSystemPrompt()).not.toContain('onni automation');
    // Two whole runs in one case: the default 5 s is one slow machine away from a timeout.
  }, 60_000);

  it('no override: the config default reaches the CLI and is echoed on the record', async () => {
    const id = await runToEnd({ task: 'do the thing' });
    const record = store.getRun(id);
    expect(record?.status).toMatch(/^(done|review)$/);
    expect(record?.systemPrompt).toBe(CONFIG_PROMPT);
    const prompt = capturedSystemPrompt();
    // Composition: extra prompt first (no skill on this step), contract last.
    expect(prompt).toBe(composeSystemPrompt(CONFIG_PROMPT, handoffInstructions({ hasAttachments: false })));
  }, 60_000);



  it('live refresh: the namer applies turn context through the mock (direct drive)', async () => {
    const record = manager.startRun(skillWorkflow, { task: '437' });
    type NamerSeam = { autoNameRun(id: string, skill: string | undefined, task: string, live?: object): Promise<void> };
    await (manager as unknown as NamerSeam).autoNameRun(record.id, 'om-auto-review-pr', '437', {
      turnText: 'fixed the watchdog race',
      diffStat: '2 files, +10 -3',
    });
    const after = store.getRun(record.id);
    expect(after?.titleSummary).toBe('437: implementing cr fixes');
    expect(after?.titleOrigin).toBe('auto');
    expect(after?.prNumber).toBe(437);
  }, 60_000);

  it('turn-end refresh skips under ONNI_DRY_RUN and when the toggle or ownership forbids it', async () => {
    type Seam = {
      maybeRefreshTitle(id: string, text: string): Promise<void>;
      lastNamerKey: Map<string, string>;
    };
    const seam = manager as unknown as Seam;
    const record = manager.startRun(skillWorkflow, { task: '437' });

    // Dry-run guard (without the ONNI_AUTONAME=1 force): no key is recorded,
    // the namer is never consulted.
    const forced = process.env.ONNI_AUTONAME;
    delete process.env.ONNI_AUTONAME;
    await seam.maybeRefreshTitle(record.id, 'made real progress on the fix');
    expect(seam.lastNamerKey.has(record.id)).toBe(false);
    process.env.ONNI_AUTONAME = forced;

    // Outside dry-run, a fast-failing fake binary guards against real spawns.
    const savedDry = process.env.ONNI_DRY_RUN;
    const savedBin = process.env.ONNI_CLAUDE_BIN;
    const savedToggle = process.env.ONNI_TITLE_UPDATES;
    delete process.env.ONNI_DRY_RUN;
    process.env.ONNI_CLAUDE_BIN = '/nonexistent/onni-test-claude';
    try {
      // Env default OFF → skip before any runner call.
      process.env.ONNI_TITLE_UPDATES = '0';
      await seam.maybeRefreshTitle(record.id, 'more progress');
      expect(seam.lastNamerKey.has(record.id)).toBe(false);

      // Toggle ON but the title is user-owned → skip.
      process.env.ONNI_TITLE_UPDATES = '1';
      store.updateRun(record.id, { title: 'Mine', titleSummary: 'Mine', titleOrigin: 'user' });
      await seam.maybeRefreshTitle(record.id, 'even more progress');
      expect(seam.lastNamerKey.has(record.id)).toBe(false);

      // Namer-owned + toggle ON → the key is recorded (the call itself fails
      // fast on the fake binary and leaves the title as-is), and the SAME
      // inputs never record twice.
      store.updateRun(record.id, { titleOrigin: 'auto' });
      await seam.maybeRefreshTitle(record.id, 'progress worth naming');
      expect(seam.lastNamerKey.get(record.id)).toContain('progress worth naming');
    } finally {
      if (savedDry === undefined) delete process.env.ONNI_DRY_RUN;
      else process.env.ONNI_DRY_RUN = savedDry;
      if (savedBin === undefined) delete process.env.ONNI_CLAUDE_BIN;
      else process.env.ONNI_CLAUDE_BIN = savedBin;
      if (savedToggle === undefined) delete process.env.ONNI_TITLE_UPDATES;
      else process.env.ONNI_TITLE_UPDATES = savedToggle;
    }
  }, 60_000);

  it('marker declarations outrank the namer (spec 2026-07-18-task-ref-markers)', async () => {
    const record = manager.startRun(skillWorkflow, { task: '437' });
    await manager.recordTurnEnd(record.id, 'Working on it.\nONNI:PR=500\nONNI:TITLE=implementing marker refs');
    let after = store.getRun(record.id);
    expect(after?.prNumber).toBe(500);
    expect(after?.titleSummary).toBe('500: implementing marker refs');
    expect(after?.titleOrigin).toBe('marker');
    // A namer answer landing later (mock: "implementing cr fixes" + pr 437)
    // must not displace the agent's own declaration.
    type NamerSeam = { autoNameRun(id: string, skill: string | undefined, task: string, live?: object): Promise<void> };
    await (manager as unknown as NamerSeam).autoNameRun(record.id, 'om-auto-review-pr', '437', {
      turnText: 'fixed the watchdog race',
      diffStat: '2 files, +10 -3',
    });
    after = store.getRun(record.id);
    expect(after?.titleSummary).toBe('500: implementing marker refs');
    expect(after?.titleOrigin).toBe('marker');
    expect(after?.prNumber).toBe(500);
  }, 60_000);

  it('mock:refs end to end: markers set the record, silence the wrong chip, and stay out of the transcript', async () => {
    const id = await runToEnd({ task: 'do the thing mock:refs mock:done' });
    // Settle window for the fire-and-forget turn-end bookkeeping.
    await new Promise((resolve) => setTimeout(resolve, 700));
    const after = store.getRun(id);
    expect(after?.prNumber).toBe(4242);
    expect(after?.issueNumber).toBe(17);
    expect(after?.titleSummary).toBe('4242: implementing marker refs');
    expect(after?.titleOrigin).toBe('marker');
    // The mock's transcript references pull/123, but the agent declared PR
    // 4242 — a contradicting candidate must NOT become the chip (the #777
    // failure class), and the created tier stays empty (nothing was created).
    expect(after?.referencedPullRequestUrl).toBeUndefined();
    expect(after?.pullRequestUrl).toBeUndefined();
    // Marker lines are protocol noise — stripped from persisted v1 text.
    const textEvents = store.readEvents(id).filter((e) => e.type === 'text');
    expect(textEvents.length).toBeGreaterThan(0);
    for (const event of textEvents) {
      expect(String(event.text)).not.toMatch(/^ONNI:(?:PR|ISSUE|TITLE)=/m);
    }
  }, 60_000);

  it('a user rename made before the namer answers is never overwritten', async () => {
    writeFileSync(argsFile, '', 'utf8');
    const record = manager.startRun(skillWorkflow, { task: '437' });
    // What PATCH /api/v1/runs/:id does, synchronously after creation:
    store.updateRun(record.id, { title: 'My name', titleSummary: 'My name', titleOrigin: 'user' });

    const terminal = new Set(['done', 'review', 'failed', 'cancelled']);
    const deadline = Date.now() + 50_000; // a loaded CI box needs far more than an idle one
    while (!terminal.has(store.getRun(record.id)?.status ?? '')) {
      if (Date.now() > deadline) throw new Error('run did not finish in time');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // Settle window for the async namer to (not) apply.
    await new Promise((resolve) => setTimeout(resolve, 700));
    const after = store.getRun(record.id);
    expect(after?.titleSummary).toBe('My name');
    expect(after?.titleOrigin).toBe('user');
  }, 60_000);

  it('override: replaces the config default in argv and in the record echo', async () => {
    const id = await runToEnd({ task: 'do the thing', systemPrompt: OVERRIDE_PROMPT });
    const record = store.getRun(id);
    expect(record?.systemPrompt).toBe(OVERRIDE_PROMPT);
    const prompt = capturedSystemPrompt();
    expect(prompt).toBe(composeSystemPrompt(OVERRIDE_PROMPT, handoffInstructions({ hasAttachments: false })));
    expect(prompt).not.toContain(CONFIG_PROMPT);
  }, 60_000);

  it('includes Pasted attachments in handoff instructions only when the run has attachments', async () => {
    await runToEnd({
      task: 'inspect attached image mock:done',
      images: [{
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        },
      }],
    });
    expect(capturedSystemPrompt()).toContain('## Pasted attachments');
  }, 60_000);

  it('sends skill identity, description, instructions, and numeric task context to the runner', async () => {
    const id = await runToEnd({ task: '432' }, skillWorkflow);
    const record = store.getRun(id);

    expect(record?.title).toBe('432: /om-auto-review-pr');
    // Step-0 extraction persisted the reference (skill-hint → PR).
    expect(record?.prNumber).toBe(432);
    // The fire-and-forget namer replaces the heuristic with the mock's short
    // title (task auto-naming spec) — async, so poll for it.
    const deadline = Date.now() + 15_000;
    while (store.getRun(id)?.titleSummary !== '432: implementing cr fixes') {
      if (Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const named = store.getRun(id);
    expect(named?.titleSummary).toBe('432: implementing cr fixes');
    expect(named?.titleOrigin).toBe('auto');

    const skillPrompt = skillSystemPrompt({
      name: 'om-auto-review-pr',
      description: SKILL_DESCRIPTION,
      body: SKILL_BODY,
      // The runner passes the full discovered skill, so the prompt carries the
      // absolute path of the installed copy (read from the MAIN repo even in a
      // worktree). Mirror that here so the expected prompt matches.
      path: join(repoRoot, '.ai/skills/om-auto-review-pr/SKILL.md'),
      source: 'ai',
    });
    expect(capturedSystemPrompt()).toBe(
      composeSystemPrompt(skillPrompt, CONFIG_PROMPT, handoffInstructions({ hasAttachments: false })),
    );

    // The mock writes the actual first user message it received into the run
    // worktree, proving the argument is still the runner's user prompt rather
    // than being swallowed by title construction.
    const worktreePath = record?.worktreePath;
    if (!worktreePath) throw new Error('run did not create its worktree');
    expect(readFileSync(join(worktreePath, 'notes.md'), 'utf8')).toContain(': 432\n');
  }, 60_000);

  it('writes the per-task handoff journal and keeps its contract across a continuation', async () => {
    const id = await runToEnd({ task: 'do the thing' });
    const expected = composeSystemPrompt(CONFIG_PROMPT, handoffInstructions({ hasAttachments: false }));
    expect(capturedSystemPrompt()).toBe(expected);
    expect(capturedSystemPrompt()).toContain('ONNI_HANDOFF_FILE');
    expect(capturedSystemPrompt()).toContain('ONNI:DONE');
    // The still-working marker rides in the same handoff contract (#490).
    expect(capturedSystemPrompt()).toContain('ONNI:MONITORING');
    // The task-reference markers too (spec 2026-07-18-task-ref-markers).
    expect(capturedSystemPrompt()).toContain('ONNI:PR=<number>');
    expect(capturedSystemPrompt()).toContain('ONNI:ISSUE=<number>');
    expect(capturedSystemPrompt()).toContain('ONNI:TITLE=');
    expect(readFileSync(join(repoRoot, '.ai/onni/runs', `${id}.handoff.md`), 'utf8')).toContain(
      'mock: implemented the change',
    );

    expect(manager.continueRun(id, { text: 'continue' })).toEqual({ ok: true });
    const deadline = Date.now() + 50_000; // a loaded CI box needs far more than an idle one
    while (readFileSync(argsFile, 'utf8').trim().split('\n').length < 2) {
      if (Date.now() > deadline) throw new Error('continuation did not start in time');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(capturedSystemPrompt(1)).toBe(expected);
  }, 60_000);
});
