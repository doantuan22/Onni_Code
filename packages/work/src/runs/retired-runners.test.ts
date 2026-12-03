import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { automationDefinitionSchema } from '../automations/types.ts';
import { retireRunnerRecord, RETIRED_RUNNER_MESSAGE } from './retired-runners.ts';
import { RunStore } from './store.ts';

const record = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: id,
  task: id,
  workflow: 'quick-task',
  status: 'done',
  createdAt: '2026-11-01T00:00:00.000Z',
  tokensUsed: 0,
  steps: [{ id: 'task', name: 'Task', kind: 'agent', status: 'done', iterations: 1, tokensUsed: 0, backend: 'pi', sessionId: 'pi-session' }],
  ...extra,
});

describe('saved state that names a removed runner', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'onni-retired-')); mkdirSync(join(dir, 'runs')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('keeps a finished task and drops the dead session with its backend', () => {
    writeFileSync(join(dir, 'runs.json'), JSON.stringify([record('old-done', { runner: 'pi' })]));
    const run = RunStore.open(dir).getRun('old-done');
    expect(run?.status).toBe('done');
    expect(run?.runner).toBeUndefined();
    expect(run?.steps[0]?.backend).toBeUndefined();
    expect(run?.steps[0]?.sessionId).toBeUndefined();
  });

  it('fails unfinished work instead of moving it to another backend', () => {
    writeFileSync(join(dir, 'runs.json'), JSON.stringify([record('old-queued', { runner: 'junie', status: 'queued', steps: [] })]));
    const run = RunStore.open(dir).getRun('old-queued');
    expect(run?.status).toBe('failed');
    expect(run?.error).toBe(RETIRED_RUNNER_MESSAGE);
  });

  it('keeps the roster fence around the surviving workers', () => {
    const out = retireRunnerRecord(record('root', {
      steps: [],
      roster: { manager: { runner: 'pi', model: 'a/b' }, workers: [{ runner: 'junie' }, { runner: 'codex' }] },
    })) as { roster: unknown };
    expect(out.roster).toEqual({ manager: { runner: 'claude' }, workers: [{ runner: 'codex' }] });
  });

  it('keeps an automation but switches it off', () => {
    const parsed = automationDefinitionSchema.parse({
      id: 'a', revision: 1, name: 'Nightly', kind: 'schedule', enabled: true,
      schedule: { type: 'daily', time: '03:00' },
      task: { prompt: 'check', runner: 'pi' },
      createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
    });
    expect(parsed.enabled).toBe(false);
    expect(parsed.task.runner).toBeUndefined();
  });
});
