import { describe, expect, it } from 'vitest'

import type { RunEvent } from '@onni/api-client'
import type { ToolStatus, UiToolItem } from '@onni/api-client'

import subagentTask from '../../../../work/src/core/__fixtures__/claude/subagent-task.expected.json'
import thinkingEditWriteTodo from '../../../../work/src/core/__fixtures__/claude/thinking-edit-write-todo.expected.json'
import { groupThreadItems, splitToolTitle, type ActivityBlock, type ThreadBlock } from './thread-groups'
import { reduceThread, type ThreadEntry } from './thread-state'

/** Golden fixtures are `UiEvent[]` — stamp the wire's seq/ts on them, as the store does. */
const asRunEvents = (events: object[]): RunEvent[] =>
  events.map((event, index) => ({ seq: index + 1, ts: '2026-07-14T12:00:00.000Z', ...event }) as RunEvent)

/** A tool item in the exact shape the R2 mappers emit (title/toolKind precomputed). */
const tool = (id: string, toolKind: UiToolItem['toolKind'], status: ToolStatus, extra: Partial<UiToolItem> = {}): UiToolItem => ({
  kind: 'tool',
  id,
  name: toolKind === 'read' ? 'Read' : toolKind === 'search' ? 'Grep' : 'Bash',
  toolKind,
  title: toolKind === 'read' ? `Read /repo/${id}.ts` : toolKind === 'search' ? `Search ${id}` : `Ran ${id}`,
  status,
  ...extra,
})

const note = (id: string, tone: 'dim' | 'danger' = 'dim'): ThreadEntry => ({
  kind: 'note',
  id,
  text: `note ${id}`,
  tone,
})

const msg = (id: string, text: string): ThreadEntry => ({
  kind: 'message',
  id,
  role: 'assistant',
  text,
})

const reasoning = (id: string, text: string): ThreadEntry => ({ kind: 'reasoning', id, text })

const shape = (blocks: ThreadBlock[]) => blocks.map((b) => b.kind)

const onlyActivity = (blocks: ThreadBlock[]): ActivityBlock => {
  const activity = blocks.filter((b): b is ActivityBlock => b.kind === 'activity')
  expect(activity).toHaveLength(1)
  return activity[0]!
}

describe('execution diagnostics', () => {
  it('folds notes-only turns into one non-failing activity block when collapseDiagnostics is on', () => {
    const first = note('started')
    const error: ThreadEntry = { kind: 'note', id: 'failed', text: 'session closed after inactivity', tone: 'danger' }
    const blocks = groupThreadItems([first, error], { collapseDiagnostics: true, settled: true })
    expect(blocks).toEqual([
      {
        kind: 'activity',
        id: 'activity:started',
        items: [],
        notes: [first, error],
        live: false,
        counts: {
          total: 0,
          commands: 0,
          files: 0,
          edits: 0,
          searches: 0,
          agents: 0,
          other: 0,
          thoughts: 0,
          failed: 0,
          declined: 0,
        },
      },
    ])
  })

  it('folds all quiet notes of a turn inside its single activity block regardless of position', () => {
    const running = tool('command', 'execute', 'running')
    const start = note('start')
    const end = note('end', 'danger')
    const blocks = groupThreadItems(
      [start, running, msg('m1', 'Halfway there.'), end],
      { collapseDiagnostics: true },
    )
    expect(shape(blocks)).toEqual(['entry', 'activity'])
    const activity = onlyActivity(blocks)
    expect(activity.id).toBe('activity:start')
    expect(activity.items.map((item) => item.id)).toEqual(['command'])
    expect(activity.notes).toEqual([start, end])
    expect(activity.counts.failed).toBe(0)
  })

  it('keeps asks, auth/update cards, images, and prose outside in stream order when collapseDiagnostics is on', () => {
    const entries: ThreadEntry[] = [
      note('n1'),
      {
        kind: 'ask',
        id: 'ask-1',
        resolved: false,
        questions: [{ id: 'q1', header: 'Pick', question: 'Which?', options: [{ label: 'A' }] }],
      },
      { kind: 'image', id: 'img-1', url: '/img.png' },
      note('n2', 'danger'),
      { kind: 'agent-update-required', id: 'upd-1', provider: 'opencode' },
      { kind: 'provider-auth-required', id: 'auth-1', provider: 'codex', authFailureId: 'inc-1' },
      msg('m1', 'See above.'),
      tool('t1', 'execute', 'completed'),
      note('n3'),
    ]
    const blocks = groupThreadItems(entries, { settled: true, collapseDiagnostics: true })
    expect(blocks.map((b) => b.id)).toEqual(['ask-1', 'img-1', 'upd-1', 'auth-1', 'm1', 'activity:n1'])
    const activity = onlyActivity(blocks)
    expect(activity.items.map((item) => item.id)).toEqual(['t1'])
    expect(activity.notes.map((entry) => entry.id)).toEqual(['n1', 'n2', 'n3'])
  })

  it('keeps the activity block id stable when a turn starts with notes and later gains tools', () => {
    const step1 = groupThreadItems([note('n1')], { collapseDiagnostics: true })
    const step2 = groupThreadItems([note('n1'), tool('t1', 'execute', 'running')], { collapseDiagnostics: true })
    const step3 = groupThreadItems(
      [note('n1'), tool('t1', 'execute', 'completed'), msg('m1', 'Done'), note('n2')],
      { collapseDiagnostics: true, settled: true },
    )

    expect(onlyActivity(step1).id).toBe('activity:n1')
    expect(onlyActivity(step2).id).toBe('activity:n1')
    expect(onlyActivity(step3).id).toBe('activity:n1')
    expect(onlyActivity(step3).notes.map((n) => n.id)).toEqual(['n1', 'n2'])
    expect(onlyActivity(step3).live).toBe(false)
  })

  it('folds consecutive notes into diagnostics without box-in-box when groupActivity is false', () => {
    const first = note('started')
    const error = note('failed', 'danger')
    expect(groupThreadItems([first, error], { groupActivity: false, collapseDiagnostics: true })).toEqual([
      { kind: 'diagnostics', id: 'diagnostics:started', notes: [first, error] },
    ])
  })
})

describe('groupThreadItems — single activity block', () => {
  it('gathers interleaved tools and reasoning into one trailing activity block while keeping assistant text continuous', () => {
    const blocks = groupThreadItems([
      reasoning('r1', 'Inspecting the files'),
      tool('t1', 'read', 'completed'),
      msg('m1', 'First paragraph.'),
      tool('t2', 'execute', 'completed', { output: 'ok' }),
      msg('m2', 'Second paragraph.'),
      tool('t3', 'search', 'completed'),
    ], { settled: true })

    expect(shape(blocks)).toEqual(['entry', 'entry', 'activity'])
    expect(blocks.slice(0, 2).map((b) => b.id)).toEqual(['m1', 'm2'])

    const activity = onlyActivity(blocks)
    expect(activity.id).toBe('activity:r1')
    expect(activity.items.map((item) => item.id)).toEqual(['r1', 't1', 't2', 't3'])
    expect(activity.live).toBe(false)
    expect(activity.counts).toMatchObject({
      total: 4,
      thoughts: 1,
      files: 1,
      commands: 1,
      searches: 1,
      failed: 0,
      declined: 0,
    })
  })

  it('keeps the activity block key stable from first tool through additional messages and settling', () => {
    const step1 = groupThreadItems([msg('m1', 'Checking…'), tool('t1', 'execute', 'running')])
    const step2 = groupThreadItems([
      msg('m1', 'Checking…'),
      tool('t1', 'execute', 'completed'),
      msg('m2', 'Next step.'),
      tool('t2', 'edit', 'running'),
    ])
    const step3 = groupThreadItems([
      msg('m1', 'Checking…'),
      tool('t1', 'execute', 'completed'),
      msg('m2', 'Next step.'),
      tool('t2', 'edit', 'completed'),
      msg('m3', 'Done.'),
    ], { settled: true })

    expect(onlyActivity(step1).id).toBe('activity:t1')
    expect(onlyActivity(step2).id).toBe('activity:t1')
    expect(onlyActivity(step3).id).toBe('activity:t1')
    expect(step3.map((b) => b.kind)).toEqual(['entry', 'entry', 'entry', 'activity'])
  })

  it('reports live tool action while running, live thinking when reasoning tails, and settled summary when done', () => {
    const runningTool = onlyActivity(
      groupThreadItems([tool('t1', 'read', 'completed'), tool('t2', 'execute', 'running', { title: 'Ran npm test' })]),
    )
    expect(runningTool.live).toBe(true)
    expect(runningTool.current).toEqual({ kind: 'tool', title: 'Ran npm test' })

    const liveThinking = onlyActivity(
      groupThreadItems([tool('t1', 'read', 'completed'), reasoning('r1', 'Weighing options')]),
    )
    expect(liveThinking.live).toBe(true)
    expect(liveThinking.current).toEqual({ kind: 'reasoning', text: 'Weighing options' })

    // Between commands or while commentary text streams, an unsettled turn stays live with the latest activity item.
    const betweenTools = onlyActivity(
      groupThreadItems([tool('t1', 'read', 'completed'), reasoning('r1', 'Weighing options'), msg('m1', 'Answer')]),
    )
    expect(betweenTools.live).toBe(true)
    expect(betweenTools.current).toEqual({ kind: 'reasoning', text: 'Weighing options' })

    // Even if a tool remained `running` in an interrupted turn, `settled: true` stops the spinner.
    const interruptedSettled = onlyActivity(
      groupThreadItems([tool('t1', 'execute', 'running', { title: 'Ran npm test' })], { settled: true }),
    )
    expect(interruptedSettled.live).toBe(false)
    expect(interruptedSettled.current).toBeUndefined()
  })

  it('completed tool followed by streaming text in an unsettled turn stays live and names the last tool', () => {
    const activity = onlyActivity(
      groupThreadItems([
        tool('t1', 'read', 'completed', { title: 'Read src/app.ts' }),
        tool('t2', 'execute', 'completed', { title: 'Ran npm test' }),
        msg('m1', 'Tests passed, now checking the build…'),
      ]),
    )
    expect(activity.live).toBe(true)
    expect(activity.current).toEqual({ kind: 'tool', title: 'Ran npm test' })
    expect(activity.counts.total).toBe(2)
  })

  it('counts tool kinds, failed tools and declined tools inside the activity block', () => {
    const activity = onlyActivity(
      groupThreadItems([
        tool('c1', 'execute', 'completed'),
        tool('c2', 'execute', 'failed'),
        tool('r1', 'read', 'completed'),
        tool('e1', 'edit', 'completed'),
        tool('d1', 'delete', 'declined'),
        tool('s1', 'search', 'completed'),
        tool('a1', 'task', 'completed', { title: 'Task: audit' }),
        tool('o1', 'fetch', 'completed', { title: 'Fetch https://example.com' }),
        reasoning('th1', 'Done checking'),
      ], { settled: true }),
    )
    expect(activity.counts).toEqual({
      total: 9,
      commands: 2,
      files: 1,
      edits: 2,
      searches: 1,
      agents: 1,
      other: 1,
      thoughts: 1,
      failed: 1,
      declined: 1,
    })
  })

  it('keeps asks, user messages, images, notes, auth and update cards outside the activity block', () => {
    const entries: ThreadEntry[] = [
      { kind: 'message', id: 'u1', role: 'user', text: 'User line' },
      tool('t1', 'execute', 'completed'),
      {
        kind: 'ask',
        id: 'ask-1',
        resolved: false,
        questions: [{ id: 'q1', header: 'Pick', question: 'Which?', options: [{ label: 'A' }] }],
      },
      { kind: 'image', id: 'img-1', url: '/img.png' },
      note('err-1', 'danger'),
      { kind: 'agent-update-required', id: 'upd-1', provider: 'opencode' },
      tool('t2', 'read', 'completed'),
    ]
    const blocks = groupThreadItems(entries, { settled: true })
    expect(blocks.map((b) => b.id)).toEqual(['u1', 'ask-1', 'img-1', 'err-1', 'upd-1', 'activity:t1'])
    expect(onlyActivity(blocks).items.map((item) => item.id)).toEqual(['t1', 't2'])
  })

  it('keeps nested Task children flat when groupActivity is false (no box inside box)', () => {
    const blocks = groupThreadItems(
      [msg('c1', 'Scanning'), tool('c2', 'execute', 'completed'), reasoning('c3', 'Noted')],
      { groupActivity: false },
    )
    expect(shape(blocks)).toEqual(['entry', 'tool-card', 'entry'])
  })
})

describe('groupThreadItems — sub-agent nesting (golden subagent-task fixture)', () => {
  it('items with parentItemId nest under their Task tool card inside the activity block, in stream order', () => {
    const { turns } = reduceThread(asRunEvents(subagentTask))
    const blocks = groupThreadItems(turns[0]!.items)
    // The parent's own final message stays top-level before the activity block.
    expect(blocks[0]).toMatchObject({ kind: 'entry', id: 'item_2' })
    const activity = onlyActivity(blocks)
    const task = activity.items.find((item) => item.kind === 'tool-card')
    if (task?.kind !== 'tool-card') throw new Error('expected the Task tool card')
    expect(task.item.name).toBe('Task')
    expect(task.children.map((c) => c.kind)).toEqual(['message', 'tool'])
    expect(task.children.map((c) => c.id)).toEqual(['item_1', 'toolu_sub_01'])
    // The nested items do NOT render at top level or as extra activity items.
    const topIds = blocks.map((b) => b.id)
    expect(topIds).not.toContain('item_1')
    expect(topIds).not.toContain('toolu_sub_01')
    expect(activity.items.map((item) => item.id)).toEqual(['toolu_task_01'])
  })

  it('an orphaned parentItemId (parent not in this turn) renders at top level, never dropped', () => {
    const blocks = groupThreadItems([
      { kind: 'message', id: 'm1', role: 'assistant', text: 'hi', parentItemId: 'gone' },
    ])
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({ kind: 'entry', id: 'm1' })
  })

  it('the golden edit/write/todo turn: reasoning, edit and write gather in activity; TodoWrite is dropped', () => {
    const { turns } = reduceThread(asRunEvents(thinkingEditWriteTodo))
    // The reducer still carries the plan tool item — grouping hides it (#382).
    expect(turns[0]!.items.filter((i) => i.kind === 'tool')).toHaveLength(3)
    const blocks = groupThreadItems(turns[0]!.items)
    expect(shape(blocks)).toEqual(['entry', 'activity'])
    const activity = onlyActivity(blocks)
    expect(activity.items.map((item) => (item.kind === 'tool-card' ? item.item.toolKind : item.kind))).toEqual([
      'reasoning',
      'edit',
      'edit',
    ])
  })

  it('plan-kind tools are dropped everywhere — top level and inside children lists', () => {
    const blocks = groupThreadItems([
      tool('planner', 'plan', 'completed', { name: 'TodoWrite', title: 'Update plan' }),
      tool('parent', 'task', 'running', { name: 'Task', title: 'Task: audit' }),
      tool('nested-plan', 'plan', 'completed', { name: 'TodoWrite', title: 'Update plan', parentItemId: 'parent' }),
      tool('nested-bash', 'execute', 'completed', { parentItemId: 'parent' }),
    ])
    expect(shape(blocks)).toEqual(['activity'])
    const activity = onlyActivity(blocks)
    expect(activity.items).toHaveLength(1)
    const card = activity.items[0]!
    if (card.kind !== 'tool-card') throw new Error('expected a tool card')
    expect(card.item.id).toBe('parent')
    expect(card.children.map((child) => child.id)).toEqual(['nested-bash'])
  })
})

describe('splitToolTitle', () => {
  it.each([
    ['Ran npm test', 'Ran', 'npm test'],
    ['Edit /repo/src/middleware.ts', 'Edit', '/repo/src/middleware.ts'],
    ['Write /repo/src/middleware.test.ts', 'Write', '/repo/src/middleware.test.ts'],
    ['Read /repo/README.md', 'Read', '/repo/README.md'],
    ['Search TODO', 'Search', 'TODO'],
    ['Web search react docs', 'Web search', 'react docs'],
    ['Fetch https://example.com', 'Fetch', 'https://example.com'],
    ['Task: audit the auth flow', 'Task', 'audit the auth flow'],
  ])('%s → verb %s + detail', (title, verb, detail) => {
    expect(splitToolTitle(title)).toEqual({ verb, detail })
  })

  it.each([
    ['Update plan'],
    ['Screenshot'],
    ['linear.create_issue'],
    ['Ran'], // bare verb (no argument extracted) — nothing to split
  ])('%s stays whole as the verb', (title) => {
    expect(splitToolTitle(title)).toEqual({ verb: title })
  })
})

/** #528 — a reasoning item with no text renders as a dead row. It is dropped
 *  during grouping (like plan tools) so it never reaches the always-rendered
 *  `thread-row` wrapper, which would otherwise leave a blank gap. */
describe('groupThreadItems — blank reasoning items (#528)', () => {
  it.each([['', 'empty'], ['   ', 'spaces'], ['\n\t ', 'whitespace']])(
    'drops a %s reasoning entry (%s)',
    (text) => {
      expect(groupThreadItems([reasoning('r1', text)])).toEqual([])
    },
  )

  it('keeps reasoning that has text inside the activity block, and drops only the blank sibling', () => {
    const blocks = groupThreadItems([reasoning('r1', ''), reasoning('r2', 'Real thinking.')])
    expect(shape(blocks)).toEqual(['activity'])
    const activity = onlyActivity(blocks)
    expect(activity.items).toHaveLength(1)
    expect(activity.items[0]).toMatchObject({ kind: 'reasoning', entry: { id: 'r2', text: 'Real thinking.' } })
  })
})

describe('groupThreadItems — provider authorization recovery', () => {
  it('keeps the recovery callout as an ordinary top-level entry at the failure location', () => {
    const { turns } = reduceThread([
      { seq: 1, ts: '2026-07-22T12:00:00.000Z', type: 'note', message: 'starting work' } as RunEvent,
      {
        seq: 2,
        ts: '2026-07-22T12:00:00.000Z',
        type: 'provider-auth-required',
        provider: 'opencode',
        authFailureId: 'incident-3',
      } as RunEvent,
      { seq: 3, ts: '2026-07-22T12:00:00.000Z', type: 'note', message: 'run stopped' } as RunEvent,
    ])

    expect(groupThreadItems(turns[0]?.items ?? [])).toEqual([
      expect.objectContaining({ kind: 'entry', id: 'v1:1' }),
      expect.objectContaining({ kind: 'entry', id: 'v1:2', entry: {
        kind: 'provider-auth-required',
        id: 'v1:2',
        provider: 'opencode',
        authFailureId: 'incident-3',
      } }),
      expect.objectContaining({ kind: 'entry', id: 'v1:3' }),
    ])
  })
})
