import type { WorkflowStepDef } from './types.ts';

/**
 * The walk behind every task: a step list compiled to typed nodes joined by edges from a node's
 * named output port. Internal only — the built-in task, a skill chain and a dispatched worker are
 * all step lists, and nothing outside this engine names a node.
 *
 * `check.onFail {retry, max}` is why this is a walk and not a loop over an array: the failing check
 * goes back through a `loop` node whose per-run counter never resets, which keeps a run finite.
 */

type AgentNode = Omit<WorkflowStepDef, 'command' | 'onFail' | 'secrets'> & { type: 'agent' };
type CheckNode = Omit<WorkflowStepDef, 'command' | 'onFail'> & {
  type: 'check';
  command: string;
  /** Only these non-zero exits are eligible for an `onFail` retry. */
  retryOn?: number[];
};
export type GraphNode =
  | { id: string; name?: string; type: 'start' }
  | { id: string; name?: string; type: 'end' }
  | { id: string; name?: string; type: 'loop'; max: number }
  | AgentNode
  | CheckNode;

/** A node the walk runs — everything but the structural start / end / loop. */
export type ExecutableNode = AgentNode | CheckNode;

export interface GraphEdge {
  node: string;
  port: string;
  to: string;
}

export interface WorkflowGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

/** Ports that end the run as `failed` when nothing is wired to them; every other one succeeds. */
const FAILURE_PORTS = new Set(['failed', 'fail', 'exhausted']);

/** The edge wired to `node.port`, if any. */
export function edgeFrom(graph: WorkflowGraph, node: string, port: string): GraphEdge | undefined {
  return graph.edges.find((e) => e.node === node && e.port === port);
}

export function isExecutableNode(n: GraphNode): n is ExecutableNode {
  return n.type === 'agent' || n.type === 'check';
}

/** Node ids on the path from `from` forward to (and including) `to` — the rail rows a retry re-runs. */
export function loopBodyIds(graph: WorkflowGraph, from: string, to: string): ReadonlySet<string> {
  const ids = new Set<string>([from]);
  const queue = [from];
  while (queue.length) {
    const id = queue.shift() as string;
    if (id === to) continue;
    for (const edge of graph.edges) {
      if (edge.node !== id || ids.has(edge.to)) continue;
      ids.add(edge.to);
      queue.push(edge.to);
    }
  }
  return ids;
}

export function nodeToStep(node: ExecutableNode): WorkflowStepDef {
  const { type, ...rest } = node;
  void type;
  return rest;
}

/** A step list as a graph: each step leads to the next, and a check's `onFail` becomes
 *  `check.fail → loop(max) → retry target`. */
export function compileV1(steps: readonly WorkflowStepDef[]): WorkflowGraph {
  const edges: GraphEdge[] = [];
  const used = new Set(steps.map((s) => s.id));
  // A step id is any string — `start`, `end`, `lint.fix` — so the structural nodes take ids no step uses.
  const fresh = (base: string) => {
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    return id;
  };
  const startId = fresh('start');
  const endId = fresh('end');
  const nodes: GraphNode[] = [{ id: startId, type: 'start' }];
  let from = { node: startId, port: 'next' };
  for (const s of steps) {
    const { onFail, command, ...rest } = s;
    nodes.push(
      command
        ? { ...rest, type: 'check', command, ...(onFail?.retryOn ? { retryOn: onFail.retryOn } : {}) }
        : { ...rest, type: 'agent' },
    );
    edges.push({ ...from, to: s.id });
    from = { node: s.id, port: command ? 'pass' : 'done' };
    if (command && onFail) {
      const loopId = fresh(`${s.id}-retry`);
      nodes.push({ id: loopId, type: 'loop', max: onFail.max });
      edges.push({ node: s.id, port: 'fail', to: loopId }, { node: loopId, port: 'repeat', to: onFail.retry });
    }
  }
  nodes.push({ id: endId, type: 'end' });
  edges.push({ ...from, to: endId });
  return { nodes, edges };
}

export interface GraphTransition {
  from: string;
  port: string;
  to: string | null;
}

export type GraphStepResult =
  | { kind: 'node'; node: ExecutableNode; transitions: GraphTransition[] }
  | { kind: 'end'; status: 'success' | 'failed'; transitions: GraphTransition[] };

/**
 * Follow `from.port` to the next executable node, resolving `loop` nodes on the way (each visit
 * bumps that loop's counter in `loopCounts`; `repeat` while the counter is within `max`, else
 * `exhausted`). An unwired port ends the run — `failed` for failure ports, else `success`.
 * Pure apart from `loopCounts`, which the caller owns for the whole run.
 */
export function advance(
  graph: WorkflowGraph,
  from: string,
  port: string,
  loopCounts: Map<string, number>,
): GraphStepResult {
  const transitions: GraphTransition[] = [];
  let cur = from;
  let curPort = port;
  for (;;) {
    const edge = edgeFrom(graph, cur, curPort);
    transitions.push({ from: cur, port: curPort, to: edge?.to ?? null });
    if (!edge) return { kind: 'end', status: FAILURE_PORTS.has(curPort) ? 'failed' : 'success', transitions };
    const node = graph.nodes.find((n) => n.id === edge.to);
    if (node?.type === 'end') return { kind: 'end', status: 'success', transitions };
    if (node?.type === 'loop') {
      const count = (loopCounts.get(node.id) ?? 0) + 1;
      loopCounts.set(node.id, count);
      cur = node.id;
      curPort = count <= node.max ? 'repeat' : 'exhausted';
      continue;
    }
    if (!node || node.type === 'start') return { kind: 'end', status: 'failed', transitions };
    return { kind: 'node', node, transitions };
  }
}

/** First executable node after `start`. */
export function enterGraph(graph: WorkflowGraph, loopCounts: Map<string, number>): GraphStepResult {
  const start = graph.nodes.find((n) => n.type === 'start');
  if (!start) return { kind: 'end', status: 'failed', transitions: [] };
  return advance(graph, start.id, 'next', loopCounts);
}

/** Whether an agent node is the run's interactive tail: its `done` ends the run. */
export function isTerminalAgent(graph: WorkflowGraph, nodeId: string): boolean {
  const edge = edgeFrom(graph, nodeId, 'done');
  return !edge || graph.nodes.find((n) => n.id === edge.to)?.type === 'end';
}
