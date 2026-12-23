import { describe, expect, it } from 'vitest';
import type { DispatchPeek, DispatchPeekEntry } from '@onni/contract';
import { dispatchPeekDiffSchema, dispatchPeekTranscriptSchema, PEEK_DIFF_MAX_BYTES, PEEK_TRANSCRIPT_PAGE_MAX_BYTES } from '@onni/contract';
import type { RunEvent } from '../runs/store.ts';
import { formatPeek, lastAssistantTranscriptMessage, orderPeekCandidates, peekTail, peekTranscript, quietMinutesOf, searchTranscript } from './peek.ts';

const event = (seq: number, patch: Record<string, unknown>, ts = '2026-11-03T10:00:00.000Z'): RunEvent =>
  ({ seq, ts, type: 'note', ...patch }) as RunEvent;

const entry = (patch: Partial<DispatchPeekEntry> = {}): DispatchPeekEntry => ({
  id: 'abcd1234-0000',
  title: 'A worker',
  status: 'running',
  tokensUsed: 0,
  files: [],
  filesOmitted: 0,
  filesState: 'ok',
  quietMinutes: 0,
  tail: [],
  tailTruncated: false,
  ...patch,
});

describe('peekTail', () => {
  it('shows one line per event from the whitelist, newest last', () => {
    const { lines, truncated } = peekTail([
      event(1, { text: 'first   line\nwrapped' }),
      event(2, { message: 'second' }),
      event(3, { type: 'tool', tool: 'Bash' }),
      event(4, { title: 'fourth' }),
    ]);
    expect(lines).toEqual(['first line wrapped', 'second', 'fourth']);
    expect(truncated).toBe(false);
  });

  it('caps lines, characters per line and total characters — dropping the OLDEST', () => {
    const events = Array.from({ length: 10 }, (_, i) => event(i, { text: `${i}:${'x'.repeat(50)}` }));
    const capped = peekTail(events, { maxLines: 3, maxCharsPerLine: 10, maxChars: 100 });
    expect(capped.lines).toHaveLength(3);
    expect(capped.lines.at(-1)).toBe('9:xxxxxxxx');
    expect(capped.truncated).toBe(true);
    const byChars = peekTail(events, { maxLines: 10, maxCharsPerLine: 60, maxChars: 30 });
    expect(byChars.lines.join('\n').length).toBeLessThanOrEqual(30);
    expect(byChars.truncated).toBe(true);
  });

  it('redacts before measuring, so a secret can never ride along uncut', () => {
    const secret = 'ghp_live_SECRET_VALUE_1234567890';
    const { lines } = peekTail([event(1, { text: `token is ${secret}` })], {
      redact: (line) => line.replace(secret, '[redacted]'),
    });
    expect(lines.join('\n')).not.toContain(secret);
    expect(lines.join('\n')).toContain('[redacted]');
  });

  it('is empty rather than invented when there is nothing to show', () => {
    expect(peekTail([])).toEqual({ lines: [], truncated: false });
    expect(peekTail([event(1, { type: 'tool' })])).toEqual({ lines: [], truncated: false });
  });
});

describe('quietMinutesOf', () => {
  it('measures silence from the newest event, and says nothing when there is none', () => {
    const now = Date.parse('2026-11-03T10:07:00.000Z');
    expect(quietMinutesOf([event(1, {}, '2026-11-03T10:00:00.000Z')], now)).toBe(7);
    expect(quietMinutesOf([], now)).toBeNull();
    // A clock skew is not negative silence.
    expect(quietMinutesOf([event(1, {}, '2026-11-03T10:30:00.000Z')], now)).toBe(0);
  });
});

describe('orderPeekCandidates', () => {
  it('lists live workers first, then settled ones, oldest first, and counts what it hides', () => {
    const runs = [
      { id: 'done-1', status: 'done', createdAt: '2026-11-03T09:00:00Z' },
      { id: 'run-1', status: 'running', createdAt: '2026-11-03T10:00:00Z' },
      { id: 'queued-1', status: 'queued', createdAt: '2026-11-03T09:30:00Z' },
      { id: 'done-2', status: 'failed', createdAt: '2026-11-03T08:00:00Z' },
    ];
    const { chosen, omitted } = orderPeekCandidates(runs, 3);
    expect(chosen.map((run) => run.id)).toEqual(['queued-1', 'run-1', 'done-2']);
    expect(omitted).toBe(1);
  });
});

describe('formatPeek', () => {
  const peek = (workers: DispatchPeekEntry[], workersOmitted = 0): DispatchPeek => ({ workers, workersOmitted });

  it('prints a compact block: state, cost, quiet time, step, branch and files', () => {
    const text = formatPeek(peek([entry({
      runner: 'codex',
      model: 'gpt-5',
      costUsd: 1.5,
      tokensUsed: 12_000,
      quietMinutes: 4,
      currentStep: { name: 'run tests', status: 'running' },
      branch: 'onni/abcd1234',
      baseBranch: 'main',
      files: ['src/a.ts', 'docs/b.md'],
    })]));
    expect(text).toContain('abcd1234  running — A worker');
    expect(text).toContain('codex (gpt-5) · $1.50 · 12,000 tokens · no new activity for 4m');
    expect(text).toContain('step: run tests (running)');
    expect(text).toContain('branch onni/abcd1234 from main');
    expect(text).toContain('files (2): src/a.ts, docs/b.md');
  });

  it('never lets "unknown" read as "nothing changed"', () => {
    expect(formatPeek(peek([entry({ filesState: 'unavailable' })]))).toContain('NOT "nothing changed"');
    expect(formatPeek(peek([entry({ filesState: 'timeout' })]))).toContain('unknown, not "nothing changed"');
    expect(formatPeek(peek([entry()]))).toContain('files: nothing changed yet');
    expect(formatPeek(peek([entry({ files: ['a'], filesOmitted: 4 })]))).toContain('files (5): a (+4 more)');
  });

  it('adds the requested tail and says when it was cut', () => {
    const text = formatPeek(peek([entry({ tail: ['one', 'two'], tailTruncated: true })]));
    expect(text).toContain('  recent:\n  | one\n  | two\n  | … truncated');
  });

  it('prints the latest delivery state without exposing its message text', () => {
    const text = formatPeek(peek([entry({
      lastManagerDelivery: { deliveryId: 'delivery-1234', state: 'rejected', capability: 'steer', reasonCode: 'async-rejected' },
    })]));
    expect(text).toContain('manager delivery: rejected (steer)');
    expect(text).toContain('async-rejected [delivery]');
    expect(text).not.toContain('please change the implementation');
  });

  it('counts the workers it did not show, and handles an empty tree', () => {
    expect(formatPeek(peek([entry()], 3))).toContain('(+3 more workers not shown');
    expect(formatPeek(peek([]))).toBe('no workers in this tree yet');
  });

  it('formats paginated transcript and diff peek responses', () => {
    expect(formatPeek({
      workers: [],
      workersOmitted: 0,
      transcript: {
        targetId: 'abcd1234-0000',
        page: 1,
        totalPages: 2,
        hasMore: true,
        bytes: 18,
        maxBytes: 8192,
        text: '[user] run checks',
      },
    })).toBe('transcript abcd1234 (page 1/2, 18/8192 bytes)\n[user] run checks\n(more transcript pages — pass --page 2)');

    expect(formatPeek({
      workers: [],
      workersOmitted: 0,
      diff: {
        targetId: 'abcd1234-0000',
        path: 'src/a.ts',
        state: 'ok',
        diff: 'diff --git a/src/a.ts b/src/a.ts',
        bytes: 32,
        maxBytes: 16384,
        truncated: true,
      },
    })).toBe('diff abcd1234 (src/a.ts) (32/16384 bytes)\ndiff --git a/src/a.ts b/src/a.ts\n… (diff truncated)');

    expect(formatPeek({
      workers: [],
      workersOmitted: 0,
      diff: { targetId: 'abcd1234-0000', state: 'unavailable', reason: 'worker has no worktree', diff: '', bytes: 0, maxBytes: 16384, truncated: false },
    })).toBe('diff abcd1234: unavailable — worker has no worktree');
  });
});

describe('peekTranscript', () => {
  it('keeps unmatched tools in event order, including a result missing from a v2 call', () => {
    expect(peekTranscript([
      event(1, { stepId: 'a', type: 'tool-call', id: '1', tool: 'Read', input: 'file' }),
      event(2, { stepId: 'b', type: 'item.completed', item: { kind: 'message', id: '2', text: 'progress' } }),
      event(3, { stepId: 'a', type: 'tool-result', toolCallId: '1', result: 'contents' }),
      event(4, { stepId: 'b', type: 'tool-call', id: '1', tool: 'Shell', input: 'run' }),
      event(5, { stepId: 'b', type: 'item.started', item: { kind: 'tool', id: '1', name: 'Shell', input: 'run' } }),
      event(6, { stepId: 'b', type: 'tool-result', toolCallId: '1', result: 'failed', isError: true }),
      event(7, { stepId: 'b', type: 'tool-call', id: '2', tool: 'List', input: '.' }),
      event(8, { stepId: 'b', type: 'tool-call', id: '3', tool: 'Read', input: 'next' }),
      event(9, { stepId: 'b', type: 'tool-result', toolCallId: '3', result: 'late' }),
      event(10, { stepId: 'b', type: 'item.completed', item: { kind: 'tool', id: '3', name: 'Read', input: 'next' } }),
    ]).text.split('\n')).toEqual([
      '[tool Read] file', '[assistant] progress', '[tool-result Read] contents',
      '[tool Shell] run', '[tool-error Shell] failed', '[tool List] .',
      '[tool Read] next', '[tool-result Read] late',
    ]);
  });

  it('checks actual UTF-8 payload sizes independently of reported byte counts', () => {
    const base = { targetId: 'worker', bytes: 1 };
    const transcript = { ...base, page: 1, totalPages: 1, hasMore: false, maxBytes: PEEK_TRANSCRIPT_PAGE_MAX_BYTES };
    const diff = { ...base, state: 'ok', truncated: false, maxBytes: PEEK_DIFF_MAX_BYTES };
    const text = '😀'.repeat(transcript.maxBytes / 4);
    const patch = '😀'.repeat(diff.maxBytes / 4);
    expect(dispatchPeekTranscriptSchema.safeParse({ ...transcript, text }).success).toBe(true);
    expect(dispatchPeekDiffSchema.safeParse({ ...diff, diff: patch }).success).toBe(true);
    expect(dispatchPeekTranscriptSchema.safeParse({ ...transcript, text: text + 'x' }).success).toBe(false);
    expect(dispatchPeekDiffSchema.safeParse({ ...diff, diff: patch + 'x' }).success).toBe(false);
  });

  it('formats messages and tool calls/results across v1 and v2 without duplicating v1 twins or leaking reasoning', () => {
    const events: RunEvent[] = [
      event(1, { type: 'user-message', text: 'check tests' }),
      event(2, { type: 'turn.started', turnId: 't1' }),
      event(3, { type: 'item.started', item: { id: 'r1', kind: 'reasoning', text: 'internal thought' } }),
      event(4, { type: 'item.completed', item: { id: 'm1', kind: 'message', role: 'assistant', text: 'Running tests.' } }),
      event(5, { type: 'item.started', item: { id: 'tool1', kind: 'tool', name: 'Bash', status: 'running', input: { command: 'npm test' } } }),
      event(6, { type: 'item.completed', item: { id: 'tool1', kind: 'tool', name: 'Bash', status: 'completed', title: 'Ran npm test', input: { command: 'npm test' }, output: '3 passed', exitCode: 0 } }),
      event(7, { type: 'text', text: 'Running tests.' }),
      event(8, { type: 'tool-call', id: 'tool1', tool: 'Bash', input: { command: 'npm test' } }),
      event(9, { type: 'tool-result', toolCallId: 'tool1', result: '3 passed', isError: false }),
      event(10, { type: 'turn.started', turnId: 't2' }),
      event(11, { type: 'text', text: 'v1 ', continuation: false }),
      event(12, { type: 'text', text: 'only', continuation: true }),
      event(13, { type: 'tool-call', id: 'c2', tool: 'Read', input: { path: 'a.ts' } }),
      event(14, { type: 'tool-result', toolCallId: 'c2', result: 'boom', isError: true }),
    ];

    const res = peekTranscript(events);
    expect(res.totalPages).toBe(1);
    expect(res.hasMore).toBe(false);
    expect(res.text).toContain('[user] check tests');
    expect(res.text).toContain('[assistant] Running tests.');
    expect(res.text).toContain('[tool Bash (completed)] Ran npm test — {"command":"npm test"}');
    expect(res.text).toContain('[tool-result Bash exit=0] 3 passed');
    expect(res.text).toContain('[assistant] v1 only');
    expect(res.text).toContain('[tool Read] {"path":"a.ts"}');
    expect(res.text).toContain('[tool-error Read] boom');
    expect(res.text).not.toContain('internal thought');
    expect(res.text.match(/Running tests\./g)).toHaveLength(1);
    expect(res.text.match(/3 passed/g)).toHaveLength(1);
  });

  it('paginates within byte budget, redacts before truncation, and handles empty or out-of-range pages', () => {
    const secret = 'sk-ant-SECRET-TOKEN-999999999';
    const events: RunEvent[] = [
      event(1, { type: 'user-message', text: `first ${secret} ${'a'.repeat(80)}` }),
      event(2, { type: 'item.completed', item: { id: 'm1', kind: 'message', role: 'assistant', text: `second ${'b'.repeat(80)}` } }),
      event(3, { type: 'item.completed', item: { id: 'm2', kind: 'message', role: 'assistant', text: 'third' } }),
    ];
    const redact = (text: string) => text.replace(secret, '[REDACTED]');
    const p1 = peekTranscript(events, { page: 1, maxBytes: 100, maxEntryBytes: 90, redact });
    expect(p1.page).toBe(1);
    expect(p1.totalPages).toBe(3);
    expect(p1.hasMore).toBe(true);
    expect(p1.bytes).toBeLessThanOrEqual(100);
    expect(p1.text).toContain('[REDACTED]');
    expect(p1.text).not.toContain(secret);
    expect(p1.text).toContain('… (truncated)');

    const p3 = peekTranscript(events, { page: 3, maxBytes: 100, maxEntryBytes: 90, redact });
    expect(p3.hasMore).toBe(false);
    expect(p3.text).toBe('[assistant] third');

    const past = peekTranscript(events, { page: 9, maxBytes: 100, maxEntryBytes: 90, redact });
    expect(past.totalPages).toBe(3);
    expect(past.hasMore).toBe(false);
    expect(past.text).toBe('');
    expect(past.bytes).toBe(0);

    expect(peekTranscript([])).toMatchObject({ page: 1, totalPages: 0, hasMore: false, bytes: 0, text: '' });
  });
});

describe('searchTranscript', () => {
  it('budgets JSON escapes and the final null cursor', () => {
    const events = [event(1, { type: 'user-message', text: '"\\\n😀'.repeat(80) })];
    const page = searchTranscript(events, { targetId: 'worker', maxBytes: 180 });
    expect(page.matches).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(180);
  });

  it('performs literal case-insensitive substring matching, maps tool-error to error, and paginates by cursor within byte budget', () => {
    const secret = 'sk-secret-value-999';
    const events: RunEvent[] = [
      event(1, { type: 'user-message', text: 'check regex [a-z]+.* literal' }),
      event(2, { type: 'tool-call', id: 't1', tool: 'Bash', input: 'npm test' }),
      event(3, { type: 'tool-result', toolCallId: 't1', result: `BOOM ${secret}`, isError: true }),
      event(4, { type: 'error', message: 'process exited with [a-z]+.*' }),
      event(5, { type: 'item.completed', item: { id: 'm1', kind: 'message', role: 'assistant', text: `Fixed ${'z'.repeat(200)} tail-marker` } }),
    ];
    const redact = (text: string) => text.replace(secret, '[REDACTED]');

    // Literal regex metacharacters match case-insensitively without regex interpretation.
    const literal = searchTranscript(events, { targetId: 'w-1', query: '[A-Z]+.*', redact });
    expect(literal.total_events).toBe(5);
    expect(literal.matches.map((m) => [m.seq, m.kind])).toEqual([
      [0, 'message'],
      [3, 'error'],
    ]);
    expect(literal.next_cursor).toBeNull();

    // Kind filter treats tool-error as error and never exposes secrets.
    const errors = searchTranscript(events, { targetId: 'w-1', kinds: ['error'], redact });
    expect(errors.matches.map((m) => [m.seq, m.kind])).toEqual([
      [2, 'error'],
      [3, 'error'],
    ]);
    expect(errors.matches[0]!.snippet).toContain('[REDACTED]');
    expect(errors.matches[0]!.snippet).not.toContain(secret);
    expect(searchTranscript(events, { targetId: 'w-1', query: 'secret-value', redact }).matches).toEqual([]);

    // Cursor pagination obeys maxBytes <= 8192 without dropping or duplicating entries.
    const page1 = searchTranscript(events, { targetId: 'w-1', kinds: ['error'], maxBytes: 150, redact });
    expect(page1.matches).toHaveLength(1);
    expect(page1.matches[0]!.seq).toBe(2);
    expect(page1.next_cursor).toBe(3);

    const page2 = searchTranscript(events, { targetId: 'w-1', kinds: ['error'], cursor: page1.next_cursor!, maxBytes: 150, redact });
    expect(page2.matches).toHaveLength(1);
    expect(page2.matches[0]!.seq).toBe(3);
    expect(page2.next_cursor).toBeNull();

    // Match near the end of a long entry remains visible inside the bounded snippet.
    const tailMatch = searchTranscript(events, { targetId: 'w-1', query: 'tail-marker', maxEntryBytes: 80, redact });
    expect(tailMatch.matches).toHaveLength(1);
    expect(tailMatch.matches[0]!.snippet).toContain('tail-marker');
  });

  it('extracts the last assistant message across v1 and v2 events', () => {
    expect(lastAssistantTranscriptMessage([
      event(1, { type: 'text', text: 'first v1' }),
      event(2, { type: 'item.completed', item: { id: 'm1', kind: 'message', role: 'assistant', text: 'final v2' } }),
    ])).toBe('final v2');
    expect(lastAssistantTranscriptMessage([event(1, { type: 'user-message', text: 'hi' })])).toBeUndefined();
  });
});
