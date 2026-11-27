import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { MeetingMessage, MeetingParticipant } from './meeting-types'
import { MeetingTimeline } from './meeting-timeline'

const participant: MeetingParticipant = { id: 'ada', displayName: 'Ada', runner: 'claude', model: 'sonnet', role: 'Architect' }
const message: MeetingMessage = { seq: 1, id: 'm1', authorType: 'agent', participantId: 'ada', displayName: 'Ada', content: '**Ready**', toolSummary: ['git status'], createdAt: '2026-11-27T09:00:00.000Z' }

describe('MeetingTimeline', () => {
  it('renders agent role, markdown content, and collapsed tool calls', () => {
    render(<MeetingTimeline messages={[message]} participants={[participant]} />)
    expect(screen.getByText('Architect')).toBeTruthy()
    expect(screen.getByText('Ready')).toBeTruthy()
    expect(screen.getByText('1 tool call')).toBeTruthy()
    expect(screen.queryByText('git status')).toBeNull()
  })

  it('renders live turn deltas separately from persisted messages', () => {
    render(<MeetingTimeline messages={[]} participants={[participant]} liveDeltas={{ ada: 'Still thinking' }} />)
    expect(screen.getByTestId('live-turn').textContent).toContain('Still thinking')
  })
})
