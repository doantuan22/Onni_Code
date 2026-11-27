import type { InferRequestType, InferResponseType } from 'hono/client';
import { hc } from 'hono/client';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  createMeetingBodySchema, meetingControlBodySchema, meetingDecisionBodySchema,
  meetingDecisionSchema, meetingDetailSchema, meetingListResponseSchema,
  meetingMessageSchema, meetingSchema, meetingSummaryExportSchema,
  patchMeetingBodySchema, postMeetingMessageBodySchema,
} from '@onni/contract';
import { createOnniClient } from '@onni/api-client';
import type { AppType } from './app-type.ts';
import { createMeetingsRoutes } from './routes/meetings.ts';
import { fakeMeetingService, meetingFixture } from './routes/meetings.testkit.ts';

describe('meeting contracts match workspace routes', () => {
  const client = hc<AppType>('http://127.0.0.1');
  type Meetings = typeof client.api.v1.meetings;
  type Room = Meetings[':id'];
  type Mutual<Left, Right> = [Left] extends [Right] ? ([Right] extends [Left] ? true : false) : false;
  type Assert<Check extends true> = Check;
  type _Checks = [
    Assert<Mutual<z.infer<typeof meetingListResponseSchema>, InferResponseType<Meetings['$get'], 200>>>,
    Assert<Mutual<z.infer<typeof meetingSchema>, InferResponseType<Meetings['$post'], 201>>>,
    Assert<Mutual<z.infer<typeof meetingDetailSchema>, InferResponseType<Room['$get'], 200>>>,
    Assert<Mutual<z.infer<typeof meetingSchema>, InferResponseType<Room['$patch'], 200>>>,
    Assert<Mutual<{ ok: true }, InferResponseType<Room['$delete'], 200>>>,
    Assert<Mutual<z.infer<typeof meetingMessageSchema>, InferResponseType<Room['messages']['$post'], 201>>>,
    Assert<Mutual<z.infer<typeof meetingSchema>, InferResponseType<Room['control']['$post'], 200>>>,
    Assert<Mutual<z.infer<typeof meetingDecisionSchema>, InferResponseType<Room['decisions']['$post'], 200>>>,
    Assert<Mutual<z.infer<typeof meetingSummaryExportSchema>, InferResponseType<Room['summary']['$post'], 200>>>,
    Assert<Mutual<z.input<typeof createMeetingBodySchema>, InferRequestType<Meetings['$post']>['json']>>,
    Assert<Mutual<z.input<typeof patchMeetingBodySchema>, InferRequestType<Room['$patch']>['json']>>,
    Assert<Mutual<z.input<typeof postMeetingMessageBodySchema>, InferRequestType<Room['messages']['$post']>['json']>>,
    Assert<Mutual<z.input<typeof meetingControlBodySchema>, InferRequestType<Room['control']['$post']>['json']>>,
    Assert<Mutual<z.input<typeof meetingDecisionBodySchema>, InferRequestType<Room['decisions']['$post']>['json']>>,
  ];

  it('round trips every successful response through the inferred client and fixed schema', async () => {
    const service = fakeMeetingService(false);
    const app = new Hono().route('/api/v1', createMeetingsRoutes({ service: () => service }));
    const onni = createOnniClient<AppType>({
      baseUrl: 'http://127.0.0.1',
      fetch: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
        app.request(input instanceof Request ? input : String(input), init),
    });
    const meetings = onni.api.v1.meetings;
    const created = await meetings.$post({ json: { title: meetingFixture.title, participants: meetingFixture.participants } });
    expect(created.status).toBe(201);
    expect(meetingSchema.parse(await created.json())).toEqual(meetingFixture);
    const list = await meetings.$get();
    expect(meetingListResponseSchema.parse(await list.json()).meetings).toHaveLength(1);
    const param = { id: meetingFixture.id };
    const room = meetings[':id'];
    const detail = await room.$get({ param });
    expect(meetingDetailSchema.parse(await detail.json()).meeting).toEqual(meetingFixture);
    const patched = await room.$patch({ param, json: { title: 'Updated' } });
    expect(meetingSchema.parse(await patched.json()).title).toBe('Updated');
    const message = await room.messages.$post({ param, json: { content: 'Review this' } });
    expect(meetingMessageSchema.parse(await message.json()).content).toBe('Review this');
    const control = await room.control.$post({ param, json: { action: 'pause' } });
    expect(meetingSchema.parse(await control.json()).status).toBe('paused');
    const decision = await room.decisions.$post({ param, json: { action: 'create', title: 'Approved' } });
    expect(meetingDecisionSchema.parse(await decision.json()).detail).toBe('');
    const summary = await room.summary.$post({ param });
    expect(meetingSummaryExportSchema.parse(await summary.json()).markdown).toBe('# Updated');
    expect(await (await room.$delete({ param })).json()).toEqual({ ok: true });
  });

  it('keeps validation errors separate from not-found responses', async () => {
    const app = new Hono().route('/api/v1', createMeetingsRoutes({ service: () => fakeMeetingService(false) }));
    const invalid = await app.request('/api/v1/meetings', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toHaveProperty('error');
    const missing = await app.request('/api/v1/meetings/missing');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'Meeting not found' });
  });
});
