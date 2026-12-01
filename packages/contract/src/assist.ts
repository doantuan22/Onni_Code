import { z } from 'zod';

/**
 * Manager assist: a worker asks its manager a question, asks the manager to run a command it
 * cannot run itself, or has a command refused. All of it is opt-in (`ONNI_MANAGER_ASSIST=1`) and
 * none of it answers a Guard (`ONNI:ASK`) — that stays with the human.
 */

export const ASSIST_TEXT_MAX_CHARS = 2_000;
export const ASSIST_COMMAND_MAX_CHARS = 1_000;
export const ASSIST_ANSWER_MAX_CHARS = 4_000;
export const ASSIST_OUTPUT_MAX_CHARS = 8_000;
/** A CLI call stays inside the shortest agent shell timeout; the worker may call again. */
export const ASSIST_WAIT_MAX_SECONDS = 100;
export const ASSIST_OPEN_PER_WORKER_MAX = 3;

export const assistKindSchema = z.enum(['question', 'run', 'denied']);
export type AssistKind = z.infer<typeof assistKindSchema>;

export const assistStateSchema = z.enum(['open', 'answered', 'declined', 'ran', 'failed']);
export type AssistState = z.infer<typeof assistStateSchema>;

export const assistRunResultSchema = z.strictObject({
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  output: z.string().max(ASSIST_OUTPUT_MAX_CHARS),
});
export type AssistRunResult = z.infer<typeof assistRunResultSchema>;

export const assistRequestSchema = z.strictObject({
  id: z.string().min(1).max(40),
  workerId: z.string().min(1).max(200),
  kind: assistKindSchema,
  state: assistStateSchema,
  text: z.string().max(ASSIST_TEXT_MAX_CHARS),
  command: z.string().max(ASSIST_COMMAND_MAX_CHARS).optional(),
  askedAt: z.string(),
  resolvedAt: z.string().optional(),
  answer: z.string().max(ASSIST_ANSWER_MAX_CHARS).optional(),
  result: assistRunResultSchema.optional(),
});
export type AssistRequest = z.infer<typeof assistRequestSchema>;

/** `POST /runs/:id/assist` — `:id` is the worker. A `command` makes it a run request. */
export const assistCreateInputSchema = z.strictObject({
  text: z.string().trim().min(1).max(ASSIST_TEXT_MAX_CHARS),
  command: z.string().trim().min(1).max(ASSIST_COMMAND_MAX_CHARS).optional(),
});
export type AssistCreateInput = z.infer<typeof assistCreateInputSchema>;

/** `POST /runs/:id/assist/:requestId/answer` — `:id` is the manager. */
export const assistAnswerInputSchema = z.strictObject({
  text: z.string().trim().min(1).max(ASSIST_ANSWER_MAX_CHARS).optional(),
  decline: z.boolean().optional(),
}).refine((input) => input.decline === true || input.text !== undefined, { message: 'give an answer, or decline' });
export type AssistAnswerInput = z.infer<typeof assistAnswerInputSchema>;

export const assistResponseSchema = z.strictObject({ request: assistRequestSchema });
export type AssistResponse = z.infer<typeof assistResponseSchema>;

export const assistListResponseSchema = z.strictObject({ requests: z.array(assistRequestSchema) });
export type AssistListResponse = z.infer<typeof assistListResponseSchema>;
