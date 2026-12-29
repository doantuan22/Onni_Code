import { describe, expect, it } from 'vitest';
import { dispatchSchema, rosterSchema } from '@onni/contract';
import type { RunRecord } from '../runs/store.ts';
import { soloEligible, soloGate, soloWorkers } from './solo-gate.ts';
import { isWorkVolumePath } from './own-work.ts';

const roster = rosterSchema.parse({ manager: { runner: 'claude' }, workers: [{ runner: 'codex' }] });
const root = { id: 'root', roster } as RunRecord;
const facts = {
  own: { files: 1, lines: 400 }, delivered: { files: 1, lines: 1 }, head: 'a'.repeat(40), mergePending: false,
};

describe('solo gate', () => {
  it('excludes only the root runtime directory, not specs or nested paths', () => {
    expect(isWorkVolumePath('.ai/onni/dispatch/id/ledger.jsonl')).toBe(false);
    expect(isWorkVolumePath('.ai/specs/work.md')).toBe(true);
    expect(isWorkVolumePath('fixture/.ai/onni/example.ts')).toBe(true);
  });

  it('only applies to enabled roster roots', () => {
    expect(soloEligible(root, true)).toBe(true);
    expect(soloEligible(root, false)).toBe(false);
    expect(soloEligible({ ...root, roster: undefined }, true)).toBe(false);
    expect(soloEligible({ ...root, roster: { ...roster, mode: 'one-and-one' } }, true)).toBe(false);
    expect(soloEligible({ ...root, dispatch: { rootRunId: 'other', parentRunId: 'other' } }, true)).toBe(false);
  });

  it('counts only eligible implementation branches, including a cleaned tip', () => {
    const child = { id: 'child', branch: 'task', dispatch: { rootRunId: root.id } } as RunRecord;
    expect(soloWorkers([
      root, child, { ...child, dispatch: { rootRunId: root.id, kind: 'review' } },
      { ...child, dispatch: { rootRunId: root.id, investigate: true } },
      { ...child, dispatch: { rootRunId: root.id, decision: { decision: 'leave-out' } } } as RunRecord,
      { ...child, id: 'clean', branchCleanup: { status: 'deleted', tip: facts.head } } as RunRecord,
    ], root.id)).toEqual([{ id: 'child', tip: 'task' }, { id: 'clean', tip: facts.head }]);
  });

  it('holds at either threshold and compares lines, not worker count', () => {
    const gate = (files: number, lines: number, delivered: number, run = root) =>
      soloGate(run, { ...facts, own: { files, lines }, delivered: { files: 1, lines: delivered } }, 1, false).breach;
    expect(gate(1, 400, 1)).toBe(true);
    expect(gate(9, 399, 0)).toBe(false);
    expect(gate(10, 150, 0)).toBe(true);
    // Many files with a few lines each is still a small job, in every mode.
    expect(gate(20, 149, 0)).toBe(false);
    expect(gate(5, 150, 0, { ...root, intensity: 'fast' })).toBe(false);
    expect(gate(5, 400, 400)).toBe(false);
    expect(gate(5, 400, 401)).toBe(false);
  });

  it('judges committed edits during merges and explains unmeasurable and unavailable cases', () => {
    expect(soloGate(root, { ...facts, mergePending: true }, 1, false).breach).toBe(true);
    expect(soloGate(root, undefined, 1, false)).toMatchObject({ breach: false, note: expect.stringContaining('measure') });
    expect(soloGate(root, facts, 0, false)).toMatchObject({ breach: false, note: expect.stringContaining('subtask') });
    expect(soloGate(root, facts, 1, true)).toMatchObject({ breach: false, note: expect.stringContaining('hold') });
  });

  it('drops corrupt optional values without losing the tree or granting approval', () => {
    const d = dispatchSchema.parse({
      rootRunId: 'r', forkCommit: 'bad', solo: { since: facts.head, holds: -1, approvedAt: 'yes' },
      softAsk: { requestId: 'q', askedAt: 'now', question: 'why', optionCount: 2, solo: 'yes' },
    });
    expect(d.rootRunId).toBe('r');
    expect(d.forkCommit).toBeUndefined();
    expect(d.solo).toEqual({ since: facts.head });
    expect(d.softAsk?.solo).toBeUndefined();
  });
});
