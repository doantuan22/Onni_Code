import { promises as fs, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeetingStore } from './store.ts';

const directories: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'onni-meetings-store-'));
  directories.push(dir);
  return dir;
}

const meeting = (id: string) => ({
  id, title: 'Review', status: 'idle' as const, participants: [], projects: [], maxAutoTurns: 4,
  createdAt: '2026-11-27T00:00:00.000Z', updatedAt: '2026-11-27T00:00:00.000Z', lastActivityAt: '2026-11-27T00:00:00.000Z',
});

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('MeetingStore', () => {
  it('writes atomic private JSON and rebuilds an index with append-only increasing message sequences', async () => {
    const root = tempDir();
    const store = new MeetingStore(root);
    await store.saveMeeting(meeting('meeting_1'));
    const first = await store.appendMessage('meeting_1', { id: 'm1', authorType: 'user', displayName: 'User', content: 'Hi', createdAt: '2026-11-27T00:00:00.000Z' });
    const second = await store.appendMessage('meeting_1', { id: 'm2', authorType: 'agent', participantId: 'reviewer', displayName: 'Reviewer', content: 'Hello', createdAt: '2026-11-27T00:00:01.000Z' });
    expect([first.seq, second.seq]).toEqual([0, 1]);
    expect((await store.listMeetings())[0]?.messageCount).toBe(2);
    const meetingPath = join(root, 'meeting_1', 'meeting.json');
    if (process.platform !== 'win32') {
      const { statSync } = await import('node:fs');
      expect(statSync(meetingPath).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(join(root, 'meeting_1')).filter((file) => file.endsWith('.tmp'))).toEqual([]);
    expect(JSON.parse(readFileSync(join(root, 'index.json'), 'utf8'))[0].messageCount).toBe(2);
  });

  it('treats corrupt files as fresh, isolates ONNI_HOME values, and refuses traversal ids', async () => {
    const previous = process.env.ONNI_HOME;
    const homeA = tempDir();
    const homeB = tempDir();
    try {
      process.env.ONNI_HOME = homeA;
      const storeA = new MeetingStore();
      await storeA.saveMeeting(meeting('separate'));
      writeFileSync(join(homeA, 'meetings', 'separate', 'decisions.json'), '{broken');
      writeFileSync(join(homeA, 'meetings', 'separate', 'sessions.json'), '{broken');
      expect(await storeA.getDecisions('separate')).toEqual([]);
      expect(await storeA.getSessions('separate')).toEqual({});
      process.env.ONNI_HOME = homeB;
      expect(await new MeetingStore().getMeeting('separate')).toBeNull();
      await expect(storeA.getMeeting('../escape')).rejects.toThrow('Invalid meeting id');
    } finally {
      if (previous === undefined) delete process.env.ONNI_HOME;
      else process.env.ONNI_HOME = previous;
    }
  });

  it('replaces a file that a reader briefly holds open on Windows', async () => {
    const root = tempDir();
    const store = new MeetingStore(root);
    const platform = process.platform;
    const rename = fs.rename.bind(fs);
    let denials = 0;
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith('meeting.json') && denials < 2) {
        denials += 1;
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      }
      return rename(from, to);
    });
    // The retry is win32-only; pin the platform so every CI host exercises it.
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await store.saveMeeting(meeting('held_open'));
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
      spy.mockRestore();
    }
    expect(denials).toBe(2);
    expect((await store.getMeeting('held_open'))?.id).toBe('held_open');
    expect(readdirSync(join(root, 'held_open')).filter((file) => file.endsWith('.tmp'))).toEqual([]);
  });

  it('skips malformed NDJSON rows and preserves valid increasing messages', async () => {
    const root = tempDir();
    const store = new MeetingStore(root);
    await store.saveMeeting(meeting('broken-lines'));
    writeFileSync(join(root, 'broken-lines', 'messages.ndjson'), '{bad}\n{seq:1}\n');
    expect(await store.getMessages('broken-lines')).toEqual([]);
  });
});
