import { randomUUID } from 'node:crypto';
import {
  createMeetingBodySchema,
  meetingDecisionSchema,
  meetingControlBodySchema,
  meetingDecisionBodySchema,
  meetingProjectInputSchema,
  meetingSchema,
  patchMeetingBodySchema,
  postMeetingMessageBodySchema,
  type CreateMeetingBody,
  type Meeting,
  type MeetingDecision,
  type MeetingDetail,
  type MeetingEvent,
  type MeetingParticipant,
  type MeetingProjectInput,
  type MeetingSummary,
  type MeetingsTopicEvent,
  type PatchMeetingBody,
  type PostMeetingMessageBody,
} from '@onni/contract';
import type { AgentHomePaths } from '../agent-config/catalog.ts';
import { isAbsolutePath } from '../paths.ts';
import type { AgentRunner } from '../core/agent-runner.ts';
import type { MeetingService, MeetingProjectResolver } from './types.ts';
import { MeetingOrchestrator } from './orchestrator.ts';
import { purgeAgentSessions } from './purge.ts';
import { safeMeetingId, MeetingStore } from './store.ts';

type RunnerFactory = (backend: MeetingParticipant['runner']) => AgentRunner;

export interface CreateMeetingServiceOptions {
  resolveProject: MeetingProjectResolver;
  createRunner?: RunnerFactory;
  now?: () => string;
  id?: () => string;
  store?: MeetingStore;
  /** Where the agent CLIs keep transcripts; defaults to this host's. */
  agentHomes?: AgentHomePaths;
}

const promptOnlyBackends = new Set<MeetingParticipant['runner']>(['codex', 'cursor', 'cline', 'opencode', 'antigravity', 'commandcode']);

export function createMeetingService(options: CreateMeetingServiceOptions): MeetingService {
  const store = options.store ?? new MeetingStore();
  const now = options.now ?? (() => new Date().toISOString());
  const makeId = options.id ?? randomUUID;
  const listeners = new Map<string, Set<(event: MeetingEvent) => void>>();
  const listListeners = new Set<(event: MeetingsTopicEvent) => void>();
  const removing = new Set<string>();
  let initialized: Promise<void> | undefined;
  const emit = (meetingId: string, event: MeetingEvent): void => {
    for (const listener of listeners.get(meetingId) ?? []) listener(event);
  };
  const orchestrator = new MeetingOrchestrator({ store, createRunner: options.createRunner, now, emit });

  const ready = async (): Promise<void> => {
    if (!initialized) {
      initialized = (async () => {
        await store.initialize();
        for (const { meeting } of await store.listMeetings()) {
          const recovered = meeting.status === 'discussing'
            ? meetingSchema.parse({ ...meeting, status: 'waiting_user', updatedAt: now(), lastActivityAt: now() })
            : meeting;
          if (recovered !== meeting) await store.saveMeeting(recovered);
          orchestrator.register(recovered);
        }
      })();
    }
    await initialized;
  };
  const publishList = (type: MeetingsTopicEvent['type'], meetingId: string): void => {
    const event: MeetingsTopicEvent = { type, meetingId };
    for (const listener of listListeners) listener(event);
  };
  const find = async (id: string): Promise<Meeting | null> => safeMeetingId(id) && !removing.has(id) ? store.getMeeting(id) : null;
  const resolveProjects = async (inputs: MeetingProjectInput[] = []): Promise<Meeting['projects']> => {
    const projects: Meeting['projects'] = [];
    for (const raw of inputs) {
      const input = meetingProjectInputSchema.parse(raw);
      const resolved = await options.resolveProject({ projectId: input.projectId, root: input.root });
      if (!resolved || !isAbsolutePath(resolved.root)) throw new Error(`Project is not registered or has no absolute root: ${input.projectId ?? input.root ?? input.name ?? 'unknown'}`);
      if (!projects.some((project) => project.root === resolved.root)) {
        projects.push({ projectId: resolved.projectId, name: input.name ?? resolved.name, root: resolved.root, addedAt: now() });
      }
    }
    return projects;
  };

  return {
    async list(): Promise<MeetingSummary[]> {
      await ready();
      return (await store.listMeetings()).map(({ meeting, messageCount }) => ({ ...meeting, messageCount }));
    },
    async create(raw: CreateMeetingBody): Promise<Meeting> {
      await ready();
      const body = createMeetingBodySchema.parse(raw);
      const id = makeId();
      if (!safeMeetingId(id)) throw new Error('Generated invalid meeting id');
      const timestamp = now();
      const meeting = meetingSchema.parse({
        id, title: body.title, status: 'idle', participants: body.participants,
        projects: await resolveProjects(body.projects), maxAutoTurns: body.maxAutoTurns ?? 4,
        createdAt: timestamp, updatedAt: timestamp, lastActivityAt: timestamp,
      });
      await store.createWorkspace(id);
      await store.saveMeeting(meeting);
      orchestrator.register(meeting);
      publishList('created', id);
      return meeting;
    },
    async get(id: string): Promise<MeetingDetail | null> {
      await ready();
      if (!safeMeetingId(id)) return null;
      const meeting = await find(id);
      if (!meeting) return null;
      const messages = await store.getMessages(id);
      const decisions = await store.getDecisions(id);
      const participantStates = orchestrator.participantStates(id);
      const sandboxWarnings = meeting.participants
        .filter((participant) => promptOnlyBackends.has(participant.runner))
        .map((participant) => ({ participantId: participant.id, reason: participant.runner === 'antigravity'
          ? 'Project directories are kept out of Antigravity permissions to preserve its files-only default; project paths are provided in the prompt only.'
          : `${participant.runner} cannot enforce additional project directories; project paths are provided in the prompt only.` }));
      return { meeting, messages, decisions, participantStates, sandboxWarnings };
    },
    async patch(id: string, raw: PatchMeetingBody): Promise<Meeting | null> {
      await ready();
      if (!safeMeetingId(id)) return null;
      const current = await find(id);
      if (!current) return null;
      const body = patchMeetingBodySchema.parse(raw);
      const meeting = meetingSchema.parse({
        ...current,
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.participants !== undefined ? { participants: body.participants } : {}),
        ...(body.projects !== undefined ? { projects: await resolveProjects(body.projects) } : {}),
        ...(body.maxAutoTurns !== undefined ? { maxAutoTurns: body.maxAutoTurns } : {}),
        ...(body.notes !== undefined ? { notes: body.notes } : {}),
        updatedAt: now(), lastActivityAt: now(),
      });
      await store.saveMeeting(meeting);
      await orchestrator.updateMeeting(meeting);
      emit(id, { type: 'meeting_updated', meeting });
      publishList('updated', id);
      return meeting;
    },
    async remove(id: string): Promise<boolean> {
      await ready();
      if (!safeMeetingId(id)) return false;
      const current = await find(id);
      if (!current) return false;
      removing.add(id);
      try {
        await orchestrator.forget(id);
        // Transcripts first: if one cannot be erased the meeting stays listed and deletion can be retried.
        await purgeAgentSessions(store.workspaceDir(id), await store.getSessions(id), options.agentHomes);
        await store.remove(id);
      } catch (error) {
        orchestrator.register(await store.getMeeting(id) ?? current);
        throw error;
      } finally {
        removing.delete(id);
      }
      listeners.delete(id);
      publishList('deleted', id);
      return true;
    },
    async postMessage(id: string, raw: PostMeetingMessageBody) {
      await ready();
      if (!safeMeetingId(id)) return null;
      const current = await find(id);
      if (!current || current.status === 'concluded') return null;
      const body = postMeetingMessageBodySchema.parse(raw);
      const timestamp = now();
      const message = await store.appendMessage(id, {
        id: randomUUID(), authorType: 'user', displayName: 'User', content: body.content,
        createdAt: timestamp, ...(body.mentions?.length ? { mentions: body.mentions } : {}),
      });
      const meeting = meetingSchema.parse({ ...current, updatedAt: timestamp, lastActivityAt: timestamp });
      await store.saveMeeting(meeting);
      await orchestrator.updateMeeting(meeting);
      emit(id, { type: 'message_added', message });
      publishList('updated', id);
      await orchestrator.userMessage(meeting, message);
      return message;
    },
    async control(id, raw) {
      await ready();
      if (!safeMeetingId(id)) return null;
      const meeting = await find(id);
      if (!meeting) return null;
      const body = meetingControlBodySchema.parse(raw);
      const result = await orchestrator.control(meeting, body.action);
      if (result) publishList('updated', id);
      return result;
    },
    async decide(id, raw) {
      await ready();
      if (!safeMeetingId(id)) return null;
      const meeting = await find(id);
      if (!meeting) return null;
      const body = meetingDecisionBodySchema.parse(raw);
      if (body.action === 'create') {
        const decision = meetingDecisionSchema.parse({
          id: randomUUID(), title: body.title, detail: body.detail, sourceMessageSeq: body.sourceMessageSeq,
          proposedBy: 'user', status: body.status ?? 'proposed', createdAt: now(),
          ...(body.note ? { note: body.note } : {}),
        });
        const decisions = await store.getDecisions(id);
        decisions.push(decision);
        await store.saveDecisions(id, decisions);
        emit(id, { type: 'decision_updated', decision });
        publishList('updated', id);
        return decision;
      }
      const decisions = await store.getDecisions(id);
      const index = decisions.findIndex((decision) => decision.id === body.decisionId);
      if (index < 0) return null;
      const decision = meetingDecisionSchema.parse({ ...decisions[index]!, status: body.action === 'accept' ? 'accepted' : 'rejected', ...(body.note ? { note: body.note } : {}) });
      decisions[index] = decision;
      await store.saveDecisions(id, decisions);
      emit(id, { type: 'decision_updated', decision });
      publishList('updated', id);
      return decision;
    },
    async exportSummary(id: string) {
      await ready();
      if (!safeMeetingId(id)) return null;
      const meeting = await find(id);
      if (!meeting) return null;
      const messages = await store.getMessages(id);
      const decisions = await store.getDecisions(id);
      const markdown = [
        `# ${meeting.title}`, '', `Status: ${meeting.status}`, '',
        '## Participants', ...meeting.participants.map((participant) => `- ${participant.displayName}${participant.role ? ` — ${participant.role}` : ''}`), '',
        '## Projects', ...(meeting.projects.length ? meeting.projects.map((project) => `- ${project.name}: ${project.root}`) : ['- None']), '',
        '## Decisions', ...(decisions.length ? decisions.map((decision) => `- **${decision.title}** (${decision.status}) — ${decision.detail}${decision.note ? ` _Note: ${decision.note}_` : ''}`) : ['- None']), '',
        ...(meeting.notes?.trim() ? ['## Notes', meeting.notes.trim(), ''] : []),
        '## Transcript', ...messages.map((message) => `### ${message.displayName}\n\n${message.content}`), '',
      ].join('\n');
      const path = await store.writeSummary(id, markdown);
      return { path, markdown };
    },
    subscribe(id, listener) {
      const bucket = listeners.get(id) ?? new Set();
      bucket.add(listener);
      listeners.set(id, bucket);
      return () => {
        bucket.delete(listener);
        if (!bucket.size) listeners.delete(id);
      };
    },
    subscribeList(listener) {
      listListeners.add(listener);
      return () => listListeners.delete(listener);
    },
    async dispose() {
      await orchestrator.dispose();
      listeners.clear();
      listListeners.clear();
    },
  };
}
