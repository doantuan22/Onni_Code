/**
 * The `pi` and `junie` backends were removed. Saved state may still name them; these helpers drop
 * the name before parsing, so one old task never costs the index (or its roster fence).
 */
const RETIRED: ReadonlySet<unknown> = new Set(['pi', 'junie']);
const SETTLED: ReadonlySet<unknown> = new Set(['review', 'done', 'failed', 'cancelled']);

export const RETIRED_RUNNER_MESSAGE = 'The pi and junie runners were removed. Start this task again on another backend.';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** Deletes every `runner` key naming a retired backend, at any depth (workflow steps, and graph nodes on old records). */
export function stripRetiredRunnerKeys(value: unknown): { value: unknown; found: boolean } {
  let found = false;
  const visit = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(visit);
    if (!isObj(v)) return v;
    const out: Obj = {};
    for (const [key, child] of Object.entries(v)) {
      if (key === 'runner' && RETIRED.has(child)) found = true;
      else out[key] = visit(child);
    }
    return out;
  };
  const next = visit(value);
  return found ? { value: next, found } : { value, found };
}

function scrubRoster(roster: unknown): unknown {
  if (!isObj(roster) || !isObj(roster.manager) || !Array.isArray(roster.workers)) return roster;
  const retiredManager = RETIRED.has(roster.manager.runner);
  const workers = roster.workers.filter((w) => !(isObj(w) && RETIRED.has(w.runner)));
  if (!retiredManager && workers.length === roster.workers.length) return roster;
  // Keeping the surviving workers keeps the fence; with none left the schema drops the roster.
  return { ...roster, manager: retiredManager ? { runner: 'claude' } : roster.manager, workers };
}

function scrubDispatch(dispatch: unknown): unknown {
  if (!isObj(dispatch)) return dispatch;
  const out: Obj = { ...dispatch };
  if (isObj(out.intent) && RETIRED.has(out.intent.runner)) {
    const { runner: _runner, model: _model, ...intent } = out.intent;
    out.intent = intent;
  }
  if (isObj(out.order) && RETIRED.has(out.order.backend)) delete out.order;
  if (isObj(out.redirectOperation) && isObj(out.redirectOperation.replacementWorker) && RETIRED.has(out.redirectOperation.replacementWorker.backend)) {
    const { replacementWorker: _worker, ...operation } = out.redirectOperation;
    out.redirectOperation = operation;
  }
  return out;
}

/** Normalise one stored run record. Unfinished work fails: it must never move to another backend by itself. */
export function retireRunnerRecord(raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  const out: Obj = { ...raw };
  let usedRetired = false;
  if (RETIRED.has(out.runner)) {
    usedRetired = true;
    delete out.runner;
    delete out.model;
    delete out.agentProfile;
  }
  if (Array.isArray(out.steps)) {
    out.steps = out.steps.map((step) => {
      if (!isObj(step) || !RETIRED.has(step.backend)) return step;
      usedRetired = true;
      // The session and account only mean something to the backend that created them.
      const { backend: _backend, sessionId: _session, profileId: _profile, ...rest } = step;
      return rest;
    });
  }
  if (out.workflowDef !== undefined) {
    const stripped = stripRetiredRunnerKeys(out.workflowDef);
    usedRetired ||= stripped.found;
    out.workflowDef = stripped.value;
  }
  if (out.roster !== undefined) out.roster = scrubRoster(out.roster);
  if (out.dispatch !== undefined) out.dispatch = scrubDispatch(out.dispatch);
  if (usedRetired && !SETTLED.has(out.status)) {
    out.status = 'failed';
    out.error = RETIRED_RUNNER_MESSAGE;
    if (Array.isArray(out.steps)) {
      out.steps = out.steps.map((step) =>
        isObj(step) && ['pending', 'running', 'waiting', 'review'].includes(step.status as string)
          ? { ...step, status: 'cancelled' }
          : step);
    }
  }
  return out;
}
