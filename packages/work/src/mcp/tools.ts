import {
  ASSIST_TEXT_MAX_CHARS,
  ASSIST_WAIT_MAX_SECONDS,
  CRITERIA_MAX,
  CRITERION_TEXT_MAX_CHARS,
  DEFAULT_SKILL_TOOLS,
  PEEK_TRANSCRIPT_PAGE_MAX_BYTES,
  VERIFY_MAX_COMMANDS,
  WORKER_DECISION_NOTE_MAX_CHARS,
  WORKER_DECISION_NOTE_MIN_CHARS,
  WORKER_DECISIONS,
  assistCreateInputSchema,
  dispatchCheckSchema,
  dispatchInputSchema,
  dispatchReportSchema,
  dispatchVerifyInputSchema,
  enabledSkillTools,
  isOneAndOneRoster,
  workerDecisionInputSchema,
  type AssistRequest,
  type DispatchReport,
  type SkillToolsSettings,
} from '@onni/contract';
import { z } from 'zod';
import { RUNNER_IDS } from '../core/agent-runner.ts';
import { REDACTION_UNAVAILABLE_DENIAL, requireRootManager, resolveRunRef, resolveTreeTarget } from '../dispatch/access.ts';
import { assistEnabled, exchangeEnabled } from '../dispatch/assist.ts';
import { lastAssistantTranscriptMessage, searchTranscript } from '../dispatch/peek.ts';
import { TOKEN_BUDGET, workspaceRepoMap } from '../dispatch/repo-map.ts';
import { readReportFullSlice, removeReportFull, shortId, utf8SafeSliceLength, writeReportFull } from '../dispatch/tree-fs.ts';
import { worktreeHeadShort } from '../git-worktree.ts';
import { callSkillTool, skillNamesFor, skillToolDefinitions } from './skill-tools.ts';
import type { McpRole, McpTokenEntry } from './tokens.ts';

/** The first two serve Onni's own workflow; `onni-skills` holds the techniques the user switches on or off. */
export const MCP_SERVERS = ['onni-dispatch', 'onni-workspace', 'onni-skills'] as const;
// Leave headroom below Copilot's ~30s request timeout, including older clients asking for 60s.
const MCP_WAIT_SECONDS = Math.min(20, ASSIST_WAIT_MAX_SECONDS);
const MAX_VERIFY_TARGETS_PER_TOKEN = 128;
const verifyToolInput = dispatchVerifyInputSchema.extend({ rerun: z.boolean().optional() });
export type McpServerName = (typeof MCP_SERVERS)[number];

export function isMcpServerName(value: string): value is McpServerName {
  return (MCP_SERVERS as readonly string[]).includes(value);
}

export interface JsonSchemaObject {
  type: 'object';
  additionalProperties: false;
  required?: string[];
  properties: Record<string, unknown>;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchemaObject;
}

export interface McpToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export type McpToolDispatchResult =
  | { kind: 'result'; result: McpToolCallResult }
  | { kind: 'invalid-params'; message: string }
  | { kind: 'forbidden-role'; message: string };

const DISPATCH_REPORT_MAX_CHARS = 4_000;
const DISPATCH_FULL_DETAILS_MAX_CHARS = 65_536;

const dispatchReportToolInputSchema = z.strictObject({
  status: z.enum(['done', 'partial', 'failed', 'blocked']),
  result: z.string().max(DISPATCH_FULL_DETAILS_MAX_CHARS),
  full_details: z.string().max(DISPATCH_FULL_DETAILS_MAX_CHARS).optional(),
  evidence: z.array(z.string().max(400)).max(12).optional(),
  checks: z.array(dispatchCheckSchema).max(10).optional(),
  verdict: z.enum(['approve', 'changes', 'reject']).optional(),
  suggestions: z.array(z.string().max(400)).max(8).optional(),
  side_effects: z.array(z.string().max(400)).max(12).optional(),
  errors: z.array(z.string().max(400)).max(12).optional(),
  confidence: z.number().min(0).max(1).optional(),
  recommended_next_action: z.string().max(1_000).optional(),
});

const askManagerOptionSchema = z.strictObject({
  id: z.string().trim().min(1).max(60),
  title: z.string().trim().min(1).max(200),
  detail: z.string().trim().min(1).max(500).optional(),
});

const dispatchAskManagerToolInputSchema = z.strictObject({
  action: z.enum(['send', 'check']),
  text: z.string().trim().min(1).max(ASSIST_TEXT_MAX_CHARS).optional(),
  kind: z.enum(['question', 'objection', 'proposal']).optional(),
  blocking: z.boolean().optional(),
  evidence: z.array(z.string().trim().min(1).max(400)).max(6).optional(),
  options: z.array(askManagerOptionSchema).min(2).max(4).optional(),
  recommend: z.string().trim().min(1).max(200).optional(),
  run_command: z.string().trim().min(1).max(1_000).optional(),
  request_id: z.string().trim().min(1).max(40).optional(),
  wait_seconds: z.number().int().min(0).max(ASSIST_WAIT_MAX_SECONDS).optional(),
});

const dispatchInspectToolInputSchema = z
  .strictObject({
    target: z.string().trim().min(1).max(200),
    mode: z.enum(['search_transcript', 'read_full_report']),
    query: z.string().min(1).max(200).optional(),
    kinds: z.array(z.enum(['message', 'tool', 'error'])).min(1).max(3).optional(),
    cursor: z.number().int().min(0).optional(),
    offset: z.number().int().min(0).optional(),
    max_bytes: z.number().int().min(1).max(PEEK_TRANSCRIPT_PAGE_MAX_BYTES).optional(),
  })
  .superRefine((input, ctx) => {
    if (input.mode === 'search_transcript' && input.offset !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['offset'], message: 'offset is only valid with mode="read_full_report"' });
    }
    if (input.mode === 'read_full_report') {
      if (input.query !== undefined) ctx.addIssue({ code: 'custom', path: ['query'], message: 'query is only valid with mode="search_transcript"' });
      if (input.kinds !== undefined) ctx.addIssue({ code: 'custom', path: ['kinds'], message: 'kinds is only valid with mode="search_transcript"' });
      if (input.cursor !== undefined) ctx.addIssue({ code: 'custom', path: ['cursor'], message: 'cursor is only valid with mode="search_transcript"' });
    }
  });

const DISPATCH_REPORT_SCHEMA: JsonSchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'result'],
  properties: {
    status: { type: 'string', enum: ['done', 'partial', 'failed', 'blocked'] },
    result: {
      type: 'string',
      maxLength: DISPATCH_FULL_DETAILS_MAX_CHARS,
      description: 'Concise summary for parent (truncated at 4000 chars; full text written to report-full.md).',
    },
    full_details: {
      type: 'string',
      maxLength: DISPATCH_FULL_DETAILS_MAX_CHARS,
      description: 'Optional extended details saved to units/<id8>/report-full.md.',
    },
    evidence: { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 400 } },
    checks: {
      type: 'array',
      maxItems: 10,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['command', 'exitCode'],
        properties: {
          command: { type: 'string', maxLength: 300 },
          exitCode: { type: 'integer' },
        },
      },
    },
    verdict: { type: 'string', enum: ['approve', 'changes', 'reject'] },
    suggestions: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 400 } },
    side_effects: { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 400 } },
    errors: { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 400 } },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    recommended_next_action: { type: 'string', maxLength: 1_000 },
  },
};

function askManagerSchema(env: NodeJS.ProcessEnv): JsonSchemaObject {
  const properties: Record<string, unknown> = {
    action: { type: 'string', enum: ['send', 'check'] },
    text: { type: 'string', maxLength: ASSIST_TEXT_MAX_CHARS, description: 'Question, objection, proposal, or reason (for action=send).' },
    kind: { type: 'string', enum: ['question', 'objection', 'proposal'] },
    blocking: { type: 'boolean' },
    evidence: { type: 'array', maxItems: 6, items: { type: 'string', maxLength: 400 } },
    options: {
      type: 'array',
      minItems: 2,
      maxItems: 4,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title'],
        properties: {
          id: { type: 'string', maxLength: 60 },
          title: { type: 'string', maxLength: 200 },
          detail: { type: 'string', maxLength: 500 },
        },
      },
    },
    recommend: { type: 'string', maxLength: 200 },
    ...(assistEnabled(env)
      ? { run_command: { type: 'string', maxLength: 1_000, description: 'Command for the manager to execute in your worktree.' } }
      : {}),
    request_id: { type: 'string', maxLength: 40, description: 'Request id to poll (for action=check).' },
    wait_seconds: { type: 'integer', minimum: 0, maximum: MCP_WAIT_SECONDS },
  };
  return {
    type: 'object',
    additionalProperties: false,
    required: ['action'],
    properties,
  };
}

const DISPATCH_CREATE_SCHEMA: JsonSchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['objective'],
  properties: {
    objective: { type: 'string', maxLength: 4_000, description: 'Full assignment, context, and done state.' },
    title: { type: 'string', maxLength: 120 },
    kind: { type: 'string', enum: ['implement', 'review', 'investigate'] },
    review_of: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 120 } },
    scope: { type: 'string', maxLength: 1_000, description: 'Disjoint paths it may touch.' },
    max_cost: { type: 'number' },
    success_criteria: { type: 'string', maxLength: 1_000 },
    required_evidence: { type: 'string', maxLength: 1_000 },
    allowed_tools: { type: 'array', maxItems: 16, items: { type: 'string', maxLength: 80 } },
    backend: { type: 'string', enum: [...RUNNER_IDS] },
    model: { type: 'string', maxLength: 200 },
    retry_limit: { type: 'integer', minimum: 0, maximum: 3 },
    after: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 120 } },
    partId: { type: 'string', maxLength: 40 },
  },
};

const DISPATCH_INSPECT_SCHEMA: JsonSchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['target', 'mode'],
  properties: {
    target: { type: 'string', maxLength: 200, description: 'Worker run id or prefix.' },
    mode: { type: 'string', enum: ['search_transcript', 'read_full_report'] },
    query: { type: 'string', maxLength: 200, description: 'Case-insensitive substring (search_transcript).' },
    kinds: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', enum: ['message', 'tool', 'error'] } },
    cursor: { type: 'integer', minimum: 0, description: 'Normalized entry index (search_transcript).' },
    offset: { type: 'integer', minimum: 0, description: 'Byte offset (read_full_report).' },
    max_bytes: { type: 'integer', minimum: 1, maximum: PEEK_TRANSCRIPT_PAGE_MAX_BYTES },
  },
};

const DISPATCH_DECIDE_SCHEMA: JsonSchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['target', 'decision', 'note'],
  properties: {
    target: { type: 'string', maxLength: 200 },
    decision: { type: 'string', enum: [...WORKER_DECISIONS] },
    note: { type: 'string', minLength: WORKER_DECISION_NOTE_MIN_CHARS, maxLength: WORKER_DECISION_NOTE_MAX_CHARS },
    manual: { type: 'boolean' },
    criteria: {
      type: 'array',
      maxItems: CRITERIA_MAX,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['n', 'state'],
        properties: {
          n: { type: 'integer', minimum: 1, maximum: CRITERIA_MAX },
          state: { type: 'string', enum: ['met', 'not-met', 'unchecked'] },
          how: { type: 'string', maxLength: CRITERION_TEXT_MAX_CHARS },
        },
      },
    },
  },
};

const repoMapInput = z.strictObject({
  paths: z.array(z.string().min(1).max(220).regex(/^[\w@+./*?\\-]+$/)
    .transform((path) => path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, ''))
    .refine((path) => path.split('/').every((part) => part && !part.startsWith('.')) &&
      (path.match(/\*/g)?.length ?? 0) <= 4, 'Expected a repo-relative file, directory or simple glob'))
    .min(1).max(16).optional(),
  max_tokens: z.number().int().min(1).max(1_200).optional(),
});

const TOOL_ROLES: Record<string, readonly McpRole[]> = {
  dispatch_report: ['worker'],
  dispatch_ask_manager: ['worker'],
  dispatch_create: ['manager'],
  dispatch_inspect: ['manager'],
  dispatch_verify: ['manager'],
  dispatch_decide: ['manager'],
};

export async function listSkillTools(entry: McpTokenEntry, settings: SkillToolsSettings): Promise<McpToolDefinition[]> {
  const names = enabledSkillTools(settings).includes('use_skill') ? await skillNamesFor(entry.project.repoRoot) : [];
  return skillToolDefinitions(settings, names);
}

/** The workflow servers' tools. `onni-skills` is the same for every role: `listSkillTools`. */
export function listToolsForRole(
  server: McpServerName,
  role: McpRole,
  env: NodeJS.ProcessEnv = process.env,
  hasRoster = true,
): McpToolDefinition[] {
  if (role === 'solo' || server === 'onni-skills') return [];
  if (server === 'onni-workspace') return [{
    name: 'repo_map',
    description: 'Map tracked symbols in this worktree, skipping dirty files. Omit paths for a bounded sample.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        paths: {
          type: 'array', minItems: 1, maxItems: 16,
          items: { type: 'string', minLength: 1, maxLength: 220 },
          description: 'Repo-relative files, directories or simple globs (*, **, ?).',
        },
        max_tokens: { type: 'integer', minimum: 1, maximum: 1_200, default: TOKEN_BUDGET },
      },
    },
  }];
  if (role === 'manager') {
    return [
      {
        name: 'dispatch_create',
        description: 'Dispatch one child task (commits manager WIP first); allowed_tools takes exact names, including WebSearch and WebFetch for web research.',
        inputSchema: DISPATCH_CREATE_SCHEMA,
      },
      {
        name: 'dispatch_inspect',
        description: 'Search a worker transcript or read its full report.',
        inputSchema: DISPATCH_INSPECT_SCHEMA,
      },
      {
        name: 'dispatch_verify',
        description: 'Verify a settled worker (3 runs max). Poll running or finished results by target alone. Use rerun:true after completion for fresh checks.',
        inputSchema: {
          type: 'object', additionalProperties: false, required: ['target'],
          properties: {
            target: { type: 'string', minLength: 1, maxLength: 200, description: 'Worker run id or prefix.' },
            only: {
              type: 'array', maxItems: VERIFY_MAX_COMMANDS,
              items: { type: 'string', minLength: 1, maxLength: 2_000 },
              description: 'Exact subset of repository checks.',
            },
            baseline: { type: 'boolean', description: 'Compare failures against the base.' },
            rerun: { type: 'boolean', description: 'Start another run only if the previous one finished.' },
          },
        },
      },
      {
        name: 'dispatch_decide',
        description: 'Record accept or leave-out verdict for a settled worker.',
        inputSchema: DISPATCH_DECIDE_SCHEMA,
      },
    ];
  }
  return [
    {
      name: 'dispatch_report',
      description: 'Record this worker task report for the parent manager. Summaries over 4000 chars or full_details are saved to units/<id8>/report-full.md.',
      inputSchema: DISPATCH_REPORT_SCHEMA,
    },
    ...(hasRoster && (assistEnabled(env) || exchangeEnabled(env)) ? [{
      name: 'dispatch_ask_manager',
      description: 'Send a question, objection, proposal, or command request to the manager, or check an open request.',
      inputSchema: askManagerSchema(env),
    }] : []),
  ];
}

function toolJsonResult(payload: unknown, isError = false): McpToolCallResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  };
}

function toolErrorText(message: string): McpToolCallResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('; ');
}

function truncateSummaryForParent(text: string, runId: string): { summary: string; truncated: boolean } {
  if (text.length <= DISPATCH_REPORT_MAX_CHARS) {
    return { summary: text, truncated: false };
  }
  const marker = `\n\n…[truncated; full report in units/${shortId(runId)}/report-full.md]`;
  const keep = Math.max(0, DISPATCH_REPORT_MAX_CHARS - marker.length);
  return {
    summary: `${text.slice(0, keep)}${marker}`.slice(0, DISPATCH_REPORT_MAX_CHARS),
    truncated: true,
  };
}

function formatFullReportMarkdown(
  runId: string,
  status: DispatchReport['status'],
  redactedResult: string,
  resultOverLimit: boolean,
  redactedFullDetails: string | undefined,
): string {
  const sections: string[] = [
    `# Full Report — ${shortId(runId)}`,
    '',
    `- Recorded: ${new Date().toISOString()}`,
    `- Status: ${status}`,
  ];
  if (resultOverLimit) {
    sections.push('', '## Result', '', redactedResult);
  } else if (redactedResult.trim()) {
    sections.push('', '## Summary', '', redactedResult);
  }
  if (redactedFullDetails) {
    sections.push('', '## Details', '', redactedFullDetails);
  }
  return sections.join('\n');
}

function formatAskManagerResult(request: AssistRequest): Record<string, unknown> {
  return {
    request_id: request.id,
    state: request.state,
    ...(request.answer !== undefined ? { answer: request.answer } : {}),
    ...(request.chosen !== undefined ? { chosen_option: request.chosen } : {}),
    ...(request.result !== undefined
      ? {
          command_output: {
            exitCode: request.result.exitCode,
            timedOut: request.result.timedOut,
            tail: request.result.output ? request.result.output.split(/\r?\n/) : [],
          },
        }
      : {}),
  };
}

function handleDispatchReport(entry: McpTokenEntry, args: unknown): McpToolDispatchResult {
  const parsed = dispatchReportToolInputSchema.safeParse(args ?? {});
  if (!parsed.success) {
    return { kind: 'invalid-params', message: `Invalid arguments for dispatch_report: ${formatZodIssues(parsed.error)}` };
  }
  const { store, manager, dataDir } = entry.project;
  const redact = (text: string) => store.redactRunText(entry.runId, text);
  const redactList = (items: readonly string[] | undefined, maxLen: number) =>
    items?.map((item) => redact(item).slice(0, maxLen));

  const redactedResult = redact(parsed.data.result);
  const redactedFullDetails = parsed.data.full_details !== undefined ? redact(parsed.data.full_details) : undefined;
  const hasFullDetails = redactedFullDetails !== undefined && redactedFullDetails.length > 0;
  const { summary, truncated } = truncateSummaryForParent(redactedResult, entry.runId);

  const summaryParsed = dispatchReportSchema.safeParse({
    status: parsed.data.status,
    result: summary,
    ...(parsed.data.evidence !== undefined ? { evidence: redactList(parsed.data.evidence, 400) } : {}),
    ...(parsed.data.checks !== undefined
      ? { checks: parsed.data.checks.map((c) => ({ command: redact(c.command).slice(0, 300), exitCode: c.exitCode })) }
      : {}),
    ...(parsed.data.verdict !== undefined ? { verdict: parsed.data.verdict } : {}),
    ...(parsed.data.suggestions !== undefined ? { suggestions: redactList(parsed.data.suggestions, 400) } : {}),
    ...(parsed.data.side_effects !== undefined ? { side_effects: redactList(parsed.data.side_effects, 400) } : {}),
    ...(parsed.data.errors !== undefined ? { errors: redactList(parsed.data.errors, 400) } : {}),
    ...(parsed.data.confidence !== undefined ? { confidence: parsed.data.confidence } : {}),
    ...(parsed.data.recommended_next_action !== undefined
      ? { recommended_next_action: redact(parsed.data.recommended_next_action).slice(0, 1_000) }
      : {}),
  });
  if (!summaryParsed.success) {
    return { kind: 'invalid-params', message: `Invalid arguments for dispatch_report: ${formatZodIssues(summaryParsed.error)}` };
  }

  const run = store.getRun(entry.runId);
  const rootRunId = run?.dispatch?.rootRunId ?? entry.rootRunId;
  const needsFullFile = hasFullDetails || truncated;
  let fullReportBytes: number | undefined;
  const recorded = manager.recordReport(entry.runId, summaryParsed.data, () => {
    if (needsFullFile) {
      const content = formatFullReportMarkdown(
        entry.runId,
        summaryParsed.data.status,
        redactedResult,
        truncated,
        hasFullDetails ? redactedFullDetails : undefined,
      );
      fullReportBytes = writeReportFull(dataDir, rootRunId, entry.runId, content).bytes;
    } else {
      removeReportFull(dataDir, rootRunId, entry.runId);
    }
  });
  if (!recorded) {
    return { kind: 'result', result: toolErrorText('run is not part of a dispatch tree') };
  }
  if (typeof recorded === 'object') {
    return { kind: 'result', result: toolErrorText(recorded.denied) };
  }

  return {
    kind: 'result',
    result: toolJsonResult({
      recorded: true,
      status: summaryParsed.data.status,
      ...(fullReportBytes !== undefined ? { full_report_bytes: fullReportBytes } : {}),
      truncated_for_parent: needsFullFile,
    }),
  };
}

async function handleDispatchAskManager(
  entry: McpTokenEntry,
  args: unknown,
  signal?: AbortSignal,
): Promise<McpToolDispatchResult> {
  const parsed = dispatchAskManagerToolInputSchema.safeParse(args ?? {});
  if (!parsed.success) {
    return { kind: 'invalid-params', message: `Invalid arguments for dispatch_ask_manager: ${formatZodIssues(parsed.error)}` };
  }
  const input = parsed.data;
  const { manager } = entry.project;

  if (input.action === 'check') {
    if (!input.request_id) {
      return { kind: 'invalid-params', message: 'dispatch_ask_manager action="check" requires request_id' };
    }
    const waitSeconds = Math.min(input.wait_seconds ?? MCP_WAIT_SECONDS, MCP_WAIT_SECONDS);
    const outcome = await manager.assistWaitFor(entry.runId, input.request_id, waitSeconds, signal);
    if ('denied' in outcome) {
      return { kind: 'result', result: toolErrorText(`${outcome.denied} (status ${outcome.status})`) };
    }
    return { kind: 'result', result: toolJsonResult(formatAskManagerResult(outcome.request)) };
  }

  if (!input.text) {
    return { kind: 'invalid-params', message: 'dispatch_ask_manager action="send" requires text' };
  }
  const createInput = assistCreateInputSchema.safeParse({
    text: input.text,
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    ...(input.blocking !== undefined ? { blocking: input.blocking } : {}),
    ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
    ...(input.options !== undefined ? { options: input.options } : {}),
    ...(input.recommend !== undefined ? { recommendation: input.recommend } : {}),
    ...(input.run_command !== undefined ? { command: input.run_command } : {}),
  });
  if (!createInput.success) {
    return { kind: 'invalid-params', message: `Invalid arguments for dispatch_ask_manager: ${formatZodIssues(createInput.error)}` };
  }

  const created = manager.assistCreateFor(entry.runId, createInput.data);
  if ('denied' in created) {
    return { kind: 'result', result: toolErrorText(`${created.denied} (status ${created.status})`) };
  }

  const aside = (input.kind === 'objection' || input.kind === 'proposal') && !input.blocking;
  const waitSeconds = Math.min(input.wait_seconds ?? (aside ? 0 : MCP_WAIT_SECONDS), MCP_WAIT_SECONDS);
  if (waitSeconds === 0) {
    return { kind: 'result', result: toolJsonResult(formatAskManagerResult(created.request)) };
  }

  const polled = await manager.assistWaitFor(entry.runId, created.request.id, waitSeconds, signal);
  if ('denied' in polled) {
    return { kind: 'result', result: toolErrorText(`${polled.denied} (status ${polled.status})`) };
  }
  return { kind: 'result', result: toolJsonResult(formatAskManagerResult(polled.request)) };
}

async function handleDispatchCreate(entry: McpTokenEntry, args: unknown): Promise<McpToolDispatchResult> {
  const parsed = dispatchInputSchema.safeParse(args ?? {});
  if (!parsed.success) {
    return { kind: 'invalid-params', message: `Invalid arguments for dispatch_create: ${formatZodIssues(parsed.error)}` };
  }
  const caller = entry.project.store.getRun(entry.runId);
  const access = requireRootManager(caller, 'create a subtask');
  if (!access.ok) {
    return { kind: 'result', result: toolErrorText(access.denied) };
  }
  if (caller?.roster && isOneAndOneRoster(caller.roster)) {
    return { kind: 'result', result: toolErrorText('One & One pair seats use the CLI, not MCP dispatch_create') };
  }
  const outcome = await entry.project.manager.dispatchFromAgent(entry.runId, parsed.data);
  if ('refused' in outcome) {
    return { kind: 'result', result: toolErrorText(outcome.refused) };
  }
  return { kind: 'result', result: toolJsonResult(outcome) };
}

function handleDispatchInspect(entry: McpTokenEntry, args: unknown): McpToolDispatchResult {
  const parsed = dispatchInspectToolInputSchema.safeParse(args ?? {});
  if (!parsed.success) {
    return { kind: 'invalid-params', message: `Invalid arguments for dispatch_inspect: ${formatZodIssues(parsed.error)}` };
  }
  const input = parsed.data;
  const { store, dataDir } = entry.project;
  const gate = resolveTreeTarget(store, entry.runId, input.target, {
    action: 'inspect this task tree',
    requireRedactable: input.mode === 'search_transcript',
  });
  if (!gate.ok) {
    return { kind: 'result', result: toolErrorText(gate.denied) };
  }
  const { caller, target } = gate;
  if (caller.roster && isOneAndOneRoster(caller.roster)) {
    return { kind: 'result', result: toolErrorText('One & One pair seats use the CLI, not MCP dispatch_inspect') };
  }

  if (input.mode === 'search_transcript') {
    try {
      const result = searchTranscript(store.readEvents(target.id), {
        targetId: target.id,
        ...(input.query !== undefined ? { query: input.query } : {}),
        ...(input.kinds !== undefined ? { kinds: input.kinds } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        ...(input.max_bytes !== undefined ? { maxBytes: input.max_bytes } : {}),
        redact: (text) => store.redactRunText(target.id, text),
      });
      return { kind: 'result', result: toolJsonResult(result) };
    } catch (error) {
      if (error instanceof RangeError) return { kind: 'result', result: toolErrorText('Increase max_bytes for the transcript page') };
      throw error;
    }
  }

  const rootRunId = target.dispatch?.rootRunId ?? caller.id;
  const offset = input.offset ?? 0;
  const maxBytes = input.max_bytes ?? PEEK_TRANSCRIPT_PAGE_MAX_BYTES;
  const fileSlice = readReportFullSlice(dataDir, rootRunId, target.id, offset, maxBytes);
  if (fileSlice.kind === 'error') {
    return { kind: 'result', result: toolErrorText(fileSlice.message) };
  }
  if (fileSlice.kind === 'ok') {
    return {
      kind: 'result',
      result: toolJsonResult({
        targetId: target.id,
        source: 'report-full.md',
        text: fileSlice.text,
        bytes: fileSlice.bytes,
        total_bytes: fileSlice.totalBytes,
        next_offset: fileSlice.nextOffset,
      }),
    };
  }

  // Fallback to raw event history is allowed only when redaction coverage is intact.
  if (!store.canRedactRunHistory(target)) {
    return { kind: 'result', result: toolErrorText(REDACTION_UNAVAILABLE_DENIAL) };
  }
  const rawLast = lastAssistantTranscriptMessage(store.readEvents(target.id));
  if (!rawLast) {
    return {
      kind: 'result',
      result: toolErrorText(`no full report or assistant message found for ${shortId(target.id)}`),
    };
  }
  const redacted = store.redactRunText(target.id, rawLast);
  const buf = Buffer.from(redacted, 'utf8');
  const totalBytes = buf.length;
  if (offset >= totalBytes) {
    return {
      kind: 'result',
      result: toolJsonResult({
        targetId: target.id,
        source: 'last-assistant-message',
        text: '',
        bytes: 0,
        total_bytes: totalBytes,
        next_offset: null,
      }),
    };
  }
  const end = Math.min(totalBytes, offset + maxBytes);
  const slice = buf.subarray(offset, end);
  const validLen = utf8SafeSliceLength(slice, end < totalBytes);
  if (!validLen) return { kind: 'result', result: toolErrorText('Use a UTF-8 boundary offset and enough max_bytes for one character') };
  const text = slice.subarray(0, validLen).toString('utf8');
  const nextOffset = offset + validLen < totalBytes ? offset + validLen : null;
  return {
    kind: 'result',
    result: toolJsonResult({
      targetId: target.id,
      source: 'last-assistant-message',
      text,
      bytes: validLen,
      total_bytes: totalBytes,
      next_offset: nextOffset,
    }),
  };
}

async function handleDispatchVerify(entry: McpTokenEntry, args: unknown): Promise<McpToolDispatchResult> {
  const parsed = verifyToolInput.safeParse(args ?? {});
  if (!parsed.success) {
    return { kind: 'invalid-params', message: `Invalid arguments for dispatch_verify: ${formatZodIssues(parsed.error)}` };
  }
  const { rerun, ...input } = parsed.data;
  const gate = resolveTreeTarget(entry.project.store, entry.runId, input.target, { action: 'verify a worker' });
  if (!gate.ok) return { kind: 'result', result: toolErrorText(gate.denied) };
  if (gate.caller.dispatch?.pair || (gate.caller.roster && isOneAndOneRoster(gate.caller.roster))) {
    return { kind: 'result', result: toolErrorText('One & One pair seats use the CLI, not MCP dispatch_verify') };
  }

  const id = gate.target.id;
  const revision = gate.target.dispatch?.revision?.count ?? 0;
  const worktree = gate.target.worktreePath;
  const head = worktree ? await worktreeHeadShort(worktree) : undefined;
  const revisionChanged = () => {
    const current = entry.project.store.getRun(id);
    return !current || current.worktreePath !== worktree || (current.dispatch?.revision?.count ?? 0) !== revision;
  };
  if (revisionChanged()) return { kind: 'result', result: toolErrorText('Worker revised; verify again') };
  const jobs = entry.verifyJobs;
  let job = jobs.get(id);
  if (job && (job.revision !== revision || job.head !== head)) {
    jobs.delete(id);
    job = undefined;
  }
  if (!job || (rerun && job.finished)) {
    // Evicting a completed job would turn a late poll into another charged attempt.
    if (!job && jobs.size >= MAX_VERIFY_TARGETS_PER_TOKEN) {
      return { kind: 'result', result: toolErrorText('MCP verify target limit reached; use the task CLI') };
    }
    // The engine owns cancellation and the total deadline, independent of any HTTP waiter.
    const result = entry.project.manager.verifyFor(entry.runId, { ...input, target: id })
      .catch(() => ({ denied: 'Verification failed unexpectedly', status: 409 as const }));
    const previous = job;
    const started = { result, finished: false, revision, head };
    jobs.set(id, started);
    void result.then((outcome) => {
      started.finished = true;
      if ('denied' in outcome && jobs.get(id) === started) {
        if (previous && !revisionChanged()) jobs.set(id, previous);
        else jobs.delete(id);
      }
    });
    job = started;
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    const outcome = await Promise.race([
      job.result,
      new Promise<void>((resolve) => { timer = setTimeout(resolve, MCP_WAIT_SECONDS * 1000); }),
    ]);
    if ((worktree && head !== await worktreeHeadShort(worktree)) || revisionChanged()) {
      return { kind: 'result', result: toolErrorText('Worker changed during verification; verify again') };
    }
    if (!outcome) return { kind: 'result', result: toolJsonResult({ state: 'running', targetId: id }) };
    if ('denied' in outcome) return { kind: 'result', result: toolErrorText(outcome.denied) };
    return { kind: 'result', result: toolJsonResult(outcome) };
  } finally {
    clearTimeout(timer);
  }
}

async function handleDispatchDecide(entry: McpTokenEntry, args: unknown): Promise<McpToolDispatchResult> {
  const parsed = workerDecisionInputSchema.safeParse(args ?? {});
  if (!parsed.success) {
    return { kind: 'invalid-params', message: `Invalid arguments for dispatch_decide: ${formatZodIssues(parsed.error)}` };
  }
  const target = resolveRunRef(entry.project.store.listRuns(), parsed.data.target);
  if (typeof target !== 'string' && target.dispatch?.rootRunId === entry.rootRunId && entry.project.store.containsRunSecret(target.id, args)) {
    return secretRefusal;
  }
  const outcome = await entry.project.manager.decideWorkerFor(entry.runId, parsed.data);
  if ('denied' in outcome) {
    return { kind: 'result', result: toolErrorText(outcome.denied) };
  }
  return { kind: 'result', result: toolJsonResult(outcome) };
}

const secretRefusal = { kind: 'invalid-params', message: 'Remove registered secrets from dispatch arguments' } as const;

export async function callMcpTool(
  server: McpServerName,
  entry: McpTokenEntry,
  toolName: string,
  args: unknown,
  options: { signal?: AbortSignal; dispatchEnabled?: boolean; skillTools?: SkillToolsSettings } = {},
): Promise<McpToolDispatchResult> {
  if (server === 'onni-skills') {
    const { store, repoRoot } = entry.project;
    const run = store.getRun(entry.runId);
    const outcome = await callSkillTool(toolName, args, {
      cwd: run?.worktreePath ?? repoRoot,
      repoRoot,
      baseRef: run?.baseBranch,
      taskBranch: run?.branch,
      startedAt: run?.startedAt,
    }, options.skillTools ?? DEFAULT_SKILL_TOOLS);
    if (outcome.ok) return { kind: 'result', result: { content: [{ type: 'text', text: store.redactRunText(entry.runId, outcome.text) }] } };
    return outcome.invalid ? { kind: 'invalid-params', message: outcome.error } : { kind: 'result', result: toolErrorText(outcome.error) };
  }
  if (entry.role === 'solo') return { kind: 'forbidden-role', message: `Tool "${toolName}" is not permitted for this task (403)` };
  if (server === 'onni-workspace') {
    if (toolName === 'repo_map') {
      const parsed = repoMapInput.safeParse(args ?? {});
      if (!parsed.success) {
        return { kind: 'invalid-params', message: `Invalid arguments for repo_map: ${formatZodIssues(parsed.error)}` };
      }
      const cwd = entry.project.store.getRun(entry.runId)?.worktreePath;
      const map = await workspaceRepoMap(cwd, parsed.data.paths, parsed.data.max_tokens);
      return { kind: 'result', result: toolJsonResult(map) };
    }
    return { kind: 'invalid-params', message: `Unknown tool "${toolName}" on server "${server}"` };
  }
  const allowedRoles = Object.hasOwn(TOOL_ROLES, toolName) ? TOOL_ROLES[toolName] : undefined;
  if (!allowedRoles) {
    return { kind: 'invalid-params', message: `Unknown tool "${toolName}" on server "${server}"` };
  }
  if (!allowedRoles.includes(entry.role)) {
    return {
      kind: 'forbidden-role',
      message: `Tool "${toolName}" is not permitted for role "${entry.role}" (403)`,
    };
  }
  if (options.dispatchEnabled === false) {
    return {
      kind: 'result',
      result: toolErrorText('dispatch is disabled on this cockpit (ONNI_DISPATCH=0)'),
    };
  }
  if (['dispatch_create', 'dispatch_decide', 'dispatch_ask_manager', 'dispatch_report'].includes(toolName)) {
    const { store } = entry.project;
    const recipients = new Set([entry.runId, entry.rootRunId, store.getRun(entry.runId)?.dispatch?.parentRunId]);
    for (const id of recipients) {
      if (id && store.containsRunSecret(id, args)) return secretRefusal;
    }
  }
  if (toolName === 'dispatch_report') {
    return handleDispatchReport(entry, args);
  }
  if (toolName === 'dispatch_ask_manager') {
    return handleDispatchAskManager(entry, args, options.signal);
  }
  if (toolName === 'dispatch_create') {
    return handleDispatchCreate(entry, args);
  }
  if (toolName === 'dispatch_inspect') {
    return handleDispatchInspect(entry, args);
  }
  if (toolName === 'dispatch_verify') {
    return handleDispatchVerify(entry, args);
  }
  if (toolName === 'dispatch_decide') {
    return handleDispatchDecide(entry, args);
  }
  return { kind: 'invalid-params', message: `Unknown tool "${toolName}" on server "${server}"` };
}
