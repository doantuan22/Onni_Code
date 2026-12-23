import { rmSync } from 'node:fs';
import {
  ASSIST_TEXT_MAX_CHARS,
  ASSIST_WAIT_MAX_SECONDS,
  assistCreateInputSchema,
  dispatchCheckSchema,
  dispatchReportSchema,
  type AssistRequest,
  type DispatchReport,
} from '@onni/contract';
import { z } from 'zod';
import { assistEnabled } from '../dispatch/assist.ts';
import { reportFullPath, shortId, writeReportFull } from '../dispatch/tree-fs.ts';
import type { McpRole, McpTokenEntry } from './tokens.ts';

export const MCP_SERVERS = ['onni-dispatch', 'onni-workspace'] as const;
// Leave headroom below Copilot's ~30s request timeout, including older clients asking for 60s.
const MCP_WAIT_SECONDS = Math.min(20, ASSIST_WAIT_MAX_SECONDS);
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

const TOOL_ROLES: Record<string, readonly McpRole[]> = {
  dispatch_report: ['worker'],
  dispatch_ask_manager: ['worker'],
};

export function listToolsForRole(
  server: McpServerName,
  role: McpRole,
  env: NodeJS.ProcessEnv = process.env,
): McpToolDefinition[] {
  if (server === 'onni-workspace') return [];
  if (role !== 'worker') return [];
  return [
    {
      name: 'dispatch_report',
      description: 'Record this worker task report for the parent manager. Summaries over 4000 chars or full_details are saved to units/<id8>/report-full.md.',
      inputSchema: DISPATCH_REPORT_SCHEMA,
    },
    {
      name: 'dispatch_ask_manager',
      description: 'Send a question, objection, proposal, or command request to the manager, or check an open request.',
      inputSchema: askManagerSchema(env),
    },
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
      rmSync(reportFullPath(dataDir, rootRunId, entry.runId), { force: true });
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

export async function callMcpTool(
  server: McpServerName,
  entry: McpTokenEntry,
  toolName: string,
  args: unknown,
  options: { signal?: AbortSignal; dispatchEnabled?: boolean } = {},
): Promise<McpToolDispatchResult> {
  if (server === 'onni-workspace') {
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
  if (toolName === 'dispatch_report') {
    return handleDispatchReport(entry, args);
  }
  if (toolName === 'dispatch_ask_manager') {
    return handleDispatchAskManager(entry, args, options.signal);
  }
  return { kind: 'invalid-params', message: `Unknown tool "${toolName}" on server "${server}"` };
}
