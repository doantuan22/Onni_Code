import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import {
  meetingDecisionSchema,
  meetingMessageSchema,
  meetingSchema,
  type Meeting,
  type MeetingDecision,
  type MeetingMessage,
  type MeetingSummary,
} from '@onni/contract';
import { z } from 'zod';
import { readFileWithRetry, renameWithRetry } from '../fs-rename.ts';
import { assertOnniHomeWriteIsSandboxed, meetingsDir } from '../paths.ts';

const sessionsSchema = z.record(z.string(), z.object({
  sessionId: z.string().min(1),
  lastSeenSeq: z.number().int().nonnegative().default(0),
  costBaselineUsd: z.number().nonnegative().default(0),
  model: z.string().optional(),
}));
export type MeetingSessions = z.infer<typeof sessionsSchema>;

export const safeMeetingId = (id: string): boolean => /^[A-Za-z0-9_-]{1,120}$/.test(id) && id !== '.' && !id.includes('..');

export class MeetingStore {
  readonly root: string;
  private readonly writes = new Map<string, Promise<unknown>>();
  private readonly fileWrites = new Map<string, Promise<unknown>>();
  private readonly removed = new Set<string>();

  constructor(root = meetingsDir()) {
    this.root = root;
  }

  directory(id: string): string {
    if (!safeMeetingId(id)) throw new Error('Invalid meeting id');
    return join(this.root, id);
  }

  /** A write that lands after deletion would recreate the folder, so every writer asks here. */
  private writableDirectory(id: string): string {
    if (this.removed.has(id)) throw new Error('Meeting was deleted');
    return this.directory(id);
  }

  workspaceDir(id: string): string {
    return join(this.directory(id), 'workspace');
  }

  async initialize(): Promise<void> {
    assertOnniHomeWriteIsSandboxed(this.root);
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
  }

  async createWorkspace(id: string): Promise<void> {
    const workspace = this.workspaceDir(id);
    assertOnniHomeWriteIsSandboxed(workspace);
    await fs.mkdir(workspace, { recursive: true, mode: 0o700 });
  }

  async getMeeting(id: string): Promise<Meeting | null> {
    const file = join(this.directory(id), 'meeting.json');
    try {
      const value: unknown = JSON.parse(await readFileWithRetry(file));
      const parsed = meetingSchema.safeParse(value);
      return parsed.success && parsed.data.id === id ? parsed.data : null;
    } catch {
      return null;
    }
  }

  async saveMeeting(meeting: Meeting): Promise<void> {
    const value = meetingSchema.parse(meeting);
    const dir = this.writableDirectory(value.id);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    // No index rebuild here: it re-read every meeting and transcript on each status flip, and
    // index.json has no reader; listMeetings and remove() still rewrite it.
    await this.atomicJson(join(dir, 'meeting.json'), value);
  }

  async listMeetings(): Promise<Array<{ meeting: Meeting; messageCount: number }>> {
    const rows = await this.listWithoutIndex();
    await this.writeIndex(rows);
    return rows;
  }

  async getMessages(id: string): Promise<MeetingMessage[]> {
    const path = join(this.directory(id), 'messages.ndjson');
    const text = await fs.readFile(path, 'utf8').catch(() => '');
    const rows: MeetingMessage[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      try {
        const parsed = meetingMessageSchema.safeParse(JSON.parse(line));
        if (parsed.success && (!rows.length || parsed.data.seq > rows.at(-1)!.seq)) rows.push(parsed.data);
      } catch {
        continue;
      }
    }
    return rows;
  }

  async appendMessage(id: string, input: Omit<MeetingMessage, 'seq'> & { seq?: number }): Promise<MeetingMessage> {
    return this.serial(id, async () => {
      const dir = this.writableDirectory(id);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const previous = await this.getMessages(id);
      const message = meetingMessageSchema.parse({ ...input, seq: (previous.at(-1)?.seq ?? -1) + 1 });
      const path = join(dir, 'messages.ndjson');
      assertOnniHomeWriteIsSandboxed(path);
      await fs.appendFile(path, `${JSON.stringify(message)}\n`, { encoding: 'utf8', mode: 0o600 });
      return message;
    });
  }

  async getDecisions(id: string): Promise<MeetingDecision[]> {
    const file = join(this.directory(id), 'decisions.json');
    try {
      const parsed = z.array(meetingDecisionSchema).safeParse(JSON.parse(await readFileWithRetry(file)));
      return parsed.success ? parsed.data : [];
    } catch {
      return [];
    }
  }

  async saveDecisions(id: string, decisions: MeetingDecision[]): Promise<void> {
    await this.atomicJson(join(this.writableDirectory(id), 'decisions.json'), z.array(meetingDecisionSchema).parse(decisions));
  }

  async getSessions(id: string): Promise<MeetingSessions> {
    try {
      const parsed = sessionsSchema.safeParse(JSON.parse(await readFileWithRetry(join(this.directory(id), 'sessions.json'))));
      return parsed.success ? parsed.data : {};
    } catch {
      return {};
    }
  }

  async saveSessions(id: string, sessions: MeetingSessions): Promise<void> {
    await this.atomicJson(join(this.writableDirectory(id), 'sessions.json'), sessionsSchema.parse(sessions));
  }

  async writeSummary(id: string, markdown: string): Promise<string> {
    const path = join(this.writableDirectory(id), 'workspace', 'summary.md');
    await this.serialFile(path, async () => {
      await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
      assertOnniHomeWriteIsSandboxed(path);
      const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, markdown, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await renameWithRetry(temporary, path);
      } finally {
        await fs.rm(temporary, { force: true }).catch(() => undefined);
      }
    });
    return path;
  }

  async readSummary(id: string): Promise<string | null> {
    return fs.readFile(join(this.workspaceDir(id), 'summary.md'), 'utf8').catch(() => null);
  }

  async remove(id: string): Promise<boolean> {
    const dir = this.directory(id);
    const existing = await fs.stat(dir).catch(() => null);
    if (!existing) return false;
    this.removed.add(id);
    try {
      const pending = [...this.fileWrites].filter(([path]) => path.startsWith(dir + sep)).map(([, write]) => write);
      await Promise.allSettled([this.writes.get(id), ...pending]);
      // Windows keeps a just-exited agent's cwd locked for a moment.
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (error) {
      this.removed.delete(id);
      throw error;
    }
    await this.rebuildIndex();
    return true;
  }

  async rebuildIndex(): Promise<void> {
    await this.writeIndex(await this.listWithoutIndex());
  }

  private async listWithoutIndex(): Promise<Array<{ meeting: Meeting; messageCount: number }>> {
    await this.initialize();
    const entries = await fs.readdir(this.root, { withFileTypes: true }).catch(() => []);
    const rows: Array<{ meeting: Meeting; messageCount: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !safeMeetingId(entry.name)) continue;
      const meeting = await this.getMeeting(entry.name);
      if (meeting) rows.push({ meeting, messageCount: (await this.getMessages(entry.name)).length });
    }
    rows.sort((a, b) => b.meeting.updatedAt.localeCompare(a.meeting.updatedAt));
    return rows;
  }

  private async writeIndex(rows: Array<{ meeting: Meeting; messageCount: number }>): Promise<void> {
    const index: MeetingSummary[] = rows.map(({ meeting, messageCount }) => ({ ...meeting, messageCount }));
    await this.atomicJson(join(this.root, 'index.json'), index);
  }

  private async atomicJson(path: string, value: unknown): Promise<void> {
    return this.serialFile(path, async () => {
      await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
      assertOnniHomeWriteIsSandboxed(path);
      const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        // Windows refuses to replace a file a reader still holds open; the cockpit reads while we write.
        await renameWithRetry(temporary, path);
      } finally {
        await fs.rm(temporary, { force: true }).catch(() => undefined);
      }
    });
  }

  private async serialFile(path: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.fileWrites.get(path) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    this.fileWrites.set(path, next);
    try {
      await next;
    } finally {
      if (this.fileWrites.get(path) === next) this.fileWrites.delete(path);
    }
  }

  private async serial<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.writes.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    this.writes.set(id, next);
    try {
      return await next;
    } finally {
      if (this.writes.get(id) === next) this.writes.delete(id);
    }
  }
}
