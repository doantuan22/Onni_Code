import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n'
import { MeetingsRoute } from './meetings-route'
import { MeetingsLoading } from './meetings-loading'
import type { MeetingDetail } from './meeting-types'
import * as api from './meetings-api'

vi.mock('./meetings-api')
vi.mock('@/api/ws', () => ({ subscribeTopic: () => () => {} }))
vi.mock('@/api/queries', () => ({ useProjects: () => ({ data: { projects: [] } }), useRunnerModels: () => ({ data: undefined, isPending: false, isError: false }) }))

const detail: MeetingDetail = {
  meeting: { id: 'room', title: 'Design review', status: 'discussing', participants: [{ id: 'ada', displayName: 'Ada', runner: 'claude' }], projects: [], maxAutoTurns: 5, createdAt: '', updatedAt: '', lastActivityAt: '' },
  messages: [], participantStates: [], sandboxWarnings: [],
  decisions: [{ id: 'd1', title: 'Ship it', detail: 'Keep this agent text', proposedBy: 'ada', status: 'proposed', createdAt: '' }],
}

function mount(room = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(<I18nProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[room ? '/meetings/room' : '/meetings']}><Routes><Route path="/meetings" element={<MeetingsRoute />} /><Route path="/meetings/:meetingId" element={<MeetingsRoute room />} /></Routes></MemoryRouter></QueryClientProvider></I18nProvider>)
}

function deferred() {
  let reject!: (error: Error) => void
  const promise = new Promise<never>((_resolve, fail) => { reject = fail })
  return { promise, reject }
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(api.getMeeting).mockResolvedValue(detail)
  vi.mocked(api.listMeetings).mockResolvedValue({ meetings: [] })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
})
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals() })

async function openDetails() {
  fireEvent.click(await screen.findByRole('button', { name: 'Toggle details' }))
  return screen.findByRole('dialog', { name: 'Meeting details' })
}

describe('Meeting decisions → tasks', () => {
  it('offers Create task on an accepted decision only, and opens the composer with its text', async () => {
    vi.mocked(api.getMeeting).mockResolvedValue({
      ...detail,
      decisions: [
        { ...detail.decisions[0]!, id: 'd1', title: 'Ship it', detail: 'Behind a flag', status: 'accepted' },
        { ...detail.decisions[0]!, id: 'd2', title: 'Maybe', detail: '', status: 'proposed' },
      ],
    })
    mount()
    const dialog = await openDetails()
    const buttons = within(dialog).getAllByRole('button', { name: 'Create task' })
    expect(buttons).toHaveLength(1)
    fireEvent.click(buttons[0]!)
    expect(JSON.parse(localStorage.getItem([...Object.keys(localStorage)].find((key) => key.includes('draft'))!)!).text).toBe('Ship it\n\nBehind a flag')
  })
})

describe('Meetings audit regressions', () => {
  it('opens mobile details with decisions and closes with Escape', async () => {
    mount()
    expect(screen.queryByRole('dialog')).toBeNull()
    const dialog = await openDetails()
    expect(within(dialog).getByText('Participants')).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Accept' })).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Export summary' })).toBeTruthy()
    expect(dialog.contains(document.activeElement)).toBe(true)
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Toggle details' }))
  })

  it('keeps the desktop aside visible and toggleable', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
    mount()
    expect(await screen.findByRole('complementary')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Toggle details' }))
    expect(screen.queryByRole('complementary')).toBeNull()
  })

  it('pins the desktop details aside independently from the chat scroller', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
    const { container } = mount()
    const aside = await screen.findByRole('complementary')
    const room = container.querySelector('[data-route="meeting-room"]')
    const chatScroll = screen.getByTestId('meeting-chat-scroll')
    expect(room?.className).toContain('h-full')
    expect(room?.className).toContain('min-h-0')
    expect(room?.className).toContain('overflow-hidden')
    expect(room?.className).not.toContain('min-h-full')
    expect(chatScroll.className).toContain('min-h-0')
    expect(chatScroll.className).toContain('overflow-y-auto')
    expect(chatScroll.contains(aside)).toBe(false)
    expect(aside.className).toContain('min-h-0')
    expect(aside.className).toContain('overflow-y-auto')
  })

  it('shows an ended meeting as closed and disables the controls and composer', async () => {
    vi.mocked(api.getMeeting).mockResolvedValue({ ...detail, meeting: { ...detail.meeting, status: 'concluded' } })
    mount()
    expect(await screen.findByText('Concluded')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Stop turn' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'End meeting' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Meeting ended' })).toBeNull()
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true)
  })

  it('locks the control group while pending and displays rejection', async () => {
    const pending = deferred()
    vi.mocked(api.controlMeeting).mockReturnValue(pending.promise)
    mount()
    const pause = await screen.findByRole('button', { name: 'Pause' })
    fireEvent.click(pause)
    await waitFor(() => expect((pause as HTMLButtonElement).disabled).toBe(true))
    fireEvent.click(pause)
    expect((screen.getByRole('button', { name: 'Stop turn' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'End meeting' }) as HTMLButtonElement).disabled).toBe(true)
    expect(api.controlMeeting).toHaveBeenCalledTimes(1)
    await act(async () => pending.reject(new Error('Control refused')))
    expect((await screen.findByRole('alert')).textContent).toContain('Could not update the meeting')
    expect(screen.getByRole('alert').textContent).toContain('Control refused')
    expect((pause as HTMLButtonElement).disabled).toBe(false)
  })

  it('shows failed send and retains the draft for retry', async () => {
    vi.mocked(api.postMeetingMessage).mockRejectedValue(new Error('Send refused'))
    mount()
    const composer = await screen.findByRole('textbox')
    fireEvent.change(composer, { target: { value: 'Keep my draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Could not send the message')
    expect((composer as HTMLTextAreaElement).value).toBe('Keep my draft')
  })

  it('locks decisions while pending and shows failure inside mobile details', async () => {
    const pending = deferred()
    vi.mocked(api.decideMeeting).mockReturnValue(pending.promise)
    mount()
    const dialog = await openDetails()
    const accept = within(dialog).getByRole('button', { name: 'Accept' })
    fireEvent.click(accept)
    await waitFor(() => expect((accept as HTMLButtonElement).disabled).toBe(true))
    fireEvent.click(accept)
    expect((within(dialog).getByRole('button', { name: 'Reject' }) as HTMLButtonElement).disabled).toBe(true)
    expect(api.decideMeeting).toHaveBeenCalledTimes(1)
    await act(async () => pending.reject(new Error('Decision refused')))
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Could not update the decision')
  })

  it('displays export failure and prevents duplicate requests', async () => {
    const pending = deferred()
    vi.mocked(api.exportMeetingSummary).mockReturnValue(pending.promise)
    mount()
    const dialog = await openDetails()
    const button = within(dialog).getByRole('button', { name: 'Export summary' })
    fireEvent.click(button)
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(true))
    fireEvent.click(button)
    expect(api.exportMeetingSummary).toHaveBeenCalledTimes(1)
    await act(async () => pending.reject(new Error('Export refused')))
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Could not export the summary')
  })

  it('translates list, creation fields and loading copy into Vietnamese', async () => {
    localStorage.setItem('onni-language', 'vi')
    mount(false)
    const [create] = await screen.findAllByRole('button', { name: 'Cuộc họp mới' })
    fireEvent.click(create!)
    const dialog = await screen.findByRole('dialog', { name: 'Cuộc họp mới' })
    expect(within(dialog).getByPlaceholderText('Các agent nên thảo luận điều gì?')).toBeTruthy()
    expect(within(dialog).getByLabelText('Tên hiển thị')).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Huỷ' })).toBeTruthy()
    cleanup()
    render(<I18nProvider><MeetingsLoading /></I18nProvider>)
    expect(await screen.findByText('Đang tải cuộc họp…')).toBeTruthy()
  })

  it('translates room controls, placeholders and details without changing authored text', async () => {
    localStorage.setItem('onni-language', 'vi')
    mount()
    expect(await screen.findByRole('button', { name: 'Tạm dừng' })).toBeTruthy()
    expect(screen.getByPlaceholderText('Nhắn tin cho phòng… Dùng @ để nhắc đến agent')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Ẩn/hiện chi tiết' }))
    const dialog = await screen.findByRole('dialog', { name: 'Chi tiết cuộc họp' })
    expect(within(dialog).getByText('Người tham gia')).toBeTruthy()
    expect(within(dialog).getByText('Quyết định')).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Chấp nhận' })).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Từ chối' })).toBeTruthy()
    expect(within(dialog).getByText('Keep this agent text')).toBeTruthy()
  })

  it('uses shared loading and error states for list and detail failures', async () => {
    const pending = deferred()
    vi.mocked(api.listMeetings).mockReturnValue(pending.promise)
    mount(false)
    expect(await screen.findByText('Loading meetings…')).toBeTruthy()
    await act(async () => pending.reject(new Error('List unavailable')))
    expect((await screen.findByText('Could not load meetings')).closest('[data-slot="centered-state"]')).toBeTruthy()
    expect(screen.getByText('List unavailable')).toBeTruthy()
    cleanup()
    vi.mocked(api.getMeeting).mockRejectedValue(new Error('Room unavailable'))
    mount()
    expect((await screen.findByText('Could not load the meeting')).closest('[data-slot="centered-state"]')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Back to meetings' })).toBeTruthy()
  })
})

describe('Deleting a meeting', () => {
  it('deletes only after confirmation and returns to the list', async () => {
    vi.mocked(api.deleteMeeting).mockResolvedValue({ ok: true })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Delete meeting' }))
    const confirm = await screen.findByRole('alertdialog')
    expect(api.deleteMeeting).not.toHaveBeenCalled()
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete permanently' }))
    await waitFor(() => expect(api.deleteMeeting).toHaveBeenCalledWith('room'))
    expect(await screen.findByText('No meetings yet')).toBeTruthy()
  })
})

describe('Meetings UI polish', () => {
  it('uses AppSelect instead of raw <select> and dvh sizing in CreateMeetingDialog', async () => {
    mount(false)
    const [create] = await screen.findAllByRole('button', { name: 'New Meeting' })
    fireEvent.click(create!)
    const dialog = await screen.findByRole('dialog', { name: 'New Meeting' })
    expect(dialog.querySelector('select')).toBeNull()
    expect(within(dialog).getByLabelText('Runner').getAttribute('data-slot')).toBe('app-select')
    expect(dialog.className).not.toContain('90vh')
    expect(dialog.className).toContain('max-h-[calc(100dvh-2rem)]')
  })

  it('gives MeetingCard a focus-visible ring and MeetingDrawer rotating chevron icons', async () => {
    vi.mocked(api.listMeetings).mockResolvedValue({
      meetings: [{ ...detail.meeting, id: 'm1', title: 'Sync', status: 'idle', messageCount: 0, lastActivityAt: '2026-11-27T09:00:00.000Z' }],
    })
    mount(false)
    const cardButton = (await screen.findByText('Sync')).closest('button')!
    expect(cardButton.className).toContain('focus-visible:ring-2')
    cleanup()

    mount(true)
    const dialog = await openDetails()
    expect(dialog.textContent).not.toContain('⌄')
    expect(dialog.querySelectorAll('svg').length).toBeGreaterThan(0)
  })
})
