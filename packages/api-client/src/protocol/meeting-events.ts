import {
  meetingEventSchema,
  meetingsTopicEventSchema,
  type MeetingEvent,
  type MeetingsTopicEvent,
} from '@onni/contract'

export function decodeMeetingEvent(data: unknown): MeetingEvent | undefined {
  const parsed = meetingEventSchema.safeParse(data)
  return parsed.success ? parsed.data : undefined
}

export function decodeMeetingsTopicEvent(data: unknown): MeetingsTopicEvent | undefined {
  const parsed = meetingsTopicEventSchema.safeParse(data)
  return parsed.success ? parsed.data : undefined
}
