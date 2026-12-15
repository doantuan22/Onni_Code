import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import type { UiEvent } from './ui-events.ts';
import {
  COMMANDCODE_AUTH_FAILURE_MESSAGE,
  commandcodeToolKind,
  commandcodeToolName,
  commandcodeToolTitle,
  createCommandCodeUiState,
  isCommandCodeAuthFailure,
  mapCommandCodeFrame,
  type CommandCodeUiMapperState,
} from './commandcode-ui-mapper.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, '__fixtures__', 'commandcode');

/** Replay a transcript exactly as the runner drives the mapper: every frame, both directions, in
 *  wire order (the header line is metadata, not wire). */
function replay(fixture: string): UiEvent[] {
  const lines = readFileSync(join(FIXTURES, `${fixture}.ndjson`), 'utf8').trim().split('\n');
  let state: CommandCodeUiMapperState = createCommandCodeUiState();
  const events: UiEvent[] = [];
  for (const line of lines) {
    const value = JSON.parse(line) as Record<string, unknown>;
    if ('fixture' in value) continue;
    const mapped = mapCommandCodeFrame(value, state);
    state = mapped.state;
    events.push(...mapped.events);
  }
  // Round-trip: these events get persisted as NDJSON, so a stray `undefined` must fail here.
  return JSON.parse(JSON.stringify(events)) as UiEvent[];
}

const FIXTURE_NAMES = readdirSync(FIXTURES)
  .filter((file) => file.endsWith('.ndjson'))
  .map((file) => file.replace(/\.ndjson$/, ''))
  .sort();

function items(events: UiEvent[]) {
  return events.flatMap((e) =>
    e.type === 'item.started' || e.type === 'item.updated' || e.type === 'item.completed' ? [e.item] : []);
}

describe('command-code acp → v2 golden fixtures (live captures, 1.96.2)', () => {
  it('has a fixture for every scenario that was captured', () => {
    expect(FIXTURE_NAMES).toEqual(['auth-required', 'failed-tool', 'subagent', 'tool-lifecycle']);
  });

  for (const name of FIXTURE_NAMES) {
    it(`maps ${name} exactly`, () => {
      const expected = JSON.parse(readFileSync(join(FIXTURES, `${name}.expected.json`), 'utf8')) as UiEvent[];
      expect(replay(name)).toStrictEqual(expected);
    });

    it(`${name}: the header cites the CLI version and the wire source`, () => {
      const header = JSON.parse(readFileSync(join(FIXTURES, `${name}.ndjson`), 'utf8').split('\n')[0]!) as {
        fixture?: { cli?: string; docs?: string; record?: string; source?: string };
      };
      expect(header.fixture?.cli).toContain('command-code 1.96.2');
      expect(header.fixture?.docs).toContain('agentclientprotocol.com');
      expect(header.fixture?.record).toBe('packages/work/src/core/__fixtures__/commandcode/README.md');
      expect(header.fixture?.source).toMatch(/^LIVE capture/);
    });

    it(`${name}: no machine-specific path or user name leaked into the transcript`, () => {
      const text = readFileSync(join(FIXTURES, `${name}.ndjson`), 'utf8');
      expect(text).not.toMatch(/tuan0|doant/);
    });
  }

  it('reads a tool from its title prefix and follows pending → running → completed', () => {
    const tools = items(replay('tool-lifecycle')).filter((i) => i.kind === 'tool');
    expect(new Set(tools.map((t) => (t.kind === 'tool' ? t.name : '')))).toEqual(new Set(['read', 'write']));
    for (const name of ['read', 'write']) {
      const statuses = tools.flatMap((t) => (t.kind === 'tool' && t.name === name ? [t.status] : []));
      expect(statuses[0]).toBe('pending');
      expect(statuses).toContain('running');
      expect(statuses.at(-1)).toBe('completed');
    }
  });

  it('carries the ACP diff content on the write call and the tool output in the result', () => {
    const writes = items(replay('tool-lifecycle')).filter((i) => i.kind === 'tool' && i.name === 'write');
    expect(writes.at(-1)).toMatchObject({
      toolKind: 'edit',
      title: 'Write: /work/repo/out.txt',
      diffs: [{ path: '/work/repo/out.txt', oldText: null, newText: 'done' }],
    });
    const reads = items(replay('tool-lifecycle')).filter((i) => i.kind === 'tool' && i.name === 'read');
    expect(reads.at(-1)).toMatchObject({ output: 'Read 1/1 file, 1 line\n1: hello from probe' });
  });

  it('carries the agent_thought_chunk stream as a non-empty reasoning item', () => {
    const reasoning = items(replay('failed-tool')).filter((i) => i.kind === 'reasoning');
    expect(reasoning.length).toBeGreaterThan(0);
    expect(reasoning.some((i) => i.kind === 'reasoning' && i.text.trim() !== '')).toBe(true);
  });

  it('maps a failed tool update to a failed tool item carrying the CLI error text', () => {
    const events = replay('failed-tool');
    const failed = items(events).filter((i) => i.kind === 'tool' && i.status === 'failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      name: 'read',
      error: expect.stringContaining('File not found or not readable'),
    });
    expect(items(events).filter((i) => i.kind === 'tool' && i.status === 'completed')).toHaveLength(0);
  });

  it('maps the agent tool to a task-kind item titled by its description', () => {
    const tasks = items(replay('subagent')).filter((i) => i.kind === 'tool' && i.toolKind === 'task');
    expect(tasks).toHaveLength(3);
    const completed = tasks.at(-1);
    expect(completed).toMatchObject({
      name: 'agent',
      toolKind: 'task',
      title: 'Agent: Reply OK',
      status: 'completed',
    });
  });

  it('maps the standard prompt usage and stopReason', () => {
    const events = replay('tool-lifecycle');
    expect(events).toContainEqual(expect.objectContaining({
      type: 'usage.updated',
      usage: expect.objectContaining({ input: 56094, output: 174, total: 56268, cacheRead: 45056 }),
    }));
    const completed = events.find((e) => e.type === 'turn.completed');
    expect(completed).toMatchObject({
      stopReason: 'end_turn',
      usage: expect.objectContaining({ input: 56094, output: 174 }),
    });
  });

  it('states the auth failure the way the server latches on', () => {
    expect(replay('auth-required')).toEqual([
      { type: 'session.error', message: COMMANDCODE_AUTH_FAILURE_MESSAGE, fatal: true },
    ]);
  });
});

describe('commandcodeToolName', () => {
  it('maps the CLI title labels to backend tool names', () => {
    expect(commandcodeToolName({ title: 'Read: /work/repo/a.txt', kind: 'read' })).toBe('read');
    expect(commandcodeToolName({ title: 'Write: /work/repo/a.txt', kind: 'edit' })).toBe('write');
    expect(commandcodeToolName({ title: 'Edit: /work/repo/a.txt', kind: 'edit' })).toBe('edit');
    expect(commandcodeToolName({ title: 'Shell: npm test', kind: 'execute' })).toBe('shell');
    expect(commandcodeToolName({ title: 'Search: foo', kind: 'search', rawInput: { pattern: 'foo' } })).toBe('grep');
    expect(commandcodeToolName({ title: 'Search: bar', kind: 'search', rawInput: { query: 'bar' } })).toBe('web_search');
    expect(commandcodeToolName({ title: 'Fetch: https://x.test', kind: 'fetch', rawInput: { url: 'https://x.test' } })).toBe('web_fetch');
  });

  it('keeps a bare tool name as-is and falls back to the ACP kind, then `tool`', () => {
    expect(commandcodeToolName({ title: 'agent', kind: 'other' })).toBe('agent');
    expect(commandcodeToolName({ title: 'search_tools', kind: 'other' })).toBe('search_tools');
    expect(commandcodeToolName({ title: 'Reading files', kind: 'read' })).toBe('read');
    expect(commandcodeToolName({})).toBe('tool');
  });
});

describe('commandcodeToolKind and commandcodeToolTitle', () => {
  it('maps the agent tool to `task` and leaves ordinary kinds to ACP', () => {
    expect(commandcodeToolKind('agent')).toBe('task');
    expect(commandcodeToolKind('read')).toBeUndefined();
    expect(commandcodeToolKind('activate_skill')).toBe('skill');
  });

  it('titles an agent spawn from its description and keeps the wire title otherwise', () => {
    expect(commandcodeToolTitle({ rawInput: { description: 'Reply OK' } }, 'agent')).toBe('Agent: Reply OK');
    expect(commandcodeToolTitle({ rawInput: { subagent_type: 'general' } }, 'agent')).toBe('Agent: general');
    expect(commandcodeToolTitle({}, 'agent')).toBeUndefined();
    expect(commandcodeToolTitle({ rawInput: { description: 'x' } }, 'read')).toBeUndefined();
  });
});

describe('isCommandCodeAuthFailure', () => {
  it('recognizes the live wording and its prose variants', () => {
    expect(isCommandCodeAuthFailure('Not authenticated. Run `cmd login` in a terminal first.')).toBe(true);
    expect(isCommandCodeAuthFailure('Authentication required')).toBe(true);
    expect(isCommandCodeAuthFailure('401 Unauthorized')).toBe(true);
  });

  it('leaves unrelated failures alone', () => {
    expect(isCommandCodeAuthFailure('File not found')).toBe(false);
    expect(isCommandCodeAuthFailure('rate limit exceeded')).toBe(false);
  });
});
