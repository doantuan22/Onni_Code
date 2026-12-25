import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_SKILL_TOOLS, resolveSkillTools } from '@onni/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseSkillArgs } from './skill-cli.ts';
import { callSkillTool, importsTarget, parseDiff, skillToolDefinitions } from './skill-tools.ts';

let root: string;
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@local', '-c', 'core.autocrlf=false', ...args], { cwd: root, encoding: 'utf8' });
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const call = async (name: string, args: unknown = {}) => {
  const outcome = await callSkillTool(name, args, { cwd: root, repoRoot: root, baseRef: 'main' }, DEFAULT_SKILL_TOOLS);
  return outcome.ok ? outcome.text : `ERROR ${outcome.error}`;
};

// One repository for the file: the tools only read, and spawning git is the slow part.
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'onni-skill-tools-'));
  git('init', '-q', '-b', 'main');
  write('package.json', '{"devDependencies":{"vitest":"4"}}');
  write('src/price.ts', 'export function total() { return 1; }\nexport function tax() { return 2; }\n');
  write('src/cart/index.ts', "import { total } from '../price.ts';\nexport const cart = total;\n");
  write('src/page.ts', "import { cart } from '@/cart';\nimport { cart as same } from './cart';\nexport const page = [cart, same];\n");
  write('src/other/price.ts', 'export const unrelated = 1;\n');
  write('src/price.test.ts', "import { total, tax } from './price';\nit('adds', () => { expect(total()).toBe(1); expect(tax()).toBe(2); });\n");
  write('src/page.test.ts', "import { page } from './page';\n");
  write('.ai/skills/ship-it.md', '---\nname: ship-it\ndescription: Release checklist\n---\nTag, then publish.\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'task');
  write('src/price.ts', 'export function total() { return 42; }\n');
  git('commit', '-qam', 'change the total');
  write('src/price.test.ts', "import { total } from './price';\nit.only('adds', () => { total(); });\n");
  write('src/new file.ts', `const key = 'ghp_${'a'.repeat(36)}';\nconsole.log(key);\ntry { go(); } catch {}\n`);
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe('review_changes', () => {
  it('covers committed, uncommitted and new files, and hides secret values', async () => {
    const text = await call('review_changes');
    expect(text).toContain('3 file(s) changed');
    expect(text).toContain('src/new file.ts:1 secret (value hidden)');
    expect(text).not.toContain('ghp_');
    expect(text).toContain('src/price.test.ts:2 focused test');
    expect(text).toContain('src/price.test.ts has 2 fewer assertions than before');
    expect(text).toContain('src/new file.ts:2 debug output');
    expect(text).toContain('src/new file.ts:3 swallowed error');
  });

  it('reports a removed export only while something still names it', async () => {
    expect(await call('review_changes')).not.toContain('removed export');
    write('src/uses-tax.ts', "import { tax } from './price';\n");
    expect(await call('review_changes')).toContain('src/price.ts removed export "tax" is still named in src/uses-tax.ts');
    rmSync(join(root, 'src/uses-tax.ts'));
  });

  it('says so when the base is unknown instead of reporting a clean diff', async () => {
    expect(await call('review_changes', { base: 'no-such-branch-here' })).toMatch(/^ERROR|against/);
    expect(await call('review_changes', { base: '--output=x' })).toMatch(/^ERROR cannot compare/);
  });
});

describe('find_impact', () => {
  it('follows relative, index and alias imports and names the exact tests', async () => {
    const text = await call('find_impact', { paths: ['src/price.ts'] });
    expect(text).toContain('src/price.ts: used by src/cart/index.ts');
    expect(text).toContain('Run: npx vitest run src/price.test.ts');
    expect(await call('find_impact', { paths: ['src/cart/index.ts'] })).toMatch(/used by src\/page\.ts\n[\s\S]*one step further \(1\): src\/page\.test\.ts/);
    expect(await call('find_impact', { paths: ['src/other/price.ts'] })).toContain('no other file imports it directly');
  });

  it('defaults to the changed files and refuses a path that does not exist or leaves the repo', async () => {
    expect(await call('find_impact')).toContain('src/price.ts: used by');
    expect(await call('find_impact', { paths: ['src/prise.ts'] })).toBe('ERROR not a file in this checkout: src/prise.ts');
    expect(await call('find_impact', { paths: ['../secret.ts'] })).toContain('must be a repo-relative path');
  });

  it('matches specifiers to files', () => {
    expect(importsTarget('a/b.ts', '../c/d.js', 'c/d.ts')).toBe(true);
    expect(importsTarget('a/b.ts', './d', 'c/d.ts')).toBe(false);
    expect(importsTarget('a/b.ts', '@/lib/d', 'web/src/lib/d.tsx')).toBe(true);
    expect(importsTarget('a/b.ts', 'd', 'web/src/lib/d.tsx')).toBe(false);
  });
});

describe('trace_history and use_skill', () => {
  it('finds the commit that changed a line or a text', async () => {
    expect(await call('trace_history', { path: 'src/price.ts', text: 'return 42' })).toContain('change the total');
    expect(await call('trace_history', { path: 'src/price.ts', lines: '1' })).toContain('change the total');
    expect(await call('trace_history', { path: 'src/price.ts', text: 'never there' })).toContain('No commit');
    expect(await call('trace_history', { path: 'src/price.ts', lines: '1', text: 'xx' })).toContain('not both');
  });

  it('searches the library and loads one playbook', async () => {
    expect(await call('use_skill', { query: 'release' })).toContain('- ship-it: Release checklist');
    expect(await call('use_skill', { name: '/ship-it' })).toContain('Tag, then publish.');
    expect(await call('use_skill', { name: 'zzqq' })).toContain('Continue without one');
  });
});

describe('definitions and settings', () => {
  it('offers only the tools that are on, and names loadable skills', async () => {
    const settings = resolveSkillTools({ tools: { find_impact: false } });
    expect(skillToolDefinitions(settings, ['ship-it']).map(({ name }) => name)).toEqual(['review_changes', 'trace_history', 'use_skill']);
    expect(skillToolDefinitions(settings, ['ship-it']).at(-1)?.description).toContain('Available: ship-it.');
    expect(skillToolDefinitions(resolveSkillTools({ enabled: false }))).toEqual([]);
    expect(await callSkillTool('find_impact', {}, { cwd: root, repoRoot: root }, settings)).toEqual({ ok: false, error: 'find_impact is switched off in this cockpit' });
  });

  it('reads hunks by their counts, so removed "-- a/x" text is not a header', () => {
    const { added, removed } = parseDiff('--- a/q.sql\n+++ b/q.sql\n@@ -3,2 +3 @@\n--- a/old\n-x\n+y\n');
    expect(removed).toEqual([{ file: 'q.sql', line: 3, text: '-- a/old' }, { file: 'q.sql', line: 4, text: 'x' }]);
    expect(added).toEqual([{ file: 'q.sql', line: 3, text: 'y' }]);
  });

  it('parses shell arguments', () => {
    expect(parseSkillArgs(['paths=a.ts, b.ts', 'text=a=b'])).toEqual({ paths: ['a.ts', 'b.ts'], text: 'a=b' });
    expect(() => parseSkillArgs(['oops'])).toThrow('key=value');
  });
});
