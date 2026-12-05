import { existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentEvent, AgentRunner, AgentRunResult, AgentRunSpec, AgentSession, SessionOptions } from '../core/agent-runner.ts';
import { agentHomePaths } from '../paths.ts';
import { createMeetingService } from './service.ts';
import { MeetingStore } from './store.ts';

const roots: string[] = [];
function tempDir(): string {
  const path = mkdtempSync(join(tmpdir(), 'onni-meeting-service-'));
  roots.push(path);
  return path;
}

class FakeRunner implements AgentRunner {
  readonly backend = 'claude' as const;
  run(): Promise<AgentRunResult> { throw new Error('startSession is expected'); }
  startSession(_spec: AgentRunSpec, onEvent?: (event: AgentEvent) => void, _options?: SessionOptions): AgentSession {
    const text = 'Reviewed the project.';
    onEvent?.({ type: 'text', text });
    return {
      result: Promise.resolve({ text, toolCalls: [], tokensUsed: 8, sessionId: 'service-session' }),
      sendMessage: () => false, end: () => undefined, interrupt: () => undefined, open: true,
    };
  }
  async interrupt(): Promise<void> { return; }
}

afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('MeetingService', () => {
  it('lazily initializes and supports CRUD, decisions, events, and summary export', async () => {
    const root = join(tempDir(), 'meeting-data');
    const store = new MeetingStore(root);
    const service = createMeetingService({
      store,
      agentHomes: agentHomePaths({ HOME: join(root, '..', 'home') }),
      id: () => 'service_meeting',
      now: () => '2026-11-27T00:00:00.000Z',
      createRunner: () => new FakeRunner(),
      resolveProject: async ({ projectId, root: projectRoot }) => ({
        projectId: projectId ?? 'project', name: 'Project', root: projectRoot ?? 'C:\\projects\\demo',
      }),
    });
    expect(existsSync(root)).toBe(false);
    const events: string[] = [];
    const removeMeetingListener = service.subscribe('service_meeting', (event) => events.push(event.type));
    const listEvents: string[] = [];
    const removeListListener = service.subscribeList((event) => listEvents.push(event.type));
    const meeting = await service.create({
      title: 'Review',
      participants: [
        { id: 'claude', displayName: 'Claude', runner: 'claude' },
        { id: 'codex', displayName: 'Codex', runner: 'codex' },
      ],
      projects: [{ projectId: 'project' }],
    });
    expect(meeting.id).toBe('service_meeting');
    expect(existsSync(join(root, meeting.id, 'workspace'))).toBe(true);
    expect((await service.get(meeting.id))?.sandboxWarnings.map((warning) => warning.participantId)).toEqual(['codex']);
    expect((await service.list())[0]?.messageCount).toBe(0);

    const updated = await service.patch(meeting.id, { title: 'Architecture Review', maxAutoTurns: 3 });
    expect(updated?.title).toBe('Architecture Review');
    const decision = await service.decide(meeting.id, { action: 'create', title: 'Use design A', detail: 'It meets requirements.' });
    expect(decision?.status).toBe('proposed');
    expect((await service.decide(meeting.id, { action: 'accept', decisionId: decision!.id }))?.status).toBe('accepted');
    const own = await service.decide(meeting.id, { action: 'create', title: 'Ship v1 first', detail: 'Scope stays small.', status: 'accepted', note: 'owner: me' });
    expect(own).toMatchObject({ proposedBy: 'user', status: 'accepted', note: 'owner: me' });
    expect((await service.patch(meeting.id, { notes: 'Keep v1 small.' }))?.notes).toBe('Keep v1 small.');

    const message = await service.postMessage(meeting.id, { content: 'Please review @claude', mentions: ['claude'] });
    expect(message?.seq).toBe(0);
    for (let attempt = 0; attempt < 1000 && (await service.get(meeting.id))?.messages.length !== 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const detail = await service.get(meeting.id);
    expect(detail?.messages.map((row) => row.content)).toEqual(['Please review @claude', 'Reviewed the project.']);
    expect(detail?.participantStates.find((state) => state.participantId === 'claude')?.tokensUsed).toBe(8);
    const exported = await service.exportSummary(meeting.id);
    expect(exported?.markdown).toContain('# Architecture Review');
    expect(exported?.markdown).toContain('Use design A');
    expect(exported?.markdown).toContain('_Note: owner: me_');
    expect(exported?.markdown).toContain('## Notes\nKeep v1 small.');
    expect(readFileSync(exported!.path, 'utf8')).toBe(exported?.markdown);
    expect(events).toContain('message_added');
    expect(listEvents).toContain('created');
    expect(listEvents).toContain('updated');

    expect(await service.remove(meeting.id)).toBe(true);
    expect(await service.get(meeting.id)).toBeNull();
    expect(listEvents).toContain('deleted');
    removeMeetingListener();
    removeListListener();
    await service.dispose();
  });
});

describe('MeetingService removal', () => {
  it('erases the meeting folder and its agent transcripts, leaving other sessions alone', async () => {
    const base = tempDir();
    const root = join(base, 'meeting-data');
    const homes = agentHomePaths({ HOME: join(base, 'home') });
    const store = new MeetingStore(root);
    const service = createMeetingService({ store, agentHomes: homes, id: () => 'doomed_meeting', resolveProject: async () => null });
    await service.create({ title: 'Secret', participants: [{ id: 'claude', displayName: 'Claude', runner: 'claude' }] });
    const sessionId = '11111111-2222-3333-4444-555555555555';
    await store.saveSessions('doomed_meeting', { claude: { sessionId, lastSeenSeq: 0, costBaselineUsd: 0 } });
    const file = (path: string): string => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, 'x'); return path; };
    const encoded = store.workspaceDir('doomed_meeting').replace(/[^A-Za-z0-9]/g, '-');
    const doomed = [
      file(join(homes.claude, 'projects', encoded, 'replaced-session.jsonl')),
      file(join(homes.claude, 'session-env', sessionId, 'env')),
      file(join(homes.codex, 'sessions', '2026', '12', '05', `rollout-now-${sessionId}.jsonl`)),
      file(join(homes.copilot, 'session-state', sessionId, 'events.jsonl')),
      file(join(homes.antigravity, 'antigravity-cli', 'conversations', `${sessionId}.db`)),
      file(join(homes.antigravity, 'antigravity-cli', 'brain', sessionId, 'note.md')),
    ];
    const kept = [
      file(join(homes.claude, 'projects', 'another-project', 'other.jsonl')),
      file(join(homes.codex, 'sessions', '2026', '12', '05', 'rollout-now-99999999-other.jsonl')),
    ];

    expect(await service.remove('doomed_meeting')).toBe(true);

    expect(doomed.filter(existsSync)).toEqual([]);
    expect(kept.filter(existsSync)).toEqual(kept);
    expect(existsSync(join(root, 'doomed_meeting'))).toBe(false);
    expect(readFileSync(join(root, 'index.json'), 'utf8')).not.toContain('Secret');
    await expect(store.saveSessions('doomed_meeting', {})).rejects.toThrow('deleted');
    expect(existsSync(join(root, 'doomed_meeting'))).toBe(false);
    expect(await service.remove('doomed_meeting')).toBe(false);
    await service.dispose();
  });
});
