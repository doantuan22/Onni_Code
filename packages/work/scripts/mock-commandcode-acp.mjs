#!/usr/bin/env node
/**
 * An offline stand-in for `command-code acp`, so `ONNI_DRY_RUN=1` never reaches a model provider
 * — the same role `mock-cline-acp.mjs` plays for its runner.
 *
 * It speaks the frames the real CLI spoke on a live 1.96.2 session
 * (`src/core/__fixtures__/commandcode/README.md`): the `initialize` capabilities are the real
 * ones, `session/new` answers the real five modes and the model catalog, a tool call is titled
 * `Read: <path>` and goes `pending` → `in_progress` → `completed`, and `session/prompt` answers
 * with the standard `usage` object. An unauthenticated `session/new` answers the real `-32000
 * "Not authenticated. Run \`cmd login\` in a terminal first."`.
 *
 * Deliberately small: enough to prove the transport, the session lifecycle, follow-ups, cancel,
 * resume and the empty-turn failure end to end. It is not a Command Code simulator.
 */
import { writeFileSync } from 'node:fs';
import readline from 'node:readline';

const SESSION_ID = '1700000000000_mockCC_acp';
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const answer = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
const update = (sessionId, body) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: body } });

let turn = 0;
let cancelled = false;
let currentMode = 'default';
/** Set by ONNI_MOCK_COMMANDCODE_UNAUTHENTICATED=1, so the auth path is testable offline. */
const unauthenticated = process.env.ONNI_MOCK_COMMANDCODE_UNAUTHENTICATED === '1';
/** Set by ONNI_MOCK_COMMANDCODE_EMPTY_TURN=1: a prompt answered `end_turn` with no frame at all. */
const emptyTurn = process.env.ONNI_MOCK_COMMANDCODE_EMPTY_TURN === '1';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// So the runner test can assert the exact flags the runner spawned with, without a real CLI.
if (process.env.ONNI_MOCK_COMMANDCODE_ARGS_FILE) {
  writeFileSync(process.env.ONNI_MOCK_COMMANDCODE_ARGS_FILE, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
}

const MODES = {
  currentModeId: 'default',
  availableModes: [
    { id: 'default', name: 'Standard', description: 'Ask before running tools that change anything.' },
    { id: 'auto-accept', name: 'Accept Edits', description: 'Auto-accept file edits; still ask for riskier actions.' },
    { id: 'plan', name: 'Plan', description: 'Research and plan only — no edits or commands.' },
    { id: 'dont-ask', name: "Don't Ask", description: 'Run without prompting, keeping the safety rails on.' },
    { id: 'bypass', name: 'Bypass Permissions', description: 'Skip every permission check (use with care).' },
  ],
};

async function handle(frame) {
  const { id, method, params } = frame;

  if (method === 'initialize') {
    answer(id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { audio: false, image: true, embeddedContext: true },
        mcpCapabilities: { http: true, sse: false },
        sessionCapabilities: { list: {}, resume: {}, close: {} },
      },
      authMethods: [{ id: 'command-code-cli', name: 'Command Code CLI login', description: 'Sign in once with `cmd login` in a terminal; this session reuses that account.' }],
      agentInfo: { name: 'Command Code', version: 'mock (ONNI_DRY_RUN=1)' },
    });
    return;
  }

  if (method === 'session/new') {
    if (unauthenticated) {
      fail(id, -32000, 'Not authenticated. Run `cmd login` in a terminal first.');
      return;
    }
    answer(id, {
      sessionId: SESSION_ID,
      modes: MODES,
      models: {
        currentModelId: 'deepseek/deepseek-v4.1-flash',
        availableModels: [
          { modelId: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', description: 'V4.1 hybrid-attention reasoning with vision (default)' },
          { modelId: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', description: 'best combo of speed & intelligence' },
          { modelId: 'openai/gpt-6.3-astra', name: 'GPT-6.3 Astra', description: 'OpenAI flagship for complex coding' },
        ],
      },
    });
    return;
  }

  if (method === 'session/load') {
    answer(id, { modes: MODES });
    update(params?.sessionId ?? SESSION_ID, { sessionUpdate: 'available_commands_update', availableCommands: [] });
    return;
  }

  if (method === 'session/set_model' || method === 'session/set_mode') {
    if (method === 'session/set_mode' && typeof params?.modeId === 'string') {
      currentMode = params.modeId;
      update(params?.sessionId ?? SESSION_ID, { sessionUpdate: 'current_mode_update', currentModeId: params.modeId });
    }
    answer(id, {});
    return;
  }

  if (method === 'session/cancel') {
    cancelled = true;
    return;
  }

  if (method === 'session/prompt') {
    if (process.env.ONNI_MOCK_COMMANDCODE_EXIT_MID_TURN === '1') process.exit(0);
    if (process.env.ONNI_MOCK_COMMANDCODE_PROMPT_HANGS === '1') return;
    turn += 1;
    cancelled = false;
    const sessionId = params?.sessionId ?? SESSION_ID;
    const text = (params?.prompt ?? [])
      .filter((block) => block?.type === 'text')
      .map((block) => block.text)
      .join('\n');

    if (emptyTurn) {
      answer(id, { stopReason: 'end_turn' });
      return;
    }

    if (text.includes('mock:split-marker')) {
      for (const chunk of ['ONNI:D', 'ONE']) {
        update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } });
      }
      answer(id, { stopReason: 'end_turn', usage: { totalTokens: 16, inputTokens: 10, outputTokens: 6, cachedReadTokens: 0, cachedWriteTokens: 0 } });
      return;
    }

    update(sessionId, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Reading the requested file first.' },
    });

    const toolCallId = `call_mock_${turn}`;
    update(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: 'Read: /work/repo/hello.txt',
      kind: 'read',
      status: 'pending',
      rawInput: { file_path: '/work/repo/hello.txt' },
      locations: [{ path: '/work/repo/hello.txt' }],
    });
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress' });

    await sleep(20);
    if (cancelled) {
      answer(id, { stopReason: 'cancelled' });
      return;
    }

    update(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'Read 1/1 file, 1 line\n1: hello' } }],
    });
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `[ONNI_DRY_RUN] Command Code mock answering turn ${turn} [mode:${currentMode}]: ${text.slice(0, 120)}` },
    });
    update(sessionId, {
      sessionUpdate: 'usage_update',
      used: 120,
      size: 1_000_000,
      cost: { amount: 0.001, currency: 'USD' },
    });
    answer(id, { stopReason: 'end_turn', usage: { totalTokens: 128, inputTokens: 120, outputTokens: 8, cachedReadTokens: 0, cachedWriteTokens: 0 } });
    return;
  }

  if (id !== undefined && method) fail(id, -32601, `Method not found: ${method}`);
}

for await (const line of readline.createInterface({ input: process.stdin })) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  let frame;
  try {
    frame = JSON.parse(trimmed);
  } catch {
    continue;
  }
  void handle(frame);
}
