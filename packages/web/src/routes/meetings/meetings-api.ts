import { API_PREFIX, getApiBaseUrl } from '@onni/api-client'
import type { CreateMeetingBody, Meeting, MeetingControlBody, MeetingDecisionBody, MeetingDetail, MeetingListResponse, MeetingMessage, MeetingSummaryExport, PatchMeetingBody, PostMeetingMessageBody } from './meeting-types'

const basePath = `${API_PREFIX}/meetings`

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${basePath}${path}`, {
    ...init,
    credentials: 'include',
    headers: { accept: 'application/json', ...init?.headers },
  })
  const raw = await response.text()
  let body: unknown = undefined
  try {
    body = raw ? JSON.parse(raw) : undefined
  } catch {
    body = raw
  }
  if (!response.ok) {
    // The server answers `{ error }`; older paths used `{ message }`.
    const detail = typeof body === 'object' && body !== null
      ? ((body as { error?: unknown }).error ?? (body as { message?: unknown }).message)
      : undefined
    const message = typeof detail === 'string' && detail ? detail : `Meeting request failed (${response.status})`
    throw new Error(message)
  }
  return body as T
}

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

export const listMeetings = (): Promise<MeetingListResponse> => request('')
export const getMeeting = (id: string): Promise<MeetingDetail> => request(`/${encodeURIComponent(id)}`)
export const createMeeting = (body: CreateMeetingBody): Promise<Meeting> => request('', json(body))
export const postMeetingMessage = (id: string, body: PostMeetingMessageBody): Promise<MeetingMessage> =>
  request(`/${encodeURIComponent(id)}/messages`, json(body))
export const patchMeeting = (id: string, body: PatchMeetingBody): Promise<Meeting> =>
  request(`/${encodeURIComponent(id)}`, { ...json(body), method: 'PATCH' })
export const deleteMeeting = (id: string): Promise<{ ok: true }> =>
  request(`/${encodeURIComponent(id)}`, { method: 'DELETE' })
export const controlMeeting = (id: string, body: MeetingControlBody): Promise<Meeting> =>
  request(`/${encodeURIComponent(id)}/control`, json(body))
export const decideMeeting = (id: string, body: MeetingDecisionBody) =>
  request(`/${encodeURIComponent(id)}/decisions`, json(body))
export const exportMeetingSummary = (id: string): Promise<MeetingSummaryExport> =>
  request(`/${encodeURIComponent(id)}/summary`, { headers: { accept: 'application/json' } })
