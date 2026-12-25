import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Meeting, MeetingEvent, MeetingMessage, MeetingParticipant } from '@onni/contract';
import type { AgentEvent, AgentRunner, AgentRunResult, AgentRunSpec, AgentSession, SessionOptions } from '../core/agent-runner.ts';
import { MeetingOrchestrator } from './orchestrator.ts';
import { MeetingStore } from './store.ts';

const roots: string[] = [];
const participant = (id: string, name: string): MeetingParticipant => ({ id, displayName: name, runner: 'claude' });
const makeMeeting = (participants = [participant('reviewer', 'Reviewer'), participant('builder', 'Builder')]): Meeting => ({
  id: 'meeting-test', title: 'Test', status: 'idle', participants, projects: [], maxAutoTurns: 4,
  createdAt: '2026-11-27T00:00:00.000Z', updatedAt: '2026-11-27T00:00:00.000Z', lastActivityAt: '2026-11-27T00:00:00.000Z',
});
function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'onni-meeting-orch-'));
  roots.push(path);
  return path;
}
const pause = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !predicate(); attempt += 1) await pause(5);
  expect(predicate()).toBe(true);
}

class FakeRunner implements AgentRunner {
  readonly backend = 'claude' as const;
  readonly specs: AgentRunSpec[] = [];
  readonly sessions: Array<{ interrupted: boolean }> = [];
  constructor(private readonly respond: (spec: AgentRunSpec, index: number) => Promise<string> | string | string[]) {}
  run(): Promise<AgentRunResult> { throw new Error('startSession is expected'); }
  startSession(spec: AgentRunSpec, onEvent?: (event: AgentEvent) => void, _options?: SessionOptions): AgentSession {
    this.specs.push(spec);
    const state = { interrupted: false };
    this.sessions.push(state);
    let interrupt: (() => void) | undefined;
    const result = new Promise<AgentRunResult>((resolve, reject) => {
      interrupt = () => { state.interrupted = true; resolve({ text: '', toolCalls: [], tokensUsed: 0 }); };
      Promise.resolve(this.respond(spec, this.specs.length - 1)).then((reply) => {
        if (state.interrupted) return;
        const parts = [reply].flat();
        const text = parts.join('');
        parts.forEach((part, index) => {
          if (index) onEvent?.({ type: 'tool-call', id: `t${index}`, tool: 'Read', input: {} });
          onEvent?.({ type: 'text', text: part });
        });
        onEvent?.({ type: 'session', sessionId: `session-${this.specs.length}` });
        resolve({ text, toolCalls: [], tokensUsed: 12, sessionId: `session-${this.specs.length}` });
      }, reject);
    });
    return { result, sendMessage: () => false, end: () => undefined, interrupt: () => interrupt?.(), open: true };
  }
  async interrupt(): Promise<void> { return; }
}

afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('MeetingOrchestrator', () => {
  it.each(['discussing', 'waiting_user'] as const)('ends the discussion, without an unhandled rejection, when saving the %s status fails', async (failing) => {
    const store = new MeetingStore(directory());
    const meeting = makeMeeting([participant('reviewer', 'Reviewer')]);
    await store.createWorkspace(meeting.id);
    await store.saveMeeting(meeting);
    const save = store.saveMeeting.bind(store);
    let attempts = 0;
    store.saveMeeting = async (value) => {
      if (value.status !== failing) return save(value);
      attempts += 1;
      throw new Error('EPERM: operation not permitted, rename');
    };
    const events: MeetingEvent[] = [];
    const orchestrator = new MeetingOrchestrator({ store, createRunner: () => new FakeRunner(() => 'reply'), emit: (_id, event) => events.push(event) });
    orchestrator.register(meeting);
    const message = await store.appendMessage(meeting.id, { id: 'u1', authorType: 'user', displayName: 'User', content: 'Go', createdAt: '2026-11-27T00:00:00.000Z' });
    await orchestrator.userMessage(meeting, message);
    await until(() => events.some((event) => event.type === 'status_changed' && event.status === 'waiting_user'));
    await pause(50);
    // One failed save ends the discussion; the queue is not retried in a loop.
    expect(attempts).toBe(1);
    await orchestrator.dispose();
  });

  it('routes a user mention in order and resumes each participant session', async () => {
    const store = new MeetingStore(directory());
    const meeting = makeMeeting();
    await store.createWorkspace(meeting.id);
    await store.saveMeeting(meeting);
    const runner = new FakeRunner((_spec, index) => `reply ${index}`);
    const events: MeetingEvent[] = [];
    const orchestrator = new MeetingOrchestrator({ store, createRunner: () => runner, emit: (_id, event) => events.push(event) });
    orchestrator.register(meeting);
    const message = await store.appendMessage(meeting.id, { id: 'u1', authorType: 'user', displayName: 'User', content: 'Review then builder', mentions: ['reviewer', 'builder'], createdAt: '2026-11-27T00:00:00.000Z' });
    await orchestrator.userMessage(meeting, message);
    await until(() => events.some((event) => event.type === 'status_changed' && event.status === 'waiting_user'));
    expect(runner.specs.map((spec) => spec.userPrompt)).toHaveLength(2);
    expect(runner.specs[0]?.resume).toBe(false);
    expect(runner.specs[1]?.resume).toBe(false);
    expect((await store.getMessages(meeting.id)).map((row) => row.participantId)).toEqual([undefined, 'reviewer', 'builder']);
    await orchestrator.dispose();
  });

  it('resumes the same participant session with only the newly unseen transcript', async () => {
    const store = new MeetingStore(directory());
    const meeting = makeMeeting([participant('reviewer', 'Reviewer')]);
    await store.createWorkspace(meeting.id);
    await store.saveMeeting(meeting);
    const runner = new FakeRunner((_spec, index) => `reply ${index}`);
    const events: MeetingEvent[] = [];
    const orchestrator = new MeetingOrchestrator({ store, createRunner: () => runner, emit: (_id, event) => events.push(event) });
    orchestrator.register(meeting);
    for (let index = 0; index < 2; index += 1) {
      const message = await store.appendMessage(meeting.id, { id: `u${index}`, authorType: 'user', displayName: 'User', content: `Question ${index}`, createdAt: '2026-11-27T00:00:00.000Z' });
      await orchestrator.userMessage({ ...meeting, status: index ? 'waiting_user' : 'idle' }, message);
      await until(() => events.filter((event) => event.type === 'status_changed' && event.status === 'waiting_user').length === index + 1);
    }
    expect(runner.specs[1]?.resume).toBe(true);
    expect(runner.specs[1]?.sessionId).toBe('session-1');
    expect(runner.specs[1]?.userPrompt).toMatch(/^\[User\]: Question 1\n\n\(Your turn\./);
    await orchestrator.dispose();
  });

  it('retries a lost session with a fresh id and summarized recent history', async () => {
    const store = new MeetingStore(directory());
    const meeting = makeMeeting([participant('reviewer', 'Reviewer')]);
    await store.createWorkspace(meeting.id);
    await store.saveMeeting(meeting);
    const initial = new FakeRunner(() => 'initial response');
    const expired = new FakeRunner(() => Promise.reject(new Error('session not found')));
    const recovered = new FakeRunner(() => 'recovered response');
    const runners = [initial, expired, recovered];
    const events: MeetingEvent[] = [];
    const orchestrator = new MeetingOrchestrator({ store, createRunner: () => runners.shift()!, emit: (_id, event) => events.push(event) });
    orchestrator.register(meeting);
    for (let index = 0; index < 2; index += 1) {
      const message = await store.appendMessage(meeting.id, { id: `u${index}`, authorType: 'user', displayName: 'User', content: `Question ${index}`, createdAt: '2026-11-27T00:00:00.000Z' });
      await orchestrator.userMessage({ ...meeting, status: index ? 'waiting_user' : 'idle' }, message);
      await until(() => events.filter((event) => event.type === 'status_changed' && event.status === 'waiting_user').length === index + 1);
    }
    expect(expired.specs[0]?.resume).toBe(true);
    expect(recovered.specs[0]?.resume).toBe(false);
    expect(recovered.specs[0]?.sessionId).not.toBe(initial.specs[0]?.sessionId);
    expect(recovered.specs[0]?.userPrompt).toContain('Meeting context summary:');
    expect((await store.getMessages(meeting.id)).at(-1)?.content).toBe('recovered response');
    await orchestrator.dispose();
  });

  it('bounds mention loops by maxAutoTurns', async () => {
    const store = new MeetingStore(directory());
    const meeting = { ...makeMeeting(), maxAutoTurns: 2 };
    await store.createWorkspace(meeting.id);
    await store.saveMeeting(meeting);
    const runner = new FakeRunner((_spec, index) => index % 2 === 0 ? '[ASK @builder] please respond' : '[ASK @reviewer] one more thought');
    const events: MeetingEvent[] = [];
    const orchestrator = new MeetingOrchestrator({ store, createRunner: () => runner, emit: (_id, event) => events.push(event) });
    orchestrator.register(meeting);
    const message = await store.appendMessage(meeting.id, { id: 'u1', authorType: 'user', displayName: 'User', content: 'Go', mentions: ['reviewer'], createdAt: '2026-11-27T00:00:00.000Z' });
    await orchestrator.userMessage(meeting, message);
    await until(() => events.some((event) => event.type === 'status_changed' && event.status === 'waiting_user'));
    expect(runner.specs).toHaveLength(3);
    await orchestrator.dispose();
  });

  it('does not wake an agent that is only mentioned, and keeps narration out of the message', async () => {
    const store = new MeetingStore(directory());
    const meeting = makeMeeting();
    await store.createWorkspace(meeting.id);
    await store.saveMeeting(meeting);
    const runner = new FakeRunner(() => ['Let me check.', '@builder was right: port 4321.']);
    const events: MeetingEvent[] = [];
    const orchestrator = new MeetingOrchestrator({ store, createRunner: () => runner, emit: (_id, event) => events.push(event) });
    orchestrator.register(meeting);
    const message = await store.appendMessage(meeting.id, { id: 'u1', authorType: 'user', displayName: 'User', content: 'Port?', mentions: ['reviewer'], createdAt: '2026-11-27T00:00:00.000Z' });
    await orchestrator.userMessage(meeting, message);
    await until(() => events.some((event) => event.type === 'status_changed' && event.status === 'waiting_user'));
    expect(runner.specs).toHaveLength(1);
    expect((await store.getMessages(meeting.id)).at(-1)?.content).toBe('@builder was right: port 4321.');
    await orchestrator.dispose();
  });

  it('lets the room go on after one agent fails, and the next one gives the answer itself', async () => {
    const store = new MeetingStore(directory());
    const meeting = makeMeeting([participant('one', 'One'), participant('two', 'Two'), participant('three', 'Three')]);
    await store.createWorkspace(meeting.id);
    await store.saveMeeting(meeting);
    const runner = new FakeRunner((_spec, index) => index === 0 ? Promise.reject(new Error('usage limit reached')) : `reply ${index}`);
    const events: MeetingEvent[] = [];
    const orchestrator = new MeetingOrchestrator({ store, createRunner: () => runner, emit: (_id, event) => events.push(event) });
    orchestrator.register(meeting);
    const message = await store.appendMessage(meeting.id, { id: 'u1', authorType: 'user', displayName: 'User', content: 'Thoughts?', createdAt: '2026-11-27T00:00:00.000Z' });
    await orchestrator.userMessage(meeting, message);
    await until(() => events.some((event) => event.type === 'status_changed' && event.status === 'waiting_user'));
    expect(runner.specs).toHaveLength(3);
    expect(runner.specs[1]?.userPrompt).toContain('you speak first');
    expect(runner.specs[2]?.userPrompt).toContain('others already spoke');
    expect(orchestrator.participantStates(meeting.id)[0]).toMatchObject({ state: 'error', error: 'usage limit reached' });
    await orchestrator.dispose();
  });

  it('gives every participant one turn when the user does not mention anyone', async () => {
    const store = new MeetingStore(directory());
    const meeting = { ...makeMeeting([participant('one', 'One'), participant('two', 'Two'), participant('three', 'Three')]), maxAutoTurns: 1 };
    await store.createWorkspace(meeting.id);
    await store.saveMeeting(meeting);
    const runner = new FakeRunner(() => '[PASS]');
    const events: MeetingEvent[] = [];
    const orchestrator = new MeetingOrchestrator({ store, createRunner: () => runner, emit: (_id, event) => events.push(event) });
    orchestrator.register(meeting);
    const message = await store.appendMessage(meeting.id, { id: 'u1', authorType: 'user', displayName: 'User', content: 'Thoughts?', createdAt: '2026-11-27T00:00:00.000Z' });
    await orchestrator.userMessage(meeting, message);
    await until(() => events.some((event) => event.type === 'status_changed' && event.status === 'waiting_user'));
    expect(runner.specs).toHaveLength(3);
    expect((await store.getMessages(meeting.id)).map((row) => row.participantId)).toEqual([undefined]);
    await orchestrator.dispose();
  });

  it('does not store [PASS] and extracts [DECISION] proposals', async () => {
    const store = new MeetingStore(directory());
    const meeting = makeMeeting([participant('reviewer', 'Reviewer')]);
    await store.createWorkspace(meeting.id);
    await store.saveMeeting(meeting);
    const runner = new FakeRunner((_spec, index) => index === 0 ? '[PASS]' : '[DECISION]\nShip release\nTests are green.\n[/DECISION]');
    const events: MeetingEvent[] = [];
    const orchestrator = new MeetingOrchestrator({ store, createRunner: () => runner, emit: (_id, event) => events.push(event) });
    orchestrator.register(meeting);
    for (let index = 0; index < 2; index += 1) {
      const message = await store.appendMessage(meeting.id, { id: `u${index}`, authorType: 'user', displayName: 'User', content: `Go ${index}`, createdAt: '2026-11-27T00:00:00.000Z' });
      await orchestrator.userMessage(meeting, message);
      await until(() => events.filter((event) => event.type === 'status_changed' && event.status === 'waiting_user').length === index + 1);
    }
    expect((await store.getMessages(meeting.id)).map((row) => row.content)).toEqual(['Go 0', 'Go 1', '[DECISION]\nShip release\nTests are green.\n[/DECISION]']);
    expect((await store.getDecisions(meeting.id)).map((decision) => decision.title)).toEqual(['Ship release']);
    await orchestrator.dispose();
  });

  it('aborts a live turn on user interjection and runs the new turn', async () => {
    const store = new MeetingStore(directory());
    const meeting = makeMeeting([participant('reviewer', 'Reviewer')]);
    await store.createWorkspace(meeting.id);
    await store.saveMeeting(meeting);
    let release!: () => void;
    const runner = new FakeRunner((_spec, index) => index === 0 ? new Promise<string>((resolve) => { release = () => resolve('stale'); }) : 'fresh');
    const events: MeetingEvent[] = [];
    const orchestrator = new MeetingOrchestrator({ store, createRunner: () => runner, emit: (_id, event) => events.push(event) });
    orchestrator.register(meeting);
    const first = await store.appendMessage(meeting.id, { id: 'u1', authorType: 'user', displayName: 'User', content: 'First', createdAt: '2026-11-27T00:00:00.000Z' });
    await orchestrator.userMessage(meeting, first);
    await until(() => runner.sessions.length === 1);
    const second = await store.appendMessage(meeting.id, { id: 'u2', authorType: 'user', displayName: 'User', content: 'Interjection', createdAt: '2026-11-27T00:00:01.000Z' });
    await orchestrator.userMessage(meeting, second);
    await until(() => events.some((event) => event.type === 'status_changed' && event.status === 'waiting_user'));
    release();
    expect(runner.sessions[0]?.interrupted).toBe(true);
    expect((await store.getMessages(meeting.id)).map((row) => row.content)).toEqual(['First', 'Interjection', 'fresh']);
    await orchestrator.dispose();
  });

  it('pauses an active turn and resumes it from the queue', async () => {
    const store = new MeetingStore(directory());
    const meeting = makeMeeting([participant('reviewer', 'Reviewer')]);
    await store.createWorkspace(meeting.id);
    await store.saveMeeting(meeting);
    let release!: () => void;
    const runner = new FakeRunner((_spec, index) => index === 0 ? new Promise<string>((resolve) => { release = () => resolve('discarded'); }) : 'resumed');
    const events: MeetingEvent[] = [];
    const orchestrator = new MeetingOrchestrator({ store, createRunner: () => runner, emit: (_id, event) => events.push(event) });
    orchestrator.register(meeting);
    const message = await store.appendMessage(meeting.id, { id: 'u1', authorType: 'user', displayName: 'User', content: 'Start', createdAt: '2026-11-27T00:00:00.000Z' });
    await orchestrator.userMessage(meeting, message);
    await until(() => runner.sessions.length === 1);
    await orchestrator.control(meeting, 'pause');
    await until(() => events.some((event) => event.type === 'status_changed' && event.status === 'paused'));
    await orchestrator.control({ ...meeting, status: 'paused' }, 'resume');
    await until(() => events.some((event) => event.type === 'status_changed' && event.status === 'waiting_user'));
    release();
    expect(runner.sessions.map((session) => session.interrupted)).toEqual([true, false]);
    expect((await store.getMessages(meeting.id)).map((row) => row.content)).toEqual(['Start', 'resumed']);
    await orchestrator.dispose();
  });

  it('keeps Antigravity project directories out of its permission grants', async () => {
    const store = new MeetingStore(directory());
    const meeting = { ...makeMeeting([ { ...participant('agy', 'Antigravity'), runner: 'antigravity' } ]), projects: [
      { name: 'Project', root: 'C:\\projects\\demo', addedAt: '2026-11-27T00:00:00.000Z' },
    ] };
    await store.createWorkspace(meeting.id);
    await store.saveMeeting(meeting);
    let seen: AgentRunSpec | undefined;
    const runner = new FakeRunner((spec) => { seen = spec; return 'done'; });
    const events: MeetingEvent[] = [];
    const orchestrator = new MeetingOrchestrator({ store, createRunner: () => runner, emit: (_id, event) => events.push(event) });
    orchestrator.register(meeting);
    const message = await store.appendMessage(meeting.id, { id: 'u1', authorType: 'user', displayName: 'User', content: 'Review', createdAt: '2026-11-27T00:00:00.000Z' });
    await orchestrator.userMessage(meeting, message);
    await until(() => events.some((event) => event.type === 'status_changed' && event.status === 'waiting_user'));
    expect(seen?.additionalDirectories).toEqual([]);
    expect(seen?.permissionLevel).toBe('files-only');
    await orchestrator.dispose();
  });

  it('grants Claude participants the write tools, so dontAsk does not leave them read-only', async () => {
    const store = new MeetingStore(directory());
    const meeting = { ...makeMeeting([participant('reviewer', 'Reviewer')]), projects: [
      { name: 'Project', root: 'C:\\projects\\demo', addedAt: '2026-11-27T00:00:00.000Z' },
    ] };
    await store.createWorkspace(meeting.id);
    await store.saveMeeting(meeting);
    let seen: AgentRunSpec | undefined;
    const runner = new FakeRunner((spec) => { seen = spec; return 'done'; });
    const events: MeetingEvent[] = [];
    const orchestrator = new MeetingOrchestrator({ store, createRunner: () => runner, emit: (_id, event) => events.push(event) });
    orchestrator.register(meeting);
    const message = await store.appendMessage(meeting.id, { id: 'u1', authorType: 'user', displayName: 'User', content: 'Fix it', createdAt: '2026-11-27T00:00:00.000Z' });
    await orchestrator.userMessage(meeting, message);
    await until(() => events.some((event) => event.type === 'status_changed' && event.status === 'waiting_user'));
    expect(seen?.allowedTools).toEqual(expect.arrayContaining(['Read', 'Edit', 'Write', 'Bash']));
    expect(seen?.additionalDirectories).toEqual(['C:\\projects\\demo']);
    await orchestrator.dispose();
  });

  it('gives a fresh participant a digest and the recent window, without the exported transcript', async () => {
    const store = new MeetingStore(directory());
    const meeting = makeMeeting([participant('reviewer', 'Reviewer')]);
    await store.createWorkspace(meeting.id);
    await store.saveMeeting(meeting);
    await store.writeSummary(meeting.id, '# Test\n\n## Decisions\n- keep it\n\n## Transcript\n### User\n\nTRANSCRIPT-BODY');
    let last: MeetingMessage | undefined;
    for (let index = 0; index < 30; index += 1) {
      last = await store.appendMessage(meeting.id, { id: `u${index}`, authorType: 'user', displayName: 'User', content: `message-${index}`, createdAt: '2026-11-27T00:00:00.000Z' });
    }
    let seen: AgentRunSpec | undefined;
    const runner = new FakeRunner((spec) => { seen = spec; return 'done'; });
    const events: MeetingEvent[] = [];
    const orchestrator = new MeetingOrchestrator({ store, createRunner: () => runner, emit: (_id, event) => events.push(event) });
    orchestrator.register(meeting);
    await orchestrator.userMessage(meeting, last!);
    await until(() => events.some((event) => event.type === 'status_changed' && event.status === 'waiting_user'));
    const prompt = seen?.userPrompt ?? '';
    expect(prompt).toContain('keep it');
    expect(prompt).not.toContain('TRANSCRIPT-BODY');
    expect(prompt).toContain('User: message-0');
    expect(prompt).toContain('[User]: message-29');
    expect(prompt).not.toContain('[User]: message-9\n');
    expect((await store.getSessions(meeting.id)).reviewer?.lastSeenSeq).toBe(30);
    await orchestrator.dispose();
  });
});
