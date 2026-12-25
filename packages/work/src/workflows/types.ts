import { z } from 'zod';
import { stepSecretsSchema } from '@onni/contract';
import { RUNNER_IDS } from '../core/agent-runner.ts';

/**
 * A workflow is an ordered list of steps. Two step kinds:
 *  - `agent` — one claude CLI run (prompt + optional skill + model + tools);
 *  - `check` — a shell command; exit 0 passes, non-zero can loop back to an
 *    earlier step via `onFail` (bounded by `max`).
 *
 * `{{task}}` in a prompt is replaced with the user's task text. When a check
 * loops back, the failing output is appended to the retried agent's prompt.
 *
 * `onFail.retryOn` narrows the loop to the exit codes that mean *the work is
 * wrong*. Omitted, any non-zero code loops back — right for `npm test`, which
 * exits 1 whether a test failed or the runner could not start, and wrong for
 * every richer check. An agentic browser check is the worked example: `e2e`
 * exits 1 on a failed test or a reported defect, but 2 on a config/credential
 * error, 3 on an engine or model-provider failure and 4 on an internal error —
 * none of which the coding agent can fix, and each of which would otherwise
 * spend a full agent attempt (and its tokens) per retry on a cause that is not
 * in the diff. `retryOn: [1]` loops on the verdict and fails the run on the
 * infrastructure, naming the code.
 */
export const workflowStepSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().optional(),
    // agent step
    prompt: z.string().optional(),
    skill: z.string().optional(),
    model: z.string().optional(),
    /** Per-step agent backend override (falls back to the task / config default).
     *
     *  Deliberately NOT widened to the legacy `claude-cli` the way the run store's
     *  `runner`/`backend` were (#547). This enum validates two things a user AUTHORS —
     *  workflow YAML, and the inline chain on `POST /runs` — so the selectable set is the
     *  right one, and rejecting `claude-cli` here is a loud load-time error rather than
     *  data loss. It also gates the persisted `workflowDef` (`runs/store.ts`), but nothing
     *  has ever been able to write the legacy id THERE either, because this same enum was
     *  the only way in: there is no legacy shape to keep parseable. */
    runner: z.enum(RUNNER_IDS).optional(),
    allowedTools: z.array(z.string()).optional(),
    bashAllowlist: z.array(z.string()).optional(),
    // check step
    command: z.string().optional(),
    onFail: z
      .object({
        retry: z.string().min(1),
        max: z.number().int().positive().default(2),
        /** Exit codes that loop back. Omitted (or empty — same thing, so a GUI that
         *  serializes "no selection" as `[]` doesn't accidentally mean "never retry"):
         *  any non-zero code does, which is what every workflow written before this
         *  field expects. `0` is rejected rather than ignored: a check that exits 0
         *  passed and never reaches the loop, so listing it is a misreading of the
         *  field, and a load-time error says so where a silent no-op would not. */
        retryOn: z.array(z.number().int().positive()).optional(),
      })
      .optional(),
    /** Check steps only (spec 2026-10-10-project-secrets-vault-options): which project or
     *  workspace secrets reach this command, by name, each optionally renamed with `as`.
     *  Omitted means every secret whose audiences include `checks`. Refused on an agent step at
     *  load time — the one place YAML could try to route a secret to a backend. */
    secrets: stepSecretsSchema.optional(),
  })
  .refine((s) => Boolean(s.command) !== Boolean(s.prompt ?? s.skill), {
    message: 'a step is either an agent step (prompt/skill) or a check step (command), not both',
  })
  .refine((s) => !s.secrets || Boolean(s.command), {
    message: 'secrets: is for check steps only — an agent step never receives a secret',
  });

export type WorkflowStepDef = z.infer<typeof workflowStepSchema>;

/** `custom` on purpose: it keeps every key of the old graph when the record is written back. */
const retiredGraphSchema = z.custom<{ nodes: { id: string; type: string }[] }>(
  (value) => typeof value === 'object' && value !== null && Array.isArray((value as { nodes?: unknown }).nodes),
);

/**
 * What a run executes: the built-in task, a skill chain ("(planned)") or a dispatched worker's
 * order. A SCHEMA and not an interface because `RunStore` persists one of these on the run record
 * (`workflowDef`) and has to parse it back — `src/server/contract-parity.workflows.test.ts` is
 * what keeps this shape and the contract's `workflowDefSchema` from drifting.
 */
export const workflowDefSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  steps: z.array(workflowStepSchema),
  /** Only on records written before user workflows were removed (2026-12-26): the node graph the
   *  run followed. Kept as opaque data so the record round-trips; a run that still needs it is
   *  stopped (`RETIRED_WORKFLOW_ERROR`), never walked without its gates. */
  graph: retiredGraphSchema.optional(),
  source: z.enum(['built-in', 'file']),
  path: z.string().optional(),
});

export type WorkflowDef = z.infer<typeof workflowDefSchema>;

export function stepKind(step: WorkflowStepDef): 'agent' | 'check' {
  return step.command ? 'check' : 'agent';
}

/**
 * Does this failing exit code buy the agent another attempt? With no `retryOn`
 * list — every workflow written before the field, and every one that doesn't
 * care — any failure does, unchanged. With one, only the codes it names: an
 * agentic check reports "your change is wrong" and "I could not run" as
 * different codes, and only the first is worth re-running an agent step for.
 * Called for a check that already FAILED, so `0` never reaches it.
 */
export function retryableExit(retryOn: number[] | undefined, exitCode: number): boolean {
  if (!retryOn?.length) return true;
  return retryOn.includes(exitCode);
}

/**
 * A guard note prepended to an agent step's prompt when the workflow chains
 * 2+ AGENT steps (#410): every step gets the SAME `input.task` text and shares
 * one run-level handoff journal, so a later step's fresh session can read an
 * earlier step's own "done" signal (its final report, its handoff Resume
 * notes) and — with nothing in its prompt saying otherwise — conclude the
 * OVERALL task is already achieved. Since only the chain's last step honors
 * `ONNI:DONE` as an early-completion signal (`run.ts`'s `interactive` gate),
 * this silently skipped exactly the last selected skill: it ended its first
 * turn with the marker instead of doing its own step's work.
 *
 * `index` is the position in `steps`; both the gate and the "step N of M"
 * numbering count agent steps only. Check steps are shell commands, not
 * sessions the model reasons about, so a workflow with one agent step and any
 * number of checks around it (the README's `implement` + `verify` shape) is
 * not a chain and gets no note — that single-step case stays byte-for-byte
 * unchanged. Returns undefined for check steps.
 */
export function chainStepNote(steps: WorkflowStepDef[], index: number): string | undefined {
  const step = steps[index];
  if (!step || stepKind(step) !== 'agent') return undefined;
  const total = steps.filter((s) => stepKind(s) === 'agent').length;
  if (total <= 1) return undefined;
  const position = steps.slice(0, index).filter((s) => stepKind(s) === 'agent').length + 1;
  // `name` first: it is what the author called the step and what the GUI rail
  // shows. A `skill` is only ever a support for the step's goal, so naming it
  // as the goal would displace the task text the note sits above.
  const label = step.name ? `"${step.name}"` : step.skill ? `the "${step.skill}" skill` : 'this step';
  const sentences = [
    `This run is a chain of ${total} agent steps; you are running step ${position} of ${total}.`,
    `Your job in THIS step is ${label} — do its work in full.`,
  ];
  // Only steps that HAVE a predecessor; on step 1 the premise would be false.
  if (position > 1) {
    sentences.push(
      `An earlier step in this same run may already have reported its own work done (in its ` +
        `report, or in this run's handoff file); that does not mean step ${position}'s work is done.`,
    );
  }
  sentences.push(
    `Only end this turn with ONNI:DONE once step ${position}'s own goal is achieved, not just the run's overall task.`,
  );
  return sentences.join(' ');
}

/**
 * Structural checks beyond the per-step schema: ids must be unique and every
 * `onFail.retry` must reference an *earlier* step (loops only go backwards).
 * Returns a human-readable problem, or null when the list is sound. Checked
 * wherever inline steps come in (spec 008).
 */
export function stepsIssue(steps: WorkflowStepDef[]): string | null {
  const ids = steps.map((s) => s.id);
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup) return `duplicate step id "${dup}"`;
  for (const [i, s] of steps.entries()) {
    if (!s.onFail) continue;
    const target = ids.indexOf(s.onFail.retry);
    if (target < 0 || target >= i) {
      return `step "${s.id}": onFail.retry must reference an earlier step (got "${s.onFail.retry}")`;
    }
  }
  return null;
}

/** Tools an agent step gets when the workflow doesn't say otherwise. */
export const DEFAULT_ALLOWED_TOOLS = ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash'];

/** The zero-config workflow: one agent step that just does the task. */
export const QUICK_TASK_WORKFLOW: WorkflowDef = {
  name: 'quick-task',
  description: 'One agent run on your task — no ceremony.',
  source: 'built-in',
  steps: [
    {
      id: 'task',
      name: 'Do the task',
      prompt: '{{task}}',
    },
  ],
};

/** Why a run recorded under a removed node-graph workflow does not go on. */
export const RETIRED_WORKFLOW_ERROR =
  'this task followed a custom workflow, and custom workflows were removed — start a new task, or send a message to go on in its last session';

/**
 * The one workflow there is. A saved automation, script or older client may still name another:
 * the task runs as the built-in one, and `note` says so on its thread.
 */
export function builtInWorkflow(requested?: string): { workflow: WorkflowDef; note?: string } {
  if (!requested || requested === QUICK_TASK_WORKFLOW.name) return { workflow: QUICK_TASK_WORKFLOW };
  return {
    workflow: QUICK_TASK_WORKFLOW,
    note: `workflow "${requested}" was not used — custom workflows were removed, so this ran as the default task`,
  };
}
