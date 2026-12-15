import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AgentEvent, AgentSession } from './agent-runner.ts';
import { createRunner } from './runner-factory.ts';
import { COMMANDCODE_AUTH_FAILURE_MESSAGE, COMMANDCODE_EMPTY_TURN_MESSAGE } from './commandcode-ui-mapper.ts';
import { CommandCodeAcpRunner, buildCommandCodeArgs, commandcodeExitMessage } from './commandcode-acp-runner.ts';
import type { UiEvent } from './ui-events.ts';

/**
 * The `commandcode` runner over the bundled `scripts/mock-commandcode-acp.mjs`, whose frames mirror
 * the wire recorded live from `command-code acp` 1.96.2 (`__fixtures__/commandcode/README.md`).
 */
const MOCK = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'mock-commandcode-acp.mjs');

let cwd: string;
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'onni-commandcode-run-')));
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function collect() {
  const events: AgentEvent[] = [];
  const ui: UiEvent[] = [];
  return { events, ui, onEvent: (e: AgentEvent) => events.push(e), onUiEvent: (e: UiEvent) => ui.push(e) };
}

function waitFor(predicate: () => boolean, ms = 10_000): Promise<void> {
  return new Promise((resolveWait, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolveWait();
      if (Date.now() - started > ms) return reject(new Error('timed out waiting'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

describe('buildCommandCodeArgs', () => {
  it('starts the ACP server without auto-update, and never opts into bypass flags', () => {
    expect(buildCommandCodeArgs()).toEqual(['--no-auto-update', 'acp']);
    for (const flag of ['--yolo', '--dangerously-skip-permissions', '--permission-mode', '--accept-edits']) {
      expect(buildCommandCodeArgs()).not.toContain(flag);
    }
  });
});

describe('commandcodeExitMessage', () => {
  it('translates an authentication failure into the line the server latches on', () => {
    expect(commandcodeExitMessage(1, 'Not authenticated. Run `cmd login` in a terminal first.')).toBe(
      COMMANDCODE_AUTH_FAILURE_MESSAGE,
    );
  });

  it('otherwise reports the code and the tail of stderr, inventing no exit-code meanings', () => {
    expect(commandcodeExitMessage(7, 'line one\nline two')).toBe('Command Code CLI exited with code 7 — line one | line two');
    expect(commandcodeExitMessage(null, '')).toBe('Command Code CLI exited with code null');
  });

  it('says a mid-turn exit dropped the prompt, so a code 0 does not read as success', () => {
    expect(commandcodeExitMessage(0, '', true)).toBe(
      'Command Code CLI quit mid-turn without answering the prompt (exit code 0)',
    );
  });
});

describe('CommandCodeAcpRunner — one turn over the mock', () => {
  const saved = process.env.ONNI_DRY_RUN;
  afterEach(() => {
    if (saved === undefined) delete process.env.ONNI_DRY_RUN;
    else process.env.ONNI_DRY_RUN = saved;
  });

  it('ONNI_DRY_RUN=1 swaps in the bundled mock and streams both protocols to one done', async () => {
    process.env.ONNI_DRY_RUN = '1';
    const argsFile = join(cwd, 'args.json');
    const c = collect();
    const session = new CommandCodeAcpRunner().startSession(
      {
        userPrompt: 'fix the login redirect',
        systemPrompt: 'Be terse.',
        cwd,
        model: 'deepseek/deepseek-v4.1-flash',
        env: { ONNI_MOCK_COMMANDCODE_ARGS_FILE: argsFile },
      },
      c.onEvent,
      { autoEndAfterFirstTurn: true, onUiEvent: c.onUiEvent },
    );
    const result = await session.result;

    const types = c.events.map((e) => e.type);
    expect(types).toContain('session');
    expect(types).toContain('text');
    expect(types).toContain('tool-call');
    expect(types).toContain('tool-result');
    expect(types).toContain('token-usage');
    expect(types.filter((t) => t === 'turn-end')).toHaveLength(1);
    expect(types.filter((t) => t === 'done')).toHaveLength(1);
    expect(types).not.toContain('error');
    expect(result.tokensUsed).toBe(128);
    // The system prompt rides in the first message (ACP has no native channel), so the mock echoes it.
    expect(result.text).toContain('Be terse.');
    expect(result.text).toContain('fix the login redirect');
    // The runner switches the session into Command Code's `bypass` mode after session/new.
    expect(result.text).toContain('[mode:bypass]');
    expect(result.sessionId).toBe('1700000000000_mockCC_acp');

    const spawned = JSON.parse(readFileSync(argsFile, 'utf8')) as { argv: string[]; cwd: string };
    expect(spawned.argv).toEqual(['--no-auto-update', 'acp']);
    expect(spawned.cwd).toBe(cwd);

    expect(c.ui.slice(0, 2).map((e) => e.type)).toEqual(['session.started', 'turn.started']);
    expect(c.ui).toContainEqual(expect.objectContaining({ type: 'session.started', backend: 'commandcode', cwd }));
    expect(c.ui).toContainEqual(expect.objectContaining({ type: 'turn.completed', stopReason: 'end_turn' }));
    expect(c.ui.at(-1)).toEqual({ type: 'session.ended', reason: 'end_turn' });
  });

  it('marks the later chunks of one streamed message as continuations', async () => {
    process.env.ONNI_DRY_RUN = '1';
    const c = collect();
    await new CommandCodeAcpRunner().startSession({ userPrompt: 'mock:split-marker', cwd }, c.onEvent, {
      autoEndAfterFirstTurn: true,
      onUiEvent: c.onUiEvent,
    }).result;

    const texts = c.events.filter((e) => e.type === 'text');
    const marker = texts.findIndex((e) => e.text === 'ONNI:D');
    expect(texts[marker]).not.toHaveProperty('continuation');
    expect(texts[marker + 1]).toEqual({ type: 'text', text: 'ONE', continuation: true });
  });

  it('names a tool from its title prefix and follows pending → running → completed', async () => {
    process.env.ONNI_DRY_RUN = '1';
    const c = collect();
    await new CommandCodeAcpRunner().startSession({ userPrompt: 'go', cwd }, c.onEvent, {
      autoEndAfterFirstTurn: true,
      onUiEvent: c.onUiEvent,
    }).result;

    const tools = c.ui.flatMap((e) => (e.type === 'item.started' && e.item.kind === 'tool' ? [e.item.name] : []));
    expect(tools).toEqual(['read']);
    const statuses = c.ui.flatMap((e) =>
      (e.type === 'item.started' || e.type === 'item.updated' || e.type === 'item.completed') && e.item.kind === 'tool'
        ? [e.item.status]
        : []);
    expect(statuses[0]).toBe('pending');
    expect(statuses).toContain('running');
    expect(statuses.at(-1)).toBe('completed');
  });

  it('is what the factory builds for `commandcode` — never Claude by fallthrough', () => {
    expect(createRunner('commandcode')).toBeInstanceOf(CommandCodeAcpRunner);
    expect(createRunner('commandcode').backend).toBe('commandcode');
  });
});

describe('CommandCodeAcpRunner — failures and the empty turn', () => {
  const saved = process.env.ONNI_DRY_RUN;
  afterEach(() => {
    if (saved === undefined) delete process.env.ONNI_DRY_RUN;
    else process.env.ONNI_DRY_RUN = saved;
  });

  it('fails a turn that ended with no text and no tool call, instead of settling it as done', async () => {
    const c = collect();
    const session = new CommandCodeAcpRunner({ bin: MOCK }).startSession(
      { userPrompt: 'go', cwd, env: { ONNI_MOCK_COMMANDCODE_EMPTY_TURN: '1' } },
      c.onEvent,
      { autoEndAfterFirstTurn: true, onUiEvent: c.onUiEvent },
    );
    await session.result;

    expect(c.events).toContainEqual({ type: 'error', message: COMMANDCODE_EMPTY_TURN_MESSAGE });
    expect(c.ui.at(-1)).toEqual({ type: 'session.ended', reason: 'error' });
  });

  it('does not call a turn empty when onni itself ended the session', async () => {
    const c = collect();
    const session = new CommandCodeAcpRunner({ bin: MOCK }).startSession(
      { userPrompt: 'go', cwd, env: { ONNI_MOCK_COMMANDCODE_PROMPT_HANGS: '1' } },
      c.onEvent,
      { onUiEvent: c.onUiEvent },
    );
    await waitFor(() => c.ui.some((e) => e.type === 'turn.started'));
    session.end();
    await session.result;

    expect(c.events.filter((e) => e.type === 'error')).toEqual([]);
    expect(c.ui.filter((e) => e.type === 'session.error')).toEqual([]);
  });

  it('surfaces an unauthenticated agent as a fatal, actionable session error', async () => {
    const c = collect();
    const session = new CommandCodeAcpRunner({ bin: MOCK }).startSession(
      { userPrompt: 'go', cwd, env: { ONNI_MOCK_COMMANDCODE_UNAUTHENTICATED: '1' } },
      c.onEvent,
      { onUiEvent: c.onUiEvent },
    );
    await session.result;

    expect(c.events).toContainEqual({ type: 'error', message: COMMANDCODE_AUTH_FAILURE_MESSAGE });
    expect(c.ui).toContainEqual({ type: 'session.error', message: COMMANDCODE_AUTH_FAILURE_MESSAGE, fatal: true });
    expect(c.ui.at(-1)).toEqual({ type: 'session.ended', reason: 'error' });
  });

  it('a CLI that quits cleanly mid-turn on its own says the prompt went unanswered', async () => {
    const c = collect();
    const session = new CommandCodeAcpRunner({ bin: MOCK }).startSession(
      { userPrompt: 'go', cwd, env: { ONNI_MOCK_COMMANDCODE_EXIT_MID_TURN: '1' } },
      c.onEvent,
      { onUiEvent: c.onUiEvent },
    );
    await session.result;
    expect(c.events).toContainEqual({
      type: 'error',
      message: 'Command Code CLI quit mid-turn without answering the prompt (exit code 0)',
    });
  });

  it('reports a missing binary as an install instruction, never as a silent no-op', async () => {
    const session = new CommandCodeAcpRunner({ bin: join(cwd, 'definitely-not-commandcode') }).startSession(
      { userPrompt: 'go', cwd },
      () => {},
      { autoEndAfterFirstTurn: true },
    );
    await expect(session.result).rejects.toThrow(/not found on PATH.*npm i -g command-code/s);
  });

  it('times out, kills the child, and says so', async () => {
    const c = collect();
    const session = new CommandCodeAcpRunner({ bin: MOCK, timeoutMs: 1 }).startSession({ userPrompt: 'go', cwd }, c.onEvent, {
      onUiEvent: c.onUiEvent,
    });
    await session.result;
    expect(c.events.some((e) => e.type === 'error' && /timed out/.test(e.message))).toBe(true);
    expect(session.open).toBe(false);
  });
});

describe('CommandCodeAcpRunner — session lifecycle', () => {
  it('queues a follow-up behind the in-flight ACP turn without claiming a receipt', async () => {
    const c = collect();
    let session!: AgentSession;
    let followUpAccepted: boolean | undefined;
    let turnEnds = 0;
    let resolveTwoTurns!: () => void;
    const twoTurnsEnded = new Promise<void>((resolve) => {
      resolveTwoTurns = resolve;
    });

    session = new CommandCodeAcpRunner({ bin: MOCK }).startSession(
      { userPrompt: 'first', cwd },
      (event) => {
        c.events.push(event);
        if (event.type === 'tool-call' && followUpAccepted === undefined) {
          followUpAccepted = session.sendMessage([{ type: 'text', text: 'manager direction' }]);
        }
        if (event.type === 'turn-end' && ++turnEnds === 2) resolveTwoTurns();
      },
      { onUiEvent: c.onUiEvent },
    );

    try {
      expect(session.sendMessageWithReceipt).toBeUndefined();
      await twoTurnsEnded;
      expect(followUpAccepted).toBe(true);
      expect(c.events.some((event) => event.type === 'text' && event.text.includes('Command Code mock answering turn 2'))).toBe(true);
      expect(c.ui.filter((event) => event.type === 'turn.started')).toHaveLength(2);
    } finally {
      session.end();
      await session.result;
    }
  });

  it('keeps the same ACP session across a follow-up, in order', async () => {
    const c = collect();
    const session = new CommandCodeAcpRunner({ bin: MOCK }).startSession({ userPrompt: 'first', cwd }, c.onEvent, {
      onUiEvent: c.onUiEvent,
    });
    await waitFor(() => c.events.filter((e) => e.type === 'turn-end').length === 1);
    expect(session.sendMessage([{ type: 'text', text: 'second' }])).toBe(true);
    await waitFor(() => c.events.filter((e) => e.type === 'turn-end').length === 2);
    session.end();
    const result = await session.result;

    expect(c.ui.filter((e) => e.type === 'session.started')).toHaveLength(1);
    expect(c.ui.filter((e) => e.type === 'turn.started').map((e) => e.type === 'turn.started' && e.turnId))
      .toEqual(['turn_1', 'turn_2']);
    expect(result.text).toContain('turn 2');
  });

  it('refuses a message once the session is closed', async () => {
    const c = collect();
    const session = new CommandCodeAcpRunner({ bin: MOCK }).startSession({ userPrompt: 'hi', cwd }, c.onEvent, {
      autoEndAfterFirstTurn: true,
    });
    await session.result;
    expect(session.open).toBe(false);
    expect(session.sendMessage([{ type: 'text', text: 'too late' }])).toBe(false);
  });

  it('resumes an existing session with session/load instead of minting a new one', async () => {
    const c = collect();
    const session = new CommandCodeAcpRunner({ bin: MOCK }).startSession(
      { userPrompt: 'continue', cwd, resume: true, sessionId: '7a1f6c4e-0000-4000-8000-000000000099' },
      c.onEvent,
      { autoEndAfterFirstTurn: true, onUiEvent: c.onUiEvent },
    );
    const result = await session.result;

    expect(result.sessionId).toBe('7a1f6c4e-0000-4000-8000-000000000099');
    expect(c.events).toContainEqual({ type: 'session', sessionId: '7a1f6c4e-0000-4000-8000-000000000099' });
    expect(c.events.some((e) => e.type === 'note' && e.message.includes('could not resume'))).toBe(false);
  });

  it('cancel settles the turn as cancelled and leaves a usable result', async () => {
    const c = collect();
    const session = new CommandCodeAcpRunner({ bin: MOCK }).startSession({ userPrompt: 'long job', cwd }, c.onEvent, {
      onUiEvent: c.onUiEvent,
    });
    await waitFor(() => c.ui.some((e) => e.type === 'item.started' && e.item.kind === 'tool'));
    session.interrupt();
    await session.result;

    const completed = c.ui.filter((e) => e.type === 'turn.completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ stopReason: 'cancelled' });
    expect(c.events.filter((e) => e.type === 'error')).toEqual([]);
  });
});
