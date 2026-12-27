import '@xyflow/react/dist/style.css'
import './activity-graph.css'

import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from '@xyflow/react'
import {
  BanIcon,
  BotIcon,
  CheckCircle2Icon,
  ClockIcon,
  CornerDownRightIcon,
  CrownIcon,
  ExternalLinkIcon,
  Loader2Icon,
  MaximizeIcon,
  MessageCircleQuestionIcon,
  RadioIcon,
  ShieldAlertIcon,
  UsersIcon,
  XCircleIcon,
  type LucideIcon,
} from 'lucide-react'
import { memo, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'

import { useRuns } from '@/api/queries'
import type { ApiRun } from '@onni/api-client'
import { CenteredState } from '@/components/centered-state'
import { Button } from '@/components/ui/button'
import { useTheme } from '@/components/theme-provider'
import {
  buildActivityGraph,
  NODE_HEIGHT,
  NODE_WIDTH,
  OUTCOMES,
  rootOf,
  type ActivityEdgeSpec,
  type ActivityGraph,
  type ActivityNodeSpec,
  type ActivityState,
} from '@/lib/activity-graph'
import { afterRoute, assignRoute, roundedPath } from '@/lib/activity-graph-routing'
import { useI18n } from '@/lib/i18n'
import { Link } from '@/lib/project-router'
import { formatCost } from '@/lib/tasks-table'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'

import { FloatingPanel } from './floating-panel'

/**
 * The Activity view of the task Graph tab (P9): who works on what, right now.
 *
 * One source of truth — the run records the sidebar reads, patched live by SSE — folded by
 * `lib/activity-graph.ts`. This file only draws: a card per agent (icon, model, state with an
 * icon so colour is never the only signal, current line, elapsed, cost), assign edges
 * (manager → worker) and report edges (worker → manager) that move while something flows, a
 * deterministic grid layout, fit-to-view that stops once the user pans, and a details panel.
 */

const STATE_META: Record<ActivityState, { icon: LucideIcon; label: string; tone: string; spin?: boolean }> = {
  queued: { icon: ClockIcon, label: 'Queued', tone: 'text-muted-foreground border-border' },
  running: { icon: Loader2Icon, label: 'Working', tone: 'text-primary border-primary/60', spin: true },
  monitoring: { icon: RadioIcon, label: 'Waiting for workers', tone: 'text-primary border-primary/50' },
  asking: { icon: MessageCircleQuestionIcon, label: 'Needs you', tone: 'text-warning border-warning/60' },
  done: { icon: CheckCircle2Icon, label: 'Done', tone: 'text-success border-success/50' },
  failed: { icon: XCircleIcon, label: 'Failed', tone: 'text-danger border-danger/60' },
  blocked: { icon: ShieldAlertIcon, label: 'Blocked by permission', tone: 'text-danger border-danger/60' },
  cancelled: { icon: BanIcon, label: 'Cancelled', tone: 'text-muted-foreground border-border' },
}

type CardData = { spec: ActivityNodeSpec; fresh: boolean; onExpand?: () => void }

function Elapsed({ startedAt, finishedAt }: { startedAt?: string; finishedAt?: string }) {
  const live = startedAt !== undefined && finishedAt === undefined
  // One timer per RUNNING card only: finished cards never tick.
  const now = useNow(1000, live)
  if (!startedAt) return null
  const end = finishedAt ? Date.parse(finishedAt) : now
  const seconds = Math.max(0, Math.round((end - Date.parse(startedAt)) / 1000))
  const text = seconds >= 3600 ? `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m` : seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`
  return <span className="tabular-nums">{text}</span>
}

/**
 * Four invisible anchors, one per side, so the two kinds of wire never share a port: an assignment
 * leaves the parent's bottom and enters the worker's left; an ordering wire leaves the right and
 * enters the top.
 */
const handles = (
  <>
    <Handle id="assign-out" type="source" position={Position.Bottom} className="!size-1 !border-0 !bg-transparent" isConnectable={false} />
    <Handle id="assign-in" type="target" position={Position.Left} className="!size-1 !border-0 !bg-transparent" isConnectable={false} />
    <Handle id="after-out" type="source" position={Position.Right} className="!size-1 !border-0 !bg-transparent" isConnectable={false} />
    <Handle id="after-in" type="target" position={Position.Top} className="!size-1 !border-0 !bg-transparent" isConnectable={false} />
  </>
)

const ActivityCard = memo(function ActivityCard({ data }: NodeProps<Node<CardData>>) {
  const { t } = useI18n()
  const { spec, fresh, onExpand } = data
  const meta = STATE_META[spec.state]
  if (spec.kind === 'group') {
    return (
      <div
        data-slot="activity-node"
        data-state={spec.state}
        style={{ width: NODE_WIDTH, height: NODE_HEIGHT }}
        className={cn('activity-node flex flex-col items-center justify-center gap-1.5 rounded-md border border-dashed bg-card/70 px-2 text-center', meta.tone)}
      >
        {handles}
        <div className="flex items-center gap-2">
          <UsersIcon className="size-4" aria-hidden="true" />
          <span className="text-[13px] font-medium text-foreground">{t('{count} finished workers', { count: spec.count ?? 0 })}</span>
        </div>
        <div className="flex flex-wrap justify-center gap-x-3 text-[11px] leading-4 tabular-nums">
          {OUTCOMES.map((state) => {
            const count = spec.outcomes?.[state]
            return count ? <span key={state} className={STATE_META[state].tone}>{count} {t(STATE_META[state].label)}</span> : null
          })}
        </div>
        <Button type="button" size="sm" variant="outline" className="nodrag nopan h-7" onClick={onExpand}>
          {t('Show all')}
        </Button>
      </div>
    )
  }
  const Icon = meta.icon
  const manager = spec.role === 'manager'
  return (
    <div
      data-slot="activity-node"
      data-state={spec.state}
      data-fresh={fresh ? 'true' : undefined}
      data-role={spec.role}
      title={`${spec.title} · ${t(meta.label)}`}
      style={{ width: NODE_WIDTH, height: NODE_HEIGHT }}
      className={cn(
        'activity-node flex flex-col gap-1.5 rounded-md border bg-card px-3.5 py-3 text-left shadow-sm',
        meta.tone,
        manager && 'ring-2 ring-primary/35',
      )}
    >
      {handles}
      <div className="flex items-center gap-2">
        {manager ? <CrownIcon className="size-4 shrink-0 text-primary" aria-label={t('manager')} /> : <BotIcon className="size-4 shrink-0 text-soft-foreground" aria-hidden="true" />}
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] font-semibold text-foreground">
          {spec.runner}
          {spec.model ? <span className="font-normal text-muted-foreground"> · {spec.model}</span> : null}
        </span>
        <span className={cn('inline-flex shrink-0 items-center gap-1 rounded-sm border px-1.5 py-px text-[10px] font-medium', meta.tone)}>
          <Icon className={cn('size-3', meta.spin && 'motion-safe:animate-spin')} aria-hidden="true" />
          {t(meta.label)}
        </span>
      </div>
      <p className="truncate text-[13px] font-medium text-foreground">{spec.title}</p>
      <p className="line-clamp-2 min-h-[2.2em] text-[11.5px] leading-snug text-muted-foreground">{t(spec.line)}</p>
      <div className="mt-auto flex items-center gap-3 text-[11px] text-soft-foreground">
        <Elapsed startedAt={spec.startedAt} finishedAt={spec.finishedAt} />
        {spec.costUsd !== undefined && spec.costUsd > 0 ? <span className="tabular-nums">{formatCost(spec.costUsd)}</span> : null}
        {spec.tokens ? <span className="tabular-nums">{Intl.NumberFormat('en', { notation: 'compact' }).format(spec.tokens)} tok</span> : null}
        {spec.after ? (
          <span data-slot="activity-after" title={spec.after.join('\n')} className="ml-auto inline-flex shrink-0 items-center gap-1">
            <CornerDownRightIcon className="size-3" aria-hidden="true" />
            {t('After {count}', { count: spec.after.length })}
          </span>
        ) : null}
      </div>
    </div>
  )
})

const nodeTypes = { activity: ActivityCard }

type ActivityEdgeData = {
  kind: 'assign' | 'after'
  /** Generation of the target, which picks its trunk lane. */
  depth: number
  /** Set while this wire is the one to follow (flowing or focused); otherwise the trunk is neutral. */
  trunkTone?: string
}

const EDGE_HANDLES = {
  assign: { sourceHandle: 'assign-out', targetHandle: 'assign-in' },
  after: { sourceHandle: 'after-out', targetHandle: 'after-in' },
} as const

/** Opaque on purpose: wires sharing a trunk must paint as one line, and translucency would stack. */
const TRUNK_NEUTRAL = 'color-mix(in srgb, var(--muted-foreground) 42%, var(--background))'

/**
 * One wire, routed by `lib/activity-graph-routing.ts`. An assignment is drawn in two pieces: the
 * shared bus and trunk, and the stub that is this worker's own — the stub alone is coloured, dashed,
 * arrowed and hoverable.
 */
const ActivityEdge = memo(function ActivityEdge({ id, sourceX, sourceY, targetX, targetY, markerStart, markerEnd, style, data }: EdgeProps) {
  const { kind = 'assign', depth = 1, trunkTone } = (data ?? {}) as Partial<ActivityEdgeData>
  const route = kind === 'assign' ? assignRoute(sourceX, sourceY, targetX, targetY, depth) : null
  return (
    <>
      {route ? (
        <path
          data-slot="activity-trunk"
          d={roundedPath(route.trunk)}
          fill="none"
          stroke={trunkTone ?? TRUNK_NEUTRAL}
          strokeWidth={trunkTone ? 2 : 1.5}
          pointerEvents="none"
        />
      ) : null}
      <BaseEdge
        id={id}
        path={roundedPath(route ? route.stub : afterRoute(sourceX, sourceY, targetX, targetY))}
        markerStart={markerStart}
        markerEnd={markerEnd}
        style={style}
        interactionWidth={16}
      />
    </>
  )
})

const edgeTypes = { activity: ActivityEdge }

/**
 * Edges drawn from the run's edge specs, with three decisions made here rather than in the model:
 *
 *  - **A report rides its assignment.** One wire per pair: violet into the worker while it works,
 *    then the worker's own tone with the arrow pointing back once the result is in.
 *  - **Ordering wires are asked for.** The card says "After N"; the wire itself appears only for the
 *    hovered or selected task, because all of them at once is what made the map unreadable.
 *  - **What to follow is on top.** A flowing or focused wire lights its whole route and paints above
 *    the neutral ones.
 */
function activityEdges(graph: ActivityGraph, selectedId: string | null, hoveredId: string | null): Edge[] {
  const stateOf = new Map(graph.nodes.map((node) => [node.id, node.state] as const))
  const parentOf = new Map(graph.edges.filter((e) => e.kind === 'assign').map((e) => [e.target, e.source] as const))
  const depthOf = (id: string): number => {
    const seen = new Set<string>()
    let depth = 0
    for (let at = parentOf.get(id); at !== undefined && !seen.has(at); at = parentOf.get(at)) {
      seen.add(at)
      depth += 1
    }
    return depth
  }
  const returned = new Map<string, boolean>()
  for (const edge of graph.edges) {
    if (edge.kind === 'report') returned.set(edge.source, (returned.get(edge.source) ?? false) || edge.active)
  }
  const focusId = hoveredId ?? selectedId

  return graph.edges.flatMap((spec) => {
    if (spec.kind === 'report') return []
    const ordering = spec.kind === 'after'
    const touches = focusId === spec.source || focusId === spec.target
    if (ordering && !touches) return []
    const answered = !ordering && returned.has(spec.target)
    const workerState = stateOf.get(spec.target)
    const tone = ordering
      ? 'var(--foreground)'
      : !answered
        ? 'var(--primary)'
        : workerState === 'failed' || workerState === 'blocked'
          ? 'var(--danger)'
          : workerState === 'cancelled'
            ? 'var(--muted-foreground)'
            : 'var(--success)'
    const flowing = answered ? (returned.get(spec.target) ?? false) : spec.active
    // Focus on a worker follows its route; focus on the manager is every route, so none stands out.
    const followed = !ordering && focusId === spec.target
    const dimmed = selectedId !== null && selectedId !== spec.source && selectedId !== spec.target && !followed
    return [
      {
        id: spec.id,
        source: spec.source,
        target: spec.target,
        type: 'activity',
        zIndex: ordering || followed ? 3 : flowing ? (answered ? 1 : 2) : 0,
        ...EDGE_HANDLES[ordering ? 'after' : 'assign'],
        className: cn('activity-edge', flowing && (answered ? 'activity-edge-return' : 'activity-edge-flow')),
        data: {
          kind: ordering ? 'after' : 'assign',
          depth: depthOf(spec.target),
          ...(followed || flowing ? { trunkTone: tone } : {}),
        } satisfies ActivityEdgeData,
        style: {
          stroke: tone,
          // Width lives in a custom property so :hover can thicken it: an inline strokeWidth
          // beat the stylesheet rule and the hover never showed. The unit must be in the value,
          // or the hover's calc(number + px) is invalid and the stroke falls back to 1px.
          '--edge-w': `${flowing || followed ? 2 : 1.5}px`,
          opacity: dimmed ? 0.2 : 1,
          strokeDasharray: answered ? '4 3' : ordering ? '2 5' : undefined,
        } as CSSProperties,
        ...(answered
          ? { markerStart: { type: MarkerType.ArrowClosed, color: tone, width: 11, height: 11 } }
          : { markerEnd: { type: MarkerType.ArrowClosed, color: tone, width: 12, height: 12 } }),
      },
    ]
  })
}

/** Keep each node data object identical between renders unless something about it changed. */
function useStableNodes(specs: ActivityNodeSpec[], onExpand: () => void): Node<CardData>[] {
  const previous = useRef(new Map<string, { key: string; node: Node<CardData> }>())
  const seen = useRef(new Set<string>())
  return useMemo(() => {
    const next = new Map<string, { key: string; node: Node<CardData> }>()
    const nodes = specs.map((spec) => {
      const key = JSON.stringify(spec)
      const old = previous.current.get(spec.id)
      if (old && old.key === key) {
        next.set(spec.id, old)
        return old.node
      }
      const fresh = seen.current.has(spec.id) // changed after first paint → play the state effect
      seen.current.add(spec.id)
      const node: Node<CardData> = {
        id: spec.id,
        type: 'activity',
        position: spec.position,
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
        draggable: false,
        connectable: false,
        data: { spec, fresh, ...(spec.kind === 'group' ? { onExpand } : {}) },
      }
      next.set(spec.id, { key, node })
      return node
    })
    previous.current = next
    return nodes
  }, [specs, onExpand])
}

/** The Activity graph with its own xyflow context (the task Graph tab may embed it anywhere). */
export function ActivityGraph({ run }: { run: ApiRun }) {
  return (
    <ReactFlowProvider>
      <ActivityGraphView run={run} />
    </ReactFlowProvider>
  )
}

const ACTIVITY_FIT_VIEW_OPTIONS = { padding: 0.2, maxZoom: 1.1 } as const
const REPORT_FLOW_WINDOW_MS = 12_000

/** Tracks `document.hidden` via `visibilitychange` so infinite graph animations pause in background tabs. */
function useDocumentHidden(): boolean {
  const [hidden, setHidden] = useState(() => (typeof document !== 'undefined' ? document.hidden : false))
  useEffect(() => {
    const onVisibility = () => setHidden(document.hidden)
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])
  return hidden
}

function ActivityGraphView({ run }: { run: ApiRun }) {
  const { t } = useI18n()
  const { resolvedTheme } = useTheme()
  const hidden = useDocumentHidden()
  const runs = useRuns()
  const rf = useReactFlow()
  const rfRef = useRef(rf)
  rfRef.current = rf
  const rootId = rootOf(run)
  const [collapse, setCollapse] = useState(true)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const userMoved = useRef(false)

  const latestFinishAt = useMemo(() => {
    let latest = 0
    for (const entry of runs.data ?? [run]) {
      if (rootOf(entry) !== rootId || !entry.finishedAt) continue
      const ts = Date.parse(entry.finishedAt)
      if (Number.isFinite(ts) && ts > latest) latest = ts
    }
    return latest
  }, [runs.data, run, rootId])
  const hasRecentFinish = latestFinishAt > 0 && Date.now() - latestFinishAt < REPORT_FLOW_WINDOW_MS
  const now = useNow(5000, hasRecentFinish)

  const graph = useMemo(
    () =>
      buildActivityGraph(runs.data ?? [run], rootId, {
        collapseFinished: collapse,
        now: hasRecentFinish ? now : latestFinishAt + REPORT_FLOW_WINDOW_MS,
      }),
    [runs.data, run, rootId, collapse, hasRecentFinish, now, latestFinishAt],
  )
  const expand = useMemo(() => () => setCollapse(false), [])
  const nodes = useStableNodes(graph.nodes, expand)
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const edges = useMemo(() => activityEdges(graph, selectedId, hoveredId), [graph, selectedId, hoveredId])
  const selected = graph.nodes.find((n) => n.id === selectedId && n.kind === 'agent')
  if (selectedId !== null && !selected) setSelectedId(null)
  if (hoveredId !== null && !graph.nodes.some((n) => n.id === hoveredId)) setHoveredId(null)
  const selectedRun = (runs.data ?? []).find((r) => r.id === selectedId)

  // Fit when the set of nodes changes after mount, until the user takes the camera.
  const signature = nodes.map((n) => n.id).join('|')
  const fittedSignatureRef = useRef<string | null>(null)
  useEffect(() => {
    if (nodes.length === 0) return
    if (fittedSignatureRef.current === null) {
      fittedSignatureRef.current = signature
      return
    }
    if (fittedSignatureRef.current === signature) return
    fittedSignatureRef.current = signature
    if (userMoved.current) return
    const frame = requestAnimationFrame(() => void rfRef.current.fitView({ ...ACTIVITY_FIT_VIEW_OPTIONS, duration: 280 }))
    return () => cancelAnimationFrame(frame)
  }, [signature, nodes.length])

  if (runs.isPending) return <CenteredState icon={<Loader2Icon className="motion-safe:animate-spin" />} tone="neutral" title={t('Loading the activity map…')} subtitle="" heading="h2" />
  if (runs.isError) return <CenteredState icon={<XCircleIcon />} tone="danger" title={t('The activity map did not load')} subtitle={runs.error.message} heading="h2" />
  if (nodes.length === 0) return <CenteredState icon={<UsersIcon />} tone="neutral" title={t('Nothing to draw yet')} subtitle={t('This task has not started.')} heading="h2" />

  return (
    <div data-slot="activity-graph" data-node-count={nodes.length} className={cn('relative min-h-[420px] flex-1', hidden && 'activity-graph-paused')}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable
        onNodeClick={(_, n) => setSelectedId(n.id)}
        onPaneClick={() => setSelectedId(null)}
        onNodeMouseEnter={(_, n) => setHoveredId(n.id)}
        onNodeMouseLeave={() => setHoveredId(null)}
        // A user pan/zoom carries a DOM event; our own fitView does not.
        onMoveStart={(event) => {
          if (event) userMoved.current = true
        }}
        fitView
        fitViewOptions={ACTIVITY_FIT_VIEW_OPTIONS}
        minZoom={0.15}
        maxZoom={1.6}
        colorMode={resolvedTheme === 'light' ? 'light' : 'dark'}
        proOptions={{ hideAttribution: true }}
        onlyRenderVisibleElements={nodes.length > 40}
      >
        <Background variant={BackgroundVariant.Dots} gap={18} size={1} />
        <Controls showInteractive={false} />
        {nodes.length > 8 ? <MiniMap pannable zoomable nodeColor="var(--primary)" maskColor="transparent" /> : null}
        <Panel position="top-right" className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1.5 bg-card"
            onClick={() => {
              userMoved.current = false
              void rf.fitView({ padding: 0.2, maxZoom: 1.1, duration: 280 })
            }}
          >
            <MaximizeIcon className="size-3.5" aria-hidden="true" />
            {t('Fit')}
          </Button>
          {graph.hiddenFinished > 0 || !collapse ? (
            <Button type="button" size="sm" variant="outline" className="h-7 bg-card" onClick={() => setCollapse((v) => !v)}>
              {collapse ? t('Show all workers') : t('Group finished')}
            </Button>
          ) : null}
        </Panel>
      </ReactFlow>
      {selected ? (
        <FloatingPanel side="right" label="Agent details" title={selected.title} onClose={() => setSelectedId(null)}>
          <div className="flex flex-col gap-3 p-3 text-[13px]">
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5">
              <dt className="text-muted-foreground">{t('Agent')}</dt>
              <dd className="font-mono text-[12px]">{selected.runner}{selected.model ? ` · ${selected.model}` : ''}</dd>
              <dt className="text-muted-foreground">{t('State')}</dt>
              <dd>{t(STATE_META[selected.state].label)}</dd>
              {selected.costUsd !== undefined ? (<><dt className="text-muted-foreground">{t('Cost')}</dt><dd className="tabular-nums">{formatCost(selected.costUsd)}</dd></>) : null}
            </dl>
            <p className="whitespace-pre-wrap text-muted-foreground">{selectedRun?.dispatch?.report?.result ?? t(selected.line)}</p>
            {selectedRun?.dispatch?.report?.evidence?.length ? (
              <ul className="list-disc pl-4 text-[12px] text-muted-foreground">
                {selectedRun.dispatch.report.evidence.slice(0, 5).map((e) => <li key={e}>{e}</li>)}
              </ul>
            ) : null}
            <Button asChild size="sm" variant="outline" className="w-fit gap-1.5">
              <Link to={`/tasks/${selected.id}`}>
                <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
                {t('Open task')}
              </Link>
            </Button>
          </div>
        </FloatingPanel>
      ) : null}
    </div>
  )
}
