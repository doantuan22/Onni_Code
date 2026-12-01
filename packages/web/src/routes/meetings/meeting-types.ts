import type { Runner } from '@onni/api-client'

export type MeetingStatus = 'idle' | 'discussing' | 'waiting_user' | 'paused' | 'concluded'
export type MeetingParticipant = { id: string; displayName: string; runner: Runner; model?: string; role?: string; accountId?: string }
export type MeetingProjectRef = { projectId?: string; name: string; root: string; addedAt: string }
export type MeetingProjectInput = { projectId?: string; name?: string; root?: string }
export type MeetingMessage = { seq: number; id: string; authorType: 'user' | 'agent' | 'system'; participantId?: string; displayName: string; content: string; mentions?: string[]; toolSummary?: string[]; isDecisionCandidate?: boolean; createdAt: string }
export type MeetingDecision = { id: string; title: string; detail: string; sourceMessageSeq?: number; proposedBy: string; status: 'proposed' | 'accepted' | 'rejected'; note?: string; createdAt: string }
export type MeetingParticipantState = { participantId: string; state: 'idle' | 'thinking' | 'error'; tokensUsed?: number; costUsd?: number; error?: string }
export type Meeting = { id: string; title: string; status: MeetingStatus; participants: MeetingParticipant[]; projects: MeetingProjectRef[]; maxAutoTurns: number; notes?: string; createdAt: string; updatedAt: string; lastActivityAt: string }
export type MeetingSummary = Meeting & { messageCount: number }
export type MeetingDetail = { meeting: Meeting; messages: MeetingMessage[]; decisions: MeetingDecision[]; participantStates: MeetingParticipantState[]; sandboxWarnings: { participantId: string; reason: string }[] }
export type MeetingListResponse = { meetings: MeetingSummary[] }
export type CreateMeetingBody = { title: string; participants: MeetingParticipant[]; projects?: MeetingProjectInput[]; maxAutoTurns?: number }
export type PostMeetingMessageBody = { content: string; mentions?: string[] }
export type MeetingControlBody = { action: 'pause' | 'resume' | 'stop_turn' | 'conclude' }
export type PatchMeetingBody = { notes?: string }
export type MeetingDecisionBody = { action: 'create'; title: string; detail?: string; sourceMessageSeq?: number; status?: 'proposed' | 'accepted'; note?: string } | { action: 'accept' | 'reject'; decisionId: string; note?: string }
export type MeetingSummaryExport = { path: string; markdown: string }
