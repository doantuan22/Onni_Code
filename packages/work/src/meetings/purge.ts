import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { AgentHomePaths } from '../agent-config/catalog.ts';
import { agentHomePaths } from '../paths.ts';
import type { MeetingSessions } from './store.ts';

/** Session ids come from a file on disk: anything path-like or too short to be unique is ignored. */
const safeSessionId = (id: string): boolean => /^[A-Za-z0-9_-]{8,200}$/.test(id);

const erase = (path: string): Promise<void> => fs.rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

/**
 * Deleting a meeting also erases the transcripts the agent CLIs kept for it. Only entries that belong
 * to this meeting alone are touched; stores shared between sessions (SQLite, history files) are not edited.
 */
export async function purgeAgentSessions(workspace: string, sessions: MeetingSessions, homes: AgentHomePaths = agentHomePaths()): Promise<void> {
  // Claude files transcripts by cwd, and the workspace is unique to the meeting, so this catches replaced sessions too.
  await erase(join(homes.claude, 'projects', workspace.replace(/[^A-Za-z0-9]/g, '-')));

  const ids = Object.values(sessions).map((session) => session.sessionId).filter(safeSessionId);
  if (!ids.length) return;
  const antigravity = join(homes.antigravity, 'antigravity-cli');
  for (const id of ids) {
    for (const path of [
      join(homes.claude, 'session-env', id),
      join(homes.copilot, 'session-state', id),
      join(antigravity, 'brain', id),
      join(antigravity, 'presence', `${id}.lock`),
      ...['db', 'db-wal', 'db-shm', 'pb'].map((extension) => join(antigravity, 'conversations', `${id}.${extension}`)),
    ]) await erase(path);
  }
  for (const folder of ['sessions', 'archived_sessions']) await eraseRollouts(join(homes.codex, folder), ids);
}

/** Codex nests rollouts by date and ends each file name with the thread id. */
async function eraseRollouts(directory: string, ids: string[]): Promise<void> {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await eraseRollouts(path, ids);
    else if (ids.some((id) => entry.name.endsWith(`-${id}.jsonl`))) await erase(path);
  }
}
