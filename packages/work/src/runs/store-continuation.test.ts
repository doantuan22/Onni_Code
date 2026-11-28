import { appendFileSync, mkdtempSync, readSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeTempDir } from '../test-fixtures/remove-temp-dir.testkit.ts';
import { compactContinuationContext, freshContinuationContext } from '../workflows/continuation-context.ts';
import { latestRequest } from '../workflows/run/settlement.ts';
import type { SettlementContext } from '../workflows/run/internal-types.ts';
import { RunStore } from './store.ts';
import { MAX_RUN_EVENT_LINE_BYTES } from './ndjson.ts';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, readSync: vi.fn(fs.readSync) };
});

let dataDir: string;
let store: RunStore;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'onni-continuation-read-')); store = RunStore.open(dataDir); });
afterEach(async () => { vi.restoreAllMocks(); store.flush(); await removeTempDir(dataDir); });

it('finds the latest nonblank request beyond a megabyte of tools without reading the whole transcript', () => {
  const run = store.createRun({ title: 't', workflow: 'w', task: 'original', steps: [] });
  store.appendEvent(run.id, { type: 'user-message', text: 'latest instruction tiếng Việt' });
  const path = join(dataDir, 'runs', `${run.id}.ndjson`);
  appendFileSync(path, `${JSON.stringify({ type: 'tool', output: 'x'.repeat(1024) })}\n`.repeat(1100));
  store.appendEvent(run.id, { type: 'user-message', text: '  ' });
  appendFileSync(path, '{torn');
  const fullRead = vi.spyOn(store, 'readEvents');
  expect(latestRequest({ store } as SettlementContext, run.id)).toBe('latest instruction tiếng Việt');
  expect(fullRead).not.toHaveBeenCalled();
});

it('falls back to the original task when there is no request', () => {
  const run = store.createRun({ title: 't', workflow: 'w', task: 'original', steps: [] });
  expect(latestRequest({ store } as SettlementContext, run.id)).toBe('original');
});

it('only reads the tail when the latest request follows a large history', () => {
  const run = store.createRun({ title: 't', workflow: 'w', task: 'original', steps: [] });
  const path = join(dataDir, 'runs', `${run.id}.ndjson`);
  appendFileSync(path, `${JSON.stringify({ type: 'tool', output: 'x'.repeat(1024) })}\n`.repeat(2000));
  store.appendEvent(run.id, { type: 'user-message', text: 'recent request' });
  vi.mocked(readSync).mockClear();
  expect(latestRequest({ store } as SettlementContext, run.id)).toBe('recent request');
  const bytes = vi.mocked(readSync).mock.results.reduce((sum, result) => sum + Number(result.value), 0);
  expect(bytes).toBeGreaterThan(0);
  expect(bytes).toBeLessThanOrEqual(64 * 1024);
});

it('degrades missing continuation history to an empty conversation', async () => {
  const run = store.createRun({ title: 't', workflow: 'w', task: 'original', steps: [] });
  expect(await store.readContinuationEvents(run.id)).toEqual([]);
  expect(await store.readContinuationEvents('../escape')).toEqual([]);
});

it('marks and skips an oversized NDJSON entry in continuation reads', async () => {
  const run = store.createRun({ title: 't', workflow: 'w', task: 'original', steps: [] });
  const path = join(dataDir, 'runs', `${run.id}.ndjson`);
  writeFileSync(path, [
    JSON.stringify({ seq: 1, ts: 'x', type: 'user-message', text: 'keep this instruction' }),
    JSON.stringify({ seq: 2, ts: 'x', type: 'text', text: 'x'.repeat(MAX_RUN_EVENT_LINE_BYTES + 32) }),
    JSON.stringify({ seq: 3, ts: 'x', type: 'text', text: 'keep this answer' }),
  ].join('\n') + '\n');

  const events = await store.readContinuationEvents(run.id);
  expect(events.map(event => event.type)).toEqual(['user-message', 'history-truncated', 'text']);
  expect(events[1]).toMatchObject({ seq: 2, truncated: true });
  expect(JSON.stringify(events[1]).length).toBeLessThan(128);
});

it('streams conversation only, preserving user instructions, attachments, v2 preference and step exclusion', async () => {
  const run = store.createRun({ title: 't', workflow: 'w', task: 'original', steps: [] });
  const path = join(dataDir, 'runs', `${run.id}.ndjson`);
  const events = [
    { type: 'user-message', text: 'first request', images: ['/api/v1/runs/r/images/spec.pdf'] },
    { type: 'text', text: 'legacy duplicate' },
    ...Array.from({ length: 80 }, (_, i) => ({ type: 'item.completed', item: { kind: 'message', text: `${i}: ${'a'.repeat(4000)}` } })),
    { type: 'item.completed', item: { kind: 'tool', output: 'private tool output'.repeat(100000) } },
    { type: 'user-message', text: 'last request tiếng Việt' },
    { type: 'item.completed', item: { kind: 'message', text: 'latest answer' } },
    { type: 'user-message', stepId: 'new-step', text: 'new instruction excluded' },
  ].map((e, seq) => ({ ...e, seq, ts: new Date().toISOString() }));
  writeFileSync(path, events.map(e => JSON.stringify(e)).join('\n') + '\n{torn');
  const fullRead = vi.spyOn(store, 'readEvents').mockImplementation(() => { throw new Error('full transcript read'); });
  const selected = await store.readContinuationEvents(run.id, 'new-step');
  expect(JSON.stringify(selected).length).toBeLessThan(150_000);
  const context = freshContinuationContext(run, selected, join(dataDir, 'images'));
  expect(context).toContain('latest answer');
  expect(context).toContain('last request tiếng Việt');
  expect(context).not.toContain('legacy duplicate');
  expect(context).not.toContain('private tool output');
  expect(context).not.toContain('new instruction excluded');
  const compact = compactContinuationContext(run, selected, join(dataDir, 'images'), dataDir);
  expect(compact).toContain('first request');
  expect(compact).toContain(join(dataDir, 'images', 'spec.pdf'));
  expect(compact).toContain('last request tiếng Việt');
  expect(fullRead).not.toHaveBeenCalled();
});
