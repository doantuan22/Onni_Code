import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import type { ApiRun } from '@onni/api-client'
import { ThemeProvider } from '@/components/theme-provider'

import { TaskGraphView } from './task-graph'

/**
 * The Activity mode of the task Graph tab (P9). The mapping from runs to nodes is table-tested in
 * `lib/activity-graph.test.ts`; here the view itself: it draws the live tree from the run list
 * and shows each state with a label (not colour alone).
 */
beforeEach(() => {
  window.localStorage.clear()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const run = (over: Record<string, unknown>): ApiRun =>
  ({ id: 'r', title: 'task', status: 'running', createdAt: '2026-11-02T10:00:00Z', steps: [], workflow: 'w', task: 't', ...over }) as unknown as ApiRun

const MANAGER = run({ id: 'm', title: 'Build the landing page', runner: 'claude', model: 'opus', activity: 'monitoring', roster: { manager: { runner: 'claude' }, workers: [] }, dispatch: { rootRunId: 'm' } })
const W1 = run({ id: 'w1', title: 'hero section', runner: 'codex', createdAt: '2026-11-02T10:01:00Z', startedAt: '2026-11-02T10:01:05Z', dispatch: { rootRunId: 'm', parentRunId: 'm' } })
const W2 = run({ id: 'w2', title: 'pricing table', runner: 'antigravity', status: 'failed', error: "antigravity was blocked — blocked by Onni's permission level", createdAt: '2026-11-02T10:02:00Z', dispatch: { rootRunId: 'm', parentRunId: 'm' } })

function mount(runs: ApiRun[], current: ApiRun = MANAGER) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(runs), { headers: { 'content-type': 'application/json' } })))
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <ThemeProvider>
        <MemoryRouter>
          <div style={{ width: 1000, height: 700 }}>
            <TaskGraphView run={current} embedded />
          </div>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  )
}

const cards = () => [...document.querySelectorAll<HTMLElement>('[data-slot="activity-node"]')]

describe('TaskGraphView — Activity mode', () => {
  it('opens on Activity and draws the manager and every worker with a labelled state', async () => {
    mount([MANAGER, W1, W2])
    await waitFor(() => expect(cards()).toHaveLength(3))
    const byRole = (role: string) => cards().find((c) => c.getAttribute('data-role') === role)!
    expect(byRole('manager').getAttribute('data-state')).toBe('monitoring')
    const states = cards().map((c) => c.getAttribute('data-state')).sort()
    expect(states).toEqual(['blocked', 'monitoring', 'running'])
    // State is spelled out as text too, never colour alone.
    expect(document.body.textContent).toContain('Blocked by permission')
    expect(document.body.textContent).toContain('Working')
    expect(document.body.textContent).toContain('hero section')
  })

  it('shows mixed outcomes and drops the selection when a worker folds', async () => {
    const done = Array.from({ length: 10 }, (_, i) => run({ ...W1, id: `d${i}`, status: 'done' }))
    mount([MANAGER, W1, W2, ...done, run({ ...W1, id: 'f', status: 'failed' }), run({ ...W1, id: 'c', status: 'cancelled' })])
    const group = (await screen.findByText('13 finished workers')).closest('[data-slot="activity-node"]')!
    expect(group.getAttribute('data-state')).toBe('failed')
    expect(group.className).toContain('border-danger')
    for (const label of ['10 Done', '1 Failed', '1 Blocked by permission', '1 Cancelled']) {
      expect(group.contains(screen.getByText(label))).toBe(true)
    }
    fireEvent.click(screen.getByText('Show all'))
    fireEvent.click(await screen.findByText(W2.title))
    expect(await screen.findByText('Open task')).toBeTruthy()
    fireEvent.click(screen.getByText('Group finished'))
    await waitFor(() => expect(cards()).toHaveLength(3))
    fireEvent.click(screen.getByText('Show all workers'))
    await screen.findByText(W2.title)
    expect(screen.queryByText('Open task')).toBeNull()
  })

  it('shows only nonzero counts and treats permission blocks as danger even without failures', async () => {
    const blocked = Array.from({ length: 13 }, (_, i) => run({ ...W2, id: `b${i}` }))
    mount([MANAGER, ...blocked])
    const group = (await screen.findByText('13 Blocked by permission')).closest('[data-slot="activity-node"]')!
    expect(group.getAttribute('data-state')).toBe('blocked')
    expect(group.className).toContain('border-danger')
    expect(group.textContent).not.toMatch(/Done|Failed|Cancelled/)
  })

  it('draws a plain single task as one agent node', async () => {
    const solo = run({ id: 's', title: 'fix the bug', runner: 'claude' })
    mount([solo], solo)
    await waitFor(() => expect(cards()).toHaveLength(1))
    expect(cards()[0]!.getAttribute('data-role')).toBe('solo')
  })

  it('always shows the Activity view with no Flow switch', async () => {
    mount([MANAGER, W1])
    await waitFor(() => expect(cards().length).toBeGreaterThan(0))
    expect(document.querySelector('[data-slot="graph-mode"]')).toBeNull()
    expect(document.querySelector('[data-mode="flow"]')).toBeNull()
    expect(document.querySelector('[data-mode="activity"]')).toBeNull()
    expect(document.querySelector('[data-slot="activity-graph"]')).not.toBeNull()
  })

  it('degrades to a message when the runs cannot be read', { timeout: 30_000 }, async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })))
    render(
      <QueryClientProvider client={createQueryClient()}>
        <ThemeProvider>
          <MemoryRouter>
            <TaskGraphView run={MANAGER} embedded />
          </MemoryRouter>
        </ThemeProvider>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(screen.getByText('The activity map did not load')).toBeTruthy(), { timeout: 15_000 })
  })

  it('does not arm a 5s refresh timer when all runs are already settled beyond the flow window', async () => {
    const done = run({ id: 'd', title: 'finished task', status: 'done', finishedAt: '2026-01-01T00:00:00Z' })
    const intervalSpy = vi.spyOn(globalThis, 'setInterval')
    try {
      mount([done], done)
      await waitFor(() => expect(cards()).toHaveLength(1))
      expect(intervalSpy.mock.calls.filter(([, ms]) => ms === 5000)).toHaveLength(0)
    } finally {
      intervalSpy.mockRestore()
    }
  })

  it('pauses graph animations when the tab is hidden and resumes when visible', async () => {
    let hidden = false
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
    try {
      mount([MANAGER, W1])
      await waitFor(() => expect(cards()).toHaveLength(2))
      const container = document.querySelector('[data-slot="activity-graph"]')!
      expect(container.className).not.toContain('activity-graph-paused')

      hidden = true
      fireEvent(document, new Event('visibilitychange'))
      expect(container.className).toContain('activity-graph-paused')

      hidden = false
      fireEvent(document, new Event('visibilitychange'))
      expect(container.className).not.toContain('activity-graph-paused')
    } finally {
      delete (document as { hidden?: boolean }).hidden
    }
  })
})
