import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunStore } from './store.ts';

/** A lost index row must never read as "the task was deleted": the boot sweeps would remove its
 *  worktree and branch, uncommitted work included. */
describe('RunStore with a damaged or partly unreadable index', () => {
  let dataDir: string;
  const index = () => join(dataDir, 'runs.json');
  const events = (id: string) => writeFileSync(join(dataDir, 'runs', `${id}.ndjson`), '');
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'onni-damaged-index-'));
    mkdirSync(join(dataDir, 'runs'), { recursive: true });
  });
  afterEach(() => { vi.restoreAllMocks(); rmSync(dataDir, { recursive: true, force: true }); });

  it('writes a row it cannot parse back untouched and keeps its worktree', () => {
    const row = { id: randomUUID(), status: 'a-status-from-a-newer-build', createdAt: 7 };
    writeFileSync(index(), JSON.stringify([row]));
    const store = RunStore.open(dataDir);
    expect(store.mayOwnWorktree(row.id)).toBe(true);
    store.flush();
    expect(JSON.parse(readFileSync(index(), 'utf8'))).toEqual([row]);
  });

  it('keeps a damaged index aside, and its tasks stay owners after the restart', () => {
    const id = randomUUID();
    events(id);
    writeFileSync(index(), '[{"id": "cut off');
    RunStore.open(dataDir).flush();
    const aside = readdirSync(dataDir).filter((name) => name.startsWith('runs.json.damaged-'));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(dataDir, aside[0]!), 'utf8')).toBe('[{"id": "cut off');

    const reopened = RunStore.open(dataDir);
    expect(reopened.getIndexReadHealth().state).toBe('complete');
    expect(reopened.mayOwnWorktree(id)).toBe(true);
    expect(reopened.mayOwnWorktree(randomUUID())).toBe(false);
  });

  it('does not replace an index it cannot read', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = RunStore.open(dataDir);
    // A directory in its place: the read fails with something other than ENOENT.
    mkdirSync(index());
    expect(() => store.flush({ throwOnError: true })).toThrow();
    expect(readdirSync(dataDir)).toContain('runs.json');
  });
});
