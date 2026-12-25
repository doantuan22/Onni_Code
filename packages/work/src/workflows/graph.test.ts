import { describe, expect, it } from 'vitest';
import { advance, compileV1, enterGraph, isTerminalAgent, loopBodyIds, nodeToStep } from './graph.ts';
import { builtInWorkflow, QUICK_TASK_WORKFLOW } from './types.ts';

const VERIFIED = [
  { id: 'implement', prompt: '{{task}}' },
  { id: 'verify', command: 'npm test', onFail: { retry: 'implement', max: 2, retryOn: [1] } },
];

describe('compileV1', () => {
  it('sends a failing check back to its retry target within max, then fails (the counter never resets)', () => {
    const g = compileV1(VERIFIED);
    expect(g.nodes.find((n) => n.id === 'verify')).toMatchObject({ retryOn: [1] });
    const loops = new Map<string, number>();
    expect(advance(g, 'verify', 'fail', loops)).toMatchObject({ kind: 'node', node: { id: 'implement' } });
    expect(advance(g, 'verify', 'fail', loops)).toMatchObject({ kind: 'node', node: { id: 'implement' } });
    const third = advance(g, 'verify', 'fail', loops);
    expect(third).toMatchObject({ kind: 'end', status: 'failed' });
    expect(third.transitions.map((t) => `${t.from}.${t.port}`)).toEqual(['verify.fail', 'verify-retry.exhausted']);
    expect(advance(g, 'verify', 'pass', loops)).toMatchObject({ kind: 'end', status: 'success' });
  });

  it('walks every step of a chain whose ids collide with the structural nodes', () => {
    const g = compileV1([
      { id: 'start', prompt: '{{task}}' },
      { id: 'lint.fix', command: 'npm run lint', onFail: { retry: 'start', max: 1 } },
      { id: 'end', prompt: 'wrap up' },
    ]);
    const loops = new Map<string, number>();
    expect(enterGraph(g, loops)).toMatchObject({ kind: 'node', node: { id: 'start', type: 'agent' } });
    // The first step is not the interactive tail: its `done` leads on, not to the end.
    expect(isTerminalAgent(g, 'start')).toBe(false);
    expect(advance(g, 'start', 'done', loops)).toMatchObject({ kind: 'node', node: { id: 'lint.fix' } });
    expect(advance(g, 'lint.fix', 'fail', loops)).toMatchObject({ kind: 'node', node: { id: 'start', type: 'agent' } });
    expect(advance(g, 'lint.fix', 'pass', loops)).toMatchObject({ kind: 'node', node: { id: 'end', type: 'agent' } });
    expect(isTerminalAgent(g, 'end')).toBe(true);
    expect(advance(g, 'end', 'done', loops)).toMatchObject({ kind: 'end', status: 'success' });
  });

  it('fails the run on an agent failure or a check with no onFail', () => {
    const g = compileV1([{ id: 'a', prompt: 'x' }, { id: 'c', command: 'true' }]);
    expect(advance(g, 'a', 'failed', new Map())).toMatchObject({ kind: 'end', status: 'failed' });
    expect(advance(g, 'c', 'fail', new Map())).toMatchObject({ kind: 'end', status: 'failed' });
  });

  it('gives each step back unchanged, and names the steps a retry re-runs', () => {
    const steps = [{ id: 'a', prompt: '{{task}}', skill: 's' }, { id: 'b', prompt: 'y' }, { id: 'c', command: 'true', onFail: { retry: 'b', max: 1 } }];
    const g = compileV1(steps);
    expect(nodeToStep(g.nodes.find((n) => n.id === 'a') as Parameters<typeof nodeToStep>[0])).toEqual(steps[0]);
    expect(loopBodyIds(g, 'b', 'c')).toEqual(new Set(['b', 'c']));
  });
});

describe('builtInWorkflow', () => {
  it('is the only workflow: another name runs it too, and says so', () => {
    expect(builtInWorkflow()).toEqual({ workflow: QUICK_TASK_WORKFLOW });
    expect(builtInWorkflow('quick-task')).toEqual({ workflow: QUICK_TASK_WORKFLOW });
    const other = builtInWorkflow('fix-and-verify');
    expect(other.workflow).toBe(QUICK_TASK_WORKFLOW);
    expect(other.note).toContain('"fix-and-verify"');
  });
});
