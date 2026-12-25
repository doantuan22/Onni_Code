import { DEFAULT_SKILL_TOOLS, type SkillToolsSettings } from '@onni/contract';
import { z } from 'zod';
import { SKILL_TOOLS_INSTRUCTIONS } from './skill-tools.ts';
import { callMcpTool, listSkillTools, listToolsForRole, type McpServerName } from './tools.ts';
import type { McpTokenEntry } from './tokens.ts';

/** Supported MCP protocol versions, newest first. */
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

export const JSON_RPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export type JsonRpcId = string | number | null;

export interface JsonRpcSuccess {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcFailure {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

export type McpHttpOutcome =
  | { status: 200; body: JsonRpcResponse }
  | { status: 202 }
  | { status: 400; body: JsonRpcFailure };

const jsonRpcIdSchema = z.union([z.string(), z.number(), z.null()]);

const rawMessageSchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: jsonRpcIdSchema.optional(),
    method: z.string().min(1),
    params: z.unknown().optional(),
  })
  .passthrough();

const initializeParamsSchema = z
  .object({
    protocolVersion: z.string().min(1).optional(),
  })
  .passthrough();

const toolCallParamsSchema = z
  .object({
    name: z.string().min(1),
    arguments: z.unknown().optional(),
  })
  .passthrough();

export function negotiateProtocolVersion(requested: string | undefined): string {
  if (requested && (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
    return requested;
  }
  return SUPPORTED_MCP_PROTOCOL_VERSIONS[0];
}

export function jsonRpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcFailure {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

export interface McpHandlerOptions {
  server: McpServerName;
  entry: McpTokenEntry;
  version?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  dispatchEnabled?: boolean;
  /** Read per request, so switching a tool off applies to open sessions too. */
  skillTools?: SkillToolsSettings;
}

/**
 * Process one parsed Streamable HTTP MCP JSON-RPC payload.
 * Requests with an `id` return `200` JSON; notifications (without `id`) return `202` empty.
 */
export async function handleMcpJsonRpc(
  rawText: string,
  options: McpHandlerOptions,
): Promise<McpHttpOutcome> {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return { status: 400, body: jsonRpcError(null, JSON_RPC_ERRORS.PARSE_ERROR, 'Parse error') };
  }

  const parsedMsg = rawMessageSchema.safeParse(parsedJson);
  if (!parsedMsg.success) {
    return { status: 400, body: jsonRpcError(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request') };
  }

  const msg = parsedMsg.data;
  const isNotification = msg.id === undefined;

  if (msg.method.startsWith('notifications/')) {
    if (isNotification) return { status: 202 };
    return { status: 200, body: { jsonrpc: '2.0', id: msg.id!, result: {} } };
  }

  if (isNotification) {
    return { status: 202 };
  }

  const id = msg.id!;

  switch (msg.method) {
    case 'initialize': {
      const init = initializeParamsSchema.safeParse(msg.params ?? {});
      if (!init.success) {
        return { status: 200, body: jsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'Invalid initialize params') };
      }
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiateProtocolVersion(init.data.protocolVersion),
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: options.server,
              version: options.version ?? '0.1.0',
            },
            ...(options.server === 'onni-skills' ? { instructions: SKILL_TOOLS_INSTRUCTIONS } : {}),
          },
        },
      };
    }

    case 'ping':
      return { status: 200, body: { jsonrpc: '2.0', id, result: {} } };

    case 'tools/list': {
      const { entry } = options;
      const tools = options.server === 'onni-skills'
        ? await listSkillTools(entry, options.skillTools ?? DEFAULT_SKILL_TOOLS)
        : listToolsForRole(options.server, entry.role, options.env, Boolean(entry.project.store.getRun(entry.rootRunId)?.roster));
      return { status: 200, body: { jsonrpc: '2.0', id, result: { tools } } };
    }

    case 'tools/call': {
      const call = toolCallParamsSchema.safeParse(msg.params ?? {});
      if (!call.success) {
        return { status: 200, body: jsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'Invalid tools/call params') };
      }
      const outcome = await callMcpTool(
        options.server,
        options.entry,
        call.data.name,
        call.data.arguments,
        { signal: options.signal, dispatchEnabled: options.dispatchEnabled, skillTools: options.skillTools },
      );
      if (outcome.kind === 'invalid-params' || outcome.kind === 'forbidden-role') {
        return { status: 200, body: jsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, outcome.message) };
      }
      return { status: 200, body: { jsonrpc: '2.0', id, result: outcome.result } };
    }

    default:
      return { status: 200, body: jsonRpcError(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${msg.method}`) };
  }
}
