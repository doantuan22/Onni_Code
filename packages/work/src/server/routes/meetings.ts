import { Hono } from 'hono';
import {
  createMeetingBodySchema,
  meetingControlBodySchema,
  meetingDecisionBodySchema,
  meetingIdParamSchema,
  meetingTopic,
  MEETINGS_TOPIC,
  patchMeetingBodySchema,
  postMeetingMessageBodySchema,
  type MeetingEvent,
} from '@onni/contract';
import type { MeetingService } from '../../meetings/types.ts';
import { jsonZodValidator, paramZodValidator } from '../validators.ts';
import type { SocketHub } from '../ws.ts';

export interface MeetingRouteDeps {
  service: () => MeetingService;
  topics?: Pick<ReturnType<typeof registerMeetingTopics>, 'expose' | 'remove'>;
}

export function registerMeetingTopics(hub: SocketHub, service: () => MeetingService) {
  const topics = new Map<string, () => void>();
  const remove = (id: string): void => {
    topics.get(id)?.();
    topics.delete(id);
  };
  const expose = (id: string): void => {
    if (topics.has(id)) return;
    topics.set(id, hub.registerTopic(meetingTopic(id), {
      snapshot: async (): Promise<MeetingEvent> => {
        const detail = await service().get(id);
        if (!detail) throw new Error('Meeting not found');
        return { type: 'meeting_updated', meeting: detail.meeting };
      },
      start: (publish) => service().subscribe(id, publish),
    }, { loopbackReadable: false }));
  };
  const offList = hub.registerTopic(MEETINGS_TOPIC, {
    snapshot: async () => { throw new Error('Load the meeting list through GET /meetings'); },
    start: (publish) => service().subscribeList((event) => {
      if (event.type === 'deleted') remove(event.meetingId);
      else expose(event.meetingId);
      publish(event);
    }),
  }, { loopbackReadable: false });
  return {
    expose,
    remove,
    dispose: () => {
      offList();
      for (const id of topics.keys()) remove(id);
    },
  };
}

export function createMeetingsRoutes({ service, topics }: MeetingRouteDeps) {
  return new Hono()
    .get('/meetings', async (c) => {
      const meetings = await service().list();
      for (const meeting of meetings) topics?.expose(meeting.id);
      return c.json({ meetings });
    })
    .post('/meetings', jsonZodValidator(createMeetingBodySchema), async (c) => {
      const meeting = await service().create(c.req.valid('json'));
      topics?.expose(meeting.id);
      return c.json(meeting, 201);
    })
    .get('/meetings/:id', paramZodValidator(meetingIdParamSchema), async (c) => {
      const { id } = c.req.valid('param');
      const detail = await service().get(id);
      if (!detail) return c.json({ error: 'Meeting not found' }, 404);
      topics?.expose(id);
      return c.json(detail);
    })
    .patch('/meetings/:id', paramZodValidator(meetingIdParamSchema), jsonZodValidator(patchMeetingBodySchema), async (c) => {
      const { id } = c.req.valid('param');
      const meeting = await service().patch(id, c.req.valid('json'));
      if (!meeting) return c.json({ error: 'Meeting not found' }, 404);
      topics?.expose(id);
      return c.json(meeting);
    })
    .delete('/meetings/:id', paramZodValidator(meetingIdParamSchema), async (c) => {
      const { id } = c.req.valid('param');
      if (!await service().remove(id)) return c.json({ error: 'Meeting not found' }, 404);
      topics?.remove(id);
      return c.json({ ok: true as const });
    })
    .post('/meetings/:id/messages', paramZodValidator(meetingIdParamSchema), jsonZodValidator(postMeetingMessageBodySchema), async (c) => {
      const { id } = c.req.valid('param');
      const message = await service().postMessage(id, c.req.valid('json'));
      if (!message) return c.json({ error: 'Meeting not found' }, 404);
      topics?.expose(id);
      return c.json(message, 201);
    })
    .post('/meetings/:id/control', paramZodValidator(meetingIdParamSchema), jsonZodValidator(meetingControlBodySchema), async (c) => {
      const { id } = c.req.valid('param');
      const meeting = await service().control(id, c.req.valid('json'));
      if (!meeting) return c.json({ error: 'Meeting not found' }, 404);
      topics?.expose(id);
      return c.json(meeting);
    })
    .post('/meetings/:id/decisions', paramZodValidator(meetingIdParamSchema), jsonZodValidator(meetingDecisionBodySchema), async (c) => {
      const { id } = c.req.valid('param');
      const decision = await service().decide(id, c.req.valid('json'));
      if (!decision) return c.json({ error: 'Meeting or decision not found' }, 404);
      topics?.expose(id);
      return c.json(decision);
    })
    .post('/meetings/:id/summary', paramZodValidator(meetingIdParamSchema), async (c) => {
      const { id } = c.req.valid('param');
      const summary = await service().exportSummary(id);
      if (!summary) return c.json({ error: 'Meeting not found' }, 404);
      topics?.expose(id);
      return c.json(summary);
    });
}
