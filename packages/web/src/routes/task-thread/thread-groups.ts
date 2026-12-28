import type { UiReasoningItem, UiToolItem } from '@onni/api-client'

import type { ThreadEntry, ThreadNote } from './thread-state'

/**
 * Pure display grouping over one turn's reduced entries. A pre-filter drops plan-kind tools
 * (owned by the plan dock — #382) and blank reasoning items (#528), then three passes run:
 *
 *  1. **Sub-agent nesting** — entries whose `parentItemId` names a tool item in the same turn
 *     move under that tool's card (one level; an orphaned parent id renders at top level).
 *  2. **Activity consolidation** — all top-level tool calls (any status) and reasoning entries
 *     gather into at most ONE `activity` block per turn, always placed LAST in the turn's content
 *     (after continuous assistant prose and any asks, errors, images, or notes) with a stable
 *     id derived from its first activity item or folded note.
 *  3. **Diagnostics folding** — when `collapseDiagnostics` is enabled, all `note` entries go
 *     into that turn's `activity` block (or a single `activity` block if the turn has only notes)
 *     when grouping activity, or fold consecutively into a `diagnostics` block when `groupActivity`
 *     is `false`.
 *
 * Pure and total: components render the blocks, they never re-derive the rules.
 */

export interface EntryBlock {
  kind: 'entry'
  id: string
  entry: ThreadEntry
}

export interface ToolCardBlock {
  kind: 'tool-card'
  id: string
  item: UiToolItem
  /** Sub-agent items (`parentItemId` → this tool), in stream order. One level deep. */
  children: ThreadEntry[]
}

export interface ReasoningBlock {
  kind: 'reasoning'
  id: string
  entry: UiReasoningItem
}

export type ActivityItem = ToolCardBlock | ReasoningBlock

export interface ActivityCounts {
  total: number
  commands: number
  files: number
  edits: number
  searches: number
  agents: number
  other: number
  thoughts: number
  failed: number
  declined: number
}

export type ActivityCurrent =
  | { kind: 'tool'; title: string }
  | { kind: 'reasoning'; text: string }

export interface ActivityBlock {
  kind: 'activity'
  /** Stable id derived from the first activity item or folded note (`activity:${firstId}`). */
  id: string
  items: ActivityItem[]
  /** Quiet lifecycle/error notes folded into this box when `collapseDiagnostics` is enabled. */
  notes: ThreadNote[]
  live: boolean
  current?: ActivityCurrent
  counts: ActivityCounts
}

export interface DiagnosticsBlock {
  kind: 'diagnostics'
  id: string
  notes: ThreadNote[]
}

export type ThreadBlock = EntryBlock | ToolCardBlock | ActivityBlock | DiagnosticsBlock

const isTool = (entry: ThreadEntry): entry is UiToolItem => entry.kind === 'tool'

/**
 * Split a protocol-computed tool title ("Ran npm test") into the bold verb and the mono
 * detail for the card trigger. The verb set is exactly what `toolDisplay()` emits; anything
 * else (MCP "server.tool", unknown-tool names) renders whole, as the verb.
 */
const TITLE_VERBS = ['Web search', 'Ran', 'Edit', 'Write', 'Read', 'Search', 'Fetch', 'Task:', 'Skill:'] as const

export function splitToolTitle(title: string): { verb: string; detail?: string } {
  for (const verb of TITLE_VERBS) {
    if (title.startsWith(`${verb} `) && title.length > verb.length + 1) {
      // The colon belongs to the title's grammar, not to the verb chip — "Task: review the
      // store layer" reads as a bold **Task** and a mono detail, and so does "Skill: …".
      return { verb: verb.endsWith(':') ? verb.slice(0, -1) : verb, detail: title.slice(verb.length + 1) }
    }
  }
  return { verb: title }
}

function countActivity(items: readonly ActivityItem[]): ActivityCounts {
  const counts: ActivityCounts = {
    total: items.length,
    commands: 0,
    files: 0,
    edits: 0,
    searches: 0,
    agents: 0,
    other: 0,
    thoughts: 0,
    failed: 0,
    declined: 0,
  }
  for (const entry of items) {
    if (entry.kind === 'reasoning') {
      counts.thoughts += 1
      continue
    }
    const { item } = entry
    if (item.status === 'failed') counts.failed += 1
    else if (item.status === 'declined') counts.declined += 1
    switch (item.toolKind) {
      case 'execute':
        counts.commands += 1
        break
      case 'read':
        counts.files += 1
        break
      case 'edit':
      case 'delete':
      case 'move':
        counts.edits += 1
        break
      case 'search':
        counts.searches += 1
        break
      case 'task':
        counts.agents += 1
        break
      default:
        counts.other += 1
        break
    }
  }
  return counts
}

function currentActivity(
  items: readonly ActivityItem[],
  lastTop: ThreadEntry | undefined,
  settled: boolean,
): { live: boolean; current?: ActivityCurrent } {
  if (settled) return { live: false }
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!
    if (item.kind === 'tool-card' && (item.item.status === 'running' || item.item.status === 'pending')) {
      return { live: true, current: { kind: 'tool', title: item.item.title } }
    }
  }
  if (lastTop?.kind === 'reasoning') {
    return { live: true, current: { kind: 'reasoning', text: lastTop.text } }
  }
  const latest = items.at(-1)!
  return {
    live: true,
    current:
      latest.kind === 'tool-card'
        ? { kind: 'tool', title: latest.item.title }
        : { kind: 'reasoning', text: latest.entry.text },
  }
}

function foldDiagnostics(blocks: ThreadBlock[]): ThreadBlock[] {
  // Keep every event available for inspection; the run footer owns the actionable failure message.
  const quiet: ThreadBlock[] = []
  for (const block of blocks) {
    if (block.kind === 'entry' && block.entry.kind === 'note') {
      const previous = quiet.at(-1)
      if (previous?.kind === 'diagnostics') previous.notes.push(block.entry)
      else quiet.push({ kind: 'diagnostics', id: `diagnostics:${block.id}`, notes: [block.entry] })
    } else {
      quiet.push(block)
    }
  }
  return quiet
}

/** Pass 0 predicate shared with the transcript row builder when classifying sections. */
export function isVisibleThreadEntry(entry: ThreadEntry): boolean {
  return (
    !(entry.kind === 'tool' && entry.toolKind === 'plan') &&
    !(entry.kind === 'reasoning' && entry.text.trim() === '')
  )
}

export function groupThreadItems(
  allEntries: ThreadEntry[],
  options: { settled?: boolean; collapseDiagnostics?: boolean; groupActivity?: boolean } = {},
): ThreadBlock[] {
  // Pass 0 — plan-kind tools (TodoWrite / todoList / todowrite) never render in the thread:
  // the plan dock is their surface (#382); a card here would only duplicate the checklist as
  // raw input JSON. Filtering the flat list drops them from children lists too.
  // Blank reasoning items go with them (#528): an interrupted or delta-only item can carry no
  // text, and dropping it here — rather than at the leaf — keeps it out of row counts, children
  // lists, and the always-rendered `thread-row` wrapper, which would otherwise reserve a blank
  // ~3rem gap. A live item that is still empty simply appears once its first delta lands.
  const entries = allEntries.filter(isVisibleThreadEntry)

  // Pass 1 — nesting. Children keep stream order; only tool items can be parents.
  const toolIds = new Set(entries.filter(isTool).map((item) => item.id))
  const childrenOf = new Map<string, ThreadEntry[]>()
  const top: ThreadEntry[] = []
  for (const entry of entries) {
    const parentId =
      (entry.kind === 'message' || entry.kind === 'reasoning' || entry.kind === 'tool') &&
      entry.parentItemId !== undefined &&
      entry.parentItemId !== entry.id &&
      toolIds.has(entry.parentItemId)
        ? entry.parentItemId
        : undefined
    if (parentId === undefined) {
      top.push(entry)
    } else {
      const siblings = childrenOf.get(parentId)
      if (siblings) siblings.push(entry)
      else childrenOf.set(parentId, [entry])
    }
  }

  // Nested sub-agent children inside a Task card render flat in stream order — never box-in-box.
  if (options.groupActivity === false) {
    const flat: ThreadBlock[] = top.map((entry) =>
      isTool(entry)
        ? { kind: 'tool-card', id: entry.id, item: entry, children: childrenOf.get(entry.id) ?? [] }
        : { kind: 'entry', id: entry.id, entry },
    )
    return options.collapseDiagnostics ? foldDiagnostics(flat) : flat
  }

  // Pass 2 — gather every tool call, reasoning entry, and (when `collapseDiagnostics` is on)
  // quiet note into one trailing activity block, keeping assistant messages, user messages,
  // asks, auth/update cards, and images in stream order outside it.
  const outside: ThreadBlock[] = []
  const activityItems: ActivityItem[] = []
  const notes: ThreadNote[] = []
  let firstBoxId: string | undefined
  for (const entry of top) {
    if (isTool(entry)) {
      firstBoxId ??= entry.id
      activityItems.push({ kind: 'tool-card', id: entry.id, item: entry, children: childrenOf.get(entry.id) ?? [] })
    } else if (entry.kind === 'reasoning') {
      firstBoxId ??= entry.id
      activityItems.push({ kind: 'reasoning', id: entry.id, entry })
    } else if (options.collapseDiagnostics && entry.kind === 'note') {
      firstBoxId ??= entry.id
      notes.push(entry)
    } else {
      outside.push({ kind: 'entry', id: entry.id, entry })
    }
  }

  if (activityItems.length > 0 || notes.length > 0) {
    const settled = options.settled === true
    const { live, current } =
      activityItems.length > 0
        ? currentActivity(activityItems, top.at(-1), settled)
        : { live: !settled, current: undefined }
    outside.push({
      kind: 'activity',
      id: `activity:${firstBoxId!}`,
      items: activityItems,
      notes,
      live,
      ...(current !== undefined ? { current } : {}),
      counts: countActivity(activityItems),
    })
  }
  return outside
}
