import { z } from 'zod';
import { runnerSchema } from './health.ts';

/** Meeting room: peer group chat of a user and N agents (docs/design/meeting-room.md). */

export const MEETING_MAX_PARTICIPANTS = 8;
export const MEETING_MAX_PROJECTS = 12;
export const MEETING_DEFAULT_MAX_AUTO_TURNS = 4;
export const MEETING_MAX_AUTO_TURNS = 20;
export const MEETING_MAX_MESSAGE_LENGTH = 50_000;
export const MEETING_MAX_NOTE_LENGTH = 2_000;
export const MEETING_MAX_NOTES_LENGTH = 20_000;

const id = z.string().min(1).max(120);
const timestamp = z.string().min(1).max(40);

export const meetingStatusSchema = z.enum(['idle', 'discussing', 'waiting_user', 'paused', 'concluded']);
export type MeetingStatus = z.infer<typeof meetingStatusSchema>;

export const meetingParticipantSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, 'lowercase letters, digits, - or _'),
  displayName: z.string().min(1).max(60),
  runner: runnerSchema,
  model: z.string().max(200).optional(),
  role: z.string().max(500).optional(),
  accountId: z.string().max(200).optional(),
});
export type MeetingParticipant = z.infer<typeof meetingParticipantSchema>;

export const meetingProjectRefSchema = z.object({
  projectId: z.string().max(200).optional(),
  name: z.string().min(1).max(200),
  root: z.string().min(1).max(4096),
  addedAt: timestamp,
});
export type MeetingProjectRef = z.infer<typeof meetingProjectRefSchema>;

export const meetingMessageSchema = z.object({
  seq: z.number().int().nonnegative(),
  id,
  authorType: z.enum(['user', 'agent', 'system']),
  participantId: z.string().optional(),
  displayName: z.string(),
  content: z.string(),
  mentions: z.array(z.string()).optional(),
  toolSummary: z.array(z.string()).optional(),
  isDecisionCandidate: z.boolean().optional(),
  createdAt: timestamp,
});
export type MeetingMessage = z.infer<typeof meetingMessageSchema>;

export const meetingDecisionStatusSchema = z.enum(['proposed', 'accepted', 'rejected']);
export type MeetingDecisionStatus = z.infer<typeof meetingDecisionStatusSchema>;

export const meetingDecisionSchema = z.object({
  id,
  title: z.string().min(1).max(300),
  detail: z.string().max(MEETING_MAX_MESSAGE_LENGTH),
  sourceMessageSeq: z.number().int().optional(),
  proposedBy: z.string(),
  status: meetingDecisionStatusSchema,
  /** The user's own reason or remark when recording, accepting or rejecting. */
  note: z.string().max(MEETING_MAX_NOTE_LENGTH).optional(),
  createdAt: timestamp,
});
export type MeetingDecision = z.infer<typeof meetingDecisionSchema>;

/** Live per-participant state shown in the drawer. */
export const meetingParticipantStateSchema = z.object({
  participantId: z.string(),
  state: z.enum(['idle', 'thinking', 'error']),
  tokensUsed: z.number().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
  error: z.string().optional(),
});
export type MeetingParticipantState = z.infer<typeof meetingParticipantStateSchema>;

export const meetingSchema = z.object({
  id,
  title: z.string().min(1).max(200),
  status: meetingStatusSchema,
  participants: z.array(meetingParticipantSchema).max(MEETING_MAX_PARTICIPANTS),
  projects: z.array(meetingProjectRefSchema).max(MEETING_MAX_PROJECTS),
  maxAutoTurns: z.number().int().min(1).max(MEETING_MAX_AUTO_TURNS),
  /** Free-form notes the user keeps for the room; agents read them too. */
  notes: z.string().max(MEETING_MAX_NOTES_LENGTH).optional(),
  createdAt: timestamp,
  updatedAt: timestamp,
  lastActivityAt: timestamp,
});
export type Meeting = z.infer<typeof meetingSchema>;

export const meetingSummarySchema = meetingSchema.extend({
  messageCount: z.number().int().nonnegative(),
});
export type MeetingSummary = z.infer<typeof meetingSummarySchema>;

export const meetingListResponseSchema = z.object({ meetings: z.array(meetingSummarySchema) });
export type MeetingListResponse = z.infer<typeof meetingListResponseSchema>;

export const meetingDetailSchema = z.object({
  meeting: meetingSchema,
  messages: z.array(meetingMessageSchema),
  decisions: z.array(meetingDecisionSchema),
  participantStates: z.array(meetingParticipantStateSchema),
  /** Participants whose backend cannot take extra directories (paths go in the prompt only). */
  sandboxWarnings: z.array(z.object({ participantId: z.string(), reason: z.string() })),
});
export type MeetingDetail = z.infer<typeof meetingDetailSchema>;

export const meetingProjectInputSchema = z.object({
  projectId: z.string().max(200).optional(),
  name: z.string().min(1).max(200).optional(),
  root: z.string().min(1).max(4096).optional(),
});
export type MeetingProjectInput = z.infer<typeof meetingProjectInputSchema>;

export const createMeetingBodySchema = z.object({
  title: z.string().min(1).max(200),
  participants: z.array(meetingParticipantSchema).min(1).max(MEETING_MAX_PARTICIPANTS),
  projects: z.array(meetingProjectInputSchema).max(MEETING_MAX_PROJECTS).optional(),
  maxAutoTurns: z.number().int().min(1).max(MEETING_MAX_AUTO_TURNS).optional(),
});
export type CreateMeetingBody = z.infer<typeof createMeetingBodySchema>;

export const patchMeetingBodySchema = z.object({
  title: z.string().min(1).max(200).optional(),
  participants: z.array(meetingParticipantSchema).min(1).max(MEETING_MAX_PARTICIPANTS).optional(),
  projects: z.array(meetingProjectInputSchema).max(MEETING_MAX_PROJECTS).optional(),
  maxAutoTurns: z.number().int().min(1).max(MEETING_MAX_AUTO_TURNS).optional(),
  notes: z.string().max(MEETING_MAX_NOTES_LENGTH).optional(),
});
export type PatchMeetingBody = z.infer<typeof patchMeetingBodySchema>;

export const postMeetingMessageBodySchema = z.object({
  content: z.string().min(1).max(MEETING_MAX_MESSAGE_LENGTH),
  /** participantIds; when empty the server also parses `@name` out of content. */
  mentions: z.array(z.string()).max(MEETING_MAX_PARTICIPANTS).optional(),
});
export type PostMeetingMessageBody = z.infer<typeof postMeetingMessageBodySchema>;

export const meetingControlBodySchema = z.object({
  action: z.enum(['pause', 'resume', 'stop_turn', 'conclude']),
});
export type MeetingControlBody = z.infer<typeof meetingControlBodySchema>;

export const meetingDecisionBodySchema = z.union([
  z.object({
    action: z.literal('create'),
    title: z.string().min(1).max(300),
    detail: z.string().max(MEETING_MAX_MESSAGE_LENGTH).default(''),
    sourceMessageSeq: z.number().int().optional(),
    /** A decision the user records themselves is usually final; omitted keeps the old `proposed`. */
    status: z.enum(['proposed', 'accepted']).optional(),
    note: z.string().max(MEETING_MAX_NOTE_LENGTH).optional(),
  }),
  z.object({ action: z.enum(['accept', 'reject']), decisionId: id, note: z.string().max(MEETING_MAX_NOTE_LENGTH).optional() }),
]);
export type MeetingDecisionBody = z.infer<typeof meetingDecisionBodySchema>;

export const meetingIdParamSchema = z.object({ id });

export const meetingSummaryExportSchema = z.object({ path: z.string(), markdown: z.string() });
export type MeetingSummaryExport = z.infer<typeof meetingSummaryExportSchema>;

/** WebSocket payloads on topic `meetings` (list changes) and `meeting:<id>`. */
export const meetingsTopicEventSchema = z.object({
  type: z.enum(['created', 'updated', 'deleted']),
  meetingId: id,
});
export type MeetingsTopicEvent = z.infer<typeof meetingsTopicEventSchema>;

export const meetingEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('turn_started'), participantId: z.string(), turnId: z.string() }),
  z.object({
    type: z.literal('turn_delta'),
    participantId: z.string(),
    turnId: z.string(),
    text: z.string().optional(),
    tool: z.string().optional(),
  }),
  z.object({ type: z.literal('turn_completed'), participantId: z.string(), turnId: z.string(), error: z.string().optional() }),
  z.object({ type: z.literal('message_added'), message: meetingMessageSchema }),
  z.object({ type: z.literal('decision_updated'), decision: meetingDecisionSchema }),
  z.object({ type: z.literal('status_changed'), status: meetingStatusSchema }),
  z.object({ type: z.literal('participant_state'), state: meetingParticipantStateSchema }),
  z.object({ type: z.literal('meeting_updated'), meeting: meetingSchema }),
]);
export type MeetingEvent = z.infer<typeof meetingEventSchema>;

export const meetingTopic = (meetingId: string): string => `meeting:${meetingId}`;
export const MEETINGS_TOPIC = 'meetings';
