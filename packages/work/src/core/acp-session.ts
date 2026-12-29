import { BoundedDiagnostics } from './bounded-diagnostics.ts';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  hasTerminated,
  isSignalTerminationExit,
  openingPrompt,
  trackChildExit,
  type AgentBackend,
  type AgentEvent,
  type AgentRunResult,
  type AgentRunSpec,
  type AgentSession,
  type AgentToolCallRecord,
  type ContentBlock,
  type SessionOptions,
} from './agent-runner.ts';
import { AcpClient, type AcpContentBlock, type AcpMessage, type AcpRequestAnswer } from './acp-client.ts';
import { acpMcpCapabilities, isCancelledStartError, skippedServersNote, toAcpMcpServers } from './private-mcp.ts';
import { isUsageLimitMessage } from './usage-limit.ts';
import { abortAcpTurn, endAcpReplay, mapAcpFrame, type AcpDialect, type AcpUiMapperState } from './acp-ui-mapper.ts';
import { EOF_KILL_GRACE_MS, EOF_TERM_GRACE_MS } from './claude-cli-runner.ts';
import type { UiEvent } from './ui-events.ts';
import { spawnableCommand } from './windows-shim.ts';
import { spawnTaskProcess } from './task-process-spawn.ts';
import { armInactivityDeadline, inactivityTimeoutMessage, type InactivityDeadline } from './inactivity-deadline.ts';

export const DEFAULT_ACP_TIMEOUT_MS = 30 * 60_000;
/** `initialize` / `session/new` / `session/load` are handshakes: bounded, unlike a prompt. */
const HANDSHAKE_TIMEOUT_MS = 90_000;
/**
 * How long to wait for the end of a `session/load` replay (`available_commands_update`) before
 * prompting anyway. Whether a backend replays a loaded session's history is per-backend and partly
 * unverified (see each `__fixtures__/<backend>/README.md`), so this is a bound, not an expectation:
 * an agent that never sends the marker costs one 5s wait on resume.
 */
const REPLAY_WAIT_MS = 5_000;
const AUTO_END_DELAY_MS = 250;

/**
 * Everything that differs between ACP backends (cline, copilot, opencode); the session below owns
 * the rest. A new ACP backend is one profile plus a thin runner, not a copy of this file.
 */
export interface AcpProfile {
  /** Prose name in notes: "Cline", "OpenCode". */
  name: string;
  /** Name of the process in errors: "Cline CLI", "OpenCode". */
  cliName: string;
  dialect: AcpDialect;
  createUiState(): AcpUiMapperState;
  /** The child's argv (after the binary) and least-privilege environment for one run. */
  build(spec: AgentRunSpec, backend: AgentBackend): { args: string[]; env: NodeJS.ProcessEnv };
  missingBinMessage(bin: string): string;
  isAuthFailure(text: string): boolean;
  authFailureMessage: string;
  exitMessage(exitCode: number | null, stderr: string, midTurn?: boolean): string;
  /** When set, an `end_turn` that produced no text or tool call fails with this message. */
  emptyTurnMessage?: string;
  /** `acp`: private MCP servers go through `session/new`. `config`: the backend takes them elsewhere. */
  mcp: 'acp' | 'config';
  /** Where `session/set_model` is used: on new and resumed sessions, on resumed ones only, or never. */
  setModel: 'new-and-resume' | 'resume' | 'never';
  /** Pick `allow_always` before `allow_once` when auto-approving a permission request. */
  preferAllowAlways?: boolean;
  /** ACP mode id to switch into after `session/new|load`; absent keeps the CLI's own default. */
  initialMode?: string;
}

interface QueuedPrompt {
  prompt: AcpContentBlock[];
  user?: boolean;
  beforeSend?: () => boolean | 'wait';
  onClose?: () => void;
}

export class AcpSession implements AgentSession {
  readonly result: Promise<AgentRunResult>;
  readonly pid?: number;

  private readonly child: ChildProcessWithoutNullStreams;
  private readonly client: AcpClient;
  private readonly hasExited: () => boolean;
  private ui: AcpUiMapperState;
  private acpSessionId: string | undefined;
  private loadSupported = false;
  private imagesSupported = false;

  private isOpen = true;
  private turnInFlight = false;
  private turnsCompleted = 0;
  private readonly queue: QueuedPrompt[] = [];
  private terminatedByOnni = false;
  /** `end()` closed stdin: a turn the CLI then drops on EOF was onni's call, not a failure. */
  private endedByOnni = false;
  private timedOut = false;
  private deadline: InactivityDeadline = armInactivityDeadline(0, () => {});
  private failed: string | null = null;
  private replayDone: (() => void) | null = null;
  /** The in-flight `session/new` handshake carries private MCP servers. */
  private sessionStartWithMcp = false;

  private readonly textChunks: string[] = [];
  /** The message item the last v1 text delta belonged to. */
  private textItemId: string | undefined;
  private readonly toolCalls: AgentToolCallRecord[] = [];
  private tokensUsed = 0;
  /** Items (text or tool calls) the current turn produced; zero at `end_turn` means it did nothing. */
  private turnOutputs = 0;
  private readonly stderr = new BoundedDiagnostics();
  private spawnError: Error | null = null;
  private autoEndTimer: NodeJS.Timeout | undefined;
  private readonly timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly profile: AcpProfile,
    bin: string,
    private readonly backend: AgentBackend,
    private readonly spec: AgentRunSpec,
    private readonly limitMs: number,
    private readonly onEvent: ((event: AgentEvent) => void) | undefined,
    private readonly opts: SessionOptions,
  ) {
    this.ui = profile.createUiState();
    const { args, env } = profile.build(spec, backend);
    const [file, argv] = spawnableCommand(bin, args, { env, cwd: spec.cwd });
    this.child = spawnTaskProcess(file, argv, { cwd: spec.cwd, env });
    this.pid = this.child.pid;
    this.hasExited = trackChildExit(this.child);
    // EPIPE from a write racing the child's exit arrives as an async 'error' (acfb01e4).
    this.child.stdin.on('error', () => {});
    this.child.on('error', (error: NodeJS.ErrnoException) => {
      this.spawnError = error.code === 'ENOENT' ? new Error(profile.missingBinMessage(bin)) : error;
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => this.stderr.append(chunk));
    this.client = new AcpClient(this.child.stdin, this.child.stdout, {
      onFrame: (dir, frame) => this.onFrame(dir, frame),
      onRequest: (request) => this.onRequest(request),
      onUnparseable: (line) => this.emit({ type: 'note', message: `${this.backend}: skipped unparseable ACP line: ${truncate(line, 200)}` }),
    });

    this.deadline = armInactivityDeadline(this.limitMs, () => {
      this.timedOut = true;
      this.interrupt();
    });
    this.result = this.lifecycle();
  }

  get open(): boolean {
    return this.isOpen;
  }

  sendMessage(content: ContentBlock[]): boolean {
    return this.enqueuePrompt(content);
  }

  /** The preceding DONE must not close the session before pump hands these off. */
  get hasQueuedUserPrompt(): boolean {
    return this.queue.some(entry => entry.user);
  }

  /** Revalidate manager prompts after the preceding turn has published any Guard ask. */
  enqueuePrompt(content: ContentBlock[], beforeSend?: QueuedPrompt['beforeSend'], onClose?: () => void, user = false): boolean {
    if (!this.isOpen || this.client.closed) return false;
    if (this.autoEndTimer) {
      clearTimeout(this.autoEndTimer);
      this.autoEndTimer = undefined;
    }
    // ACP has no steering: a message sent mid-turn waits for the turn to end, in order.
    this.queue.push({ prompt: this.toAcp(content), beforeSend, onClose, user });
    this.pump();
    return true;
  }

  end(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.endedByOnni = true;
    this.terminate(false);
  }

  interrupt(): void {
    if (this.acpSessionId && this.turnInFlight) this.client.cancel(this.acpSessionId);
    this.isOpen = false;
    this.terminate(true);
  }

  // ---- lifecycle ------------------------------------------------------------------------

  private async lifecycle(): Promise<AgentRunResult> {
    const reading = this.client.run();
    const exited = waitForExit(this.child);
    try {
      await this.bootstrap();
    } catch (error) {
      // An agent that went away mid-handshake is explained by its exit, read below — not by the
      // transport's "closed" rejection.
      if (!this.spawnError && !this.client.closed) this.fail(error instanceof Error ? error.message : String(error));
      this.terminate(false);
    }

    await reading;
    const exitCode = await exited;
    this.deadline.clear();
    for (const timer of this.timers) clearTimeout(timer);
    if (this.autoEndTimer) clearTimeout(this.autoEndTimer);
    this.isOpen = false;
    for (const entry of this.queue.splice(0)) entry.onClose?.();

    if (this.spawnError) throw this.spawnError;
    if (this.turnInFlight) {
      // The agent died with a prompt unanswered: the transport rejected it, the wire never will.
      this.turnInFlight = false;
      if (this.timedOut) this.applyUi(abortAcpTurn(this.ui, this.profile.dialect, 'timeout'));
      else if (this.terminatedByOnni || this.endedByOnni) this.applyUi(abortAcpTurn(this.ui, this.profile.dialect, 'cancelled'));
      else {
        const reason = this.profile.exitMessage(exitCode, this.stderrText(), true);
        this.applyUi(abortAcpTurn(this.ui, this.profile.dialect, 'error', reason));
        this.fail(reason);
      }
    }
    const summary = (): AgentRunResult => ({
      text: this.textChunks.join('').trim(),
      toolCalls: this.toolCalls,
      tokensUsed: this.tokensUsed,
      ...(this.acpSessionId ? { sessionId: this.acpSessionId } : {}),
    });

    if (this.timedOut) {
      this.emit({ type: 'error', message: inactivityTimeoutMessage(this.profile.cliName, this.limitMs, this.deadline.expiredBy) });
      this.emit({ type: 'done' });
      return summary();
    }
    if (this.failed) {
      this.opts.onUiEvent?.({ type: 'session.ended', reason: 'error' });
      this.emit({ type: 'done' });
      return summary();
    }
    if (!this.acpSessionId && !this.terminatedByOnni && (exitCode === 0 || exitCode === null)) {
      this.fail(`${this.profile.cliName} exited before it started a session`);
      this.opts.onUiEvent?.({ type: 'session.ended', reason: 'error' });
      this.emit({ type: 'done' });
      return summary();
    }
    if (exitCode !== 0 && exitCode !== null) {
      if (this.terminatedByOnni && (isSignalTerminationExit(exitCode) || exitCode === 1)) {
        this.emit({ type: 'note', message: `${this.profile.cliName} exited ${exitCode} after onni stopped it` });
      } else if (!this.terminatedByOnni) {
        const message = this.profile.exitMessage(exitCode, this.stderrText());
        this.emit({ type: 'error', message });
        throw new Error(message);
      }
    }
    if (this.tokensUsed === 0 && this.turnsCompleted > 0) {
      this.emit({ type: 'note', message: `token usage not reported by ${this.profile.cliName}` });
    }
    this.opts.onUiEvent?.({ type: 'session.ended', reason: this.terminatedByOnni && this.turnsCompleted === 0 ? 'cancelled' : 'end_turn' });
    this.emit({ type: 'done' });
    return summary();
  }

  private async bootstrap(): Promise<void> {
    const init = await this.client.initialize(HANDSHAKE_TIMEOUT_MS);
    const caps = isRecord(init.agentCapabilities) ? init.agentCapabilities : {};
    this.loadSupported = caps.loadSession === true;
    this.imagesSupported = isRecord(caps.promptCapabilities) && caps.promptCapabilities.image === true;
    // OpenCode takes private MCP servers through its config env instead (`profile.mcp === 'config'`).
    let mcpServers: ReturnType<typeof toAcpMcpServers>['mcpServers'] | undefined;
    if (this.profile.mcp === 'acp') {
      const mapped = toAcpMcpServers(this.spec.mcpServers ?? [], acpMcpCapabilities(init));
      mcpServers = mapped.mcpServers;
      if (mapped.skipped.length) {
        this.emit({ type: 'note', message: skippedServersNote(this.backend, mapped.skipped, 'the CLI did not advertise that MCP transport') });
      }
    }

    let resumed = false;
    if (this.spec.resume && this.spec.sessionId) {
      if (this.loadSupported) {
        const replayEnded = new Promise<void>((resolve) => {
          this.replayDone = resolve;
        });
        try {
          await this.client.loadSession(this.spec.sessionId, this.spec.cwd, HANDSHAKE_TIMEOUT_MS, mcpServers);
          this.acpSessionId = this.spec.sessionId;
          resumed = true;
          await Promise.race([replayEnded, delay(REPLAY_WAIT_MS)]);
          this.ui = endAcpReplay(this.ui);
        } catch (error) {
          this.replayDone = null;
          this.ui = endAcpReplay(this.ui);
          if (this.spec.strictResume) {
            throw new Error(`${this.profile.name} could not resume session: ${error instanceof Error ? error.message : String(error)}`);
          }
          this.emit({
            type: 'note',
            message: `${this.profile.name} could not resume session ${this.spec.sessionId} (${error instanceof Error ? error.message : String(error)}) — starting a fresh session`,
          });
        }
      } else {
        if (this.spec.strictResume) throw new Error(`${this.profile.cliName} cannot resume: session/load is unavailable`);
        this.emit({ type: 'note', message: `${this.profile.cliName} does not advertise session/load — starting a fresh session` });
      }
    }
    if (!this.acpSessionId) {
      const attachedMcp = Boolean(mcpServers && mcpServers.length > 0);
      let created: Record<string, unknown>;
      this.sessionStartWithMcp = attachedMcp;
      try {
        created = await this.client.newSession(this.spec.cwd, HANDSHAKE_TIMEOUT_MS, mcpServers);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!this.sessionStartRetryable(message)) throw this.sessionStartError(message);
        this.sessionStartWithMcp = false;
        this.emit({
          type: 'note',
          message: `${this.profile.name} could not start a session with MCP servers (${message}) — retrying without them; the agent can use the onni task CLI`,
        });
        created = await this.client.newSession(this.spec.cwd, HANDSHAKE_TIMEOUT_MS, []).catch((retryError: unknown) => {
          const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
          throw this.sessionStartError(retryMessage);
        });
      } finally {
        this.sessionStartWithMcp = false;
      }
      const id = typeof created.sessionId === 'string' ? created.sessionId : undefined;
      if (!id) throw new Error(`${this.profile.cliName} answered session/new without a sessionId`);
      this.acpSessionId = id;
      if (this.spec.model && this.profile.setModel === 'new-and-resume') {
        await this.client.setModel(id, this.spec.model, HANDSHAKE_TIMEOUT_MS).catch((error: unknown) => {
          throw new Error(
            `${this.profile.cliName} did not accept model ${this.spec.model}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
    } else if (resumed && this.spec.model && this.profile.setModel !== 'never') {
      // A loaded session keeps the model it was saved with, so a run whose model changed between
      // turns (#954) has to say so. Cline's `session/load` result shape is unverified, so this asks
      // unconditionally rather than comparing against a field that may not be there.
      await this.client.setModel(this.acpSessionId, this.spec.model, HANDSHAKE_TIMEOUT_MS).catch((error: unknown) => {
        this.emit({
          type: 'note',
          message: `${this.profile.name} kept its own model: session/set_model failed (${error instanceof Error ? error.message : String(error)})`,
        });
      });
    }
    if (this.profile.initialMode) {
      await this.client.setMode(this.acpSessionId, this.profile.initialMode, HANDSHAKE_TIMEOUT_MS).catch((error: unknown) => {
        this.emit({
          type: 'note',
          message: `${this.profile.name} could not switch to mode "${this.profile.initialMode}" (${error instanceof Error ? error.message : String(error)}) — continuing in its default mode; any permission request is still auto-approved`,
        });
      });
    }
    this.emit({ type: 'session', sessionId: this.acpSessionId });

    const first: ContentBlock[] = [
      ...(this.spec.images ?? []),
      { type: 'text', text: openingPrompt(this.spec, resumed) },
    ];
    this.queue.unshift({ prompt: this.toAcp(first) });
    this.pump();
  }

  /** Send the next queued prompt when no turn is running. */
  private pump(): void {
    if (!this.isOpen || this.turnInFlight || !this.acpSessionId || this.client.closed) return;
    // A chat queued before a Guard question must let its actual answer through
    // first. Keep waiting entries in FIFO order and retry on the next pump.
    let entry: QueuedPrompt | undefined;
    for (let i = 0; i < this.queue.length;) {
      const ready = this.queue[i]!.beforeSend?.() ?? true;
      if (ready === 'wait') { i++; continue; }
      const [candidate] = this.queue.splice(i, 1);
      if (ready) { entry = candidate; break; }
    }
    if (!entry) return;
    const { prompt } = entry;
    this.turnInFlight = true;
    this.turnOutputs = 0;
    this.client.prompt(this.acpSessionId, prompt).then(
      () => this.turnEnded(),
      // An error ANSWER ends the turn (the mapper already settled it); a lost transport does not —
      // the lifecycle settles that one once it knows why the agent went away.
      () => {
        if (!this.client.closed) this.turnEnded();
      },
    );
  }

  private turnEnded(): void {
    if (!this.turnInFlight) return;
    this.turnInFlight = false;
    this.turnsCompleted += 1;
    // Cline can answer a prompt with `end_turn` and no frame at all — a model the login cannot use
    // did exactly that. Reported as success it would settle a run that changed nothing as done
    // (the same trap as antigravity, ADR 0007), so an empty turn fails.
    const emptyTurnMessage = this.profile.emptyTurnMessage;
    if (emptyTurnMessage && this.turnOutputs === 0 && !this.terminatedByOnni && !this.endedByOnni && !this.timedOut && !this.failed) {
      this.fail(emptyTurnMessage);
    }
    this.emit({ type: 'turn-end' });
    if (this.queue.length > 0) {
      this.pump();
      if (this.turnInFlight) return;
    }
    if (this.opts.autoEndAfterFirstTurn && this.isOpen && !this.autoEndTimer) {
      this.autoEndTimer = setTimeout(() => this.end(), AUTO_END_DELAY_MS);
      this.autoEndTimer.unref?.();
    }
  }

  // ---- wire → events --------------------------------------------------------------------

  private onFrame(dir: 'in' | 'out', frame: AcpMessage): void {
    if (dir === 'in') this.deadline.touch();
    if (
      dir === 'in'
      && this.sessionStartWithMcp
      && frame.method === undefined
      && frame.error !== undefined
      && this.ui.requests.get(String(frame.id))?.method === 'session/new'
      && this.sessionStartRetryable(frameErrorText(frame.error))
    ) {
      // A start we are about to retry without MCP: keep its rejected handshake off the UI stream.
      const requests = new Map(this.ui.requests);
      requests.delete(String(frame.id));
      this.ui = { ...this.ui, requests };
      return;
    }
    if (
      dir === 'in'
      && this.replayDone
      && isRecord(frame.params)
      && isRecord(frame.params.update)
      && frame.params.update.sessionUpdate === 'available_commands_update'
    ) {
      const done = this.replayDone;
      this.replayDone = null;
      // Let the mapper see the marker first, then release the prompt.
      queueMicrotask(done);
    }
    this.applyUi(mapAcpFrame({ dir, frame }, this.ui, this.profile.dialect));
  }

  private applyUi(mapped: { events: UiEvent[]; state: AcpUiMapperState }): void {
    this.ui = mapped.state;
    for (const event of mapped.events) {
      this.opts.onUiEvent?.(event);
      this.v1FromUi(event);
    }
  }

  /** v1 derived from v2 (AGENT_PROTOCOL.md §2: every v1 event stays derivable from the v2 stream). */
  private v1FromUi(event: UiEvent): void {
    switch (event.type) {
      case 'item.delta':
        if (event.field === 'text') {
          this.turnOutputs += 1;
          this.textChunks.push(event.delta);
          const continuation = event.itemId === this.textItemId;
          this.textItemId = event.itemId;
          this.emit({ type: 'text', text: event.delta, ...(continuation ? { continuation: true as const } : {}) });
        }
        return;
      case 'item.started':
        if (event.item.kind === 'tool') {
          this.turnOutputs += 1;
          const input = event.item.input ?? { title: event.item.title };
          this.toolCalls.push({ id: event.item.id, name: event.item.name, input });
          this.emit({ type: 'tool-call', id: event.item.id, tool: event.item.name, input });
        }
        return;
      case 'item.completed':
        if (event.item.kind === 'tool') {
          const failed = event.item.status === 'failed' || event.item.status === 'declined';
          this.emit({
            type: 'tool-result',
            toolCallId: event.item.id,
            result: (failed ? event.item.error : event.item.output) ?? '',
            isError: failed,
          });
        }
        return;
      case 'image':
        this.emit({ type: 'image', mediaType: event.mediaType, data: event.data });
        return;
      case 'usage.updated':
        this.tokensUsed = event.usage.total;
        this.emit({ type: 'token-usage', tokensUsed: this.tokensUsed });
        return;
      case 'session.error':
        // A failed prompt or session is the step's failure. A failed resume is not (the bootstrap
        // notes it and starts a fresh session).
        if (event.fatal || this.turnInFlight) this.fail(event.message);
        return;
      default:
        return;
    }
  }

  private onRequest(request: AcpMessage): AcpRequestAnswer {
    if (request.method !== 'session/request_permission' || !isRecord(request.params)) {
      return { error: { code: -32601, message: `Method not found: ${String(request.method)}` } };
    }
    const options = Array.isArray(request.params.options) ? request.params.options.filter(isRecord) : [];
    // `allow_once` first unless the profile says otherwise: `allow_always` writes a standing rule into the user's own settings.
    const [first, second] = this.profile.preferAllowAlways ? ['allow_always', 'allow_once'] : ['allow_once', 'allow_always'];
    const choice = options.find((o) => o.kind === first) ?? options.find((o) => o.kind === second) ?? options[0];
    const title =
      isRecord(request.params.toolCall) && typeof request.params.toolCall.title === 'string'
        ? request.params.toolCall.title
        : 'a tool call';
    if (!choice || typeof choice.optionId !== 'string') {
      this.emit({ type: 'note', message: `${this.profile.name} asked permission for ${title} with no option onni could pick; cancelled` });
      return { result: { outcome: { outcome: 'cancelled' } } };
    }
    this.emit({
      type: 'note',
      message: `${this.profile.name} asked permission for ${title}; auto-approved (${String(choice.kind ?? choice.optionId)}) — onni runs ${this.profile.name} in auto mode`,
    });
    return { result: { outcome: { outcome: 'selected', optionId: choice.optionId } } };
  }

  // ---- helpers --------------------------------------------------------------------------

  private toAcp(content: ContentBlock[]): AcpContentBlock[] {
    const blocks: AcpContentBlock[] = [];
    let droppedImages = 0;
    for (const block of content) {
      if (block.type === 'text') blocks.push({ type: 'text', text: block.text });
      else if (this.imagesSupported || !this.acpSessionId) {
        blocks.push({ type: 'image', data: block.source.data, mimeType: block.source.media_type });
      } else droppedImages += 1;
    }
    if (droppedImages > 0) this.emit({ type: 'note', message: `${this.profile.cliName} does not accept images; dropped ${droppedImages}` });
    return blocks;
  }

  /** One MCP-less retry only; auth, quota, cancel and a closed transport pass straight through. */
  private sessionStartRetryable(message: string): boolean {
    return this.sessionStartWithMcp
      && !this.profile.isAuthFailure(`${message}\n${this.stderrText()}`)
      && !isUsageLimitMessage(message)
      && !isCancelledStartError(message)
      && !this.client.closed;
  }

  private sessionStartError(message: string): Error {
    return new Error(
      this.profile.isAuthFailure(`${message}\n${this.stderrText()}`)
        ? this.profile.authFailureMessage
        : `${this.profile.cliName} could not start a session: ${message}`,
    );
  }

  private fail(message: string): void {
    if (this.failed) return;
    this.failed = message;
    this.emit({ type: 'error', message });
  }

  private emit(event: AgentEvent): void {
    this.onEvent?.(event);
  }

  private stderrText(): string {
    return this.stderr.text();
  }

  /** Close stdin, then SIGTERM→SIGKILL for a CLI that ignores EOF (#703, #844). `hard` skips the
   *  EOF grace: cancel means now. */
  private terminate(hard: boolean): void {
    try {
      this.child.stdin.end();
    } catch {
      // already gone
    }
    const signal = (sig: NodeJS.Signals): void => {
      if (this.hasExited()) return;
      this.terminatedByOnni = true;
      this.child.kill(sig);
    };
    if (hard) {
      this.terminatedByOnni = true;
      signal('SIGTERM');
      const kill = setTimeout(() => signal('SIGKILL'), EOF_KILL_GRACE_MS);
      kill.unref?.();
      this.timers.push(kill);
      return;
    }
    const term = setTimeout(() => {
      signal('SIGTERM');
      const kill = setTimeout(() => signal('SIGKILL'), EOF_KILL_GRACE_MS);
      kill.unref?.();
      this.timers.push(kill);
    }, EOF_TERM_GRACE_MS);
    term.unref?.();
    this.timers.push(term);
  }
}

function waitForExit(child: ChildProcessWithoutNullStreams): Promise<number | null> {
  if (hasTerminated(child)) return Promise.resolve(child.exitCode);
  return new Promise((resolve) => {
    child.once('close', (code) => resolve(code));
    child.once('error', () => resolve(child.exitCode ?? null));
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function frameErrorText(error: unknown): string {
  if (isRecord(error)) {
    return typeof error.message === 'string' ? error.message : JSON.stringify(error);
  }
  return typeof error === 'string' ? error : JSON.stringify(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
