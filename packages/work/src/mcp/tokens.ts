import { createHash, randomBytes } from 'node:crypto';
import { isTerminalStatus } from '../dispatch/engine.ts';
import type { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';

/** `solo` is a task outside a manager tree: it reaches the skill tools only. */
export type McpRole = 'manager' | 'worker' | 'solo';

export interface McpTokenProject {
  projectId?: string;
  repoRoot: string;
  dataDir: string;
  store: RunStore;
  manager: RunManager;
  isCancelled?: (runId: string) => boolean;
}

export interface McpTokenEntry {
  tokenHash: string;
  runId: string;
  rootRunId: string;
  role: McpRole;
  issuedAt: string;
  project: McpTokenProject;
  verifyJobs: Map<string, { revision: number; head: string | undefined; result: ReturnType<RunManager['verifyFor']>; finished: boolean }>;
}

export interface McpTokenIssueInput {
  runId: string;
  rootRunId: string;
  role: McpRole;
  project: McpTokenProject;
}

export interface McpIssuedToken {
  token: string;
  tokenHash: string;
  entry: McpTokenEntry;
}

export type McpTokenResolution =
  | { ok: true; entry: McpTokenEntry }
  | { ok: false; reason: 'missing' | 'invalid' | 'expired' | 'cancelled' | 'waiting' };

function hashToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function parseBearer(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  const match = value ? /^Bearer\s+(.+)$/i.exec(value.trim()) : null;
  const token = match?.[1]?.trim();
  return token ? token : undefined;
}

/**
 * In-memory registry of per-run MCP session tokens (`docs/design/agent-mcp.md` §4.2).
 * Only the SHA-256 hash of each 32-byte CSPRNG token is retained in memory; the plaintext
 * token is returned once at issuance to inject into the launched runner and register with
 * `RunStore.registerRunSecrets`.
 */
export class McpTokenRegistry {
  private readonly byHash = new Map<string, McpTokenEntry>();
  private readonly hashByRun = new Map<string, string>();

  issue(input: McpTokenIssueInput): McpIssuedToken {
    this.revokeForRun(input.runId);
    const token = randomBytes(32).toString('hex');
    const tokenHash = hashToken(token);
    const entry: McpTokenEntry = {
      tokenHash,
      runId: input.runId,
      rootRunId: input.rootRunId,
      role: input.role,
      issuedAt: new Date().toISOString(),
      project: input.project,
      verifyJobs: new Map(),
    };
    this.byHash.set(tokenHash, entry);
    this.hashByRun.set(input.runId, tokenHash);
    return { token, tokenHash, entry };
  }

  /**
   * Validate an HTTP `Authorization: Bearer <token>` header against active tokens and
   * live run state. Terminal or cancelled runs revoke immediately; runs parked in `waiting`
   * are suspended (401) while parked without deleting the hash so an open session resumed
   * by a user reply retains its configured token.
   */
  resolve(authorizationHeader: string | string[] | undefined): McpTokenResolution {
    const raw = parseBearer(authorizationHeader);
    if (!raw) return { ok: false, reason: 'missing' };
    const tokenHash = hashToken(raw);
    const entry = this.byHash.get(tokenHash);
    if (!entry) return { ok: false, reason: 'invalid' };
    if (entry.project.isCancelled?.(entry.runId)) {
      this.revokeByHash(tokenHash);
      return { ok: false, reason: 'cancelled' };
    }
    const run = entry.project.store.getRun(entry.runId);
    if (!run || isTerminalStatus(run.status)) {
      this.revokeByHash(tokenHash);
      return { ok: false, reason: run?.status === 'cancelled' ? 'cancelled' : 'expired' };
    }
    if (run.status === 'waiting') {
      return { ok: false, reason: 'waiting' };
    }
    return { ok: true, entry };
  }

  revokeByHash(tokenHash: string): boolean {
    const entry = this.byHash.get(tokenHash);
    if (!entry) return false;
    entry.verifyJobs.clear();
    this.byHash.delete(tokenHash);
    if (this.hashByRun.get(entry.runId) === tokenHash) {
      this.hashByRun.delete(entry.runId);
    }
    return true;
  }

  /**
   * Revoke the active token for `runId`. When `expectedTokenHash` is given, only revokes
   * if that exact hash is still current so stale cleanup never revokes a newer session.
   */
  revokeForRun(runId: string, expectedTokenHash?: string): boolean {
    const currentHash = this.hashByRun.get(runId);
    if (!currentHash) return false;
    if (expectedTokenHash !== undefined && currentHash !== expectedTokenHash) return false;
    return this.revokeByHash(currentHash);
  }

  /** Agent MCP was switched off: open sessions lose the workflow tools for good, not the skill tools. */
  revokeWorkflowAccess(): void {
    for (const entry of this.byHash.values()) {
      entry.role = 'solo';
      entry.verifyJobs.clear();
    }
  }

  hasRun(runId: string): boolean {
    return this.hashByRun.has(runId);
  }

  get size(): number {
    return this.byHash.size;
  }

  clear(): void {
    for (const entry of this.byHash.values()) entry.verifyJobs.clear();
    this.byHash.clear();
    this.hashByRun.clear();
  }
}

export const defaultMcpTokenRegistry = new McpTokenRegistry();
