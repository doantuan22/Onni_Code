import '@xyflow/react/dist/style.css'

import { Background, BackgroundVariant, Controls, MarkerType, ReactFlow, type Edge, type Node, type NodeProps } from '@xyflow/react'
import { useMemo } from 'react'

import type { WorkflowGraph, WorkflowGraphNode } from '@onni/api-client'
import { useTheme } from '@/components/theme-provider'
import { loopEdges, portsOf, portTone, targetOf } from '@/lib/workflow-graph'

import { backLanes, edgeStyle, edgeTypes, GraphNodeView } from '../workflow-graph/graph-node'

type PreviewData = { node: WorkflowGraphNode; wired: string[] }

function PreviewNode({ data }: NodeProps<Node<PreviewData>>) {
  return <GraphNodeView node={data.node} wired={data.wired} connectable={false} />
}

const nodeTypes = { preview: PreviewNode }

/** A read-only drawing of the workflow the YAML describes. */
export function WorkflowPreview({ graph }: { graph: WorkflowGraph }) {
  const { resolvedTheme } = useTheme()
  const nodes: Node<PreviewData>[] = useMemo(
    () =>
      graph.nodes.map((n) => ({
        id: n.id,
        type: 'preview',
        position: graph.layout?.[n.id] ?? { x: 0, y: 0 },
        data: { node: n, wired: portsOf(n).filter((p) => targetOf(graph, n.id, p) !== undefined) },
      })),
    [graph],
  )
  const edges: Edge[] = useMemo(() => {
    const loops = loopEdges(graph)
    const lanes = backLanes(graph, loops)
    return graph.nodes.flatMap((n) =>
      portsOf(n).flatMap((port) => {
        const to = targetOf(graph, n.id, port)
        if (!to) return []
        const key = `${n.id}.${port}->${to}`
        // Dashed = a real way back (a loop); a leftward edge is only the walk wrapping to a new row.
        const back = loops.has(key)
        const leftward = (graph.layout?.[to]?.x ?? 0) <= (graph.layout?.[n.id]?.x ?? 0)
        const style = edgeStyle({ tone: portTone(n, port), back })
        return [
          {
            id: key,
            source: n.id,
            sourceHandle: port,
            target: to,
            type: back || leftward || lanes.has(key) ? 'lane' : 'default',
            ...(lanes.has(key) ? { data: { lane: lanes.get(key) } } : {}),
            style,
            markerEnd: { type: MarkerType.ArrowClosed, color: style.stroke, width: 14, height: 14 },
          },
        ]
      }),
    )
  }, [graph])

  // Remounted per node set, so `fitView` frames a rewritten workflow instead of the old one.
  return (
    <ReactFlow
      key={graph.nodes.map((n) => n.id).join(' ')}
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      nodesDraggable={false}
      nodesConnectable={false}
      elementsSelectable={false}
      fitView
      fitViewOptions={{ padding: 0.2, maxZoom: 1.2 }}
      minZoom={0.2}
      colorMode={resolvedTheme === 'light' ? 'light' : 'dark'}
      proOptions={{ hideAttribution: true }}
    >
      <Background variant={BackgroundVariant.Dots} gap={20} size={1} />
      <Controls showInteractive={false} position="bottom-left" />
    </ReactFlow>
  )
}
