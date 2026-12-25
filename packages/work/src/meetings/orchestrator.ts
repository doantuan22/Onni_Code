import { randomUUID } from 'node:crypto';
import { meetingDecisionSchema, meetingSchema, type Meeting, type MeetingEvent, type MeetingMessage, type MeetingParticipant, type MeetingControlBody } from '@onni/contract';
import { effectiveAntigravityLevel } from '../core/antigravity-permissions.ts';
import type { AgentEvent, AgentRunner, AgentRunSpec, AgentSession } from '../core/agent-runner.ts';
import { createRunner } from '../core/runner-factory.ts';
import { DEFAULT_ALLOWED_TOOLS } from '../workflows/types.ts';
import { finalReply, formatUnseenTranscript, meetingSystemPrompt, parseReply, turnDirective, type MeetingTurnReason } from './prompts.ts';
import { MeetingStore } from './store.ts';

type RunnerFactory = (backend: MeetingParticipant['runner']) => AgentRunner;
type Clock = () => string;
type TurnOutcome = 'spoke' | 'passed' | 'failed';

interface ActiveTurn {
  runner: AgentRunner;
  session: AgentSession;
}

interface QueuedTurn {
  participantId: string;
  automatic: boolean;
  reason: MeetingTurnReason;
}

interface MeetingState {
  meeting: Meeting;
  queue: QueuedTurn[];
  autoTurns: number;
  generation: number;
  draining: boolean;
  active?: ActiveTurn;
  activeParticipantId?: string;
  activeAutomatic?: boolean;
  activeReason?: MeetingTurnReason;
  task?: Promise<void>;
  states: Map<string, { state: 'idle' | 'thinking' | 'error'; tokensUsed?: number; costUsd?: number; error?: string }>;
}

export interface MeetingOrchestratorOptions {
  store: MeetingStore;
  createRunner?: RunnerFactory;
  now?: Clock;
  emit: (meetingId: string, event: MeetingEvent) => void;
  timeoutMs?: number;
}

export class MeetingOrchestrator {
  private readonly store: MeetingStore;
  private readonly makeRunner: RunnerFactory;
  private readonly now: Clock;
  private readonly emit: MeetingOrchestratorOptions['emit'];
  private readonly timeoutMs: number;
  private readonly states = new Map<string, MeetingState>();

  constructor(options: MeetingOrchestratorOptions) {
    this.store = options.store;
    this.makeRunner = options.createRunner ?? createRunner;
    this.now = options.now ?? (() => new Date().toISOString());
    this.emit = options.emit;
    this.timeoutMs = options.timeoutMs ?? 10 * 60 * 1000;
  }

  register(meeting: Meeting): void {
    this.states.set(meeting.id, {
      meeting,
      queue: [],
      autoTurns: 0,
      generation: 0,
      draining: false,
      states: new Map(meeting.participants.map((participant) => [participant.id, { state: 'idle' as const }])),
    });
  }

  async userMessage(meeting: Meeting, message: MeetingMessage): Promise<void> {
    const state = this.stateFor(meeting);
    if (state.meeting.status === 'concluded') return;
    if (state.active || state.draining) {
      state.generation += 1;
      state.queue = [];
      state.autoTurns = 0;
      this.interrupt(state);
    }
    state.meeting = meetingSchema.parse({ ...meeting, status: state.draining ? state.meeting.status : meeting.status });
    const explicit = message.mentions?.filter((id) => meeting.participants.some((participant) => participant.id === id)) ?? [];
    const requested = explicit.length ? explicit : mentionsInText(message.content, meeting.participants);
    const targets = requested.length
      ? unique(requested)
      : meeting.participants.map((participant) => participant.id);
    state.autoTurns = 0;
    state.queue.push(...targets.map((participantId, index): QueuedTurn => ({
      participantId,
      automatic: false,
      reason: requested.length ? 'asked' : index === 0 ? 'room-first' : 'room-follow-up',
    })));
    if (!state.draining) this.kick(state);
  }

  async control(meeting: Meeting, action: MeetingControlBody['action']): Promise<Meeting | null> {
    const state = this.states.get(meeting.id);
    if (!state) return null;
    if (action === 'resume') {
      if (state.meeting.status !== 'paused') return state.meeting;
      await state.task?.catch(() => undefined);
      if (state.queue.length) {
        await this.setStatus(state, 'discussing');
        this.kick(state);
      } else {
        await this.setStatus(state, 'waiting_user');
      }
      return state.meeting;
    }
    if (action === 'pause' || action === 'stop_turn' || action === 'conclude') {
      state.generation += 1;
      if (action === 'pause') {
        if (state.activeParticipantId && !state.queue.some((turn) => turn.participantId === state.activeParticipantId)) {
          if (state.activeAutomatic) state.autoTurns = Math.max(0, state.autoTurns - 1);
          state.queue.unshift({ participantId: state.activeParticipantId, automatic: state.activeAutomatic ?? false, reason: state.activeReason ?? 'asked' });
        }
      } else {
        state.queue = [];
        state.autoTurns = 0;
      }
      this.interrupt(state);
    }
    const status = action === 'pause' ? 'paused' : action === 'conclude' ? 'concluded' : 'waiting_user';
    await this.setStatus(state, status);
    return state.meeting;
  }

  async updateMeeting(meeting: Meeting): Promise<void> {
    const state = this.states.get(meeting.id);
    if (!state) {
      this.register(meeting);
      return;
    }
    state.meeting = meetingSchema.parse({ ...meeting, status: state.draining ? state.meeting.status : meeting.status });
    for (const participant of meeting.participants) {
      if (!state.states.has(participant.id)) state.states.set(participant.id, { state: 'idle' });
    }
    for (const id of state.states.keys()) {
      if (!meeting.participants.some((participant) => participant.id === id)) state.states.delete(id);
    }
  }

  async forget(id: string): Promise<void> {
    const state = this.states.get(id);
    if (!state) return;
    await this.control(state.meeting, 'conclude');
    await state.task?.catch(() => undefined);
    this.states.delete(id);
  }

  participantStates(id: string): Array<{ participantId: string; state: 'idle' | 'thinking' | 'error'; tokensUsed?: number; costUsd?: number; error?: string }> {
    const state = this.states.get(id);
    return state ? [...state.states].map(([participantId, value]) => ({ participantId, ...value })) : [];
  }

  async dispose(): Promise<void> {
    const active = [...this.states.values()];
    for (const state of active) {
      state.generation += 1;
      state.queue = [];
      this.interrupt(state);
    }
    await Promise.allSettled(active.map((state) => state.task).filter((task): task is Promise<void> => Boolean(task)));
  }

  private stateFor(meeting: Meeting): MeetingState {
    const existing = this.states.get(meeting.id);
    if (existing) return existing;
    this.register(meeting);
    return this.states.get(meeting.id)!;
  }

  private kick(state: MeetingState): void {
    if (state.draining || !state.queue.length || state.meeting.status === 'paused' || state.meeting.status === 'concluded') return;
    state.draining = true;
    state.task = this.drain(state).catch((error: unknown) => this.abandon(state, error)).finally(() => {
      state.draining = false;
      state.active = undefined;
      if (state.queue.length && state.meeting.status !== 'paused' && state.meeting.status !== 'concluded') this.kick(state);
    });
  }

  private async drain(state: MeetingState): Promise<void> {
    const generation = state.generation;
    await this.setStatus(state, 'discussing');
    while (state.queue.length && generation === state.generation && state.meeting.status === 'discussing') {
      const queued = state.queue.shift()!;
      const participantId = queued.participantId;
      const participant = state.meeting.participants.find((item) => item.id === participantId);
      if (!participant) continue;
      if (queued.automatic) state.autoTurns += 1;
      state.activeParticipantId = participant.id;
      state.activeAutomatic = queued.automatic;
      state.activeReason = queued.reason;
      // A failed turn shows on its own participant; one agent out of quota must not silence the rest.
      const outcome = await this.runTurn(state, participant, generation, queued.reason);
      state.activeParticipantId = undefined;
      state.activeAutomatic = undefined;
      state.activeReason = undefined;
      if (generation !== state.generation) break;
      // Whoever follows a pass or a failure still has to give the answer itself.
      const next = state.queue[0];
      if (queued.reason === 'room-first' && outcome !== 'spoke' && next?.reason === 'room-follow-up') next.reason = 'room-first';
    }
    if (generation === state.generation && state.meeting.status === 'discussing') await this.setStatus(state, 'waiting_user');
  }

  /** Nobody awaits the drain task, so a failed read or write must end here, not as an unhandled rejection. */
  private async abandon(state: MeetingState, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[onni] meeting ${state.meeting.id} stopped: ${message}`);
    // Dropping the queue keeps a persistent failure (full disk) from re-kicking forever.
    state.queue = [];
    if (state.activeParticipantId) this.setParticipantState(state, state.activeParticipantId, { state: 'error', error: message });
    state.activeParticipantId = undefined;
    state.activeAutomatic = undefined;
    state.activeReason = undefined;
    if (state.meeting.status === 'discussing') await this.setStatus(state, 'waiting_user').catch(() => undefined);
    // Say it even when the save failed, or the cockpit keeps showing a discussion that has ended.
    this.emit(state.meeting.id, { type: 'status_changed', status: state.meeting.status });
  }

  private async runTurn(state: MeetingState, participant: MeetingParticipant, generation: number, reason: MeetingTurnReason, forceFresh = false): Promise<TurnOutcome> {
    const meeting = state.meeting;
    const sessions = await this.store.getSessions(meeting.id);
    const prior = sessions[participant.id];
    const resume = !forceFresh && Boolean(prior && (!participant.model || !prior.model || prior.model === participant.model));
    const sessionId = resume ? prior!.sessionId : randomUUID();
    const history = await this.store.getMessages(meeting.id);
    // A fresh session over a long meeting gets a compact digest plus the recent window, not every message.
    const fallback = forceFresh || Boolean(prior && !resume) || (!resume && history.length > RECENT_WINDOW);
    const messages = resume
      ? history.filter((message) => message.seq > prior!.lastSeenSeq)
      : fallback ? history.slice(-RECENT_WINDOW) : history;
    if (generation !== state.generation) return 'failed';
    const latestSeq = messages.at(-1)?.seq ?? prior?.lastSeenSeq ?? 0;
    const turnId = randomUUID();
    const runner = this.makeRunner(participant.runner);
    // The reply so far, split at tool calls (see `finalReply`).
    const segments: string[] = [''];
    let streamError: string | undefined;
    let costBaselineUsd = prior?.costBaselineUsd ?? 0;
    let session: AgentSession;
    this.setParticipantState(state, participant.id, { state: 'thinking' });
    this.emit(meeting.id, { type: 'turn_started', participantId: participant.id, turnId });
    const spec: AgentRunSpec = {
      cwd: this.store.workspaceDir(meeting.id),
      additionalDirectories: participant.runner === 'antigravity' ? [] : meeting.projects.map((project) => project.root),
      // Claude runs `--permission-mode dontAsk`: with no allowlist every Edit/Write/Bash is denied
      // and the agent can only read. Grant the same tools as an ordinary task.
      allowedTools: DEFAULT_ALLOWED_TOOLS,
      systemPrompt: meetingSystemPrompt(meeting, participant, this.store.workspaceDir(meeting.id), await this.store.getDecisions(meeting.id)),
      userPrompt: `${fallback
        ? formatRecoveryContext(await this.store.readSummary(meeting.id), history.slice(0, -RECENT_WINDOW), messages)
        : formatUnseenTranscript(messages)}\n\n${turnDirective(reason)}`,
      model: participant.model,
      sessionId,
      resume,
      costBaselineUsd: prior?.costBaselineUsd ?? 0,
      timeoutMs: this.timeoutMs,
      ...(participant.runner === 'antigravity' ? { permissionLevel: effectiveAntigravityLevel(undefined, false).level } : {}),
    };
    const onEvent = (event: AgentEvent): void => {
      if (generation !== state.generation) return;
      if (event.type === 'text') {
        segments[segments.length - 1] += event.text;
        this.emit(meeting.id, { type: 'turn_delta', participantId: participant.id, turnId, text: event.text });
      } else if (event.type === 'tool-call') {
        if (segments.at(-1)?.trim()) segments.push('');
        this.emit(meeting.id, { type: 'turn_delta', participantId: participant.id, turnId, tool: event.tool });
      } else if (event.type === 'session') {
        sessions[participant.id] = { sessionId: event.sessionId, lastSeenSeq: prior?.lastSeenSeq ?? 0, costBaselineUsd, model: participant.model };
        void this.store.saveSessions(meeting.id, sessions).catch(() => undefined);
      } else if (event.type === 'token-usage') {
        this.setParticipantState(state, participant.id, { state: 'thinking', tokensUsed: event.tokensUsed });
      } else if (event.type === 'cost') {
        costBaselineUsd += event.usd;
        const savedSessionId = sessions[participant.id]?.sessionId ?? sessionId;
        sessions[participant.id] = { sessionId: savedSessionId, lastSeenSeq: prior?.lastSeenSeq ?? 0, costBaselineUsd, model: participant.model };
        void this.store.saveSessions(meeting.id, sessions).catch(() => undefined);
        this.setParticipantState(state, participant.id, { state: 'thinking', costUsd: event.usd });
      } else if (event.type === 'error') {
        streamError = event.message;
      }
    };

    try {
      session = runner.startSession(spec, onEvent, { autoEndAfterFirstTurn: true });
      state.active = { runner, session };
      const result = await session.result;
      if (generation !== state.generation) {
        this.setParticipantState(state, participant.id, { state: 'idle' });
        this.emit(meeting.id, { type: 'turn_completed', participantId: participant.id, turnId });
        return 'failed';
      }
      if (result.sessionId) sessions[participant.id] = { sessionId: result.sessionId, lastSeenSeq: prior?.lastSeenSeq ?? 0, costBaselineUsd, model: participant.model };
      if (streamError) throw new Error(streamError);
      const reply = parseReply(finalReply(segments) || result.text);
      const clean = reply.content;
      if (reply.pass || !clean) {
        sessions[participant.id] = { sessionId: sessions[participant.id]?.sessionId ?? sessionId, lastSeenSeq: latestSeq, costBaselineUsd, model: participant.model };
        await this.store.saveSessions(meeting.id, sessions);
        this.setParticipantState(state, participant.id, { state: 'idle', tokensUsed: result.tokensUsed });
        this.emit(meeting.id, { type: 'turn_completed', participantId: participant.id, turnId });
        return 'passed';
      }
      const decisions = [...clean.matchAll(/\[DECISION\]([\s\S]*?)\[\/DECISION\]/gi)];
      const createdAt = this.now();
      const parsedDecisions = await this.store.getDecisions(meeting.id);
      const sourceMessageSeq = decisions.length ? (await this.store.getMessages(meeting.id)).at(-1)?.seq : undefined;
      for (const match of decisions) {
        const detail = match[1]?.trim() ?? '';
        if (!detail) continue;
        const title = (detail.split(/\r?\n/)[0] ?? '').replace(/^#*\s*/, '').slice(0, 300) || 'Proposed decision';
        // Two agents often propose the same thing; the user should judge it once.
        if (parsedDecisions.some((known) => known.title.toLowerCase() === title.toLowerCase())) continue;
        const decision = meetingDecisionSchema.parse({
          id: randomUUID(), title, detail, proposedBy: participant.id, status: 'proposed', createdAt,
          sourceMessageSeq,
        });
        parsedDecisions.push(decision);
        this.emit(meeting.id, { type: 'decision_updated', decision });
      }
      if (decisions.length) await this.store.saveDecisions(meeting.id, parsedDecisions);
      const mentions = unique(reply.asks.flatMap((ask) => mentionsInText(`@${ask}`, meeting.participants)));
      const message = await this.store.appendMessage(meeting.id, {
        id: randomUUID(), authorType: 'agent', participantId: participant.id, displayName: participant.displayName,
        content: clean, createdAt, ...(mentions.length ? { mentions } : {}), ...(decisions.length ? { isDecisionCandidate: true } : {}),
      });
      this.emit(meeting.id, { type: 'message_added', message });
      // The agent's own reply is the last thing it has seen; a message appended meanwhile stays unseen.
      sessions[participant.id] = { sessionId: sessions[participant.id]?.sessionId ?? sessionId, lastSeenSeq: message.seq, costBaselineUsd, model: participant.model };
      await this.store.saveSessions(meeting.id, sessions);
      const queuedIds = new Set(state.queue.map((turn) => turn.participantId));
      const validMentions = mentions.filter((id) => id !== participant.id && !queuedIds.has(id));
      const remainingAutoTurns = Math.max(0, meeting.maxAutoTurns - state.autoTurns - state.queue.filter((turn) => turn.automatic).length);
      state.queue.unshift(...validMentions.slice(0, remainingAutoTurns).reverse().map((id): QueuedTurn => ({ participantId: id, automatic: true, reason: 'agent-asked' })));
      this.setParticipantState(state, participant.id, { state: 'idle', tokensUsed: result.tokensUsed });
      this.emit(meeting.id, { type: 'turn_completed', participantId: participant.id, turnId });
      return 'spoke';
    } catch (error) {
      if (generation !== state.generation) {
        this.setParticipantState(state, participant.id, { state: 'idle' });
        this.emit(meeting.id, { type: 'turn_completed', participantId: participant.id, turnId });
        return 'failed';
      }
      const message = error instanceof Error ? error.message : String(error);
      if (resume && !forceFresh && isMissingSessionError(message)) {
        delete sessions[participant.id];
        await this.store.saveSessions(meeting.id, sessions);
        state.active = undefined;
        return this.runTurn(state, participant, generation, reason, true);
      }
      this.setParticipantState(state, participant.id, { state: 'error', error: message });
      this.emit(meeting.id, { type: 'turn_completed', participantId: participant.id, turnId, error: message });
      return 'failed';
    }
  }

  private interrupt(state: MeetingState): void {
    try {
      state.active?.session.interrupt();
      if (!state.active?.session) void state.active?.runner.interrupt();
    } catch {
      return;
    }
  }

  private setParticipantState(state: MeetingState, participantId: string, value: MeetingState['states'] extends Map<string, infer V> ? V : never): void {
    state.states.set(participantId, value);
    this.emit(state.meeting.id, { type: 'participant_state', state: { participantId, ...value } });
  }

  private async setStatus(state: MeetingState, status: Meeting['status']): Promise<void> {
    if (state.meeting.status === status) return;
    state.meeting = meetingSchema.parse({ ...state.meeting, status, updatedAt: this.now(), lastActivityAt: this.now() });
    await this.store.saveMeeting(state.meeting);
    this.emit(state.meeting.id, { type: 'status_changed', status });
    this.emit(state.meeting.id, { type: 'meeting_updated', meeting: state.meeting });
  }
}

export function mentionsInText(content: string, participants: MeetingParticipant[]): string[] {
  const aliases = new Map<string, string>();
  for (const participant of participants) {
    aliases.set(participant.id.toLowerCase(), participant.id);
    aliases.set(participant.displayName.toLowerCase().replace(/[^a-z0-9]/g, ''), participant.id);
  }
  const matches: string[] = [];
  // Display names may hold spaces ("@Ada Lovelace"): match the longest name first and consume it.
  let rest = content;
  for (const participant of [...participants].sort((x, y) => y.displayName.length - x.displayName.length)) {
    const escaped = participant.displayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const next = rest.replace(new RegExp(`@${escaped}(?![\\p{L}\\p{N}_-])`, 'giu'), ' ');
    if (next !== rest) {
      matches.push(participant.id);
      rest = next;
    }
  }
  for (const match of rest.matchAll(/@([a-z0-9_-]+)/gi)) {
    const mention = match[1];
    if (!mention) continue;
    const id = aliases.get(mention.toLowerCase()) ?? aliases.get(mention.toLowerCase().replace(/[^a-z0-9]/g, ''));
    if (id) matches.push(id);
  }
  return unique(matches);
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

const RECENT_WINDOW = 20;
const DIGEST_MAX_CHARS = 4_000;

function formatRecoveryContext(savedSummary: string | null, olderMessages: MeetingMessage[], recentMessages: MeetingMessage[]): string {
  const compactHistory = olderMessages.length
    ? olderMessages.map((message) => `${message.displayName}: ${message.content.replace(/\s+/g, ' ').slice(0, 240)}`).join('\n').slice(-DIGEST_MAX_CHARS)
    : '';
  // summary.md is the exported meeting, transcript included: keep its head and let the digest cover the talk.
  const exported = savedSummary?.split(/^## Transcript\s*$/m)[0]?.trim().slice(0, DIGEST_MAX_CHARS) ?? '';
  const summary = [exported, compactHistory].filter(Boolean).join('\n\n') || 'No earlier summary is available.';
  return `Meeting context summary:\n${summary}\n\nRecent transcript:\n${formatUnseenTranscript(recentMessages)}`;
}

function isMissingSessionError(message: string): boolean {
  return /(?:session|thread|conversation).*(?:not found|unknown|expired|invalid|missing)|(?:not found|unknown).*(?:session|thread|conversation)/i.test(message);
}
