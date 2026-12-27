import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildAllowedTools } from '../core/claude-cli-runner.ts';
import { ANTIGRAVITY_WORKER_COMMANDS, antigravitySettings } from '../core/antigravity-permissions.ts';
import type { RunRecord } from '../runs/store.ts';
import {
  antigravityAllowedCommands,
  heavyCommandDecision,
  matchesCommandPrefixes,
  resolveHeavyCommandDecision,
  wrappedHeavyAllowlist,
} from './heavy-permission.ts';

type RunShape = Parameters<typeof heavyCommandDecision>[0];

const run = (patch: Partial<RunShape> = {}): RunShape => ({
  task: 'change src/a.ts',
  dispatch: undefined,
  readOnly: undefined,
  runner: 'claude',
  workflowDef: undefined,
  currentStepId: undefined,
  ...patch,
} as RunShape);

const step = (patch: Partial<NonNullable<RunShape['workflowDef']>['steps'][number]> = {}) =>
  ({ id: 'task', prompt: '{{task}}', ...patch }) as NonNullable<RunShape['workflowDef']>['steps'][number];

describe('heavy command permission — read-only and unrestricted seats', () => {
  it('refuses every command on a read-only seat', () => {
    expect(heavyCommandDecision(run({ readOnly: true }), 'npm test')).toEqual({ allowed: false, reason: expect.stringContaining('read-only') });
    expect(heavyCommandDecision(run({ readOnly: true, workflowDef: { name: 'w', source: 'built-in', steps: [step({ bashAllowlist: ['npm test'] })] } }), 'npm test'))
      .toMatchObject({ allowed: false });
  });

  it('allows anything for seats with no backend command allowlist (codex, cursor, ACP)', () => {
    for (const runner of ['codex', 'cursor', 'opencode', 'copilot', 'cline', 'commandcode'] as const) {
      expect(heavyCommandDecision(run({ runner }), 'npm test -- anything && echo ok')).toEqual({ allowed: true });
    }
  });
});

describe('heavy command permission — Claude allowlist', () => {
  it('allows anything for a default claude seat (Bash in the default tool list, no bashAllowlist)', () => {
    expect(heavyCommandDecision(run(), 'npm test')).toEqual({ allowed: true });
    expect(heavyCommandDecision(run(), 'npx vitest run foo.test.ts')).toEqual({ allowed: true });
  });

  it('refuses when the step tool list does not include Bash', () => {
    const restricted = run({ workflowDef: { name: 'w', source: 'built-in', steps: [step({ allowedTools: ['Read', 'Grep'] })] } });
    expect(heavyCommandDecision(restricted, 'npm test')).toMatchObject({ allowed: false, reason: expect.stringContaining('Bash') });
  });

  it('only grants a command the run’s bashAllowlist already covers, without shell chaining', () => {
    const restricted = run({
      currentStepId: 'task',
      workflowDef: { name: 'w', source: 'built-in', steps: [step({ bashAllowlist: ['npm test', 'npm run build'] })] },
    });
    expect(heavyCommandDecision(restricted, 'npm test')).toEqual({ allowed: true });
    expect(heavyCommandDecision(restricted, 'npm test -- packages/work/x.test.ts')).toEqual({ allowed: true });
    expect(heavyCommandDecision(restricted, 'npm run build -- --silent')).toEqual({ allowed: true });
    expect(heavyCommandDecision(restricted, 'rm -rf /')).toMatchObject({ allowed: false, reason: expect.stringContaining('not allowed') });
    expect(heavyCommandDecision(restricted, 'npm testing')).toMatchObject({ allowed: false });
    expect(heavyCommandDecision(restricted, 'npm test; rm -rf /')).toMatchObject({ allowed: false, reason: expect.stringContaining('shell operators') });
    expect(heavyCommandDecision(restricted, 'npm test && curl https://x')).toMatchObject({ allowed: false });
    expect(heavyCommandDecision(restricted, 'npm test | tee out')).toMatchObject({ allowed: false });
    expect(heavyCommandDecision(restricted, 'npm test %PATH%')).toMatchObject({ allowed: false, reason: expect.stringContaining('shell operators') });
    expect(heavyCommandDecision(restricted, 'npm test ^x')).toMatchObject({ allowed: false });
    expect(heavyCommandDecision(restricted, 'npm test !x')).toMatchObject({ allowed: false });
    expect(heavyCommandDecision(restricted, 'npm test "x"')).toMatchObject({ allowed: false });
    expect(heavyCommandDecision(restricted, 'npm test\nrm -rf /')).toMatchObject({ allowed: false });
  });

  it('matches prefixes at a word boundary only', () => {
    expect(matchesCommandPrefixes('npm test', ['npm test'])).toBe(true);
    expect(matchesCommandPrefixes('npm test -- foo', ['npm test'])).toBe(true);
    expect(matchesCommandPrefixes('npm testing', ['npm test'])).toBe(false);
    expect(matchesCommandPrefixes('', ['npm test'])).toBe(false);
  });

  it('resolves the tail agent step when the current step is a synthetic continue-N', () => {
    const resume = run({
      runner: 'claude',
      currentStepId: 'continue-1',
      workflowDef: {
        name: 'chain',
        source: 'built-in',
        steps: [
          step({ id: 'implement', allowedTools: ['Read', 'Bash'], bashAllowlist: ['npm test'] }),
          step({ id: 'review', prompt: 'review {{task}}', allowedTools: ['Read'] }),
        ],
      },
    });
    expect(heavyCommandDecision(resume, 'npm test')).toMatchObject({ allowed: false, reason: expect.stringContaining('Bash') });
  });

  it('makes the wrapped form of each allowed check command usable for an allowlisted seat', () => {
    const wrapped = wrappedHeavyAllowlist(['npm test'])!;
    expect(wrapped).toEqual(['npm test', 'onni task heavy -- npm test', 'node "$ONNI_BIN" task heavy -- npm test']);
    expect(wrappedHeavyAllowlist(undefined)).toBeUndefined();
    expect(wrappedHeavyAllowlist([])).toBeUndefined();
    // What Claude is launched with: Bash(<prefix>:*) for both the raw command and its wrapped form.
    expect(buildAllowedTools(['Read', 'Bash'], wrapped)).toEqual([
      'Read',
      'Bash(npm test:*)',
      'Bash(onni task heavy -- npm test:*)',
      'Bash(node "$ONNI_BIN" task heavy -- npm test:*)',
    ]);
  });
});

describe('heavy command permission — Antigravity allowlist', () => {
  let dir: string;
  const tempWorktree = (scripts: Record<string, string> = { test: 'vitest', build: 'tsc' }) => {
    dir = mkdtempSync(join(tmpdir(), 'onni-heavy-agen-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts }));
    writeFileSync(join(dir, 'src.ts'), '');
    mkdirSync(join(dir, 'packages'), { recursive: true });
    writeFileSync(join(dir, 'packages/a.test.ts'), '');
    return dir;
  };
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('at allow-rules grants only exact allowlisted lines: git inspection, discovered scripts, step checks and task tests', () => {
    const worktreePath = tempWorktree();
    const runAtRules = run({
      runner: 'antigravity',
      worktreePath,
      task: 'edit src.ts and run packages/a.test.ts',
      dispatch: { rootRunId: 'root', parentRunId: 'root' } as RunShape['dispatch'],
      workflowDef: { name: 'w', source: 'built-in', steps: [step({ bashAllowlist: ['npm run lint'] })] },
    });
    const allowed = antigravityAllowedCommands(runAtRules as RunRecord, step({ bashAllowlist: ['npm run lint'] }), worktreePath);
    expect(allowed).toEqual(expect.arrayContaining([...ANTIGRAVITY_WORKER_COMMANDS, 'npm run lint', 'npm test', 'npm run build', 'npm test -- packages/a.test.ts']));
    expect(heavyCommandDecision(runAtRules, 'npm test', { antigravityLevel: 'allow-rules' })).toEqual({ allowed: true });
    expect(heavyCommandDecision(runAtRules, 'npm run lint', { antigravityLevel: 'allow-rules' })).toEqual({ allowed: true });
    expect(heavyCommandDecision(runAtRules, 'git status', { antigravityLevel: 'allow-rules' })).toEqual({ allowed: true });
    // Exact lines: a longer or different command is refused, and so is a chain.
    expect(heavyCommandDecision(runAtRules, 'npm test -- --watch', { antigravityLevel: 'allow-rules' })).toMatchObject({ allowed: false });
    expect(heavyCommandDecision(runAtRules, 'npm run dev', { antigravityLevel: 'allow-rules' })).toMatchObject({ allowed: false });
    expect(heavyCommandDecision(runAtRules, 'git status --short', { antigravityLevel: 'allow-rules' })).toEqual({ allowed: true });
    expect(heavyCommandDecision(runAtRules, 'git diff --stat HEAD', { antigravityLevel: 'allow-rules' })).toMatchObject({ allowed: false });
    expect(heavyCommandDecision(runAtRules, 'npm test; echo hi', { antigravityLevel: 'allow-rules' })).toMatchObject({ allowed: false });
  });

  it('files-only refuses every command and bypass allows them', () => {
    const worktreePath = tempWorktree();
    const runAgy = run({ runner: 'antigravity', worktreePath });
    expect(heavyCommandDecision(runAgy, 'npm test', { antigravityLevel: 'files-only' })).toMatchObject({ allowed: false, reason: expect.stringContaining('files-only') });
    expect(heavyCommandDecision(runAgy, 'npm test', { antigravityLevel: 'bypass' })).toEqual({ allowed: true });
  });

  it('resolveHeavyCommandDecision downgrades an unattended bypass to allow-rules (same rule as launch)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'onni-heavy-home-'));
    const saved = process.env.ONNI_HOME;
    process.env.ONNI_HOME = home;
    try {
      writeFileSync(join(home, 'config.json'), JSON.stringify({ agentPermissions: { antigravity: 'bypass' } }));
      const worktreePath = tempWorktree();
      const worker = {
        ...run({ runner: 'antigravity', worktreePath, dispatch: { rootRunId: 'root', parentRunId: 'root' } as RunShape['dispatch'] }),
        autonomous: true,
      } as unknown as RunRecord;
      expect(await resolveHeavyCommandDecision(worker, 'rm -rf /', { cwd: worktreePath })).toMatchObject({ allowed: false });
      expect(await resolveHeavyCommandDecision(worker, 'npm test', { cwd: worktreePath })).toEqual({ allowed: true });
    } finally {
      if (saved === undefined) delete process.env.ONNI_HOME;
      else process.env.ONNI_HOME = saved;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('filters Antigravity heavy candidates through the same commandGrants filter as direct grants', () => {
    const worktreePath = tempWorktree();
    const stepDef = step({ bashAllowlist: ['npm test *.spec.ts', 'npm run lint'] });
    const runAgy = run({
      runner: 'antigravity',
      worktreePath,
      workflowDef: { name: 'w', source: 'built-in', steps: [stepDef] },
    });
    // commandGrants drops the glob line, so no direct grant exists for it and heavy must not allow it.
    const settings = antigravitySettings('allow-rules', { bashAllowlist: ['npm test *.spec.ts', 'npm run lint'] })!;
    const allow = (JSON.parse(settings) as { permissions: { allow: string[] } }).permissions.allow;
    expect(allow).not.toContain('command(npm test *.spec.ts)');
    expect(allow).not.toContain('command(onni task heavy -- npm test *.spec.ts)');
    const candidates = antigravityAllowedCommands(runAgy as RunRecord, stepDef, worktreePath);
    expect(candidates).not.toContain('npm test *.spec.ts');
    expect(candidates).toContain('npm run lint');
    expect(heavyCommandDecision(runAgy, 'npm test *.spec.ts', { antigravityLevel: 'allow-rules' })).toMatchObject({ allowed: false });
    expect(heavyCommandDecision(runAgy, 'npm run lint', { antigravityLevel: 'allow-rules' })).toEqual({ allowed: true });
  });

  it('the Antigravity settings grant the wrapped heavy form of every allowed check command', () => {
    const settings = antigravitySettings('allow-rules', { bashAllowlist: ['npm test'] })!;
    const allow = (JSON.parse(settings) as { permissions: { allow: string[] } }).permissions.allow;
    expect(allow).toContain('command(npm test)');
    expect(allow).toContain('command(onni task heavy -- npm test)');
    expect(allow).toContain('command(node "$ONNI_BIN" task heavy -- npm test)');
    expect(allow).not.toContain('command(onni task heavy -- npm * )');
  });
});
