import { z } from 'zod';
import { runnerSchema } from './health.ts';
import { stepSecretsSchema } from './secrets.ts';

/**
 * What a run executes: a list of steps. There is no workflow catalog — every task runs the built-in
 * `quick-task`, or an inline chain of skill steps.
 *
 * This file must NOT import `./runs.ts`: the run record embeds a definition
 * (`RunRecord.workflowDef`), so `runs.ts` imports the schemas below, and a second edge back would
 * be a module cycle — one whose top-level `z.object(…)` calls would hit a TDZ at import time.
 */

/**
 * One step of a chain: either an agent step (`prompt`/`skill`) or a check step (`command`).
 *
 * `onFail.max` carries a `.default(2)`, exactly as `src/workflows/types.ts` declares it, so the
 * OUTPUT shape the routes serve has `max` present whenever `onFail` is.
 */
export const workflowStepDefSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().optional(),
    // agent step
    prompt: z.string().optional(),
    skill: z.string().optional(),
    model: z.string().optional(),
    /** Per-step agent backend override (falls back to the task / config default). */
    runner: runnerSchema.optional(),
    allowedTools: z.array(z.string()).optional(),
    bashAllowlist: z.array(z.string()).optional(),
    // check step
    command: z.string().optional(),
    onFail: z
      .object({
        retry: z.string().min(1),
        max: z.number().int().positive().default(2),
        /** Exit codes that loop back; omitted or empty means any non-zero one does. */
        retryOn: z.array(z.number().int().positive()).optional(),
      })
      .optional(),
    /** Check steps only: which project/workspace secrets reach this command (by name, optionally
     *  renamed). Omitted means every secret whose audiences include `checks`. */
    secrets: stepSecretsSchema.optional(),
  })
  .refine((s) => Boolean(s.command) !== Boolean(s.prompt ?? s.skill), {
    message: 'a step is either an agent step (prompt/skill) or a check step (command), not both',
  })
  .refine((s) => !s.secrets || Boolean(s.command), {
    message: 'secrets: is for check steps only — an agent step never receives a secret',
  });
export type WorkflowStepDef = z.infer<typeof workflowStepDefSchema>;

/** The definition a run was started with, as its record keeps it. */
export const workflowDefSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  steps: z.array(workflowStepDefSchema),
  /** Only on runs recorded before custom workflows were removed (2026-12-26); opaque, never drawn. */
  graph: z.object({ nodes: z.array(z.object({ id: z.string(), type: z.string() })) }).optional(),
  source: z.enum(['built-in', 'file']),
  path: z.string().optional(),
});
export type WorkflowDef = z.infer<typeof workflowDefSchema>;
