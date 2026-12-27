import { describe, expect, it } from 'vitest'
import type { ApiRun } from '@onni/api-client'

import { buildActivityGraph, NODE_HEIGHT, NODE_WIDTH, type ActivityNodeSpec } from '@/lib/activity-graph'
import { afterRoute, assignRoute, roundedPath, type Point } from '@/lib/activity-graph-routing'

const run = (over: Record<string, unknown>): ApiRun =>
  ({ id: 'r', title: 'task', status: 'running', createdAt: '2026-11-02T10:00:00Z', steps: [], workflow: 'w', task: 't', ...over }) as unknown as ApiRun

const MANAGER = run({ id: 'm', roster: { manager: { runner: 'claude' }, workers: [] }, dispatch: { rootRunId: 'm' } })
const worker = (n: number, dispatch: Record<string, unknown> = {}) =>
  run({ id: `w${n}`, title: `worker ${n}`, createdAt: `2026-11-02T10:00:${String(n).padStart(2, '0')}Z`, dispatch: { rootRunId: 'm', parentRunId: 'm', ...dispatch } })

/** Does the axis-aligned segment pass through the inside of the card? Touching a side is a port. */
function crosses([ax, ay]: Point, [bx, by]: Point, card: ActivityNodeSpec): boolean {
  const { x, y } = card.position
  return Math.max(ax, bx) > x && Math.min(ax, bx) < x + NODE_WIDTH && Math.max(ay, by) > y && Math.min(ay, by) < y + NODE_HEIGHT
}

function wires(runs: ApiRun[]) {
  const graph = buildActivityGraph(runs, 'm')
  const node = new Map(graph.nodes.map((n) => [n.id, n]))
  return {
    graph,
    routes: graph.edges.flatMap((edge) => {
      if (edge.kind === 'report') return []
      const s = node.get(edge.source)!.position
      const t = node.get(edge.target)!.position
      if (edge.kind === 'after') {
        return [{ edge, points: afterRoute(s.x + NODE_WIDTH, s.y + NODE_HEIGHT / 2, t.x + NODE_WIDTH / 2, t.y) }]
      }
      const depth = edge.source === 'm' ? 1 : 2
      const { trunk, stub } = assignRoute(s.x + NODE_WIDTH / 2, s.y + NODE_HEIGHT, t.x, t.y + NODE_HEIGHT / 2, depth)
      return [{ edge, points: [...trunk, ...stub] }]
    }),
  }
}

describe('activity graph wiring', () => {
  it.each([1, 2, 3, 5, 9, 12])('keeps every wire out of every card with %i workers and ordering between them', (count) => {
    const runs = [MANAGER, ...Array.from({ length: count }, (_, i) => worker(i + 1, i > 0 ? { after: ['w1', `w${i}`] } : {}))]
    const { graph, routes } = wires(runs)
    for (const { edge, points } of routes) {
      for (let i = 1; i < points.length; i++) {
        const hit = graph.nodes.find((card) => crosses(points[i - 1]!, points[i]!, card))
        expect(hit?.id, `${edge.id} segment ${i}`).toBeUndefined()
      }
    }
  })

  it('keeps a second generation out of every card too', () => {
    const runs = [MANAGER, ...[1, 2, 3, 4, 5, 6].map((n) => worker(n)), worker(7, { parentRunId: 'w2' }), worker(8, { parentRunId: 'w6' })]
    const { graph, routes } = wires(runs)
    for (const { edge, points } of routes) {
      for (let i = 1; i < points.length; i++) {
        expect(graph.nodes.find((card) => crosses(points[i - 1]!, points[i]!, card))?.id, `${edge.id} segment ${i}`).toBeUndefined()
      }
    }
  })

  it('routes assignments and ordering from the collapsed group without crossing cards', () => {
    const failed = Array.from({ length: 8 }, (_, i) => ({ ...worker(i + 1), status: 'failed' as const }))
    const live = [9, 10, 11, 12, 13].map((i) => worker(i, { after: ['w1', 'w2'] }))
    const { graph, routes } = wires([MANAGER, ...failed, ...live, worker(14, { parentRunId: 'w3' })])
    const group = graph.nodes.find((n) => n.kind === 'group')!
    expect(routes.filter(({ edge }) => edge.source === group.id)).toHaveLength(6)
    for (const { edge, points } of routes) {
      for (let i = 1; i < points.length; i++) {
        expect(graph.nodes.find((card) => crosses(points[i - 1]!, points[i]!, card))?.id, `${edge.id} segment ${i}`).toBeUndefined()
      }
    }
  })

  it('gives each column exactly one trunk, shared by its rows, including a short last row', () => {
    const { graph } = wires([MANAGER, ...Array.from({ length: 9 }, (_, i) => worker(i + 1))])
    const columns = new Set(graph.nodes.filter((n) => n.role === 'worker').map((n) => n.position.x))
    expect(columns.size).toBe(4)
  })

  it('draws a straight run without inventing corners', () => {
    expect(roundedPath([[0, 0], [0, 10], [0, 40]])).toBe('M 0,0 L 0,40')
  })
})
