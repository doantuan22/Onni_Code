import { z } from 'zod';
import { pairProposalOptionSchema } from './one-and-one.ts';

/**
 * Worker–manager exchange: a worker puts a question, an objection or a proposal to its manager (on
 * by default, `ONNI_EXCHANGE=0` off), and with `ONNI_MANAGER_ASSIST=1` may also ask it to run a
 * command it cannot. None of it answers a Guard (`ONNI:ASK`) — that stays with the human.
 */

export const ASSIST_TEXT_MAX_CHARS = 2_000;
export const ASSIST_COMMAND_MAX_CHARS = 1_000;
export const ASSIST_ANSWER_MAX_CHARS = 4_000;
export const ASSIST_OUTPUT_MAX_CHARS = 8_000;
/** A CLI call stays inside the shortest agent shell timeout; the worker may call again. */
export const ASSIST_WAIT_MAX_SECONDS = 100;
export const ASSIST_OPEN_PER_WORKER_MAX = 3;
/** Questions, objections and proposals one worker may raise on one order, answered or not. */
export const EXCHANGE_PER_ORDER_MAX = 3;
/** A deep manager may push one open item's deadline back this many times, by at most this many minutes each. */
export const ASSIST_EXTENSIONS_MAX = 2;
export const ASSIST_EXTEND_MAX_MINUTES = 15;
export const EXCHANGE_EVIDENCE_MAX_ITEMS = 6;
export const EXCHANGE_EVIDENCE_MAX_CHARS = 400;

export const assistKindSchema = z.enum(['question', 'run', 'denied', 'objection', 'proposal']);
export type AssistKind = z.infer<typeof assistKindSchema>;

/** `expired`: nobody answered in time; `closed`: the worker or the manager ended first. */
export const assistStateSchema = z.enum(['open', 'answered', 'declined', 'ran', 'failed', 'expired', 'closed']);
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
  blocking: z.boolean().optional(),
  evidence: z.array(z.string().max(EXCHANGE_EVIDENCE_MAX_CHARS)).max(EXCHANGE_EVIDENCE_MAX_ITEMS).optional(),
  options: z.array(pairProposalOptionSchema).min(2).max(4).optional(),
  recommendation: z.string().max(200).optional(),
  expiresAt: z.string().optional(),
  /** How many times the manager extended `expiresAt` (`@chuyensau` only). */
  extensions: z.number().int().min(0).max(ASSIST_EXTENSIONS_MAX).optional(),
  /** The proposal option the manager picked. */
  chosen: z.string().max(200).optional(),
});
export type AssistRequest = z.infer<typeof assistRequestSchema>;

/** `POST /runs/:id/assist` — `:id` is the worker. A `command` makes it a run request. */
export const assistCreateInputSchema = z.strictObject({
  text: z.string().trim().min(1).max(ASSIST_TEXT_MAX_CHARS),
  command: z.string().trim().min(1).max(ASSIST_COMMAND_MAX_CHARS).optional(),
  kind: z.enum(['question', 'objection', 'proposal']).optional(),
  /** The worker cannot go on with the dependent work without the answer. */
  blocking: z.boolean().optional(),
  evidence: z.array(z.string().trim().min(1).max(EXCHANGE_EVIDENCE_MAX_CHARS)).max(EXCHANGE_EVIDENCE_MAX_ITEMS).optional(),
  options: z.array(pairProposalOptionSchema).min(2).max(4).optional(),
  recommendation: z.string().trim().min(1).max(200).optional(),
}).superRefine((input, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
  const kind = input.kind ?? 'question';
  if (input.command && kind !== 'question') issue('a command request is neither an objection nor a proposal');
  if (kind === 'objection' && !input.evidence?.length) issue('an objection needs evidence (what you saw that contradicts the order)');
  if (kind === 'proposal') {
    if (!input.options) issue('a proposal needs 2-4 options');
    else if (new Set(input.options.map((option) => option.id)).size !== input.options.length) issue('proposal option ids must differ');
    if (!input.recommendation) issue('a proposal needs your recommendation');
    else if (input.options && !input.options.some((option) => option.id === input.recommendation)) issue('the recommendation must name one of the options');
  } else if (input.options || input.recommendation) {
    issue('options and a recommendation belong to a proposal');
  }
});
export type AssistCreateInput = z.infer<typeof assistCreateInputSchema>;

/** `POST /runs/:id/assist/:requestId/answer` — `:id` is the manager. */
export const assistAnswerInputSchema = z.strictObject({
  text: z.string().trim().min(1).max(ASSIST_ANSWER_MAX_CHARS).optional(),
  decline: z.boolean().optional(),
  /** Picks one option of a proposal. */
  option: z.string().trim().min(1).max(200).optional(),
}).refine((input) => input.decline === true || input.text !== undefined || input.option !== undefined, { message: 'give an answer, pick an option, or decline' });
export type AssistAnswerInput = z.infer<typeof assistAnswerInputSchema>;

/** `POST /runs/:id/assist/:requestId/extend` — `:id` is the manager; it answers nothing, it only waits longer. */
export const assistExtendInputSchema = z.strictObject({
  minutes: z.number().int().min(1).max(ASSIST_EXTEND_MAX_MINUTES),
});
export type AssistExtendInput = z.infer<typeof assistExtendInputSchema>;

export const assistResponseSchema = z.strictObject({ request: assistRequestSchema });
export type AssistResponse = z.infer<typeof assistResponseSchema>;

export const assistListResponseSchema = z.strictObject({ requests: z.array(assistRequestSchema) });
export type AssistListResponse = z.infer<typeof assistListResponseSchema>;
