import { vi } from 'vitest';
import type {
  CreateMeetingBody,
  Meeting,
  MeetingControlBody,
  MeetingDecision,
  MeetingDecisionBody,
  MeetingDetail,
  MeetingMessage,
  PatchMeetingBody,
  PostMeetingMessageBody,
} from '@onni/contract';
import type { MeetingService } from '../../meetings/types.ts';

export const meetingFixture: Meeting = {
  id: 'room-1',
  title: 'Architecture review',
  status: 'idle',
  participants: [{ id: 'reviewer', displayName: 'Reviewer', runner: 'codex' }],
  projects: [],
  maxAutoTurns: 4,
  createdAt: '2026-11-27T10:00:00.000Z',
  updatedAt: '2026-11-27T10:00:00.000Z',
  lastActivityAt: '2026-11-27T10:00:00.000Z',
};

export function fakeMeetingService(seed = true) {
  let meeting: Meeting | null = seed ? { ...meetingFixture } : null;
  const messages: MeetingMessage[] = [];
  const decisions: MeetingDecision[] = [];
  const service = {
    list: vi.fn(async () => meeting ? [{ ...meeting, messageCount: messages.length }] : []),
    create: vi.fn(async (body: CreateMeetingBody) => {
      meeting = { ...meetingFixture, title: body.title, participants: body.participants, maxAutoTurns: body.maxAutoTurns ?? 4 };
      return meeting;
    }),
    get: vi.fn(async (id: string): Promise<MeetingDetail | null> => meeting?.id === id
      ? { meeting, messages, decisions, participantStates: [], sandboxWarnings: [] }
      : null),
    patch: vi.fn(async (id: string, body: PatchMeetingBody) => {
      if (meeting?.id !== id) return null;
      meeting = { ...meeting, title: body.title ?? meeting.title, maxAutoTurns: body.maxAutoTurns ?? meeting.maxAutoTurns };
      return meeting;
    }),
    remove: vi.fn(async (id: string) => {
      if (meeting?.id !== id) return false;
      meeting = null;
      return true;
    }),
    postMessage: vi.fn(async (id: string, body: PostMeetingMessageBody): Promise<MeetingMessage | null> => {
      if (meeting?.id !== id) return null;
      const message: MeetingMessage = {
        seq: messages.length, id: 'message-' + messages.length, authorType: 'user',
        displayName: 'User', content: body.content, createdAt: meeting.createdAt,
        ...(body.mentions ? { mentions: body.mentions } : {}),
      };
      messages.push(message);
      return message;
    }),
    control: vi.fn(async (id: string, body: MeetingControlBody) => {
      if (meeting?.id !== id) return null;
      const status = { pause: 'paused', resume: 'idle', stop_turn: 'waiting_user', conclude: 'concluded' } as const;
      meeting = { ...meeting, status: status[body.action] };
      return meeting;
    }),
    decide: vi.fn(async (id: string, body: MeetingDecisionBody): Promise<MeetingDecision | null> => {
      if (meeting?.id !== id) return null;
      if (body.action === 'create') {
        const decision: MeetingDecision = {
          id: 'decision-' + decisions.length, title: body.title, detail: body.detail,
          proposedBy: 'user', status: 'proposed', createdAt: meeting.createdAt,
          ...(body.sourceMessageSeq === undefined ? {} : { sourceMessageSeq: body.sourceMessageSeq }),
        };
        decisions.push(decision);
        return decision;
      }
      const decision = decisions.find((entry) => entry.id === body.decisionId);
      if (!decision) return null;
      decision.status = body.action === 'accept' ? 'accepted' : 'rejected';
      return decision;
    }),
    exportSummary: vi.fn(async (id: string) => meeting?.id === id
      ? { path: '/meetings/' + id + '/summary.md', markdown: '# ' + meeting.title }
      : null),
    subscribe: vi.fn<MeetingService['subscribe']>(() => vi.fn()),
    subscribeList: vi.fn<MeetingService['subscribeList']>(() => vi.fn()),
    dispose: vi.fn(async () => {}),
  } satisfies MeetingService;
  return service;
}
