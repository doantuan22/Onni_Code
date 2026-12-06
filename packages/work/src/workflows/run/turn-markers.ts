import { randomUUID } from 'node:crypto';
import { ASK_MARKER_RE, parseAskMarkerResult, type AskMarkerParseResult, type AskRequest } from '../../core/ask.ts';
import type { UiEventSink } from '../../runs/ui-event-sink.ts';

// Turn-end marker and ask-card parsing, lifted out of `workflows/run.ts` unchanged. Pure functions
// of a turn's text: both turn-end handlers (`runContinuation`, `runAgentStep`) route through them.

/**
 * Task-completion marker from the agent contract (HANDOFF_INSTRUCTIONS): a
 * turn whose text ends with `ONNI:DONE` means "goal achieved, nothing to ask" —
 * the session is closed right away instead of parking at `waiting` (#347).
 * Detection runs on the accumulated turn text so delta-streaming backends
 * (codex, opencode) can't split the marker across text events.
 */
export const DONE_MARKER_RE = /ONNI:DONE\s*$/;
/**
 * Still-working marker from the agent contract (spec
 * 2026-07-18-subagent-monitoring-status, #490): a turn whose text ends with
 * `ONNI:MONITORING` means "I ended this turn but I'm still working on my own
 * downstream work (a sub-agent / a command I'm monitoring), not waiting on the
 * user" — onni parks it as `running`/`activity:'monitoring'` instead of
 * `waiting`, so the cockpit shows a non-attention state. `ONNI:DONE` wins if both
 * appear. Detected on accumulated turn text (like `ONNI:DONE`) so delta-streaming
 * backends can't split the marker across text events.
 */
export const MONITORING_MARKER_RE = /ONNI:MONITORING\s*$/;
/** An order that asks for verification — a files-only Antigravity worker cannot run any of it. */
export const VERIFICATION_ASK_RE = /npm (run )?(test|build|lint|typecheck)|cargo (test|check)|pytest|go test|make test/i;
/**
 * Trailing task-reference marker lines — `ONNI:PR=` / `ONNI:ISSUE=` / `ONNI:TITLE=`
 * (spec 2026-07-18-task-ref-markers), whole lines, at the very end of the turn.
 *
 * #933: the handoff contract asks for those "as soon as you know which PR or issue
 * this task is ABOUT", and until now said nothing about where they sit relative to
 * the turn-end markers. An agent that declared its PR right AFTER `ONNI:MONITORING`
 * buried the marker behind them, the `$`-anchored test below failed, and a turn that
 * was only waiting on its own sub-agents parked as `waiting` — "needs you", the
 * "paused, waiting for your reply" footer, and a browser notification for work
 * nobody needs to look at. The contract now asks for the other order; this is the
 * engine half, so an agent that gets it wrong is still read correctly.
 *
 * Deliberately NOT `/m`: with the multiline flag `$` matches every line end, so the
 * pattern would also strip a task-reference line from the MIDDLE of a turn. `^|\n`
 * pins each line's start and the unanchored `$` pins the run of them to the end.
 *
 * Looser than `stripTaskMarkers`'s `MARKER_LINE` on the VALUE (`=[^\n]*`, not `=\d+`)
 * on purpose: a mistyped reference line is still the agent talking protocol, and the
 * failure it must not cause is burying the turn-end marker behind it.
 */
const TRAILING_TASK_MARKER_LINES_RE = /(?:(?:^|\n)[ \t]*ONNI:(?:PR|ISSUE|TITLE)=[^\n]*)+$/;
/**
 * The text a turn-end marker is matched against: the accumulated turn text with
 * trailing whitespace and trailing task-reference lines removed.
 *
 * ONE helper, because there are TWO near-identical turn-end handlers here
 * (`runContinuation` and `runAgentStep`) and AGENTS.md is explicit about them:
 * "a lifecycle change applied to one of them ships half a fix … route both sites
 * through one helper". Exported so the detection can be unit-tested directly
 * rather than only through a parked run.
 */
export function turnEndMarkerText(turnText: string): string {
  return turnText.trimEnd().replace(TRAILING_TASK_MARKER_LINES_RE, '').trimEnd();
}
/**
 * Did this turn end on the still-working marker? Strictly a SUPERSET of the old
 * `MONITORING_MARKER_RE.test(turnText.trimEnd())` — anything that parked as
 * `monitoring` before still does, which is what keeps #933 additive under
 * `BACKWARD_COMPATIBILITY.md` §8 (an already-emitted `ONNI:MONITORING` keeps
 * meaning exactly what it meant).
 */
export function endsWithMonitoringMarker(turnText: string): boolean {
  return MONITORING_MARKER_RE.test(turnEndMarkerText(turnText));
}
/** Strict superset of the historical DONE suffix check, accepting trailing task references. */
export function endsWithDoneMarker(turnText: string): boolean {
  return DONE_MARKER_RE.test(turnEndMarkerText(turnText));
}
/** Did this turn end on a question: a bare `ONNI:ASK`, or one whose payload runs to the end? */
export function endsWithAsk(turnText: string): boolean {
  const markerText = turnEndMarkerText(turnText);
  return /ONNI:ASK\s*$/.test(markerText)
    || ASK_MARKER_RE.test(markerText)
    || parseAskMarkerResult(markerText).kind === 'valid';
}
/**
 * Preserve boundaries between complete assistant text blocks while a turn is
 * accumulated for marker parsing. The runners join these same v1 blocks with
 * newlines in `AgentRunResult`; matching that contract here prevents a
 * trailing `ONNI:TITLE=` block from absorbing later commentary (#623).
 * A streamed continuation gets no newline, or it cuts a marker such as `ONNI:D` + `ONE` in two.
 */
export function appendTurnText(current: string, next: string, continuation = false): string {
  if (!current) return next;
  if (!next) return current;
  return continuation ? `${current}${next}` : `${current}\n${next}`;
}
/** Strip a trailing marker from one text event so transcripts stay free of
 *  protocol noise. Delta backends may split the marker across events — then
 *  it stays visible; detection above is unaffected. */
export function stripDoneMarker(text: string): string {
  return text.replace(/\s*ONNI:DONE\s*$/, '');
}
/** Strip a trailing `ONNI:MONITORING` marker from one text event (see
 *  `stripDoneMarker`; same delta-backend caveat). */
export function stripMonitoringMarker(text: string): string {
  return text.replace(/\s*ONNI:MONITORING\s*$/, '');
}
/**
 * What one finished turn decided about dispatch (spec 2026-09-10-dispatch) — the facts the park
 * decision and the autonomous nudge both need. `hasDispatch` is false for every ordinary run, and
 * then the others are false too.
 */
/** Emit the v2 `ask.requested` event for a parsed marker (the cockpit renders
 *  it as an ask card, #473). Returns the minted request id. */
export function emitAskRequested(sink: UiEventSink, ask: AskRequest): string {
  const requestId = randomUUID();
  sink.handle({ type: 'ask.requested', requestId, questions: ask.questions });
  return requestId;
}
/** A persisted, non-fatal explanation for protocol-shaped text that could not
 * become an ask card. Never include the raw payload in this diagnostic. Carries
 * `tone: 'danger'` (#936): the agent's question was lost outright, which is not
 * a footnote — the cockpit renders an un-toned note as the dimmest line in the
 * thread. Older events carry no `tone` and keep rendering dim. */
export function askMarkerRejection(result: AskMarkerParseResult): string | undefined {
  if (result.kind === 'invalid-json') {
    return 'structured question ignored — ONNI:ASK payload is not valid JSON';
  }
  if (result.kind !== 'invalid-structure') return undefined;
  const issue = result.issues[0];
  const location = issue?.path.length ? ` at ${issue.path.join('.')}` : '';
  return `structured question ignored — ONNI:ASK payload failed validation${location}${issue ? `: ${issue.message}` : ''}`;
}
/** A persisted, auditable trace for a card that only rendered because the
 * payload's missing closers were appended (#936) — a repair can only lose what
 * the truncation already removed, so the recovery must stay visible rather than
 * passing for a clean parse. Carries `tone: 'danger'` for the same reason the
 * rejection does: it is the ONLY signal that the card may be missing a trailing
 * option or a trailing `multiSelect` the cut took with it, and the raw payload
 * is stripped along with the card, so a dim footnote could not be acted on. */
export function askMarkerRecovery(result: AskMarkerParseResult): string | undefined {
  return result.kind === 'valid' && result.repaired
    ? 'structured question recovered from an unbalanced ONNI:ASK payload — check the options, and how many you may pick, match what was asked'
    : undefined;
}
/** What a turn's trailing `ONNI:ASK` marker resolves to: the card to raise, and
 * the notes to persist alongside it. */
export type AskTurnOutcome = {
  ask: AskRequest | null;
  /** Emitted in order by the caller, which owns how a note is persisted. */
  notes: Array<{ message: string; tone?: 'danger' }>;
};
/** Resolve the ask marker for one finished turn. Both turn-end handlers
 * (`runAgentStep` and `runContinuation`) route through this single function:
 * they are hand-duplicated, and `AGENTS.md` warns that a lifecycle change
 * applied to only one of them ships half a fix — the notes and their tones are
 * exactly that kind of change. `enabled` is the caller's own precondition (the
 * session is open, the turn is not a `ONNI:DONE`, and for an agent step, the run
 * is interactive); when false there is no marker to look for. */
export function resolveAskTurn(turnText: string, enabled: boolean): AskTurnOutcome {
  if (!enabled) return { ask: null, notes: [] };
  const result = parseAskMarkerResult(turnEndMarkerText(turnText));
  const notes: AskTurnOutcome['notes'] = [];
  const rejection = askMarkerRejection(result);
  if (rejection) notes.push({ message: rejection, tone: 'danger' });
  const recovery = askMarkerRecovery(result);
  if (recovery) notes.push({ message: recovery, tone: 'danger' });
  return { ask: result.kind === 'valid' ? result.request : null, notes };
}
/**
 * Did this turn end WITHOUT any explicit onni marker (#955)? The precondition for the
 * compaction continuation, shared by both turn-end handlers so neither can drift on which
 * markers outrank it.
 *
 * Deliberately independent of the `done`/`ask`/`monitoring` decisions the callers compute:
 * those are gated on `interactive`, on the session still being open, and on whether the turn
 * dispatched, and every one of those gates can turn a marker the agent DID emit into a falsy
 * flag. "Did the agent say something" and "did onni act on it" are different questions, and
 * only the first one may authorize continuing a turn on the agent's behalf. A marker that
 * merely FAILED to parse still counts as spoken: `ONNI:ASK` with a malformed payload is a
 * question the user needs to see, not an invitation to keep going.
 */
export function markerlessTurn(turnText: string): boolean {
  // Through `turnEndMarkerText` (#933), the same reading the monitoring decision uses: a turn
  // that ends `ONNI:MONITORING` followed by a `ONNI:PR=` line spoke, and must not be continued.
  const markerText = turnEndMarkerText(turnText);
  if (DONE_MARKER_RE.test(markerText) || MONITORING_MARKER_RE.test(markerText)) return false;
  // `parseAskMarkerResult`, not `ASK_MARKER_RE`: the strict regex only matches a marker whose
  // payload is a complete `{…}`, so `ONNI:ASK not-json` — a question the user still needs to
  // see — would read as ordinary prose and authorize a continuation. The parser's looser
  // `none` test is the right question here, and its known over-reach (an earlier PROSE mention
  // of the keyword also counts as spoken) errs towards parking, which is today's behavior.
  return parseAskMarkerResult(markerText).kind === 'none';
}
