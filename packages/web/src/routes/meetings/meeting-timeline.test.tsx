import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n'
import type { MeetingMessage, MeetingParticipant } from './meeting-types'
import { MeetingTimeline } from './meeting-timeline'

const participant: MeetingParticipant = { id: 'ada', displayName: 'Ada', runner: 'claude', model: 'sonnet', role: 'Architect' }
const message: MeetingMessage = { seq: 1, id: 'm1', authorType: 'agent', participantId: 'ada', displayName: 'Ada', content: '**Ready**', toolSummary: ['git status'], createdAt: '2026-11-27T09:00:00.000Z' }

describe('MeetingTimeline', () => {
  afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks() })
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
  it('translates tool counts and live status, preserves agent text, and uses the UI time locale', async () => {
    localStorage.setItem('onni-language', 'vi')
    const format = vi.spyOn(Date.prototype, 'toLocaleTimeString')
    render(<I18nProvider><MeetingTimeline messages={[{ ...message, toolSummary: ['git status', 'git diff'] }]} participants={[participant]} liveDeltas={{ ada: 'Still thinking' }} /></I18nProvider>)
    expect(await screen.findByText('2 lần gọi công cụ')).toBeTruthy()
    expect(screen.getByText('đang suy nghĩ…')).toBeTruthy()
    expect(screen.getByText('Architect')).toBeTruthy()
    expect(screen.getByText('Still thinking')).toBeTruthy()
    expect(format).toHaveBeenCalledWith('vi', { hour: 'numeric', minute: '2-digit' })
  })

  it('aligns user messages on the right and agent messages on the left within a centered chat measure', () => {
    const userMessage: MeetingMessage = { seq: 2, id: 'm2', authorType: 'user', displayName: 'You', content: 'Please review this.', createdAt: '2026-11-27T09:01:00.000Z' }
    render(<MeetingTimeline messages={[message, userMessage]} participants={[participant]} />)
    const timeline = screen.getByTestId('meeting-timeline')
    expect(timeline.className).toContain('mx-auto')
    expect(timeline.className).toContain('max-w-[var(--chat-measure)]')
    const [agentRow, userRow] = screen.getAllByTestId('timeline-message')
    expect(agentRow?.getAttribute('data-author-type')).toBe('agent')
    expect(agentRow?.className).not.toContain('flex-row-reverse')
    expect(agentRow?.className).not.toContain('ml-auto')
    expect(userRow?.getAttribute('data-author-type')).toBe('user')
    expect(userRow?.className).toContain('flex-row-reverse')
    expect(userRow?.className).toContain('ml-auto')
    expect(agentRow?.querySelector('.rounded-lg')).toBeTruthy()
    expect(agentRow?.querySelector('.rounded-2xl')).toBeNull()
  })
})
