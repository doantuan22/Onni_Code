import { cleanup, fireEvent, render, within } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ApiRun, RunEvent, UiToolItem } from '@onni/api-client'
import { createQueryClient } from '@/api/query-client'
import { sameData } from '@/lib/same-data'

import claudeSubagent from '../../../../work/src/core/__fixtures__/claude/subagent-task.expected.json'
import codexReview from '../../../../work/src/core/__fixtures__/codex/review-mode.expected.json'

import {
  SessionTranscript,
  agentTranscriptSections,
  buildTranscriptRows,
  mainTranscriptSections,
  type TranscriptRowModel,
  type TranscriptSection,
} from './session-transcript'
import { pairSnapshot } from './__fixtures__/pair'
import { clearThreadScrollCaches } from './thread-scroll'
import { clearOpenCardCache } from './thread-open-cards'
import { collectSubagents, subagentChildren } from './subagent-dock'
import { reduceThread, reduceThreadDelta, type ThreadEntry, type ThreadState } from './thread-state'

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  clearThreadScrollCaches()
  clearOpenCardCache()
})

const tool = (id: string, overrides: Partial<UiToolItem> = {}): UiToolItem => ({
  kind: 'tool',
  id,
  name: 'Read',
  toolKind: 'read',
  title: `Read ${id}.ts`,
  status: 'completed',
  ...overrides,
})

const run = (overrides: Partial<ApiRun> = {}): ApiRun => ({
  id: 'r1',
  title: 'Shared transcript',
  workflow: 'quick-task',
  task: 'Initial prompt',
  status: 'running',
  createdAt: '2026-07-31T00:00:00.000Z',
  tokensUsed: 0,
  archived: false,
  steps: [],
  ...overrides,
}) as ApiRun

const asRunEvents = (events: object[]): RunEvent[] =>
  events.map((event, index) => ({
    seq: index + 1,
    ts: '2026-07-31T00:00:00.000Z',
    ...event,
  })) as RunEvent[]

describe('transcript adapters and row building', () => {
  it.each(['waiting', 'done'] as const)('settles a legacy turn using the run %s state without inventing a completion timestamp', status => {
    const sections = mainTranscriptSections(run({ status }), { turns: [{ id: 'legacy', items: [tool('a'), tool('b', { toolKind: 'execute' })] }] })
    expect(sections.at(-1)?.settled).toBe(true)
    expect(sections.at(-1)?.completedAt).toBeUndefined()
    expect(buildTranscriptRows(sections, 'r1').some(row => row.content.kind === 'block' && row.content.block.kind === 'activity' && !row.content.block.live)).toBe(true)
  })

  it('places the activity box last and keeps streaming and response flags right on the final answer', () => {
    const rows = buildTranscriptRows([{ id: 'live', entries: [tool('a', { toolKind: 'execute' }), tool('b', { toolKind: 'execute' }),
      { kind: 'message', id: 'answer', role: 'assistant', text: 'The fix', phase: 'final' }] }], 'r1')
    expect(rows[0]?.content).toMatchObject({ kind: 'block', block: { kind: 'entry', id: 'answer' }, streaming: true, response: true })
    expect(rows[1]?.content).toMatchObject({ kind: 'block', block: { kind: 'activity', id: 'activity:a', live: false } })
  })

  it('keeps an unsettled turn live with the last completed tool while commentary text streams', () => {
    const sections: TranscriptSection[] = [{
      id: 'turn-1',
      settled: false,
      entries: [
        tool('t1', { toolKind: 'execute', title: 'Ran npm test', status: 'completed', output: 'ok' }),
        { kind: 'message', id: 'm1', role: 'assistant', text: 'Tests passed, continuing…' },
      ],
    }]
    const rows = buildTranscriptRows(sections, 'r1')
    expect(rows[0]?.content).toMatchObject({ kind: 'block', block: { kind: 'entry', id: 'm1' }, streaming: true })
    expect(rows[1]?.content).toMatchObject({
      kind: 'block',
      block: { kind: 'activity', id: 'activity:t1', live: true, current: { kind: 'tool', title: 'Ran npm test' } },
    })

    render(<SessionTranscript runId="r1" viewId="main" mode="document" renderMode="flat" sections={sections} />)
    expect(document.querySelector('[data-slot="activity-box"]')?.getAttribute('data-live')).toBe('true')
    expect(document.querySelector('[data-slot="activity-current"]')?.textContent).toContain('npm test')
  })

  it('orders interleaved text continuously before one trailing activity box and keeps asks outside', () => {
    const sections: TranscriptSection[] = [{
      id: 'turn-1',
      settled: false,
      completedAt: undefined,
      entries: [
        { kind: 'message', id: 'm1', role: 'assistant', text: 'First I check.' },
        tool('t1', { toolKind: 'read', title: 'Read a.ts' }),
        { kind: 'message', id: 'm2', role: 'assistant', text: 'Now I ask.' },
        {
          kind: 'ask',
          id: 'ask-1',
          resolved: false,
          questions: [{ id: 'q1', header: 'Choice', question: 'Proceed?', options: [{ label: 'Yes' }] }],
        },
        tool('t2', { toolKind: 'execute', title: 'Ran npm test', status: 'running' }),
        { kind: 'message', id: 'm3', role: 'assistant', text: 'Waiting on tests…' },
      ],
    }]
    const rows = buildTranscriptRows(sections, 'r1')
    expect(rows.map((r) => r.key)).toEqual([
      'turn-1:m1',
      'turn-1:m2',
      'turn-1:ask-1',
      'turn-1:m3',
      'turn-1:activity',
    ])
    // Only the trailing message being written carries `streaming: true` (even though activity sits after it).
    expect(rows[0]?.content).not.toMatchObject({ streaming: true })
    expect(rows[3]?.content).toMatchObject({ streaming: true })
    expect(rows[4]?.content).toMatchObject({ kind: 'block', block: { kind: 'activity', live: true } })
  })

  it('keeps the activity row key stable from first tool through later messages and completion', () => {
    const liveRows = buildTranscriptRows([{
      id: 'turn-1',
      settled: false,
      entries: [tool('t1', { toolKind: 'execute', title: 'Ran npm test', status: 'running' })],
    }], 'r1')
    const midRows = buildTranscriptRows([{
      id: 'turn-1',
      settled: false,
      entries: [
        tool('t1', { toolKind: 'execute', title: 'Ran npm test', status: 'completed' }),
        { kind: 'message', id: 'm1', role: 'assistant', text: 'Checking more.' },
        tool('t2', { toolKind: 'read', title: 'Read x.ts', status: 'running' }),
      ],
    }], 'r1')
    const settledRows = buildTranscriptRows([{
      id: 'turn-1',
      settled: true,
      completedAt: '2026-07-31T00:01:00.000Z',
      entries: [
        tool('t1', { toolKind: 'execute', title: 'Ran npm test', status: 'completed' }),
        { kind: 'message', id: 'm1', role: 'assistant', text: 'Checking more.' },
        tool('t2', { toolKind: 'read', title: 'Read x.ts', status: 'completed' }),
      ],
    }], 'r1')

    expect(liveRows.map((r) => r.key)).toEqual(['turn-1:activity'])
    expect(midRows.map((r) => r.key)).toEqual(['turn-1:m1', 'turn-1:activity'])
    expect(settledRows.map((r) => r.key)).toEqual(['turn-1:m1', 'turn-1:activity', 'turn-1:turn-time'])
  })

  it('preserves initial images, queued messages, turn messages, and established row keys', () => {
    const state: ThreadState = {
      turns: [
        {
          id: 'turn-1',
          userMessage: { text: 'Follow up', imageCount: 1, images: ['/turn.png'] },
          items: [{ kind: 'message', id: 'answer', role: 'assistant', text: 'Done' }],
        },
      ],
    }
    const sections = mainTranscriptSections(
      run({
        taskImages: ['/task.png'],
        queuedMessages: [
          { id: 'm1', text: 'Queued note', images: ['/queued.png'], createdAt: '2026-07-31T00:00:01.000Z' },
        ],
      }),
      state,
    )

    expect(sections.map((section) => section.id)).toEqual(['task', 'queued:m1', 'turn-1'])
    expect(sections[0]?.userMessage?.images).toEqual(['/task.png'])
    expect(sections[2]?.userMessage).toMatchObject({ text: 'Follow up', imageCount: 1 })
    expect(buildTranscriptRows(sections, 'r1').map((row) => row.key)).toEqual([
      'task',
      'queued:m1',
      'turn-1:user',
      'turn-1:answer',
    ])
  })

  it('re-folds equal events into value-equal rows and changes only the live tail', () => {
    const events = (tail: string): RunEvent[] =>
      asRunEvents([
        { type: 'item.completed', item: { kind: 'message', id: 'm1', role: 'assistant', text: 'Settled prose' } },
        { type: 'item.completed', item: { kind: 'tool', id: 't1', name: 'Bash', toolKind: 'execute', title: 'Ran npm test', status: 'completed', output: 'all green' } },
        { type: 'item.updated', item: { kind: 'message', id: 'm2', role: 'assistant', text: tail } },
      ])
    const rowsFor = (tail: string) =>
      buildTranscriptRows(mainTranscriptSections(run(), reduceThread(events(tail))), 'r1')

    const before = rowsFor('Wri')
    const same = rowsFor('Wri')
    expect(same).not.toBe(before)
    expect(same.every((row, index) => sameData(row, before[index]))).toBe(true)

    const grown = rowsFor('Writing')
    expect(grown).toHaveLength(before.length)
    expect(grown.filter((row, index) => !sameData(row, before[index]))).toHaveLength(1)
  })

  it('reuses unchanged sections and row models across a streaming tail update', () => {
    const settled = reduceThread(asRunEvents([
      { type: 'user-message', text: 'First' },
      { type: 'item.completed', item: { kind: 'message', id: 'm1', role: 'assistant', text: 'Settled' } },
      { type: 'user-message', text: 'Second' },
      { type: 'item.started', item: { kind: 'message', id: 'm2', role: 'assistant', text: 'Hel' } },
    ]))
    const nextEvents = [
      ...asRunEvents([
        { type: 'user-message', text: 'First' },
        { type: 'item.completed', item: { kind: 'message', id: 'm1', role: 'assistant', text: 'Settled' } },
        { type: 'user-message', text: 'Second' },
        { type: 'item.started', item: { kind: 'message', id: 'm2', role: 'assistant', text: 'Hel' } },
      ]),
      ...asRunEvents([{ type: 'item.delta', itemId: 'm2', field: 'text', delta: 'lo' }]).map((event) => ({ ...event, seq: 5 })),
    ]
    const streaming = reduceThreadDelta(nextEvents.slice(0, 4), settled, {}, nextEvents)
    const beforeSections = mainTranscriptSections(run(), settled)
    const beforeRows = buildTranscriptRows(beforeSections, 'r1')
    const afterSections = mainTranscriptSections(run(), streaming, beforeSections)
    const afterRows = buildTranscriptRows(afterSections, 'r1', beforeRows)

    expect(afterSections[0]).toBe(beforeSections[0])
    expect(afterSections[1]).toBe(beforeSections[1])
    expect(afterRows[0]).toBe(beforeRows[0])
    expect(afterRows.at(-1)).not.toBe(beforeRows.at(-1))
  })

  /**
   * Per-turn timestamps (#941): the adapters carry the stamps that already exist — the run
   * record's `createdAt` for the initial prompt, a queued message's own `createdAt`, and the
   * turn's event stamps — and the row builder turns the day changes and the turn completions
   * into rows OF THEIR OWN, so no existing row changes height.
   */
  describe('per-turn timestamps (#941)', () => {
    /** Built from local components so the local-day assertions hold in any timezone. */
    const localIso = (year: number, month: number, day: number, hour = 12, minute = 0): string =>
      new Date(year, month - 1, day, hour, minute).toISOString()

    const turn = (id: string, stamps: { user?: string; startedAt?: string; completedAt?: string }) => ({
      id,
      items: [{ kind: 'message', id: `${id}-answer`, role: 'assistant', text: 'Done' }],
      ...(stamps.user !== undefined
        ? { userMessage: { text: 'Follow up', imageCount: 0, images: [], ts: stamps.user } }
        : {}),
      ...(stamps.startedAt !== undefined ? { startedAt: stamps.startedAt } : {}),
      ...(stamps.completedAt !== undefined
        ? { completed: { stopReason: 'end_turn' as const, ts: stamps.completedAt } }
        : {}),
    })

    it('stamps the initial prompt, the queued messages and the turns from what is persisted', () => {
      const sections = mainTranscriptSections(
        run({
          createdAt: '2026-07-31T08:00:00.000Z',
          queuedMessages: [{ id: 'm1', text: 'Queued note', createdAt: '2026-07-31T08:00:30.000Z' }],
        }),
        {
          turns: [
            turn('turn-1', {
              user: '2026-07-31T08:01:00.000Z',
              startedAt: '2026-07-31T08:01:00.000Z',
              completedAt: '2026-07-31T08:05:12.000Z',
            }),
          ],
        } as ThreadState,
      )
      expect(sections[0]?.userMessage?.ts).toBe('2026-07-31T08:00:00.000Z')
      // A queued message is stamped with when it was QUEUED — the turn's own ts takes over once sent.
      expect(sections[1]?.userMessage?.ts).toBe('2026-07-31T08:00:30.000Z')
      expect(sections[2]?.userMessage?.ts).toBe('2026-07-31T08:01:00.000Z')
      expect(sections[2]?.startedAt).toBe('2026-07-31T08:01:00.000Z')
      expect(sections[2]?.completedAt).toBe('2026-07-31T08:05:12.000Z')
    })

    it('opens an attachment-only task with its attachments (telemetry 18c930de)', () => {
      const sections = mainTranscriptSections(run({ task: '', taskImages: ['/task.png'] }), { turns: [] } as unknown as ThreadState)
      expect(sections[0]?.userMessage).toMatchObject({ text: '', images: ['/task.png'] })
    })

    it('leaves an unstamped turn and an attributed agent section without a clock', () => {
      const sections = mainTranscriptSections(run({ task: '' }), {
        turns: [{ id: 'turn-1', userMessage: { text: 'Follow up', imageCount: 0, images: [] }, items: [] }],
      } as ThreadState)
      expect(sections[0]?.userMessage?.ts).toBeUndefined()
      expect(sections[0]?.startedAt).toBeUndefined()
      expect(sections[0]?.completedAt).toBeUndefined()
      expect(agentTranscriptSections('a1', [])[0]?.completedAt).toBeUndefined()
    })

    it('closes a completed turn with its own row, and leaves a live turn alone', () => {
      const keys = (section: TranscriptSection) => buildTranscriptRows([section], 'r1').map((r) => r.key)
      expect(keys(mainTranscriptSections(run({ task: '' }), {
        turns: [turn('turn-1', { startedAt: localIso(2026, 7, 31, 9), completedAt: localIso(2026, 7, 31, 9, 4) })],
      } as ThreadState)[0]!)).toEqual(['turn-1:turn-1-answer', 'turn-1:turn-time'])
      // Still running: no completion stamp, and therefore no placeholder row to jump later.
      expect(keys(mainTranscriptSections(run({ task: '' }), {
        turns: [turn('turn-1', { startedAt: localIso(2026, 7, 31, 9) })],
      } as ThreadState)[0]!)).toEqual(['turn-1:turn-1-answer'])
    })

    it('separates local days between turns, and only between them', () => {
      const rows = (turns: object[]) =>
        buildTranscriptRows(
          mainTranscriptSections(run({ task: '' }), { turns } as ThreadState),
          'r1',
        ).map((r) => r.key)

      // One day: no separator anywhere, not even above the first turn.
      expect(
        rows([
          turn('turn-1', { user: localIso(2026, 7, 31, 9) }),
          turn('turn-2', { user: localIso(2026, 7, 31, 17) }),
        ]).filter((key) => key.endsWith(':day-separator')),
      ).toEqual([])

      // Resumed the next morning: exactly one separator, and it opens the later turn.
      const multiDay = rows([
        turn('turn-1', { user: localIso(2026, 7, 31, 23) }),
        turn('turn-2', { user: localIso(2026, 8, 1, 9) }),
        turn('turn-3', { user: localIso(2026, 8, 1, 10) }),
      ])
      expect(multiDay.filter((key) => key.endsWith(':day-separator'))).toEqual(['turn-2:day-separator'])
      expect(multiDay.indexOf('turn-2:day-separator')).toBeLessThan(multiDay.indexOf('turn-2:user'))

      // Partly missing stamps never break the run of dates — the undated turn is just skipped.
      expect(
        rows([
          turn('turn-1', { user: localIso(2026, 7, 31, 9) }),
          turn('turn-2', {}),
          turn('turn-3', { user: localIso(2026, 7, 31, 18) }),
        ]).filter((key) => key.endsWith(':day-separator')),
      ).toEqual([])
    })

    /**
     * The stack renders directly under the task bubble but is queued LAST: a message stacked onto
     * a run that was continued days later is NEWER than the whole transcript beneath it. Letting
     * it move the day cursor put an "Aug 1" rule over July turns and, because the cursor only ever
     * advances, swallowed the genuine boundary inside the conversation — the one thing the
     * separator exists to show.
     */
    it('keeps a message stacked after the turns out of the day sequence', () => {
      const rows = buildTranscriptRows(
        mainTranscriptSections(
          run({
            createdAt: localIso(2026, 7, 30, 9),
            queuedMessages: [{ id: 'm1', text: 'Stacked later', createdAt: localIso(2026, 8, 1, 9) }],
          }),
          {
            turns: [
              turn('turn-1', { user: localIso(2026, 7, 30, 10) }),
              turn('turn-2', { user: localIso(2026, 7, 31, 10) }),
            ],
          } as ThreadState,
        ),
        'r1',
      ).map((r) => r.key)

      // It still renders where it always did, above the turns it will be sent after…
      expect(rows.indexOf('queued:m1')).toBeLessThan(rows.indexOf('turn-1:user'))
      // …with no rule above it claiming the July transcript below happened on Aug 1…
      expect(rows).not.toContain('queued:m1:day-separator')
      // …and the real Jul 30 → Jul 31 boundary between the turns intact.
      expect(rows.filter((key) => key.endsWith(':day-separator'))).toEqual(['turn-2:day-separator'])
    })

    it('draws the day rule as an announced separator through the real component tree', () => {
      render(
        <QueryClientProvider client={createQueryClient()}><SessionTranscript
          runId="r1"
          viewId="main"
          mode="document"
          sections={mainTranscriptSections(run({ task: '' }), {
            turns: [
              turn('turn-1', { user: localIso(2026, 7, 31, 23) }),
              turn('turn-2', { user: localIso(2026, 8, 1, 9) }),
            ],
          } as ThreadState)}
        /></QueryClientProvider>,
      )
      const separator = document.querySelector('[data-slot="day-separator"]')!
      expect(separator.getAttribute('role')).toBe('separator')
      // Assistive tech gets the same anchor a sighted reader has, not just the two decorative rules.
      expect(separator.getAttribute('aria-label')).toContain('2026')
      expect(separator.querySelector('time')?.getAttribute('datetime')).toBe('2026-08-01')
    })

    it('renders the bubble time and the turn duration through the shared transcript', () => {
      const startedAt = localIso(2026, 7, 31, 14, 32)
      render(
        <QueryClientProvider client={createQueryClient()}><SessionTranscript
          runId="r1"
          viewId="main"
          mode="document"
          sections={mainTranscriptSections(run({ task: '' }), {
            turns: [
              turn('turn-1', {
                user: startedAt,
                startedAt,
                completedAt: new Date(new Date(startedAt).getTime() + 252_000).toISOString(),
              }),
            ],
          } as ThreadState)}
        /></QueryClientProvider>,
      )
      expect(document.querySelector('[data-slot="user-bubble"] [data-slot="message-time"]')).not.toBeNull()
      expect(document.querySelector('[data-slot="turn-time"]')?.textContent).toContain('· 4m 12s')
    })
  })

  it('groups the same normalized entries for an agent section', () => {
    const entries = [tool('read-1'), tool('read-2')]
    const rows = buildTranscriptRows(agentTranscriptSections('agent-1', entries), 'r1')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.key).toBe('agent:agent-1:activity')
    expect(rows[0]?.content).toMatchObject({ kind: 'block', block: { kind: 'activity' } })
  })
})

describe('SessionTranscript', () => {
  it('names the document transcript and its messages without announcing streaming text', () => {
    const { getByRole } = render(
      <QueryClientProvider client={createQueryClient()}>
        <SessionTranscript
          runId="conversation"
          viewId="main"
          mode="document"
          renderMode="flat"
          sections={[{
            id: 'turn',
            userMessage: { text: 'Explain the change' },
            settled: false,
            entries: [{ kind: 'message', id: 'answer', role: 'assistant', text: 'Partial reply', phase: 'final' }],
          }]}
        />
      </QueryClientProvider>,
    )

    const transcript = getByRole('region', { name: 'Conversation' })
    const messages = within(transcript)
    expect(messages.getByRole('group', { name: 'User message' }).textContent).toContain('Explain the change')
    const reply = messages.getByRole('group', { name: 'Assistant message' })
    expect(reply.textContent).toContain('Partial reply')
    expect(reply.getAttribute('data-streaming')).toBe('true')
    expect(reply.closest('[aria-live], [role="log"], [role="status"], [role="alert"]')).toBeNull()
  })

  it('keeps an explicitly reopened activity box on revisit, without leaking it to another task', () => {
    const sections: TranscriptSection[] = [{ id: 'turn', settled: true, entries: [tool('a'), tool('b', { toolKind: 'execute' })] }]
    const show = (id: string) => <SessionTranscript runId={id} viewId="main" mode="document" renderMode="flat" sections={sections} />
    const { rerender, getByRole } = render(show('task-a'))
    fireEvent.click(getByRole('button', { name: /1 command · 1 file/ }))
    expect(document.querySelectorAll('[data-slot="tool-card"]')).toHaveLength(2)
    rerender(show('task-b'))
    expect(document.querySelectorAll('[data-slot="tool-card"]')).toHaveLength(0)
    rerender(show('task-a'))
    expect(document.querySelectorAll('[data-slot="tool-card"]')).toHaveLength(2)
  })

  it.each(['document', 'panel'] as const)('keeps activity collapsed before the answer in %s both live and settled, and lets readers inspect it', mode => {
    const sections = (settled: boolean): TranscriptSection[] => [{
      id: 'turn', settled,
      entries: [tool('a', { toolKind: 'execute', title: 'Ran npm test', output: 'green' }),
        tool('b', { toolKind: 'execute', title: 'Ran npm run build', output: 'built' }),
        { kind: 'message', id: 'answer', role: 'assistant', text: 'The fix is ready.' }],
    }]
    const { rerender, getByRole } = render(<SessionTranscript runId="auto-fold" viewId={mode} sections={sections(false)} mode={mode} />)
    expect(document.querySelectorAll('[data-slot="tool-card"]')).toHaveLength(0)
    rerender(<SessionTranscript runId="auto-fold" viewId={mode} sections={sections(true)} mode={mode} />)
    expect(document.querySelectorAll('[data-slot="tool-card"]')).toHaveLength(0)
    expect(document.querySelector('[data-slot="assistant-message"]')?.textContent).toContain('The fix is ready.')
    fireEvent.click(getByRole('button', { name: /2 commands/ }))
    expect(document.querySelectorAll('[data-slot="tool-card"]')).toHaveLength(2)
  })

  const entries: ThreadEntry[] = [
    { kind: 'message', id: 'm1', role: 'assistant', text: 'Shared prose' },
    { kind: 'reasoning', id: 'r1', text: 'Shared reasoning' },
    tool('exec', {
      name: 'Bash',
      toolKind: 'execute',
      title: 'Ran npm test',
      output: 'all green',
      exitCode: 0,
    }),
    { kind: 'note', id: 'n1', text: 'Lifecycle note', tone: 'dim' },
    { kind: 'image', id: 'i1', url: '/shot.png', name: 'agent screenshot' },
  ]
  const sections: TranscriptSection[] = [{ id: 'shared', entries }]

  it.each(['document', 'panel'] as const)(
    'renders the canonical entry primitives in %s mode',
    (mode) => {
      render(
        <SessionTranscript runId="r1" viewId={mode} sections={sections} mode={mode} />,
      )
      expect(document.querySelector('[data-slot="assistant-message"]')?.textContent).toContain('Shared prose')
      expect(document.querySelector('[data-slot="note-line"]')).toBeNull()
      expect(document.querySelector('[data-slot="execution-details"]')).toBeNull()
      expect(document.querySelector('img[alt="agent screenshot"]')).not.toBeNull()
      fireEvent.click(document.querySelector('[data-slot="activity-box"] button')!)
      expect(document.querySelector('[data-slot="reasoning"]')?.textContent).toContain('Shared reasoning')
      expect(document.querySelector('[data-slot="tool-card"]')?.textContent).toContain('npm test')
      const details = document.querySelector('[data-slot="execution-details"]') as HTMLDetailsElement
      expect(details).not.toBeNull()
      expect(details.open).toBe(false)
      expect(details.textContent).toContain('Lifecycle note')
    },
  )

  it('updates a memoized activity block when its folded note text changes', () => {
    const sections = (text: string): TranscriptSection[] => [{
      id: 'shared',
      entries: [{ kind: 'note', id: 'note-1', text, tone: 'dim' }],
    }]
    const { rerender } = render(
      <SessionTranscript
        runId="r1"
        viewId="memo-entry"
        sections={sections('Initial response')}
        mode="document"
        renderMode="flat"
      />,
    )

    fireEvent.click(document.querySelector('[data-slot="activity-box"] button')!)
    expect(document.querySelector('[data-slot="note-line"]')?.textContent).toContain('Initial response')
    rerender(
      <SessionTranscript
        runId="r1"
        viewId="memo-entry"
        sections={sections('Updated response')}
        mode="document"
        renderMode="flat"
      />,
    )

    const note = document.querySelector('[data-slot="note-line"]')
    expect(note?.textContent).toContain('Updated response')
    expect(note?.textContent).not.toContain('Initial response')
  })

  it('keeps lifecycle diagnostics inside one trailing activity box without hiding the response', () => {
    const { getByRole } = render(<SessionTranscript runId="diagnostics" viewId="main" mode="document" renderMode="flat" sections={[{
      id: 'turn', settled: true, entries: [
        { kind: 'note', id: 'n1', text: 'Backend exited', tone: 'dim' },
        { kind: 'note', id: 'n2', text: 'Run failed', tone: 'dim' },
        { kind: 'message', id: 'answer', role: 'assistant', text: 'Please retry after signing in.' },
      ],
    }]} />)
    expect(document.querySelector('[data-slot="execution-details"]')).toBeNull()
    expect(document.querySelector('[data-slot="assistant-message"]')?.textContent).toContain('Please retry after signing in.')
    const boxButton = getByRole('button', { name: /Execution details \(2\)/ })
    expect(boxButton.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(boxButton)
    expect(boxButton.getAttribute('aria-expanded')).toBe('true')
    const list = document.querySelector('[data-slot="activity-list"]')!
    expect(list.textContent).toContain('Backend exited')
    expect(list.textContent).toContain('Run failed')
  })

  it('merges notes-only sections into adjacent agent boxes without lone boxes or time rows (notes(1), 3 cmds, turn end, notes(6), text, 3 cmds, turn end, notes(2), notes(1), text)', () => {
    const note = (id: string, tone: 'dim' | 'danger' = 'dim'): ThreadEntry => ({
      kind: 'note',
      id,
      text: `note ${id}`,
      tone,
    })
    const cmd = (id: string) => tool(id, { name: 'Bash', toolKind: 'execute', title: `Ran ${id}` })
    const sections: TranscriptSection[] = [
      {
        id: 't1',
        entries: [note('n1'), cmd('c1'), cmd('c2'), cmd('c3')],
        completedAt: '2026-07-31T00:01:00.000Z',
        settled: true,
      },
      {
        id: 't2-notes',
        entries: [note('n2'), note('n3'), note('n4'), note('n5'), note('n6'), note('n7', 'danger')],
        completedAt: '2026-07-31T00:01:30.000Z',
        settled: true,
      },
      {
        id: 't3',
        entries: [{ kind: 'message', id: 'm1', role: 'assistant', text: 'Halfway update.' }, cmd('c4'), cmd('c5'), cmd('c6')],
        completedAt: '2026-07-31T00:02:00.000Z',
        settled: true,
      },
      {
        id: 't4-notes',
        entries: [note('n8'), note('n9')],
        settled: true,
      },
      {
        id: 't5-notes',
        entries: [note('n10')],
        settled: true,
      },
      {
        id: 't6',
        entries: [{ kind: 'message', id: 'm2', role: 'assistant', text: 'Final answer.' }],
        settled: true,
      },
    ]

    const rows = buildTranscriptRows(sections, 'r1')
    expect(rows.map((r) => r.key)).toEqual([
      't1:activity',
      't1:turn-time',
      't3:m1',
      't3:activity',
      't3:turn-time',
      't6:m2',
    ])
    expect(rows[0]?.content).toMatchObject({
      kind: 'block',
      block: {
        kind: 'activity',
        counts: { commands: 3, failed: 0 },
        notes: [note('n1'), note('n2'), note('n3'), note('n4'), note('n5'), note('n6'), note('n7', 'danger')],
      },
    })
    expect(rows[3]?.content).toMatchObject({
      kind: 'block',
      block: {
        kind: 'activity',
        counts: { commands: 3, failed: 0 },
        notes: [note('n8'), note('n9'), note('n10')],
      },
    })

    render(<SessionTranscript runId="r1" viewId="multi" mode="document" renderMode="flat" sections={sections} />)
    const boxes = [...document.querySelectorAll('[data-slot="activity-box"]')]
    expect(boxes).toHaveLength(2)
    expect(document.querySelectorAll('[data-slot="execution-details"]')).toHaveLength(0)

    fireEvent.click(boxes[0]!.querySelector('button')!)
    fireEvent.click(boxes[1]!.querySelector('button')!)
    const details = [...document.querySelectorAll('[data-slot="execution-details"]')] as HTMLDetailsElement[]
    expect(details).toHaveLength(2)
    expect(details[0]!.open).toBe(false)
    expect(details[0]!.querySelector('summary')?.textContent).toContain('Execution details (7)')
    expect(details[1]!.open).toBe(false)
    expect(details[1]!.querySelector('summary')?.textContent).toContain('Execution details (3)')
  })

  it('folds interleaved notes within turns including a notes-plus-text turn without tools', () => {
    const note = (id: string): ThreadEntry => ({ kind: 'note', id, text: `note ${id}`, tone: 'dim' })
    const cmd = (id: string) => tool(id, { name: 'Bash', toolKind: 'execute', title: `Ran ${id}` })
    const sections: TranscriptSection[] = [
      {
        id: 't1',
        entries: [note('n1'), cmd('c1'), cmd('c2'), cmd('c3')],
        completedAt: '2026-07-31T00:01:00.000Z',
        settled: true,
      },
      {
        id: 't2',
        entries: [note('n2'), note('n3'), note('n4'), note('n5'), note('n6'), note('n7'), { kind: 'message', id: 'm1', role: 'assistant', text: 'Middle prose.' }, cmd('c4'), cmd('c5'), cmd('c6')],
        completedAt: '2026-07-31T00:02:00.000Z',
        settled: true,
      },
      {
        id: 't3',
        entries: [note('n8'), note('n9'), note('n10'), { kind: 'message', id: 'm2', role: 'assistant', text: 'Done.' }],
        settled: true,
      },
    ]

    const rows = buildTranscriptRows(sections, 'r1')
    expect(rows.map((r) => r.key)).toEqual([
      't1:activity',
      't1:turn-time',
      't2:m1',
      't2:activity',
      't2:turn-time',
      't3:m2',
    ])
    expect(rows[3]?.content).toMatchObject({
      block: { kind: 'activity', notes: [2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => note(`n${n}`)) },
    })
  })

  it('never moves notes above the user message that opened their exchange', () => {
    const note = (id: string): ThreadEntry => ({ kind: 'note', id, text: `note ${id}`, tone: 'dim' })
    const rows = buildTranscriptRows([
      { id: 't1', entries: [tool('c1')], settled: true },
      { id: 't2', userMessage: { text: 'Next' }, entries: [note('n1'), { kind: 'message', id: 'm1', role: 'assistant', text: 'Yes.' }], settled: true },
      { id: 't3', entries: [note('n2'), { kind: 'message', id: 'm2', role: 'assistant', text: 'More.' }], settled: true },
    ], 'r1')
    expect(rows.map((r) => r.key)).toEqual(['t1:activity', 't2:user', 't2:m1', 't2:activity', 't3:m2'])
  })

  it('keeps an open box open when its first item changes, within a turn or across sections', () => {
    const note: ThreadEntry = { kind: 'note', id: 'n1', text: 'started', tone: 'dim' }
    const thought = (text: string): ThreadEntry => ({ kind: 'reasoning', id: 'r1', text })
    const steps: Array<[TranscriptSection[], TranscriptSection[]]> = [
      [
        [{ id: 'x', entries: [thought(''), note], settled: false }],
        [{ id: 'x', entries: [thought('first delta'), note], settled: false }],
      ],
      [
        [{ id: 'p', entries: [note], settled: false }],
        [{ id: 'p', entries: [note], settled: true }, { id: 'q', entries: [tool('c1')], settled: false }],
      ],
    ]
    steps.forEach(([before, after], index) => {
      const view = (sections: TranscriptSection[]) => (
        <SessionTranscript runId={`stable-${index}`} viewId="main" mode="document" renderMode="flat" sections={sections} />
      )
      const { container, rerender, unmount } = render(view(before))
      fireEvent.click(container.querySelector('[data-slot="activity-box"] button')!)
      const box = container.querySelector('[data-slot="activity-box"]')
      rerender(view(after))
      expect(container.querySelectorAll('[data-slot="activity-box"]')).toHaveLength(1)
      expect(container.querySelector('[data-slot="activity-box"]')).toBe(box)
      expect(box?.getAttribute('data-state')).toBe('open')
      unmount()
    })
  })

  it('merges a leading notes-only section forward when no previous agent section exists, and backward into prose-only turns', () => {
    const note = (id: string): ThreadEntry => ({ kind: 'note', id, text: `note ${id}`, tone: 'dim' })
    const leading = buildTranscriptRows([
      { id: 'task', userMessageKey: 'task', userMessage: { text: 'Start' }, entries: [] },
      { id: 'pre', entries: [note('n1'), note('n2')], completedAt: '2026-07-31T00:00:30.000Z', settled: true },
      { id: 't1', entries: [{ kind: 'message', id: 'm1', role: 'assistant', text: 'Working' }, tool('r1')], completedAt: '2026-07-31T00:01:00.000Z', settled: true },
    ], 'r1')
    expect(leading.map((r) => r.key)).toEqual(['task', 't1:m1', 'pre:activity', 't1:turn-time'])

    const trailingIntoProse = buildTranscriptRows([
      { id: 't1', entries: [{ kind: 'message', id: 'm1', role: 'assistant', text: 'Reply' }], completedAt: '2026-07-31T00:01:00.000Z', settled: true },
      { id: 'post', entries: [note('n1')], completedAt: '2026-07-31T00:02:00.000Z', settled: true },
    ], 'r1')
    expect(trailingIntoProse.map((r) => r.key)).toEqual(['t1:m1', 't1:activity', 't1:turn-time'])
  })

  it('keeps the activity box open and row key stable when a live notes-only turn gains tools', () => {
    const note1: ThreadEntry = { kind: 'note', id: 'n1', text: 'worktree ready', tone: 'dim' }
    const note2: ThreadEntry = { kind: 'note', id: 'n2', text: 'cleanup complete', tone: 'dim' }
    const make = (entries: ThreadEntry[], settled: boolean): TranscriptSection[] => [{ id: 'turn-1', entries, settled }]

    const { rerender } = render(
      <SessionTranscript runId="stream-stable" viewId="main" mode="document" renderMode="flat" sections={make([note1], false)} />,
    )
    const row = () => document.querySelector('[data-slot="thread-row"][data-row-key="turn-1:activity"]')
    expect(row()).not.toBeNull()
    fireEvent.click(document.querySelector('[data-slot="activity-box"] button')!)
    expect(document.querySelector('[data-slot="activity-box"]')?.getAttribute('data-state')).toBe('open')

    rerender(
      <SessionTranscript
        runId="stream-stable"
        viewId="main"
        mode="document"
        renderMode="flat"
        sections={make([note1, tool('t1', { toolKind: 'execute', title: 'Ran npm test', status: 'running' })], false)}
      />,
    )
    expect(row()).not.toBeNull()
    expect(document.querySelector('[data-slot="activity-box"]')?.getAttribute('data-state')).toBe('open')
    expect(document.querySelector('[data-slot="tool-card"]')?.textContent).toContain('npm test')

    rerender(
      <SessionTranscript
        runId="stream-stable"
        viewId="main"
        mode="document"
        renderMode="flat"
        sections={make([note1, tool('t1', { toolKind: 'execute', title: 'Ran npm test', status: 'completed' }), note2], true)}
      />,
    )
    expect(document.querySelector('[data-slot="activity-box"]')?.getAttribute('data-state')).toBe('open')
    expect(document.querySelector('[data-slot="execution-details"] summary')?.textContent).toContain('Execution details (2)')
  })

  it('updates a memoized tool block when its live output and status change', () => {
    const sections = (status: UiToolItem['status'], output: string): TranscriptSection[] => [{
      id: 'shared',
      entries: [tool('exec', {
        name: 'Bash',
        toolKind: 'execute',
        title: 'Ran npm test',
        status,
        output,
      })],
    }]
    const { rerender } = render(
      <SessionTranscript
        runId="r1"
        viewId="memo-tool"
        sections={sections('running', 'partial output')}
        mode="document"
        renderMode="flat"
      />,
    )

    fireEvent.click(document.querySelector('[data-slot="activity-box"] button')!)
    expect(document.querySelector('[data-slot="tool-card"]')?.getAttribute('data-status')).toBe('running')
    expect(document.querySelector('[data-slot="tool-output"]')?.textContent).toContain('partial output')
    rerender(
      <SessionTranscript
        runId="r1"
        viewId="memo-tool"
        sections={sections('running', 'complete output')}
        mode="document"
        renderMode="flat"
      />,
    )
    expect(document.querySelector('[data-slot="tool-output"]')?.textContent).toContain('complete output')
    expect(document.querySelector('[data-slot="tool-output"]')?.textContent).not.toContain('partial output')

    rerender(
      <SessionTranscript
        runId="r1"
        viewId="memo-tool"
        sections={sections('completed', 'complete output')}
        mode="document"
        renderMode="flat"
      />,
    )
    expect(document.querySelector('[data-slot="tool-card"]')?.getAttribute('data-status')).toBe('completed')
  })

  it('updates an ask block when the injected renderer changes', () => {
    const sections: TranscriptSection[] = [{
      id: 'shared',
      entries: [{
        kind: 'ask',
        id: 'ask-1',
        resolved: false,
        questions: [{
          id: 'q1',
          header: 'Choice',
          question: 'Continue?',
          options: [{ label: 'Yes', description: 'Keep going' }],
        }],
      }],
    }]
    const { rerender } = render(
      <SessionTranscript
        runId="r1"
        viewId="memo-ask"
        sections={sections}
        mode="document"
        renderMode="flat"
        renderAsk={() => <span data-slot="custom-ask">First renderer</span>}
      />,
    )

    expect(document.querySelector('[data-slot="custom-ask"]')?.textContent).toBe('First renderer')
    rerender(
      <SessionTranscript
        runId="r1"
        viewId="memo-ask"
        sections={sections}
        mode="document"
        renderMode="flat"
        renderAsk={() => <span data-slot="custom-ask">Second renderer</span>}
      />,
    )

    expect(document.querySelector('[data-slot="custom-ask"]')?.textContent).toBe('Second renderer')
  })

  it('uses one recursive renderer for task-card children', () => {
    const parent = tool('task', {
      name: 'Task',
      toolKind: 'task',
      title: 'Task: audit auth',
    })
    const child = tool('child', {
      parentItemId: 'task',
      name: 'Bash',
      toolKind: 'execute',
      title: 'Ran npm test',
      output: 'passed',
    })
    render(
      <SessionTranscript
        runId="r1"
        viewId="agent:one"
        sections={[{ id: 'agent:one', entries: [parent, child] }]}
        mode="panel"
      />,
    )
    fireEvent.click(document.querySelector('[data-slot="activity-box"] button')!)
    fireEvent.click(document.querySelector('[data-slot="tool-card"] button')!)
    expect(document.querySelector('[data-slot="tool-nested"]')?.textContent).toContain('npm test')
    expect(document.querySelector('[data-slot="tool-nested"] [data-slot="activity-box"]')).toBeNull()
  })

  it('keeps canonical output, errors, diffs, and exit codes in the agent panel', () => {
    render(
      <SessionTranscript
        runId="r1"
        viewId="agent:details"
        sections={agentTranscriptSections('details', [
          tool('failed-command', {
            name: 'Bash',
            toolKind: 'execute',
            title: 'Ran npm test',
            status: 'failed',
            output: '1 test passed',
            error: '1 test failed',
            exitCode: 1,
            diffs: [{ path: 'src/session.ts', oldText: 'old\n', newText: 'new\n' }],
          }),
        ])}
        mode="panel"
      />,
    )
    fireEvent.click(document.querySelector('[data-slot="activity-box"] button')!)
    const trigger = document.querySelector('[data-slot="tool-card"] button')!
    expect(trigger.textContent).toContain('1')
    fireEvent.click(trigger)
    const card = document.querySelector('[data-slot="tool-card"]')!
    expect(card.textContent).toContain('1 test passed')
    expect(card.textContent).toContain('1 test failed')
    expect(card.textContent).toContain('src/session.ts')
  })

  it('renders an attributed ask instead of silently dropping the entry', () => {
    render(
      <SessionTranscript
        runId="r1"
        viewId="agent:ask"
        sections={agentTranscriptSections('ask', [
          {
            kind: 'ask',
            id: 'ask-1',
            resolved: false,
            questions: [
              {
                id: 'q1',
                header: 'Choice',
                question: 'Continue?',
                options: [{ label: 'Yes', description: 'Keep going' }],
              },
            ],
          },
        ])}
        mode="panel"
      />,
    )
    expect(document.querySelector('[data-slot="ask-card"]')?.textContent).toContain(
      'Open the main session',
    )
  })

  it('leaves settled rows alone when a live frame only grows the last one', () => {
    const renderAsk = vi.fn(() => <p data-slot="test-ask">ask</p>)
    const sections = (tail: string): TranscriptSection[] => [{
      id: 'agent:memo',
      entries: [
        { kind: 'ask', id: 'ask-1', resolved: false, questions: [{ id: 'q1', header: 'Choice', question: 'Continue?', options: [{ label: 'Yes' }] }] },
        { kind: 'message', id: 'm1', role: 'assistant', text: tail },
      ],
    }]
    const view = render(
      <SessionTranscript runId="r1" viewId="memo" sections={sections('Wri')} mode="panel" renderAsk={renderAsk} />,
    )
    expect(renderAsk).toHaveBeenCalledTimes(1)

    view.rerender(
      <SessionTranscript runId="r1" viewId="memo" sections={sections('Writing')} mode="panel" renderAsk={renderAsk} />,
    )

    expect(renderAsk).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-slot="assistant-message"]')?.textContent).toContain('Writing')
  })

  it('provides a bounded, keyboard-scrollable panel with a stable scrollbar gutter', () => {
    render(<SessionTranscript runId="r1" viewId="agent:one" sections={sections} mode="panel" />)
    const viewport = document.querySelector('[data-slot="transcript-viewport"]')!
    expect(viewport.getAttribute('aria-label')).toBe('Agent transcript')
    expect(viewport.getAttribute('tabindex')).toBe('0')
    expect(viewport.className).toContain('overflow-y-auto')
    expect(viewport.className).toContain('[scrollbar-gutter:stable]')
  })

  it('switches a long agent transcript to the shared virtualized rows', () => {
    const longEntries = Array.from({ length: 301 }, (_, index): ThreadEntry => ({
      kind: 'message',
      id: `message-${index}`,
      role: 'assistant',
      text: `message ${index}`,
    }))
    render(
      <SessionTranscript
        runId="r1"
        viewId="agent:long"
        sections={agentTranscriptSections('long', longEntries)}
        mode="panel"
      />,
    )
    expect(document.querySelector('[data-slot="thread-rows"]')?.getAttribute('data-virtualized')).toBe('true')
  })

  it.each([
    ['Claude', claudeSubagent as object[], 'Scanning the auth middleware.'],
  ])('renders %s attributed fixture output through the same component', (_backend, fixture, expected) => {
    const thread = reduceThread(asRunEvents(fixture))
    const selected = collectSubagents(thread.turns)[0]
    expect(selected).toBeDefined()
    render(
      <SessionTranscript
        runId="r1"
        viewId={`agent:${selected!.id}`}
        sections={agentTranscriptSections(selected!.id, subagentChildren(thread.turns, selected!.id))}
        mode="panel"
      />,
    )
    expect(document.querySelector('[data-slot="subagent-stream"]')?.textContent).toContain(expected)
  })

  it('keeps the Codex review fixture honest when it has no attributed children', () => {
    const thread = reduceThread(asRunEvents(codexReview as object[]))
    const selected = collectSubagents(thread.turns)[0]
    expect(selected).toBeDefined()
    const entries = subagentChildren(thread.turns, selected!.id)
    expect(entries).toEqual([])
    render(
      <SessionTranscript
        runId="r1"
        viewId={`agent:${selected!.id}`}
        sections={agentTranscriptSections(selected!.id, entries)}
        mode="panel"
        empty={<p data-slot="codex-empty">No attributed output</p>}
      />,
    )
    expect(document.querySelector('[data-slot="codex-empty"]')?.textContent).toBe('No attributed output')
  })
})

describe('SessionTranscript pair rows', () => {
  it('renders a stable non-timeline pair row and updates it from the authoritative snapshot', () => {
    const view = (snapshot: ReturnType<typeof pairSnapshot>) => {
      const rowModels: TranscriptRowModel[] = [{
        key: 'pair:pair-1',
        scope: 'pair:pair-1',
        content: { kind: 'pair', snapshot },
      }]
      return (
        <QueryClientProvider client={createQueryClient()}>
          <SessionTranscript
            runId="worker-r1"
            viewId="main"
            mode="document"
            renderMode="flat"
            sections={[]}
            rowModels={rowModels}
          />
        </QueryClientProvider>
      )
    }
    const { rerender } = render(view(pairSnapshot()))
    const row = document.querySelector('[data-slot="thread-row"][data-row-key="pair:pair-1"]')
    expect(row?.querySelector('[data-slot="pair-card"]')?.getAttribute('data-phase')).toBe('manager_review')
    expect(row?.querySelector('time')).toBeNull()

    rerender(view(pairSnapshot({ phase: 'complete', completedAt: '2026-11-18T10:05:00.000Z' })))
    expect(document.querySelector('[data-slot="thread-row"][data-row-key="pair:pair-1"]')).toBe(row)
    expect(row?.querySelector('[data-slot="pair-card"]')?.getAttribute('data-phase')).toBe('complete')
    expect(document.querySelectorAll('[data-slot="pair-card"]')).toHaveLength(1)
  })
})
