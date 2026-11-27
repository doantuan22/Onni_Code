import { describe, expect, it } from 'vitest'
import { meetingTopic, MEETINGS_TOPIC } from '@onni/contract'
import { decodeMeetingEvent, decodeMeetingsTopicEvent } from './meeting-events.ts'

describe('meeting topic helpers', () => {
  it('uses the shared topic names', () => {
    expect(MEETINGS_TOPIC).toBe('meetings')
    expect(meetingTopic('room-1')).toBe('meeting:room-1')
  })

  it('decodes list changes', () => {
    for (const type of ['created', 'updated', 'deleted']) {
      expect(decodeMeetingsTopicEvent({ type, meetingId: 'room-1' })).toEqual({ type, meetingId: 'room-1' })
    }
    expect(decodeMeetingsTopicEvent({ type: 'created' })).toBeUndefined()
    expect(decodeMeetingsTopicEvent(null)).toBeUndefined()
  })

  it('decodes live turn events and ignores unknown or malformed payloads', () => {
    const event = { type: 'turn_delta', participantId: 'reviewer', turnId: 'turn-1', text: 'Reviewing', tool: 'read_file' }
    expect(decodeMeetingEvent(event)).toEqual(event)
    expect(decodeMeetingEvent({ type: 'status_changed', status: 'paused' })).toEqual({ type: 'status_changed', status: 'paused' })
    expect(decodeMeetingEvent({ type: 'status_changed', status: 'unknown' })).toBeUndefined()
    expect(decodeMeetingEvent({ type: 'turn_delta', text: 'missing identity' })).toBeUndefined()
    expect(decodeMeetingEvent({ type: 'future_event' })).toBeUndefined()
    expect(decodeMeetingEvent(undefined)).toBeUndefined()
  })
})
