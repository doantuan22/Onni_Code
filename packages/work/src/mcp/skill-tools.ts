import { execFile } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { enabledSkillTools, type SkillToolId, type SkillToolsSettings } from '@onni/contract';
import { z } from 'zod';
import { dropOnniDataPaths, resolveReadOnlyDiffBase } from '../git-worktree.ts';
import { discoverSkills, type Skill } from '../skills.ts';

/**
 * The `onni-skills` tools (docs/design/skill-tools.md). Each one does work — it reads git and the
 * tree and answers with facts — instead of handing the agent a text to follow. All are read-only
 * and never run a project command, so a read-only worker may use them too.
 */

export interface SkillToolContext {
  /** Where the agent works. */
  cwd: string;
  /** Checkout whose skill catalog applies. */
  repoRoot: string;
  baseRef?: string;
  taskBranch?: string;
  startedAt?: string;
}

export interface SkillToolDefinition {
  name: SkillToolId;
  description: string;
  inputSchema: { type: 'object'; additionalProperties: false; required?: string[]; properties: Record<string, unknown> };
}

export type SkillToolOutcome = { ok: true; text: string } | { ok: false; error: string; invalid?: boolean };

/** Shown to the agent once, when it connects. */
export const SKILL_TOOLS_INSTRUCTIONS =
  'Optional techniques, all read-only. Call one when it saves you work, not as a ritual: find_impact before changing shared code and to pick the tests to run, trace_history when a bug may be a regression, review_changes once before you say code is done, use_skill when a task needs a playbook. Skip them for trivial edits.';

const MAX_OUTPUT_CHARS = 8_000;
const MAX_FINDINGS = 30;

const repoPath = z.string().trim().min(1).max(300)
  .transform((path) => path.replace(/\\/g, '/').replace(/^\.\//, ''))
  .refine((path) => !path.startsWith('/') && !/^[A-Za-z]:/.test(path) && !path.split('/').includes('..'), 'must be a repo-relative path');

const inputs = {
  review_changes: z.strictObject({ base: z.string().trim().min(1).max(200).optional() }),
  find_impact: z.strictObject({
    paths: z.array(repoPath).min(1).max(16).optional(),
    base: z.string().trim().min(1).max(200).optional(),
  }),
  trace_history: z.strictObject({
    path: repoPath,
    lines: z.string().regex(/^\d{1,7}(-\d{1,7})?$/, 'lines is "12" or "12-40"').optional(),
    text: z.string().min(2).max(200).optional(),
  }).refine((input) => !(input.lines && input.text), 'give lines or text, not both'),
  use_skill: z.strictObject({
    name: z.string().trim().min(1).max(120).optional(),
    query: z.string().trim().min(1).max(120).optional(),
  }),
} satisfies Record<SkillToolId, z.ZodType>;

const BASE_PROPERTY = { type: 'string', maxLength: 200, description: "Branch or commit to compare with. Default: this task's base." };

/** Definitions of the switched-on tools. `skillNames` lets the agent see what use_skill can load. */
export function skillToolDefinitions(settings: SkillToolsSettings, skillNames: readonly string[] = []): SkillToolDefinition[] {
  const all: Record<SkillToolId, Omit<SkillToolDefinition, 'name'>> = {
    review_changes: {
      description: 'Check your whole diff (committed, uncommitted and new files) for leftovers and regressions: conflict markers, secrets, debug code, focused or skipped tests, removed assertions, removed exports that are still used, code changed without its tests. Call once before you report code as done.',
      inputSchema: { type: 'object', additionalProperties: false, properties: { base: BASE_PROPERTY } },
    },
    find_impact: {
      description: 'List which files import the given files and exactly which tests cover them, with a command to run only those tests. Call before changing shared code, or without paths to cover your current diff.',
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: {
          paths: { type: 'array', minItems: 1, maxItems: 16, items: { type: 'string', maxLength: 300 }, description: 'Repo-relative files. Default: the files you changed.' },
          base: BASE_PROPERTY,
        },
      },
    },
    trace_history: {
      description: 'Show which commits introduced or changed a line range or a piece of text, with the relevant hunks. Call when debugging something that used to work, or to learn why code is the way it is.',
      inputSchema: {
        type: 'object', additionalProperties: false, required: ['path'],
        properties: {
          path: { type: 'string', maxLength: 300, description: 'Repo-relative file.' },
          lines: { type: 'string', description: 'Line range, e.g. "120-150".' },
          text: { type: 'string', maxLength: 200, description: 'Exact text whose appearance or removal to find.' },
        },
      },
    },
    use_skill: {
      description: `Load one playbook from this project's skill library, or search it.${skillNames.length ? ` Available: ${nameList(skillNames)}.` : ''}`,
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: {
          name: { type: 'string', maxLength: 120, description: 'Exact skill name to load.' },
          query: { type: 'string', maxLength: 120, description: 'Words to search names and descriptions for.' },
        },
      },
    },
  };
  return enabledSkillTools(settings).map((name) => ({ name, ...all[name] }));
}

function nameList(names: readonly string[]): string {
  const shown: string[] = [];
  for (const name of names) {
    if ([...shown, name].join(', ').length > 600) break;
    shown.push(name);
  }
  return shown.join(', ') + (shown.length < names.length ? `, +${names.length - shown.length} more (search with query)` : '');
}

export async function skillNamesFor(repoRoot: string): Promise<string[]> {
  return (await discoverSkills(repoRoot).catch(() => [] as Skill[])).map((skill) => skill.name);
}

export async function callSkillTool(
  name: string, args: unknown, context: SkillToolContext, settings: SkillToolsSettings,
): Promise<SkillToolOutcome> {
  if (!Object.hasOwn(inputs, name)) return { ok: false, invalid: true, error: `Unknown tool "${name}" on server "onni-skills"` };
  const id = name as SkillToolId;
  if (!enabledSkillTools(settings).includes(id)) return { ok: false, error: `${id} is switched off in this cockpit` };
  const parsed = inputs[id].safeParse(args ?? {});
  if (!parsed.success) {
    const why = parsed.error.issues.map((issue) => (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message)).join('; ');
    return { ok: false, invalid: true, error: `Invalid arguments for ${id}: ${why}` };
  }
  const input = parsed.data as { base?: string; paths?: string[]; path?: string; lines?: string; text?: string; name?: string; query?: string };
  const result = id === 'review_changes' ? await reviewChanges(context, input.base)
    : id === 'find_impact' ? await findImpact(context, input.paths, input.base)
      : id === 'trace_history' ? await traceHistory(context, input.path!, input.lines, input.text)
        : await useSkill(context, input.name, input.query);
  return result.ok ? { ok: true, text: clip(result.text, id === 'use_skill' ? 24_000 : MAX_OUTPUT_CHARS) } : result;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n… cut at ${max} characters`;
}

// ---- git -------------------------------------------------------------------

/** Never throws; `code` 1 is git grep's "no match". */
function git(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('git', ['--no-pager', '--literal-pathspecs', '-c', 'core.quotepath=off', ...args], {
      cwd, timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 128) : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

const list = (stdout: string): string[] => stdout.split('\0').filter(Boolean);

interface ChangedLine { file: string; line: number; text: string }
interface Changes { base: string; files: string[]; added: ChangedLine[]; removed: ChangedLine[]; big: string[] }

async function readChanges(context: SkillToolContext, base?: string): Promise<Changes | { error: string }> {
  const { cwd } = context;
  const sha = await resolveReadOnlyDiffBase(cwd, base ?? context.baseRef ?? 'HEAD', {
    timeoutMs: 10_000,
    ...(base ? {} : { ...(context.taskBranch ? { taskBranch: context.taskBranch } : {}), ...(context.startedAt ? { runStartedAt: context.startedAt } : {}) }),
  });
  if (!sha) return { error: `cannot compare with "${base ?? context.baseRef ?? 'HEAD'}": not a git checkout or unknown base` };
  const [diff, names, untracked] = await Promise.all([
    git(cwd, ['diff', '--no-color', '--no-ext-diff', '--no-renames', '-U0', '--src-prefix=a/', '--dst-prefix=b/', sha]),
    git(cwd, ['diff', '--name-only', '--no-renames', '-z', sha]),
    git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  if (diff.code || names.code || untracked.code) return { error: 'git could not read the diff (it may be too large)' };
  const { added, removed } = parseDiff(diff.stdout);
  const big: string[] = [];
  const fresh = dropOnniDataPaths(list(untracked.stdout));
  for (const file of fresh.slice(0, 200)) {
    const stat = await lstat(join(cwd, file)).catch(() => undefined);
    if (!stat?.isFile()) continue;
    if (stat.size > 512 * 1024) { big.push(file); continue; }
    const text = await readFile(join(cwd, file), 'utf8').catch(() => '');
    if (text.includes('\0')) continue;
    text.split(/\r?\n/).forEach((line, index) => added.push({ file, line: index + 1, text: line }));
  }
  const keep = (row: ChangedLine) => dropOnniDataPaths([row.file]).length > 0;
  return {
    base: sha, files: [...new Set([...dropOnniDataPaths(list(names.stdout)), ...fresh])].sort(),
    added: added.filter(keep), removed: removed.filter(keep), big,
  };
}

/** Added and removed lines of a `-U0` diff, with their line numbers. */
export function parseDiff(diff: string): { added: ChangedLine[]; removed: ChangedLine[] } {
  const added: ChangedLine[] = [];
  const removed: ChangedLine[] = [];
  let from = '';
  let to = '';
  let oldLeft = 0;
  let newLeft = 0;
  let oldLine = 0;
  let newLine = 0;
  for (const raw of diff.split('\n')) {
    // Inside a hunk the counts decide, so a removed "-- a/x" line is never read as a file header.
    if (oldLeft > 0 && raw.startsWith('-')) {
      removed.push({ file: from, line: oldLine++, text: raw.slice(1).replace(/\r$/, '') });
      oldLeft -= 1;
    } else if (newLeft > 0 && raw.startsWith('+')) {
      added.push({ file: to, line: newLine++, text: raw.slice(1).replace(/\r$/, '') });
      newLeft -= 1;
    } else if (raw.startsWith('--- ')) from = raw.slice(4).replace(/\t$/, '').replace(/^a\//, '');
    else if (raw.startsWith('+++ ')) to = raw.slice(4).replace(/\t$/, '').replace(/^b\//, '');
    else {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
      if (!hunk) continue;
      oldLine = Number(hunk[1]);
      oldLeft = Number(hunk[2] ?? 1);
      newLine = Number(hunk[3]);
      newLeft = Number(hunk[4] ?? 1);
    }
  }
  return { added, removed };
}

// ---- review_changes --------------------------------------------------------

const SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rs|go|java|kt|cs|rb|php|swift|c|cc|cpp|h|hpp)$/i;
const TEST = /(?:^|\/)(?:tests?|__tests__|spec|e2e)\/|\.(?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+\.py$|_test\.(?:go|py|rb)$/i;
const isTest = (file: string) => TEST.test(file);
const isSource = (file: string) => SOURCE.test(file) && !/\.d\.ts$/.test(file);

const SECRET = /\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,}|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}|xox[baprs]-[A-Za-z0-9-]{20,}|AIza[0-9A-Za-z_-]{35})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const COMMENT = /^\s*(?:\/\/|\*|\/\*|#|<!--)/;

interface LineRule { kind: string; test: (row: ChangedLine) => boolean; hide?: boolean }
const MUST_FIX: LineRule[] = [
  { kind: 'conflict marker', test: ({ text }) => /^(?:<{7}|>{7}|\|{7})(?: |$)/.test(text) },
  { kind: 'secret', hide: true, test: ({ text }) => SECRET.test(text) },
  { kind: 'focused test', test: ({ file, text }) => isTest(file) && /^\s*(?:describe|it|test|suite)\.only\s*[.(]|^\s*f(?:it|describe)\(/.test(text) },
  { kind: 'debug code', test: ({ file, text }) => isSource(file) && !COMMENT.test(text) && /^\s*debugger\s*;?\s*$|\bdbg!\(|^\s*breakpoint\(\)|\bpdb\.set_trace\(|\bbinding\.pry\b|\bvar_dump\(/.test(text) },
];
const CHECK: LineRule[] = [
  { kind: 'skipped test', test: ({ file, text }) => isTest(file) && /^\s*(?:describe|it|test|suite)\.(?:skip|todo)\s*\(|^\s*x(?:it|describe)\(|^\s*@(?:pytest\.mark\.skip|unittest\.skip|Disabled|Ignore)\b/.test(text) },
  { kind: 'silenced checker', test: ({ file, text }) => isSource(file) && /@ts-(?:ignore|nocheck)|eslint-disable|#\s*type:\s*ignore|#\s*noqa|\bas any\b/.test(text) },
  { kind: 'swallowed error', test: ({ file, text }) => isSource(file) && /catch\s*(?:\([^)]*\))?\s*\{\s*\}|^\s*except[^:]*:\s*pass\s*$/.test(text) },
  { kind: 'unfinished', test: ({ file, text }) => isSource(file) && /\b(?:TODO|FIXME|XXX)\b/.test(text) },
];

const EXPORT = /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|const|let|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;

async function reviewChanges(context: SkillToolContext, base?: string): Promise<SkillToolOutcome> {
  const changes = await readChanges(context, base);
  if ('error' in changes) return { ok: false, error: changes.error };
  const { files, added, removed } = changes;
  if (!files.length) return { ok: true, text: `No changes against ${changes.base.slice(0, 10)}.` };

  const collect = (rules: LineRule[]) => rules.flatMap((rule) => added.filter(rule.test).map((row) =>
    `${row.file}:${row.line} ${rule.kind}${rule.hide ? ' (value hidden)' : `: ${row.text.trim().slice(0, 120)}`}`));
  const must = collect(MUST_FIX);
  const check = collect(CHECK);

  // console.log is normal in a CLI and a leftover elsewhere: flag it only where the file had none.
  const logs = added.filter(({ file, text }) => /\.[cm]?[jt]sx?$/.test(file) && !isTest(file) && !COMMENT.test(text) && /\bconsole\.(?:log|debug)\(/.test(text));
  for (const file of new Set(logs.map((row) => row.file))) {
    const rows = logs.filter((row) => row.file === file);
    const now = await readFile(join(context.cwd, file), 'utf8').catch(() => '');
    if ((now.match(/\bconsole\.(?:log|debug)\(/g)?.length ?? 0) <= rows.length) {
      check.push(...rows.map((row) => `${file}:${row.line} debug output: ${row.text.trim().slice(0, 120)}`));
    }
  }

  const readded = new Set(added.map((row) => EXPORT.exec(row.text)?.[1]).filter(Boolean));
  const gone = [...new Map(removed.flatMap((row) => {
    const symbol = EXPORT.exec(row.text)?.[1];
    return symbol && !isTest(row.file) && !readded.has(symbol) ? [[symbol, row.file] as const] : [];
  }))].slice(0, 25);
  for (const [symbol, file] of gone) {
    const hits = await git(context.cwd, ['grep', '--untracked', '-lwzF', '-e', symbol]);
    const users = list(hits.stdout).filter((user) => isSource(user) && user !== file);
    if (users.length) must.push(`${file} removed export "${symbol}" is still named in ${sample(users, 4)}`);
  }

  const asserts = (rows: ChangedLine[], file: string) => rows.reduce((sum, row) => sum + (row.file === file ? row.text.match(/\b(?:expect|assert\w*)\s*[.(!]/g)?.length ?? 0 : 0), 0);
  for (const file of files.filter(isTest)) {
    const lost = asserts(removed, file) - asserts(added, file);
    if (lost > 0) check.push(`${file} has ${lost} fewer assertion${lost === 1 ? '' : 's'} than before`);
  }
  for (const file of changes.big) check.push(`${file} is a new file over 512 KB`);

  const source = files.filter((file) => isSource(file) && !isTest(file) && added.some((row) => row.file === file && row.text.trim() && !COMMENT.test(row.text)));
  const testsTouched = files.filter(isTest);
  const lines = [
    `${files.length} file(s) changed, +${added.length} -${removed.length}, against ${changes.base.slice(0, 10)}.`,
    ...section('Fix before finishing', must),
    ...section('Check on purpose', check),
  ];
  if (source.length && !testsTouched.length) lines.push('', `No test changed for ${sample(source, 6)}. find_impact lists the tests that cover them.`);
  if (!must.length && !check.length) lines.push('', 'No leftovers found. This does not prove the behavior: run the related tests and re-read the diff against what was asked.');
  return { ok: true, text: lines.join('\n') };
}

function section(title: string, rows: readonly string[]): string[] {
  if (!rows.length) return [];
  const unique = [...new Set(rows)];
  const extra = unique.length - MAX_FINDINGS;
  return ['', `${title} (${unique.length}):`, ...unique.slice(0, MAX_FINDINGS).map((row) => `- ${row}`), ...(extra > 0 ? [`- … ${extra} more`] : [])];
}

function sample(items: readonly string[], max: number): string {
  return items.slice(0, max).join(', ') + (items.length > max ? ` (+${items.length - max} more)` : '');
}

// ---- find_impact -----------------------------------------------------------

const SCRIPT = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i;
const withoutExtension = (path: string) => path.replace(/\.(?:d\.ts|[cm]?[jt]sx?|vue|svelte)$/i, '');
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Does `specifier`, imported from `importer`, mean `target`? */
export function importsTarget(importer: string, specifier: string, target: string): boolean {
  const goal = withoutExtension(target);
  const goals = goal.endsWith('/index') ? [goal, goal.slice(0, -'/index'.length)] : [goal];
  if (specifier.startsWith('.')) return goals.includes(withoutExtension(posix.normalize(posix.join(dirname(importer).replace(/\\/g, '/'), specifier))));
  // An alias ("@/lib/x") keeps the path's tail. One bare segment is a package name, not a file.
  const tail = withoutExtension(specifier.replace(/^[@~#]?\//, ''));
  return tail.includes('/') && goals.some((path) => path.endsWith(`/${tail}`));
}

async function importersOf(cwd: string, target: string): Promise<string[]> {
  const parts = withoutExtension(target).split('/');
  const last = parts.at(-1)!;
  const stem = last === 'index' && parts.length > 1 ? parts.at(-2)! : last.replace(/\.[^.]+$/, '');
  if (SCRIPT.test(target)) {
    // "./" and ".." reach an index file without naming its folder.
    const named = last === 'index' ? `(${escapeRegExp(stem)}|index|\\.{1,2}/?)` : escapeRegExp(last);
    const hits = await git(cwd, ['grep', '--untracked', '-zE', '-e', `(from|import|require|mock)[[:space:](]*['"]([^'"]*/)?${named}(\\.[A-Za-z]+)?['"]`]);
    return unique(hits.stdout.split('\n').flatMap((row) => {
      const cut = row.indexOf('\0');
      if (cut < 0) return [];
      const importer = row.slice(0, cut);
      const specifiers = [...row.slice(cut + 1).matchAll(/['"]([^'"]+)['"]/g)].map((match) => match[1]!);
      return importer !== target && specifiers.some((specifier) => importsTarget(importer, specifier, target)) ? [importer] : [];
    }));
  }
  const hits = await git(cwd, ['grep', '--untracked', '-lzE', '-e', `(import|from|use|mod|include|require|using)[^A-Za-z0-9_].*[^A-Za-z0-9_]${escapeRegExp(stem)}([^A-Za-z0-9_]|$)|(import|from|use|mod)[[:space:]]+${escapeRegExp(stem)}([^A-Za-z0-9_]|$)`]);
  return list(hits.stdout).filter((file) => file !== target && isSource(file));
}

const unique = (items: readonly string[]) => [...new Set(items)].sort();

async function findImpact(context: SkillToolContext, paths?: string[], base?: string): Promise<SkillToolOutcome> {
  let targets = paths;
  if (!targets) {
    const changes = await readChanges(context, base);
    if ('error' in changes) return { ok: false, error: changes.error };
    targets = changes.files.filter(isSource);
    if (!targets.length) return { ok: true, text: 'No changed source files. Pass paths to ask about other files.' };
  }
  const tracked = await git(context.cwd, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
  if (tracked.code) return { ok: false, error: 'not a git checkout' };
  const all = unique(list(tracked.stdout));
  const known = new Set(all);
  // A path the agent got wrong would read as "nothing depends on it".
  const missing = paths?.filter((path) => !known.has(path)) ?? [];
  if (missing.length) return { ok: false, error: `not a file in this checkout: ${missing.join(', ')}` };
  const omitted = targets.slice(40);
  targets = targets.slice(0, 40);

  const lines: string[] = [];
  const direct = new Set<string>(targets.filter(isTest));
  const indirect = new Set<string>();
  const cache = new Map<string, Promise<string[]>>();
  const importers = (file: string) => {
    let found = cache.get(file);
    if (!found) cache.set(file, found = importersOf(context.cwd, file));
    return found;
  };
  for (const target of targets.filter((file) => !isTest(file))) {
    const users = await importers(target);
    const code = users.filter((file) => !isTest(file));
    const stem = withoutExtension(target).split('/').at(-1)!;
    // The same name in another package is another file: match inside the target's own area only.
    const area = target.split('/').slice(0, -1).slice(0, 2).map((part) => `${part}/`).join('');
    const named = stem === 'index' ? [] : all.filter((file) => isTest(file) && (file.startsWith(area) || /^(?:tests?|spec|e2e)\//.test(file)) && new RegExp(`(?:^|/)(?:test_)?${escapeRegExp(stem.replace(/\.[^.]+$/, ''))}(?:[._]test|[._]spec|\\.)`).test(file));
    for (const test of [...users.filter(isTest), ...named]) direct.add(test);
    for (const user of code.slice(0, 15)) for (const test of (await importers(user)).filter(isTest)) indirect.add(test);
    lines.push(`${target}: ${code.length ? `used by ${sample(code, 12)}` : 'no other file imports it directly'}`);
  }
  for (const test of direct) indirect.delete(test);
  if (omitted.length) lines.push(`(${omitted.length} more files not checked; pass them as paths)`);
  const tests = [...direct].filter((file) => known.has(file)).sort();
  lines.push('', tests.length ? `Tests that cover them directly (${tests.length}):` : 'No test covers them directly.', ...tests.slice(0, 25).map((file) => `- ${file}`));
  if (indirect.size) lines.push('', `Tests one step further (${indirect.size}): ${sample([...indirect].sort(), 10)}`);
  const command = await testCommand(context.cwd, tests);
  if (command) lines.push('', `Run: ${command}`);
  lines.push('', 'Static imports only: dynamic loading and strings are not followed.');
  return { ok: true, text: lines.join('\n') };
}

async function testCommand(cwd: string, tests: readonly string[]): Promise<string | undefined> {
  if (!tests.length || tests.length > 25) return undefined;
  const quoted = tests.map((file) => (/[^\w./-]/.test(file) ? `'${file.replace(/'/g, `'\\''`)}'` : file)).join(' ');
  if (tests.every((file) => file.endsWith('.py'))) return `python -m pytest ${quoted}`;
  if (!tests.every((file) => SCRIPT.test(file))) return undefined;
  try {
    const manifest = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
    const has = (name: string) => Boolean(manifest.devDependencies?.[name] ?? manifest.dependencies?.[name]);
    if (has('vitest')) return `npx vitest run ${quoted}`;
    if (has('jest')) return `npx jest ${quoted}`;
  } catch { /* no manifest: name the files only */ }
  return undefined;
}

// ---- trace_history ---------------------------------------------------------

async function traceHistory(context: SkillToolContext, path: string, lines?: string, text?: string): Promise<SkillToolOutcome> {
  const format = '--format=%n%h %as %s';
  const common = ['log', '--no-color', '--no-ext-diff', format];
  const [start, end = start] = lines?.split('-') ?? [];
  const args = lines ? [...common, '-n5', `-L${start},${end}:${path}`]
    : text ? [...common, '-n6', `-S${text}`, '-U2', '-p', '--', path]
      : [...common, '-n12', '--stat=100', '--follow', '--', path];
  const result = await git(context.cwd, args);
  if (result.code) return { ok: false, error: `git log failed: ${result.stderr.trim().split('\n')[0]?.slice(0, 200) || 'timed out'}` };
  const body = result.stdout.split('\n').filter((row) => !/^(?:diff --git|index |--- |\+\+\+ )/.test(row)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!body) return { ok: true, text: text ? `No commit on this branch added or removed that text in ${path}. It may be uncommitted, or the file was renamed.` : `No commit touches ${path} on this branch.` };
  return { ok: true, text: `${lines ? `Lines ${lines} of ${path}` : text ? `Commits that added or removed the text in ${path}` : `Recent commits of ${path}`}, newest first:\n\n${body}` };
}

// ---- use_skill -------------------------------------------------------------

async function useSkill(context: SkillToolContext, name?: string, query?: string): Promise<SkillToolOutcome> {
  const skills = await discoverSkills(context.repoRoot);
  if (name) {
    const wanted = name.replace(/^\//, '').toLowerCase();
    const skill = skills.find((item) => item.name.toLowerCase() === wanted);
    if (skill) {
      const folder = /[\\/]SKILL\.md$/i.test(skill.path) && skill.source !== 'team' ? `\nFiles it refers to are in ${dirname(skill.path)}` : '';
      return { ok: true, text: `# ${skill.name}${folder}\n\n${skill.body.trim()}` };
    }
  }
  const words = (query ?? name ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1);
  const ranked = skills
    .map((skill) => {
      const title = skill.name.toLowerCase();
      const about = (skill.description ?? '').toLowerCase();
      return { skill, score: words.reduce((sum, word) => sum + (title.includes(word) ? 3 : 0) + (about.includes(word) ? 1 : 0), 0) };
    })
    .filter(({ score }) => !words.length || score > 0)
    .sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
  if (!ranked.length) return { ok: true, text: `No skill matches "${query ?? name}". Continue without one.` };
  const rows = ranked.slice(0, words.length ? 6 : 40).map(({ skill }) => `- ${skill.name}: ${(skill.description ?? 'no description').replace(/\s+/g, ' ').slice(0, 160)}`);
  return { ok: true, text: `${name ? `No skill is named "${name}". ` : ''}Load one with its name:\n${rows.join('\n')}` };
}
