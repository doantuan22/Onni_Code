import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { posixPath } from '../test-fixtures/posix-path.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';

/** The graph-workflow routes (spec 2026-09-30-workflow-node-editor, phase 1b). */
describe('the workflow graph API', () => {
  let repoRoot: string;
  let store: RunStore;

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'onni-graph-api-'));
    mkdirSync(join(repoRoot, '.ai/onni'), { recursive: true });
    store = RunStore.open(join(repoRoot, '.ai/onni'));
  });
  afterEach(() => {
    store.flush();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  const app = () => createApp({ repoRoot, store, manager: {} as RunManager, version: 'test' });
  const post = (path: string, body: unknown) =>
    apiRequest(app(), path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  const GRAPH = {
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'work', type: 'agent', prompt: '{{task}}' },
      { id: 'review', type: 'agent', skill: 'code-review', verdicts: ['approve', 'changes'] },
      { id: 'tests', type: 'check', command: 'npm test' },
    ],
    edges: [
      { from: 'start', to: 'work' },
      { from: 'work', to: 'review' },
      { from: 'review.approve', to: 'tests' },
    ],
    layout: { work: { x: 10, y: 20 } },
  };

  it('saves a version: 2 file (409 without overwrite), and the catalog loads it back', async () => {
    const created = await post('/api/v1/workflows/graph', { name: 'Review Flow', graph: GRAPH });
    expect(created.status).toBe(201);
    const { path } = (await created.json()) as { path: string };
    expect(posixPath(path).endsWith('.ai/onni/workflows/review-flow.yaml')).toBe(true);
    expect(parseYaml(readFileSync(path, 'utf8'))).toMatchObject({ version: 2, name: 'Review Flow', layout: GRAPH.layout });

    const again = await post('/api/v1/workflows/graph', { name: 'Review Flow', graph: GRAPH });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ exists: true });
    expect((await post('/api/v1/workflows/graph', { name: 'Review Flow', graph: GRAPH, overwrite: true })).status).toBe(201);

    const catalog = (await (await apiRequest(app(), '/api/v1/workflows')).json()) as {
      workflows: { name: string; steps: { id: string }[]; graph?: unknown }[];
    };
    const loaded = catalog.workflows.find((w) => w.name === 'Review Flow');
    expect(loaded?.steps.map((s) => s.id)).toEqual(['work', 'review', 'tests']);
    expect(loaded?.graph).toMatchObject({ nodes: GRAPH.nodes, edges: GRAPH.edges });
  });

  it('refuses to save an unsound graph', async () => {
    const res = await post('/api/v1/workflows/graph', { name: 'bad', graph: { ...GRAPH, nodes: GRAPH.nodes.slice(1) } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/exactly one start node/);
  });

  it('parses pasted v2 YAML into steps + graph, and v1 YAML exactly as before', async () => {
    const v2 = await post('/api/v1/workflows/parse', { yaml: stringifyYaml({ version: 2, name: 'g', ...GRAPH }) });
    expect(v2.status).toBe(200);
    const body = (await v2.json()) as { steps: { id: string }[]; graph?: unknown };
    expect(body.steps.map((s) => s.id)).toEqual(['work', 'review', 'tests']);
    expect(body.graph).toBeDefined();

    const v1 = await post('/api/v1/workflows/parse', { yaml: 'name: s\nskills: [a, b]\n' });
    expect(await v1.json()).toEqual({
      name: 's',
      steps: [
        { id: 'a', name: 'a', skill: 'a', prompt: '{{task}}' },
        { id: 'b', name: 'b', skill: 'b', prompt: '{{task}}' },
      ],
    });
  });

  it('keeps working when .ai/onni is a symlinked directory and leaves no temp files behind', async () => {
    const external = mkdtempSync(join(tmpdir(), 'onni-external-data-'));
    try {
      rmSync(join(repoRoot, '.ai/onni'), { recursive: true, force: true });
      symlinkSync(external, join(repoRoot, '.ai/onni'), process.platform === 'win32' ? 'junction' : 'dir');
      const created = await post('/api/v1/workflows', {
        name: 'Linked Chain',
        skills: ['review'],
      });
      expect(created.status).toBe(201);
      const graphCreated = await post('/api/v1/workflows/graph', {
        name: 'Linked Graph',
        graph: GRAPH,
      });
      expect(graphCreated.status).toBe(201);

      const workflowFiles = readdirSync(join(external, 'workflows'));
      expect(workflowFiles.some((name) => name.endsWith('.tmp'))).toBe(false);

      const del = await apiRequest(app(), '/api/v1/workflows/Linked%20Chain', { method: 'DELETE' });
      expect(del.status).toBe(200);
    } finally {
      rmSync(external, { recursive: true, force: true });
    }
  });

  it('refuses a symlink as the workflow file itself on save and delete', async () => {
    const outside = join(repoRoot, 'outside.yaml');
    writeFileSync(outside, 'name: Trap\nskills: [a]\n', 'utf8');
    const wfDir = join(repoRoot, '.ai/onni/workflows');
    mkdirSync(wfDir, { recursive: true });
    const linkPath = join(wfDir, 'trap.yaml');
    try {
      symlinkSync(outside, linkPath, 'file');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return;
      throw error;
    }

    const createRes = await post('/api/v1/workflows', { name: 'Trap', skills: ['b'] });
    expect(createRes.status).toBe(400);
    const overwriteRes = await post('/api/v1/workflows', { name: 'Trap', skills: ['b'], overwrite: true });
    expect(overwriteRes.status).toBe(400);
    const graphRes = await post('/api/v1/workflows/graph', { name: 'Trap', graph: GRAPH, overwrite: true });
    expect(graphRes.status).toBe(400);
    expect(readFileSync(outside, 'utf8')).toBe('name: Trap\nskills: [a]\n');
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);

    const delRes = await apiRequest(app(), '/api/v1/workflows/Trap', { method: 'DELETE' });
    expect(delRes.status).toBe(400);
    expect(readFileSync(outside, 'utf8')).toBe('name: Trap\nskills: [a]\n');
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
  });
});
