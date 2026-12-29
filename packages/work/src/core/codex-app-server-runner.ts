import { BoundedDiagnostics } from './bounded-diagnostics.ts';
import { emitUsageWindows, normalizeCodexUsageWindows } from './usage-windows.ts';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type {
  AgentEvent,
  AgentRunResult,
  AgentRunSpec,
  AgentRunner,
  AgentSession,
  AgentToolCallRecord,
  ContentBlock,
  SessionOptions,
} from './agent-runner.ts';
import { isSignalTerminationExit, openingPrompt, terminationLabel, trackChildExit } from './agent-runner.ts';
import {
  AUTO_END_DELAY_MS,
  DEFAULT_RUN_TIMEOUT_MS,
  KILL_GRACE_MS,
} from './claude-cli-runner.ts';
import { ASK_MAX_QUESTIONS, parseAskRequest, type AskQuestion } from './ask.ts';
import { isJsonObject, readNdjson } from './ndjson.ts';
import { isCancelledStartError, skippedServersNote, toCodexConfigOverrides } from './private-mcp.ts';
import { isRuntimeProviderAuthFailure } from './provider-auth.ts';
import { isUsageLimitMessage } from './usage-limit.ts';
import { V1TextCoalescer } from './v1-text-coalescer.ts';
import {
  CodexAppServerRpc,
  codexSpawnError,
  endCodexAppServer,
  resolveCodexExecutable,
  spawnCodexAppServer,
  type CodexAppServerMessage,
  waitForCodexAppServerExit,
} from './codex-app-server-transport.ts';
import {
  codexSessionStarted,
  codexTurnError,
  createCodexUiState,
  mapCodexNotification,
  type CodexUiMapping,
  type CodexUiMapperState,
} from './codex-ui-mapper.ts';
import { armInactivityDeadline, inactivityTimeoutMessage } from './inactivity-deadline.ts';
import { explainCodexModelError } from './agent-errors.ts';

export interface CodexRunnerOptions {
  /** Override the binary name/path; defaults to `codex` on PATH. */
  bin?: string;
  /** Inactivity timeout for a run (ms); per-spec `timeoutMs` still wins. */
  timeoutMs?: number;
  /** Waits between `thread/resume` retries while another process holds the thread. */
  resumeLockRetryMs?: readonly number[];
}

/** ~16s: outlasts a previous session's own EOF→TERM→KILL teardown (12s) before forking. */
const RESUME_LOCK_RETRY_MS: readonly number[] = [250, 500, 1_000, 2_000, 4_000, 4_000, 4_000];

/** Bounded like every automatic recovery: a session that keeps hitting the turn limit hands the
 *  run back to the engine instead of compacting forever. */
export const MAX_AUTO_COMPACT_ATTEMPTS = 3;

/**
 * The provider's model-turn ceiling for an API-key conversation. Codex itself tells the user to
 * run `/compact`; onni does it for them on the same thread, so the task can carry on instead of
 * failing and being re-dispatched as a fresh worker. English (Codex) and the relay's Chinese
 * wording are both matched — the rest of the sentence differs per provider.
 */
const CODEX_TURN_LIMIT_RES = [
  /\b(?:this )?conversation has reached \d+ (?:model )?turns\b/i,
  /当前会话模型已回复\s*\d+\s*轮/,
] as const;

export function isCodexTurnLimitError(message: string | undefined): boolean {
  return message !== undefined && CODEX_TURN_LIMIT_RES.some((re) => re.test(message));
}

/**
 * Native Codex compaction is ON by default, unlike the engine's post-failure fresh-session
 * retry. It runs only after the provider has already refused the next turn — the alternative
 * is a failed run (and often a re-dispatched worker that costs more) — and it is bounded to
 * `MAX_AUTO_COMPACT_ATTEMPTS` per session. Only the exact value `0` turns it off.
 */
export function codexAutoCompactionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ONNI_CODEX_AUTO_COMPACT !== '0';
}

/** The turn Codex gets after compacting: the same instruction the engine's #955 continuation
 *  sends, kept backend-local because the compaction happens below the run engine's turn boundary. */
const AUTO_COMPACT_CONTINUE_PROMPT =
  'Your context was automatically compacted because the conversation hit its model-turn limit, '
  + 'which is now cleared. Re-read your handoff file and notes for where you got to, then carry '
  + 'on with the task — end the turn with ONNI:DONE, ONNI:ASK or ONNI:MONITORING when you '
  + 'genuinely need to stop.';

/**
 * `AgentRunner` over `codex app-server` — the same JSONL transport the VS Code
 * extension and desktop app use (JSON-RPC 2.0, newline-delimited, over
 * stdin/stdout). One long-lived process per session gives Codex the same
 * multi-turn shape as the Claude runner: `turn/start` for a new turn,
 * `turn/steer` for a mid-turn follow-up, `turn/interrupt` to cancel, and
 * `thread/resume` to reopen a stored thread for "Continue".
 *
 * Auth = the host's logged-in ChatGPT/Codex session (or CODEX_API_KEY). The
 * agent runs autonomously via `sandbox: danger-full-access` +
 * `approvalPolicy: never`, matching onni's default auto permission mode
 * (spec 2026-07-17-permission-modes). Codex has no per-tool allowlist, so
 * `spec.allowedTools` is ignored. `ONNI_CODEX_NETWORK=0` retains the previous
 * network-blocked `workspace-write` sandbox as an explicit restriction.
 */
/** One stdout line as a JSON-RPC message, or `null` for a line to skip (not JSON, or JSON that is
 *  not an object: `null` / `42` / `true` parse but are not JSON-RPC). */
export function parseCodexLine(line: string): CodexAppServerMessage | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return isJsonObject(parsed) ? (parsed as CodexAppServerMessage) : null;
  } catch {
    return null;
  }
}

export class CodexAppServerRunner implements AgentRunner {
  readonly backend = 'codex' as const;

  private readonly bin: string;
  private readonly timeoutMs: number;
  private readonly resumeLockRetryMs: readonly number[];
  private lastSession: CodexSession | null = null;

  constructor(opts: CodexRunnerOptions = {}) {
    this.bin = resolveCodexExecutable(opts.bin);
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    this.resumeLockRetryMs = opts.resumeLockRetryMs ?? RESUME_LOCK_RETRY_MS;
  }

  run(spec: AgentRunSpec, onEvent?: (event: AgentEvent) => void): Promise<AgentRunResult> {
    return this.startSession(spec, onEvent, { autoEndAfterFirstTurn: true }).result;
  }

  async interrupt(): Promise<void> {
    this.lastSession?.interrupt();
  }

  startSession(
    spec: AgentRunSpec,
    onEvent?: (event: AgentEvent) => void,
    opts: SessionOptions = {},
  ): AgentSession {
    const session = new CodexSession(this.bin, this.timeoutMs, this.resumeLockRetryMs, spec, onEvent, opts);
    this.lastSession = session;
    return session;
  }
}

interface PendingUserInput {
  readonly rpcId: number | string;
  readonly questions: AskQuestion[];
}

/** One live `codex app-server` process driving a single thread. */
class CodexSession implements AgentSession {
  readonly result: Promise<AgentRunResult>;

  private readonly child!: ChildProcessWithoutNullStreams;
  private readonly rpc!: CodexAppServerRpc;
  private stdinOpen = true;
  /** Teardown rejects follow-up RPCs after the owning run may have gone away.
   * Do not route that self-inflicted rejection through the discarded floating
   * promise, while keeping the normal cancellation lifecycle (`done`) intact
   * for existing session consumers (#1105). */
  private followUpDeliveryOpen = true;
  private threadId: string | undefined;
  private activeTurnId: string | undefined;
  private readonly userSteers: Promise<string | undefined>[] = [];
  private pendingUserInput: PendingUserInput | undefined;
  private readonly toolCalls: AgentToolCallRecord[] = [];
  private readonly textChunks: string[] = [];
  /** Streamed agentMessage deltas buffered per item — v1 `text` is emitted
   *  once per completed item (claude parity: one event per complete block),
   *  never per delta, so the persisted transcript and the headless CLI get
   *  whole paragraphs. Streaming display rides protocol v2's `item.delta`. */
  private readonly textCoalescer = new V1TextCoalescer((text) => {
    this.textChunks.push(text);
    this.emit({ type: 'text', text });
  });
  private tokensUsed = 0;
  /**
   * Did the CURRENT turn's last act turn out to be the app-server compacting its own
   * context window (#955)? Set by a completed `contextCompaction` item on OUR thread and
   * cleared by anything after it that could be a real handoff — an assistant message, a
   * native `requestUserInput`, or the next turn starting. The turn boundary then carries it
   * out as the additive `turn-end` reason, because `turn/completed` is byte-identical
   * whether the model stopped to hand over or the session merely paused to tidy itself up.
   */
  private compactionEndedTurn = false;
  /** We are between a failed model-turn-limit turn and the continuation turn after a native
   *  `thread/compact/start`. The failed turn and the compaction turn deliberately emit NO
   *  `turn-end`: the engine must see one continuous turn, not a stop it would park or fail. */
  private autoCompacting = false;
  private autoCompactAttempts = 0;
  private autoCompactTurnId: string | undefined;
  private autoCompactOriginalError: string | undefined;
  private ready!: Promise<void>;
  private autoEndTimer: NodeJS.Timeout | undefined;
  private eofTermTimer: NodeJS.Timeout | undefined;
  private eofKillTimer: NodeJS.Timeout | undefined;
  private hardKillTimer: NodeJS.Timeout | undefined;
  private spawnFailed: Error | null = null;
  private timedOut = false;
  /** Set the moment WE signal the child (EOF watchdog, cancel, kill switch).
   *  codex handles the signal and exits 143, so without this the runner reads
   *  its own teardown as a codex failure (#703). */
  private terminatedByOnni = false;
  /** "Has the app-server really terminated?" — the question `child.killed`
   *  does not answer: it flips on signal delivery, so the SIGTERM this runner
   *  sends would otherwise veto its own SIGKILL escalation (#844). */
  private readonly hasExited: () => boolean;
  /** Protocol v2 emission — additive alongside v1 (`onEvent` keeps flowing
   *  byte-identical); the channel is `opts.onUiEvent` (RunManager wiring
   *  lands in R2 step 2.1). */
  private uiState: CodexUiMapperState = createCodexUiState();

  constructor(
    private readonly bin: string,
    timeoutMs: number,
    private readonly resumeLockRetryMs: readonly number[],
    private readonly spec: AgentRunSpec,
    private readonly onEvent: ((event: AgentEvent) => void) | undefined,
    private readonly opts: SessionOptions,
  ) {
    try {
      this.child = spawnCodexAppServer(bin, spec.cwd, spec.env);
      this.rpc = new CodexAppServerRpc(this.child);
    } catch (err) {
      throw codexSpawnError(err, bin);
    }

    this.hasExited = trackChildExit(this.child);
    this.child.on('error', (err: NodeJS.ErrnoException) => {
      this.spawnFailed = codexSpawnError(err, bin);
    });
    const stderrChunks = new BoundedDiagnostics();
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => stderrChunks.append(chunk));

    // Optional inactivity kill switch (disabled for interactive sessions).
    const limitMs = spec.timeoutMs ?? timeoutMs;
    let killTimer: NodeJS.Timeout | undefined;
    const deadline = armInactivityDeadline(limitMs, () => {
      this.timedOut = true;
      this.interrupt();
      this.child.stdout.destroy();
      killTimer = setTimeout(() => {
        if (!this.hasExited()) {
          this.terminatedByOnni = true;
          this.child.kill('SIGKILL');
        }
      }, KILL_GRACE_MS);
      killTimer.unref?.();
    });

    // Handshake → thread → first turn. Kicked off concurrently with the read
    // loop below (which resolves the request() promises this awaits).
    this.ready = this.bootstrap();

    this.result = (async (): Promise<AgentRunResult> => {
      let sessionError: unknown;
      try {
        const readLoop = async () => {
          for await (const line of readNdjson(this.child.stdout)) {
            if (this.timedOut) break;
            deadline.touch();
            const msg = parseCodexLine(line);
            if (!msg) continue;
            if (msg.method === 'account/rateLimits/updated') {
              emitUsageWindows(spec.onUsageWindows, normalizeCodexUsageWindows(msg.params));
            }
            // A sub-agent child thread's turn lifecycle must reach neither channel (#600):
            // v1 would emit a bogus `turn-end`, and the v2 mapper — which carries no thread
            // identity — would record the child turn as the parent's, clearing its turn-scoped
            // plan/reasoning state and resetting the current turn id. Child ITEM events still
            // flow, so nested sub-agent activity keeps rendering.
            if (this.isForeignTurnLifecycle(msg)) continue;
            if (!this.hideAutoCompactUi(msg)) this.emitUi((state) => mapCodexNotification(msg, state));
            this.dispatch(msg);
          }
          // stdout is closed, so no JSON-RPC response can ever arrive again. Without this, a
          // child that dies before answering `initialize`/`thread/start` (bad shim, config
          // error, crash on a third-party provider) left `bootstrap` awaiting forever while
          // `Promise.all` waited on it: the run sat at `running` with no output at all.
          if (this.timedOut || this.terminatedByOnni) {
            this.rpc.rejectPending();
          } else {
            const code = await waitForCodexAppServerExit(this.child);
            const stderr = stderrChunks.text().trim();
            const detail = stderr ? ` — ${stderr.split('\n').slice(-3).join(' | ')}` : '';
            this.rpc.rejectPending(
              `codex app-server exited${code !== null ? ` with code ${code}` : ''} before answering${detail}`,
            );
          }
        };
        // Start consuming stdout before awaiting bootstrap: JSON-RPC responses
        // read here settle the initialize/thread/turn requests. Owning both
        // promises makes every bootstrap rejection part of session.result.
        await Promise.all([this.ready, readLoop()]);
      } catch (err) {
        // Our own cancel/kill rejecting an in-flight bootstrap is a teardown, not a codex failure (#703).
        if (!this.timedOut && !this.terminatedByOnni) {
          sessionError = err;
          // Bootstrap failed before a usable turn exists. Closing stdin lets
          // app-server exit normally; end() also owns the TERM/KILL watchdog
          // if a broken child ignores EOF.
          this.end();
        }
      } finally {
        deadline.clear();
        if (killTimer) clearTimeout(killTimer);
        if (this.autoEndTimer) clearTimeout(this.autoEndTimer);
        this.stdinOpen = false;
      }

      const exitCode = await waitForCodexAppServerExit(this.child);
      if (this.eofTermTimer) clearTimeout(this.eofTermTimer);
        if (this.eofKillTimer) clearTimeout(this.eofKillTimer);
        if (this.hardKillTimer) clearTimeout(this.hardKillTimer);
      this.rpc.rejectPending();

      if (this.spawnFailed) throw this.spawnFailed;
      if (sessionError) throw sessionError;

      // Timeout/interrupt can end the read loop mid-item — recover buffered prose.
      this.textCoalescer.flush();
      const text = this.textChunks.join('\n').trim();
      const base: AgentRunResult = {
        text,
        toolCalls: this.toolCalls,
        tokensUsed: this.tokensUsed,
        sessionId: this.threadId ?? spec.sessionId,
      };

      if (this.timedOut) {
        this.emit({ type: 'error', message: inactivityTimeoutMessage('codex app-server', limitMs, deadline.expiredBy) });
        this.emit({ type: 'done' });
        return base;
      }

      // Our own EOF watchdog / cancel signal coming back as 143/137 — the
      // teardown onni asked for, not a codex failure (#703). Windows reports
      // the kill as `signalCode` with no code, so that shape counts too.
      if (this.terminatedByOnni && isSignalTerminationExit(exitCode, this.child.signalCode)) {
        this.emit({
          type: 'note',
          message: `codex app-server did not exit on its own after close; terminated by onni (${terminationLabel(exitCode, this.child.signalCode)})`,
        });
        this.emit({ type: 'done' });
        return base;
      }

      if (exitCode !== 0 && exitCode !== null) {
        const stderr = stderrChunks.text().trim();
        const detail = stderr ? ` — ${stderr.split('\n').slice(-3).join(' | ')}` : '';
        const message = `codex app-server exited with code ${exitCode}${detail}`;
        this.emit({ type: 'error', message });
        throw new Error(message);
      }

      this.emit({ type: 'done' });
      return base;
    })();
  }

  get open(): boolean {
    return this.stdinOpen;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  sendMessage(content: ContentBlock[]): boolean {
    // Receipt-bearing manager directives must still report rejection to their
    // owner. Plain follow-ups instead get one normal turn if steering fails.
    if (this.stdinOpen && this.activeTurnId && !this.pendingUserInput) {
      const text = textOf(content);
      if (!text) return true;
      this.userSteers.push(this.startOrSteerTurn(text).then(() => undefined, () => text));
      return true;
    }
    return this.sendMessageWithReceipt(content, () => undefined);
  }

  sendMessageWithReceipt(
    content: ContentBlock[],
    onReceipt: (receipt: { state: 'acknowledged' | 'rejected'; reasonCode?: 'async-rejected' }) => void,
  ): boolean {
    if (!this.stdinOpen) return false;
    if (this.autoEndTimer) {
      clearTimeout(this.autoEndTimer);
      this.autoEndTimer = undefined;
    }
    const text = textOf(content);
    if (!text) return true;
    if (this.pendingUserInput) {
      const pending = this.pendingUserInput;
      this.pendingUserInput = undefined;
      this.rpc.respond({ id: pending.rpcId, result: { answers: userInputAnswers(pending.questions, text) } });
      onReceipt({ state: 'acknowledged' });
      return true;
    }
    // Wait for the thread to exist, then steer the live turn or start a new one.
    void this.ready
      .then(() => this.startOrSteerTurn(text))
      .then(() => onReceipt({ state: 'acknowledged' }))
      .catch((err: unknown) => {
        if (this.followUpDeliveryOpen) {
          this.emit(this.asyncTurnFailure(err instanceof Error ? err.message : String(err)));
        }
        onReceipt({ state: 'rejected', reasonCode: 'async-rejected' });
      });
    return true;
  }

  /**
   * How a `turn/start` / `turn/steer` that was ACCEPTED into stdin but REJECTED by the
   * app-server reaches the run (#955).
   *
   * `sendMessage` answers `true` as soon as the frame is written, so
   * `RunManager.deliverMessage` has already cleared `waiting` and written `running` by the
   * time the JSON-RPC response settles. When the rejection was a refused `turn/start` there
   * is now NO turn at all, and as a mere `note` that state was invisible to the run
   * lifecycle: the task sat at `running` forever with nothing running — the silent zombie.
   * `error` is the SAME authority `turn/failed` already carries for the same class of event,
   * and `RunManager` turns it into a visible failed run the user can act on.
   *
   * Two failures deliberately stay notes, because neither leaves a zombie behind:
   *
   *  - a failure onni itself caused. Once stdin is closed or we have signalled the child,
   *    every request still in flight is rejected by `rejectPending` as part of an ordinary
   *    teardown, and escalating those would make every cancel a failed run — the
   *    self-inflicted failure #703 removed.
   *  - a refused `turn/steer` while a turn is STILL LIVE. The session is demonstrably
   *    working and `RunManager`'s `running` is simply true; what was lost is the follow-up,
   *    not the run. Escalating would interrupt the turn in flight and throw away real work
   *    to report a problem the run does not have. The note says the message did not land so
   *    the user can resend it once the turn ends.
   */
  private asyncTurnFailure(detail: string): AgentEvent {
    // Read in the order of the two exceptions above, then the rule.
    if (!this.stdinOpen || this.terminatedByOnni || this.timedOut) {
      return { type: 'note', message: `codex: turn failed: ${detail}` };
    }
    if (this.activeTurnId) {
      return {
        type: 'note',
        message: `codex: the follow-up did not reach the model and was dropped — the turn already in flight is still running: ${detail}`,
      };
    }
    return { type: 'error', message: `codex: turn failed: ${explainCodexModelError(detail, this.spec.model)}` };
  }

  end(): void {
    if (!this.stdinOpen) return;
    this.rejectPendingUserInput('session ended');
    this.stdinOpen = false;
    this.followUpDeliveryOpen = false;
    try {
      endCodexAppServer(
        this.child,
        (term, kill) => {
          this.eofTermTimer = term;
          this.eofKillTimer = kill;
        },
        () => {
          this.terminatedByOnni = true;
        },
      );
    } catch {
      // already gone
    }
  }

  interrupt(): void {
    this.stdinOpen = false;
    this.followUpDeliveryOpen = false;
    this.rejectPendingUserInput('turn interrupted');
    // Best-effort graceful cancel of the in-flight turn, then hard stop.
    if (this.threadId && this.activeTurnId) {
      void this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId: this.activeTurnId }).catch(
        () => undefined,
      );
    }
    if (!this.hasExited()) {
      this.terminatedByOnni = true;
      this.child.kill('SIGTERM');
    }
  }

  hardStop(): void {
    this.interrupt();
    if (this.hardKillTimer || this.hasExited()) return;
    this.hardKillTimer = setTimeout(() => {
      if (!this.hasExited()) {
        this.terminatedByOnni = true;
        this.child.kill('SIGKILL');
      }
    }, KILL_GRACE_MS);
    this.hardKillTimer.unref?.();
  }

  // ---- protocol -----------------------------------------------------------

  private async bootstrap(): Promise<void> {
    await this.rpc.initialize();

    const overrides = {
      model: this.spec.model,
      cwd: this.spec.cwd,
      // Full access is the `auto` preset shared by all backends. Besides avoiding prompts, this
      // keeps container installs working when bubblewrap cannot create a UID map (#563).
      // ONNI_CODEX_NETWORK=0 remains the backwards-compatible explicit sandbox opt-out.
      sandbox: process.env.ONNI_CODEX_NETWORK === '0' ? 'workspace-write' : 'danger-full-access',
      approvalPolicy: 'never',
      // Private MCP servers (spec 2026-10-07-private-project-mcp) ride in as per-server dotted
      // config overrides, so the user's own [mcp_servers] table is extended, never replaced.
      config: this.privateMcpConfig(),
    };
    const threadOverrides = clean(overrides);
    if (this.spec.resume && this.spec.sessionId) {
      this.threadId = await this.resumeThread(this.spec.sessionId, threadOverrides);
    } else {
      try {
        const res = await this.rpc.request('thread/start', threadOverrides);
        this.threadId = threadIdOf(res) ?? this.spec.sessionId;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!('config' in threadOverrides) || !this.canRetryThreadStartWithoutMcp(message)) throw error;
        this.emit({
          type: 'note',
          message: `codex rejected the MCP servers (${message}) — retrying thread/start without them; the agent can use the onni task CLI`,
        });
        const withoutMcp = { ...threadOverrides };
        delete withoutMcp.config;
        const res = await this.rpc.request('thread/start', withoutMcp);
        this.threadId = threadIdOf(res) ?? this.spec.sessionId;
      }
    }
    if (this.threadId) {
      this.emit({ type: 'session', sessionId: this.threadId });
      // The result path (thread/start response, or thread/resume which sends
      // no thread/started notification) — deduplicated inside the mapper.
      const threadId = this.threadId;
      this.emitUi((state) => codexSessionStarted(threadId, state));
    }

    // Seed the first turn. The system prompt (skill body + handoff contract) rides along as a
    // leading block of the opening message; a resumed thread gets only what changed.
    const first = openingPrompt(this.spec, Boolean(this.spec.resume && this.spec.sessionId));
    await this.startOrSteerTurn(first);
  }

  /**
   * `thread/resume`, tolerating another live app-server that still holds the thread's writer
   * lock — the previous session draining its turn after a Continue or a onni restart. Wait
   * for it to let go; if it never does, fork the stored thread (forking takes no writer lock)
   * so the run keeps its history instead of failing on a lock it cannot break.
   */
  private async resumeThread(threadId: string, overrides: Record<string, unknown>): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.rpc.request('thread/resume', { threadId, ...overrides });
        return threadId;
      } catch (err) {
        if (!isActiveWriterError(err) || !this.stdinOpen) throw err;
        const delay = this.resumeLockRetryMs[attempt];
        if (delay === undefined) break;
        await new Promise((resolve) => setTimeout(resolve, delay).unref?.());
        if (!this.stdinOpen) throw err;
      }
    }
    const res = await this.rpc.request('thread/fork', { threadId, ...overrides });
    const forkedId = threadIdOf(res);
    if (!forkedId) throw new Error(`codex: thread ${threadId} is open in another Codex process and could not be forked`);
    this.emit({
      type: 'note',
      message: `codex: thread ${threadId} is still open in another Codex process — continuing in a fork of it (${forkedId})`,
    });
    return forkedId;
  }

  private async startOrSteerTurn(text: string): Promise<void> {
    if (!this.threadId) return;
    const input = [{ type: 'text', text, text_elements: [] }];
    if (this.activeTurnId) {
      await this.rpc.request('turn/steer', {
        threadId: this.threadId,
        input,
        expectedTurnId: this.activeTurnId,
      });
      return;
    }
    // Ask the app-server for reasoning summaries; without this the model runs
    // with its default (no summary), so the reasoning thread stays empty even
    // though the mapper and UI can render it. The override persists for this
    // turn and every subsequent turn, so seeding it on turn/start is enough.
    const res = await this.rpc.request('turn/start', {
      threadId: this.threadId,
      input,
      summary: reasoningSummary(),
    });
    this.activeTurnId = turnIdOf(res) ?? this.activeTurnId;
  }

  private dispatch(msg: CodexAppServerMessage): void {
    if (this.rpc.dispatchResponse(msg)) return;
    if (msg.method === 'item/tool/requestUserInput' && (typeof msg.id === 'number' || typeof msg.id === 'string')) {
      this.handleUserInputRequest(msg.id, msg.params ?? {});
      return;
    }
    if (typeof msg.method === 'string') this.handleNotification(msg.method, msg.params ?? {});
  }

  private handleUserInputRequest(rpcId: number | string, params: Record<string, unknown>): void {
    const questions = codexAskQuestions(params.questions);
    if (!questions) {
      this.rpc.respond({ id: rpcId, error: { code: -32602, message: 'unsupported or malformed requestUserInput payload' } });
      return;
    }
    if (this.pendingUserInput) this.rejectPendingUserInput('superseded by a newer requestUserInput');
    // A native ask IS the user owning the next action, whatever happened before it (#955).
    this.compactionEndedTurn = false;
    this.pendingUserInput = { rpcId, questions };
    this.opts.onUiEvent?.({ type: 'ask.requested', requestId: `codex-${String(rpcId)}`, questions });
  }

  private rejectPendingUserInput(message: string): void {
    const pending = this.pendingUserInput;
    if (!pending) return;
    this.pendingUserInput = undefined;
    this.rpc.respond({ id: pending.rpcId, error: { code: -32000, message } });
  }

  /** True when a turn notification belongs to a sub-agent CHILD thread rather than this run's
   *  own main thread — its lifecycle must not start or end the parent turn (#600). The app-server
   *  multiplexes every thread over one connection, so a spawned skill's child `turn/completed`
   *  would otherwise emit a `turn-end` and park the actively-working run under "Needs you".
   *  Fail-open: an absent `threadId` (the single-thread wire shape) or our own id counts as ours. */
  private isForeignThreadTurn(params: Record<string, unknown>): boolean {
    const eventThreadId = stringField(params, 'threadId');
    return !!eventThreadId && !!this.threadId && eventThreadId !== this.threadId;
  }

  /** A `turn/started|completed|failed` notification for a sub-agent child thread — dropped
   *  before either channel processes it (#600). Only turn lifecycle is filtered; child item
   *  events still map, so nested sub-agent activity keeps rendering. */
  private isForeignTurnLifecycle(msg: CodexAppServerMessage): boolean {
    const method = typeof msg.method === 'string' ? msg.method : undefined;
    if (!method || !TURN_LIFECYCLE_METHODS.has(method)) return false;
    return this.isForeignThreadTurn((msg.params ?? {}) as Record<string, unknown>);
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    switch (method) {
      case 'turn/started': {
        if (this.isForeignThreadTurn(params)) break; // sub-agent child thread — not our turn (#600)
        this.activeTurnId = turnIdOf(params) ?? this.activeTurnId;
        this.compactionEndedTurn = false; // the boundary is turn-scoped (#955)
        break;
      }
      case 'item/agentMessage/delta': {
        const delta = typeof params.delta === 'string' ? params.delta : '';
        if (delta) this.textCoalescer.append(stringField(params, 'itemId'), delta);
        break;
      }
      case 'item/started': {
        const item = (params.item as Record<string, unknown>) ?? {};
        const type = stringField(item, 'type');
        if (type === 'contextCompaction' && !this.isForeignThreadTurn(params)) {
          this.noteAutoCompactTurn(params);
          // The repair is background maintenance: it must not add a row to the transcript.
          if (this.autoCompacting) break;
        }
        // Only tool-like items become tool events; message/reasoning stream as text.
        if (type && !NON_TOOL_ITEMS.has(type)) {
          const id = stringField(item, 'id') ?? `item-${this.rpc.allocateId()}`;
          this.toolCalls.push({ id, name: type, input: item });
          this.emit({ type: 'tool-call', id, tool: type, input: item });
        }
        break;
      }
      case 'item/completed': {
        const item = (params.item as Record<string, unknown>) ?? {};
        const type = stringField(item, 'type');
        const id = stringField(item, 'id') ?? '';
        // The compaction boundary (#955). Item events are NOT thread-filtered — only turn
        // lifecycle is (#600) — so the thread check has to happen here, or a sub-agent
        // tidying ITS context would colour the parent's turn boundary. The item itself is
        // mapped exactly as before, below: the "Compacted context" row is unchanged, and
        // this only adds lifecycle meaning alongside it.
        const ownThread = !this.isForeignThreadTurn(params);
        if (ownThread && type === 'contextCompaction') {
          this.compactionEndedTurn = true;
          this.noteAutoCompactTurn(params);
          // Same silence as item/started: no tool result, no v2 item.
          if (this.autoCompacting) break;
        } else if (ownThread && type === 'agentMessage') {
          // The model spoke AFTER compacting — that is a real handoff, not maintenance.
          this.compactionEndedTurn = false;
        }
        if (type === 'agentMessage') {
          // One v1 `text` per finished message — the snapshot's full text when
          // present (also covers turns that send no deltas), else the deltas.
          this.textCoalescer.complete(id || undefined, typeof item.text === 'string' ? item.text : undefined);
        } else if (type && !NON_TOOL_ITEMS.has(type) && id) {
          this.emit({
            type: 'tool-result',
            toolCallId: id,
            result: safeStringify(item),
            isError: /error|failed/i.test(stringField(item, 'status') ?? ''),
          });
        }
        break;
      }
      case 'thread/tokenUsage/updated': {
        const total = tokenTotal(params);
        if (total > 0) {
          this.tokensUsed = total;
          this.emit({ type: 'token-usage', tokensUsed: this.tokensUsed });
        }
        break;
      }
      case 'thread/compacted': {
        // Deprecated upstream in favour of the item, but it names the compaction turn directly.
        if (!this.isForeignThreadTurn(params)) this.noteAutoCompactTurn(params);
        break;
      }
      case 'turn/completed':
      case 'turn/failed': {
        if (this.isForeignThreadTurn(params)) break; // don't end the parent turn on a child turn (#600)
        this.pendingUserInput = undefined;
        this.activeTurnId = undefined;
        // An interrupted/failed item never sees item/completed — surface its
        // partial prose before the turn boundary (run.ts reads markers there).
        this.textCoalescer.flush();
        // The compaction turn WE asked for. Its turn-end belongs to the same logical turn as the
        // model-turn-limit failure it repairs, so neither boundary reaches the run engine.
        if (this.autoCompacting && this.autoCompactTurnId !== undefined && turnIdOf(params) === this.autoCompactTurnId) {
          this.compactionEndedTurn = false;
          const turn = (params.turn as Record<string, unknown>) ?? {};
          const turnError = codexTurnError(method, params);
          if (turnError !== undefined || turn.status === 'interrupted') this.failAutoCompact();
          else this.continueAfterAutoCompact();
          break;
        }
        // A turn that ended on nothing but a context compaction (#955). Only a CLEAN
        // boundary carries it: a failed turn already emits an authoritative error, and
        // stacking a "keep going" reason on top of it would be two verdicts for one turn.
        const turnError = codexTurnError(method, params);
        const compacted = turnError === undefined && this.compactionEndedTurn;
        this.compactionEndedTurn = false;
        if (turnError !== undefined && !this.terminatedByOnni) {
          // A provider's model-turn ceiling is recoverable in place: Codex itself asks for
          // `/compact`, and `thread/compact/start` IS that command over the app-server protocol.
          if (this.tryAutoCompact(turnError)) break;
          this.emit({ type: 'error', message: explainCodexModelError(turnError, this.spec.model) });
        }
        // The bare event when there is nothing extra to say, so every existing consumer
        // and every golden recording sees the exact frame it saw before (§7 additive).
        const finish = () => {
          this.emit(compacted ? { type: 'turn-end', reason: 'context-compaction' } : { type: 'turn-end' });
          this.armAutoEnd();
        };
        const steers = this.userSteers.splice(0);
        if (!steers.length || turnError !== undefined) finish();
        else void Promise.all(steers).then((results) => {
          if (!this.followUpDeliveryOpen) return;
          // Completion can race ahead of the rejection. Do not expose DONE to
          // the engine until we know whether a follow-up is still owed.
          const retry = results.filter(Boolean).join('\n\n');
          if (!retry) return finish();
          void this.startOrSteerTurn(retry).catch((err: unknown) => {
            if (this.followUpDeliveryOpen) this.emit(this.asyncTurnFailure(err instanceof Error ? err.message : String(err)));
          });
        });
        break;
      }
      default:
        break;
    }
  }

  /** Suppress the protocol-v2 half of the auto-compaction's `contextCompaction` item. The v1
   *  half is suppressed in `handleNotification`; both must agree or the cockpit still paints it. */
  private hideAutoCompactUi(msg: CodexAppServerMessage): boolean {
    if (!this.autoCompacting) return false;
    if (msg.method !== 'item/started' && msg.method !== 'item/completed') return false;
    const params = msg.params ?? {};
    if (this.isForeignThreadTurn(params)) return false;
    const item = (params.item as Record<string, unknown>) ?? {};
    return item.type === 'contextCompaction';
  }

  /** A one-shot `run()` closes after its first turn boundary, however that boundary was produced. */
  private armAutoEnd(): void {
    if (!this.opts.autoEndAfterFirstTurn || !this.stdinOpen || this.autoEndTimer) return;
    this.autoEndTimer = setTimeout(() => this.end(), AUTO_END_DELAY_MS);
    this.autoEndTimer.unref?.();
  }

  /** The compaction turn is identified by its `contextCompaction` item (or the deprecated
   *  `thread/compacted` notification), never by whichever `turn/started` arrives first: Codex can
   *  resume an unrelated goal turn in the same window. */
  private noteAutoCompactTurn(params: Record<string, unknown>): void {
    if (!this.autoCompacting) return;
    this.autoCompactTurnId ??= stringField(params, 'turnId');
  }

  /**
   * Run Codex's own `/compact` over the app-server protocol and keep the logical turn alive:
   * the failed turn and the compaction turn emit no boundary, and the continuation turn below
   * carries the single `turn-end` the run engine sees. False when this is not a limit error we
   * can recover from, so the caller can surface the ordinary failure.
   */
  private tryAutoCompact(turnError: string): boolean {
    if (!isCodexTurnLimitError(turnError)) return false;
    if (!codexAutoCompactionEnabled()) return false;
    if (!this.threadId || !this.stdinOpen || this.terminatedByOnni) return false;
    if (this.autoCompacting || this.autoCompactAttempts >= MAX_AUTO_COMPACT_ATTEMPTS) return false;
    this.autoCompactAttempts += 1;
    this.autoCompacting = true;
    this.autoCompactTurnId = undefined;
    this.autoCompactOriginalError = turnError;
    void this.rpc.request('thread/compact/start', { threadId: this.threadId }).catch(() => {
      if (this.terminatedByOnni || this.timedOut) return;
      this.failAutoCompact();
    });
    return true;
  }

  private continueAfterAutoCompact(): void {
    this.autoCompacting = false;
    this.autoCompactTurnId = undefined;
    if (!this.stdinOpen || this.terminatedByOnni || this.timedOut || !this.threadId) return;
    this.autoCompactOriginalError = undefined;
    void this.startOrSteerTurn(AUTO_COMPACT_CONTINUE_PROMPT).catch((err: unknown) => {
      if (this.terminatedByOnni || this.timedOut) return;
      this.emit({
        type: 'error',
        message: `codex: could not continue after compacting the context: ${err instanceof Error ? err.message : String(err)}`,
      });
      this.emit({ type: 'turn-end' });
      this.armAutoEnd();
    });
  }

  /** Hand the run back the failure it would have had without the compaction attempt. */
  private failAutoCompact(): void {
    if (!this.autoCompacting) return;
    const original = this.autoCompactOriginalError ?? 'codex turn failed';
    this.autoCompacting = false;
    this.autoCompactTurnId = undefined;
    this.autoCompactOriginalError = undefined;
    if (this.terminatedByOnni || this.timedOut) return;
    this.emit({ type: 'error', message: explainCodexModelError(original, this.spec.model) });
    this.emit({ type: 'turn-end' });
    this.armAutoEnd();
  }

  /** One MCP-less retry only; auth, quota, cancel and our own teardown pass straight through. */
  private canRetryThreadStartWithoutMcp(message: string): boolean {
    if (this.terminatedByOnni || this.timedOut) return false;
    return !isRuntimeProviderAuthFailure(message) && !isUsageLimitMessage(message) && !isCancelledStartError(message);
  }

  private privateMcpConfig(): Record<string, unknown> | undefined {
    if (!this.spec.mcpServers?.length) return undefined;
    const { config, skipped } = toCodexConfigOverrides(this.spec.mcpServers);
    if (skipped.length) {
      this.emit({ type: 'note', message: skippedServersNote('codex', skipped, 'Codex supports stdio and streamable HTTP MCP servers, not SSE') });
    }
    return Object.keys(config).length ? config : undefined;
  }

  private emit(event: AgentEvent): void {
    this.onEvent?.(event);
  }

  /** The mapper never throws, but a defect in it must still never disturb
   *  the v1 stream — hence the belt-and-braces try. */
  private emitUi(map: (state: CodexUiMapperState) => CodexUiMapping): void {
    try {
      const mapped = map(this.uiState);
      this.uiState = mapped.state;
      if (this.opts.onUiEvent) {
        for (const event of mapped.events) this.opts.onUiEvent(event);
      }
    } catch {
      // v2 mapping is best-effort; v1 consumers stay unaffected.
    }
  }
}

// ---- helpers --------------------------------------------------------------

/**
 * Map Codex's native `requestUserInput` questions onto the portable ask shape.
 * `parseAskRequest` at the end is what decides validity; the length guard here
 * only keeps the mapping work bounded, so a frame claiming a hundred thousand
 * questions is refused before each one is walked and allocated. It reads the
 * shared `ASK_MAX_QUESTIONS` rather than its own number — the line used to say
 * `value.length > 4`, which is exactly the kind of copy that stays behind when
 * the schema moves. The low end stays with the schema (`min(1)`).
 */
function codexAskQuestions(value: unknown): AskQuestion[] | null {
  if (!Array.isArray(value) || value.length > ASK_MAX_QUESTIONS) return null;
  const questions: unknown[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const question = raw as Record<string, unknown>;
    if (question.isSecret === true) return null;
    const id = stringField(question, 'id');
    const header = stringField(question, 'header');
    const prompt = stringField(question, 'question');
    if (!id || !header || !prompt || !Array.isArray(question.options)) return null;
    const options = question.options.map((option) => {
      if (!option || typeof option !== 'object' || Array.isArray(option)) return null;
      const record = option as Record<string, unknown>;
      const label = stringField(record, 'label');
      const description = stringField(record, 'description');
      return label ? { label, ...(description ? { description } : {}) } : null;
    }).filter((option): option is { label: string; description?: string } => option !== null);
    questions.push({ id, header, question: prompt, options, multiSelect: false });
  }
  return parseAskRequest({ questions })?.questions ?? null;
}

/** Read the ask card's `Header: answer` lines back into Codex's per-question answers. Only a
 *  multi-select answer is a comma list — a single-select one may be the user's own text, and
 *  "Use X, but only for Y" is one answer, not two. */
export function userInputAnswers(questions: AskQuestion[], text: string): Record<string, { answers: string[] }> {
  const lines = text.split(/\r?\n/);
  const hasStructuredAnswer = questions.some((question) => lines.some((line) => line.startsWith(`${question.header}:`)));
  const answers: Record<string, { answers: string[] }> = {};
  for (const [index, question] of questions.entries()) {
    const prefix = `${question.header}:`;
    const matching = lines.find((line) => line.startsWith(prefix));
    const raw = matching?.slice(prefix.length).trim() ?? (!hasStructuredAnswer && index === 0 ? text.trim() : '');
    answers[question.id ?? String(index)] = {
      answers:
        raw === ''
          ? []
          : question.multiSelect === true
            ? raw.split(',').map((answer) => answer.trim()).filter(Boolean)
            : [raw],
    };
  }
  return answers;
}

/** ThreadItem `type`s that are conversation text, not tool activity. */
const NON_TOOL_ITEMS = new Set(['agentMessage', 'userMessage', 'reasoning', 'plan']);

/** Turn-lifecycle notification methods — the only frames whose child-thread copies must be
 *  dropped so a sub-agent turn can't be mistaken for the parent's (#600). */
const TURN_LIFECYCLE_METHODS = new Set(['turn/started', 'turn/completed', 'turn/failed']);

const REASONING_SUMMARIES = new Set(['auto', 'concise', 'detailed', 'none']);

/**
 * The reasoning-summary override sent on `turn/start` (TurnStartParams.summary).
 * Defaults to `auto` so reasoning is visible out of the box — without it the
 * app-server runs with its own default (no summary) and the reasoning thread
 * stays empty even when the model reasons. `ONNI_CODEX_REASONING` overrides the
 * default (`auto`/`concise`/`detailed`, or `none` to opt out); an unrecognized
 * value falls back to `auto`.
 */
export function reasoningSummary(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.ONNI_CODEX_REASONING?.trim().toLowerCase();
  if (!raw) return 'auto';
  return REASONING_SUMMARIES.has(raw) ? raw : 'auto';
}

function textOf(content: ContentBlock[]): string {
  return content
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

/** Drop undefined values so we never send `"model": null` to the server. */
function clean<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null) out[k as keyof T] = v as T[keyof T];
  }
  return out;
}

function stringField(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === 'string' ? v : undefined;
}

/** Codex's per-thread writer lock is held by another live process (codex-rs `writer_lock.rs`). */
function isActiveWriterError(err: unknown): boolean {
  return err instanceof Error && err.message.includes('already has an active writer');
}

function threadIdOf(res: Record<string, unknown>): string | undefined {
  const thread = res.thread as { id?: unknown } | undefined;
  return typeof thread?.id === 'string' ? thread.id : stringField(res, 'threadId');
}

function turnIdOf(obj: Record<string, unknown>): string | undefined {
  const turn = obj.turn as { id?: unknown } | undefined;
  return typeof turn?.id === 'string' ? turn.id : stringField(obj, 'turnId');
}

/** Cumulative tokens from a `thread/tokenUsage/updated` notification:
 *  `params.tokenUsage.total.totalTokens`. */
function tokenTotal(params: Record<string, unknown>): number {
  const usage = params.tokenUsage as { total?: { totalTokens?: unknown } } | undefined;
  const total = usage?.total?.totalTokens;
  return typeof total === 'number' ? total : 0;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
