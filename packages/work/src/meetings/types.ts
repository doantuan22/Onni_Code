import type {
  CreateMeetingBody,
  Meeting,
  MeetingControlBody,
  MeetingDecision,
  MeetingDecisionBody,
  MeetingDetail,
  MeetingEvent,
  MeetingMessage,
  MeetingSummary,
  MeetingSummaryExport,
  MeetingsTopicEvent,
  PatchMeetingBody,
  PostMeetingMessageBody,
} from '@onni/contract';

/** The seam between the HTTP routes and the meeting engine (store + orchestrator). Routes depend only on this. */
export interface MeetingService {
  list(): Promise<MeetingSummary[]>;
  create(body: CreateMeetingBody): Promise<Meeting>;
  get(id: string): Promise<MeetingDetail | null>;
  patch(id: string, body: PatchMeetingBody): Promise<Meeting | null>;
  remove(id: string): Promise<boolean>;
  postMessage(id: string, body: PostMeetingMessageBody): Promise<MeetingMessage | null>;
  control(id: string, body: MeetingControlBody): Promise<Meeting | null>;
  decide(id: string, body: MeetingDecisionBody): Promise<MeetingDecision | null>;
  exportSummary(id: string): Promise<MeetingSummaryExport | null>;
  /** Subscribe to one meeting's live events; returns the unsubscribe. */
  subscribe(id: string, listener: (event: MeetingEvent) => void): () => void;
  /** Subscribe to list-level changes (created/updated/deleted). */
  subscribeList(listener: (event: MeetingsTopicEvent) => void): () => void;
  /** Stop all running turns (server shutdown). */
  dispose(): Promise<void>;
}

/** Resolves a project reference to a registered project (name + absolute root); null when unknown. */
export type MeetingProjectResolver = (input: { projectId?: string; root?: string }) => Promise<{ projectId?: string; name: string; root: string } | null>;
