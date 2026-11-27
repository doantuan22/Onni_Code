import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import {
  meetingDecisionSchema, meetingDetailSchema, meetingListResponseSchema,
  meetingMessageSchema, meetingSchema, meetingSummaryExportSchema,
} from '@onni/contract';
import type { SocketHub, TopicOptions, TopicPublisher } from '../ws.ts';
import { createMeetingsRoutes, registerMeetingTopics } from './meetings.ts';
import { fakeMeetingService, meetingFixture } from './meetings.testkit.ts';

function setup(seed = true) {
  const service = fakeMeetingService(seed);
  const topics = { expose: vi.fn(), remove: vi.fn() };
  const app = new Hono().route('/api/v1', createMeetingsRoutes({ service: () => service, topics }));
  const request = (path = '', method = 'GET', body?: unknown) => app.request('/api/v1/meetings' + path, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  return { app, service, topics, request };
}

describe('meeting routes', () => {
  it('lists, creates, reads, patches and deletes meetings through the service', async () => {
    const { request, topics } = setup(false);
    expect(await (await request()).json()).toEqual({ meetings: [] });
    const body = { title: 'Design review', participants: meetingFixture.participants, maxAutoTurns: 3 };
    const created = await request('', 'POST', body);
    expect(created.status).toBe(201);
    expect(meetingSchema.parse(await created.json())).toMatchObject(body);
    expect(meetingListResponseSchema.parse(await (await request()).json()).meetings).toHaveLength(1);
    expect(meetingDetailSchema.parse(await (await request('/room-1')).json()).meeting.title).toBe(body.title);
    const patched = await request('/room-1', 'PATCH', { title: 'Reviewed', maxAutoTurns: 8 });
    expect(meetingSchema.parse(await patched.json())).toMatchObject({ title: 'Reviewed', maxAutoTurns: 8 });
    expect(topics.expose).toHaveBeenCalledWith('room-1');
    expect(await (await request('/room-1', 'DELETE')).json()).toEqual({ ok: true });
    expect(topics.remove).toHaveBeenCalledWith('room-1');
    expect((await request('/room-1')).status).toBe(404);
  });

  it('passes messages and mentions to the service', async () => {
    const { request, service, topics } = setup();
    const body = { content: '@reviewer please review', mentions: ['reviewer'] };
    const response = await request('/room-1/messages', 'POST', body);
    expect(response.status).toBe(201);
    expect(meetingMessageSchema.parse(await response.json())).toMatchObject(body);
    expect(service.postMessage).toHaveBeenCalledWith('room-1', body);
    expect(topics.expose).toHaveBeenCalledWith('room-1');
  });

  it.each(['pause', 'resume', 'stop_turn', 'conclude'] as const)('passes control %s to the service', async (action) => {
    const { request, service, topics } = setup();
    const response = await request('/room-1/control', 'POST', { action });
    expect(response.status).toBe(200);
    expect(meetingSchema.safeParse(await response.json()).success).toBe(true);
    expect(service.control).toHaveBeenCalledWith('room-1', { action });
    expect(topics.expose).toHaveBeenCalledWith('room-1');
  });

  it('creates, accepts and rejects decisions and exports a summary', async () => {
    const { request, service, topics } = setup();
    const proposed = await request('/room-1/decisions', 'POST', { action: 'create', title: 'Ship it', sourceMessageSeq: 0 });
    const decision = meetingDecisionSchema.parse(await proposed.json());
    expect(decision).toMatchObject({ detail: '', sourceMessageSeq: 0, status: 'proposed' });
    expect(service.decide).toHaveBeenCalledWith('room-1', { action: 'create', title: 'Ship it', detail: '', sourceMessageSeq: 0 });
    for (const action of ['accept', 'reject'] as const) {
      const response = await request('/room-1/decisions', 'POST', { action, decisionId: decision.id });
      expect(meetingDecisionSchema.parse(await response.json()).status).toBe(action === 'accept' ? 'accepted' : 'rejected');
    }
    const summary = await request('/room-1/summary', 'POST');
    expect(meetingSummaryExportSchema.parse(await summary.json()).markdown).toContain(meetingFixture.title);
    expect(topics.expose).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['', 'POST', { title: 'Room', participants: [] }],
    ['', 'POST', { title: '', participants: meetingFixture.participants }],
    ['', 'POST', { title: 'Room', participants: [{ id: 'UPPER', displayName: 'Invalid', runner: 'codex' }] }],
    ['', 'POST', { title: 'Room', participants: meetingFixture.participants, maxAutoTurns: 21 }],
    ['/room-1', 'PATCH', { participants: [] }],
    ['/room-1', 'PATCH', { maxAutoTurns: 0 }],
    ['/room-1/messages', 'POST', { content: '' }],
    ['/room-1/messages', 'POST', { content: 'x'.repeat(50_001) }],
    ['/room-1/control', 'POST', { action: 'push' }],
    ['/room-1/decisions', 'POST', { action: 'accept' }],
    ['/room-1/decisions', 'POST', { action: 'create', title: '' }],
  ])('rejects invalid %s %s bodies before calling the service', async (path, method, body) => {
    const { request, service } = setup();
    expect((await request(path, method, body)).status).toBe(400);
    for (const method of ['create', 'patch', 'postMessage', 'control', 'decide'] as const) {
      expect(service[method]).not.toHaveBeenCalled();
    }
  });

  it('rejects absent/malformed bodies and oversized ids', async () => {
    const { app, request, service } = setup();
    expect((await request('', 'POST')).status).toBe(400);
    expect((await app.request('/api/v1/meetings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })).status).toBe(400);
    expect((await request('/' + 'x'.repeat(121))).status).toBe(400);
    expect(service.get).not.toHaveBeenCalled();
  });

  it.each([
    ['', 'GET', undefined],
    ['', 'PATCH', { title: 'Unknown' }],
    ['', 'DELETE', undefined],
    ['/messages', 'POST', { content: 'Hello' }],
    ['/control', 'POST', { action: 'pause' }],
    ['/decisions', 'POST', { action: 'create', title: 'Decision' }],
    ['/summary', 'POST', undefined],
  ])('returns 404 for unknown meeting %s %s', async (suffix, method, body) => {
    const { request } = setup();
    const response = await request('/missing' + suffix, method, body);
    expect(response.status).toBe(404);
    expect(await response.json()).toHaveProperty('error');
  });

  it('returns 404 for an unknown decision', async () => {
    const { request } = setup();
    expect((await request('/room-1/decisions', 'POST', { action: 'accept', decisionId: 'missing' })).status).toBe(404);
  });

  it('exposes only the workspace versioned family', async () => {
    const { app } = setup();
    expect((await app.request('/api/meetings')).status).toBe(404);
    expect((await app.request('/api/v1/p/project/meetings')).status).toBe(404);
  });
});

describe('meeting topic publishers', () => {
  function setupTopics() {
    const registrations = new Map<string, { publisher: TopicPublisher; options?: TopicOptions; stop?: () => void }>();
    const registerTopic = vi.fn<SocketHub['registerTopic']>((name, publisher, options) => {
      if (registrations.has(name)) throw new Error('Duplicate topic');
      const registration = { publisher, options, stop: undefined as (() => void) | undefined };
      registrations.set(name, registration);
      return () => { registration.stop?.(); registration.stop = undefined; registrations.delete(name); };
    });
    const service = fakeMeetingService();
    const getService = vi.fn(() => service);
    const hub = { registerTopic } as unknown as SocketHub;
    const topics = registerMeetingTopics(hub, getService);
    return { registrations, registerTopic, service, getService, topics };
  }

  it('keeps registration lazy, private and idempotent and returns a valid detail snapshot', async () => {
    const { registrations, service, getService, topics } = setupTopics();
    expect(getService).not.toHaveBeenCalled();
    topics.expose('room-1');
    topics.expose('room-1');
    expect([...registrations.keys()]).toEqual(['meetings', 'meeting:room-1']);
    expect(service.subscribe).not.toHaveBeenCalled();
    for (const entry of registrations.values()) expect(entry.options).toEqual({ loopbackReadable: false });
    expect(await registrations.get('meeting:room-1')!.publisher.snapshot()).toEqual({ type: 'meeting_updated', meeting: meetingFixture });
    await expect(registrations.get('meetings')!.publisher.snapshot()).rejects.toThrow('GET /meetings');
    topics.dispose();
    topics.dispose();
    expect(registrations.size).toBe(0);
  });

  it('subscribes only on demand and stops listeners on unsubscribe and disposal', () => {
    const { registrations, service, topics } = setupTopics();
    topics.expose('room-1');
    const publish = vi.fn();
    const room = registrations.get('meeting:room-1')!;
    const stop = room.publisher.start(publish);
    expect(service.subscribe).toHaveBeenCalledWith('room-1', publish);
    service.subscribe.mock.calls[0]![1]({ type: 'status_changed', status: 'paused' });
    expect(publish).toHaveBeenCalledWith({ type: 'status_changed', status: 'paused' });
    stop();
    expect(service.subscribe.mock.results[0]!.value).toHaveBeenCalledOnce();
    room.stop = room.publisher.start(publish);
    const list = registrations.get('meetings')!;
    list.stop = list.publisher.start(publish);
    topics.dispose();
    expect(service.subscribe.mock.results[1]!.value).toHaveBeenCalledOnce();
    expect(service.subscribeList.mock.results[0]!.value).toHaveBeenCalledOnce();
  });

  it('registers topics on list changes and reclaims deleted meetings', async () => {
    const { registrations, service, topics } = setupTopics();
    const publish = vi.fn();
    const stop = registrations.get('meetings')!.publisher.start(publish);
    const listener = service.subscribeList.mock.calls[0]![0];
    listener({ type: 'created', meetingId: 'room-1' });
    expect(registrations.has('meeting:room-1')).toBe(true);
    const room = registrations.get('meeting:room-1')!;
    room.stop = room.publisher.start(publish);
    listener({ type: 'updated', meetingId: 'room-1' });
    listener({ type: 'deleted', meetingId: 'room-1' });
    expect(registrations.has('meeting:room-1')).toBe(false);
    expect(service.subscribe.mock.results[0]!.value).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenLastCalledWith({ type: 'deleted', meetingId: 'room-1' });
    topics.expose('missing');
    await expect(registrations.get('meeting:missing')!.publisher.snapshot()).rejects.toThrow('not found');
    stop();
    topics.dispose();
  });
});
