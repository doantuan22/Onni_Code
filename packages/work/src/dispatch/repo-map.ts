import { execFile } from 'node:child_process';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { lstat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { globToRegExp, parseScope } from './conflicts.ts';
import { resolveProgram } from '../core/disclaim-spawn.ts';

const exec = promisify(execFile);
const maps = new Map<string, string>();
let parserQueue = Promise.resolve();
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_SOURCE_BYTES = 48 * 1024;
const MAX_FILES = 56;
export const TOKEN_BUDGET = 560;
const MAX_OUTPUT_BYTES = 2_400;
const EXCLUDED = new Set(['node_modules', 'dist', 'build', 'vendor', 'target', 'coverage', 'fixtures', '__fixtures__']);


interface RepoTag {
  relPath: string;
  absPath: string;
  line: number;
  name: string;
  kind: 'def' | 'ref';
  signature?: string;
  isExported?: boolean;
  parent?: string;
}

interface RepoGraph {
  nodes: string[];
}

interface RepoMapEngine {
  parser: {
    initParser(): Promise<void>;
    parseFile(absolutePath: string, relativePath: string): Promise<RepoTag[]>;
    shutdownParser(): void;
  };
  graph: {
    buildImportGraph(tags: RepoTag[], options: { edgeWeightMultiplier(path: string): number }): RepoGraph;
    buildFileGraph(tags: RepoTag[], options: { edgeWeightMultiplier(path: string): number }): RepoGraph;
    computeFileDegrees(graph: RepoGraph): Map<string, unknown>;
  };
  ranking: {
    buildFocusPersonalization(files: string[], graph: RepoGraph): Map<string, number>;
    buildEntrypointPersonalization(files: string[]): Map<string, number>;
    combineRanks(structural: Map<string, number>, graph: RepoGraph): Map<string, number>;
    adjustFileRanks(raw: Map<string, number>, degrees: Map<string, unknown>, files: string[], duplicates: Map<string, unknown>): Map<string, number>;
    rankDefinitions(graph: RepoGraph, ranks: Map<string, number>, focus: Set<string>): { file: string; ident: string; rank: number }[];
  };
  pagerank: { computePageRank(graph: RepoGraph, options: { personalization?: Map<string, number> }): Map<string, number> };
  dedup: { detectDuplicates(files: Map<string, RepoTag[]>): Map<string, unknown> };
  output: { fitToTokenBudget(definitions: unknown[], graph: RepoGraph, ranks: Map<string, number>, tokens: number, focus: string[]): string };
  files: { isTestOrScriptPath(path: string): boolean };
}

let enginePromise: Promise<RepoMapEngine> | undefined;

// The production bundle contains only JavaScript and WASM; mapper is a build dependency.
function loadRepoMapEngine(): Promise<RepoMapEngine> {
  if (enginePromise) return enginePromise;
  enginePromise = import(new URL('../../dist/vendor/repo-map/index.js', import.meta.url).href)
    .catch((error) => { enginePromise = undefined; throw error; });
  return enginePromise;
}

function pathMatchesScope(path: string, scope: string): boolean {
  const normalized = scope.replace(/\\/g, '/').replace(/^\.\//, '');
  if (path === normalized || path.startsWith(`${normalized.replace(/\/?$/, '/')}`)) return true;
  return globToRegExp(normalized).test(path);
}

function eligibleSource(path: string): boolean {
  return /^[A-Za-z0-9_@+./-]{1,220}$/.test(path) &&
    path.split('/').every((part) => part && !part.startsWith('.') && !EXCLUDED.has(part.toLowerCase()));
}

async function trackedSourcePath(root: string, path: string): Promise<string | undefined> {
  if (!eligibleSource(path)) return undefined;
  const parts = path.split('/');
  const absolute = resolve(root, ...parts);
  const fromRoot = relative(root, absolute);
  if (!fromRoot || fromRoot === '..' || fromRoot.startsWith(`..${sep}`)) return undefined;
  let current = root;
  try {
    for (let index = 0; index < parts.length; index += 1) {
      current = join(current, parts[index]!);
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) return undefined;
      if (index === parts.length - 1) {
        if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return undefined;
      } else if (!stat.isDirectory()) return undefined;
    }
  } catch {
    return undefined;
  }
  return absolute;
}

function chooseWorkspaceFiles(files: string[], paths: string[], skipped: Set<string>): string[] {
  const scopes = paths.map((path) => ({ prefix: `${path}/`, pattern: globToRegExp(path) }));
  const candidates = files.filter((file) => !skipped.has(file) && eligibleSource(file) &&
    (!scopes.length || scopes.some(({ prefix, pattern }) => file.startsWith(prefix) || pattern.test(file))));
  if (candidates.length <= MAX_FILES) return candidates;
  // Keep explicitly named files, then sample across Git's sorted index rather than just its first directory.
  const exact = candidates.filter((file) => paths.includes(file));
  const rest = candidates.filter((file) => !paths.includes(file));
  const count = MAX_FILES - exact.length;
  return [...exact, ...Array.from({ length: count }, (_, i) => rest[Math.floor(i * rest.length / count)]!)];
}

function chooseScopedFiles(paths: string[], scopes: string[]): string[] {
  const scoped = paths.filter((path) => scopes.some((scope) => pathMatchesScope(path, scope)));
  if (scoped.length === 0) return [];
  const stems = new Set(scoped.map((path) => basename(path).replace(/\.(?:test|spec)\.[^.]+$/i, '').replace(/\.[^.]+$/, '').toLowerCase()));
  const parents = new Set(scoped.map((path) => dirname(path)));
  return [...paths].sort((left, right) => {
    const rank = (path: string) => [
      Number(!scoped.includes(path)),
      Number(!stems.has(basename(path).replace(/\.(?:test|spec)\.[^.]+$/i, '').replace(/\.[^.]+$/, '').toLowerCase())),
      Number(!parents.has(dirname(path))),
      path,
    ] as const;
    const a = rank(left);
    const b = rank(right);
    return Number(a[0]) - Number(b[0]) || Number(a[1]) - Number(b[1]) || Number(a[2]) - Number(b[2]) || String(a[3]).localeCompare(String(b[3]));
  }).slice(0, MAX_FILES);
}

/** Build a bounded Aider-style symbol map from the worker's clean initial Git tree. */
export async function createAiderRepoMap(
  repoRoot: string, cwd: string, scope: string | undefined, env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const parsed = parseScope(scope);
  if (parsed.state !== 'checked') return undefined;
  return (await enqueueMap(repoRoot, cwd, parsed.tokens, TOKEN_BUDGET, true, env))?.map || undefined;
}

export interface RepoMapResult {
  state: 'ready' | 'unavailable';
  tree_sha?: string;
  dirty_files_skipped?: number;
  bytes: number;
  map: string;
}

export async function workspaceRepoMap(cwd: string | undefined, paths: string[] = [], tokens = TOKEN_BUDGET): Promise<RepoMapResult> {
  const result = cwd ? await enqueueMap(cwd, cwd, paths, tokens, false, process.env) : undefined;
  return result ?? { state: 'unavailable', bytes: 0, map: '' };
}

// Tree-sitter is process-global. Take the Git snapshot after waiting, not before.
function enqueueMap(...args: Parameters<typeof buildMap>): Promise<RepoMapResult | undefined> {
  const pending = parserQueue.then(() => buildMap(...args)).catch(() => undefined);
  parserQueue = pending.then(() => undefined);
  return pending;
}

async function buildMap(
  repoRoot: string, cwd: string, paths: string[], tokens: number, opening: boolean, env: NodeJS.ProcessEnv,
): Promise<RepoMapResult | undefined> {
  const git = process.platform === 'win32' ? 'git.exe' : 'git';
  const pathEnv = env.PATH ?? env.Path ?? process.env.PATH ?? process.env.Path;
  const gitBinary = resolveProgram(git, pathEnv);
  if (!gitBinary) return undefined;
  let files: string[];
  let tree: string;
  let skipped: Set<string>;
  const status = () => exec(gitBinary, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=no'], {
    cwd, timeout: 2_000, maxBuffer: MAX_INDEX_BYTES, windowsHide: true,
    env: { ...env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0' },
  });
  try {
    const [head, tracked, dirty] = await Promise.all([
      exec(gitBinary, ['rev-parse', '--verify', 'HEAD^{tree}'], { cwd, timeout: 1_000, maxBuffer: 1_024, windowsHide: true }),
      exec(gitBinary, ['ls-files', '-z'], {
        cwd, timeout: 2_000, maxBuffer: MAX_INDEX_BYTES, windowsHide: true, encoding: 'buffer',
        env: { ...env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
      }),
      status(),
    ]);
    // A tree-keyed cache must never reuse an uncommitted worktree's symbols.
    if (opening && dirty.stdout) return undefined;
    skipped = new Set(dirty.stdout.split('\0').filter(Boolean).map((record) => record.slice(3)));
    tree = head.stdout.trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree)) return undefined;
    files = (tracked.stdout as Buffer).toString('utf8').split('\0').filter(Boolean)
      .filter((path) => /\.(?:ts|tsx|js|jsx|mts|cts|py|go|rs|java|rb|c|cpp|h|cs|sol)$/i.test(path))
      .filter((path) => !/(?:generated|\.min\.|(?:secret|credential|private.?key))/i.test(path));
  } catch {
    return undefined;
  }
  const result = (map = ''): RepoMapResult => ({
    state: map ? 'ready' : 'unavailable', tree_sha: tree, dirty_files_skipped: skipped.size,
    bytes: Buffer.byteLength(map), map,
  });
  const selected = opening ? chooseScopedFiles(files, paths) : chooseWorkspaceFiles(files, paths, skipped);
  if (selected.length === 0) return result();
  const checked = (await Promise.all(selected.map(async (file) => ({ file, absolute: await trackedSourcePath(cwd, file) }))))
    .filter((entry): entry is { file: string; absolute: string } => entry.absolute !== undefined);
  if (checked.length === 0) return result();
  const mapKey = JSON.stringify([repoRoot, tree, opening, paths, tokens, checked.map(({ file }) => file), '@snevins/repo-mapper@1.5.3']);
  const cached = skipped.size === 0 && maps.get(mapKey);
  if (cached) return result(cached);
  const output = await renderMap();
  if (!output) return result();
  if (skipped.size === 0) {
    if (!opening && (await status()).stdout) return undefined;
    maps.set(mapKey, output);
    if (maps.size > 64) maps.delete(maps.keys().next().value!);
  }
  return result(output);

  async function renderMap(): Promise<string | undefined> {
    const deadline = Date.now() + 2_000;
    const engine = await loadRepoMapEngine();
    const tags: RepoTag[] = [];
    await engine.parser.initParser();
    // Reuse the serialized parser: upstream shutdown drops its handle without deleting WASM memory.
    for (const item of checked) {
      if (Date.now() > deadline) return undefined;
      const parsedTags = await engine.parser.parseFile(item.absolute, item.file);
      // Never include source lines, string literals or comments in navigation data.
      for (const tag of parsedTags) tags.push({ ...tag, signature: `${tag.name} (line ${tag.line})` });
    }
    if (tags.length === 0) return undefined;
    const graphOptions = { edgeWeightMultiplier: (path: string) => engine.files.isTestOrScriptPath(path) ? 0.2 : 1 };
    const imports = engine.graph.buildImportGraph(tags, graphOptions);
    const references = engine.graph.buildFileGraph(tags, graphOptions);
    const names = checked.map((item) => item.file);
    const focus = opening ? names.filter((file) => paths.some((token) => pathMatchesScope(file, token))) : [];
    if (opening && focus.length === 0) return undefined;
    const personalization = opening ? engine.ranking.buildFocusPersonalization(focus, references)
      : engine.ranking.buildEntrypointPersonalization(names);
    const structural = engine.pagerank.computePageRank(imports, { personalization });
    const raw = engine.ranking.combineRanks(structural, references);
    const byFile = new Map<string, RepoTag[]>();
    for (const tag of tags) {
      const group = byFile.get(tag.relPath);
      if (group) group.push(tag);
      else byFile.set(tag.relPath, [tag]);
    }
    const duplicates = engine.dedup.detectDuplicates(byFile);
    const degrees = engine.graph.computeFileDegrees(references);
    const ranks = engine.ranking.adjustFileRanks(raw, degrees, references.nodes, duplicates);
    const definitions = engine.ranking.rankDefinitions(references, ranks, new Set(focus));
    // Upstream excludes focus definitions; isolated scopes otherwise produce only a header.
    if (definitions.length === 0) {
      definitions.push(...tags.filter((tag) => tag.kind === 'def').map((tag) => ({
        file: tag.relPath, ident: tag.name, rank: ranks.get(tag.relPath) ?? 0,
      })).sort((left, right) => right.rank - left.rank || left.file.localeCompare(right.file)));
    }
    const output = engine.output.fitToTokenBudget(definitions, references, ranks, tokens, focus);
    if (!output.includes('\n  ') || Buffer.byteLength(output) > Math.max(MAX_OUTPUT_BYTES, tokens * 4)) return undefined;
    return output;
  }
}
