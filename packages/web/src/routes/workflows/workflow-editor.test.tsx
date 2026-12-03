import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import type { WorkflowDef, WorkflowsResponse } from '@onni/api-client'
import { ThemeProvider } from '@/components/theme-provider'
import { Toaster, resetToasts } from '@/components/ui/toaster'

import { WorkflowEditorRoute } from './workflow-editor'

/** What the editor opens, and what Save / Delete / Build / Export send. The server owns YAML, so
 *  the parse answer is stubbed. */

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
  act(() => resetToasts())
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const QUICK: WorkflowDef = { name: 'quick-task', source: 'built-in', steps: [{ id: 'task', prompt: '{{task}}' }] }

const SHIP: WorkflowDef = {
  name: 'ship-it',
  description: 'Fix then review.',
  source: 'file',
  path: '.ai/onni/workflows/ship-it.yaml',
  steps: [
    { id: 'om-fix', name: 'om-fix', skill: 'om-fix', prompt: '{{task}}' },
    { id: 'om-review', name: 'om-review', skill: 'om-review', prompt: '{{task}}' },
  ],
}

const VERIFY = { name: 'verify', steps: [{ id: 'implement', prompt: '{{task}}' }, { id: 'tests', command: 'npm test' }] }

interface SentRequest {
  path: string
  method: string
  body: unknown
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function stubFetch(overrides: Record<string, () => Response> = {}): SentRequest[] {
  const sent: SentRequest[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = String(input)
      const method = init.method ?? 'GET'
      sent.push({ path, method, body: init.body ? JSON.parse(String(init.body)) : undefined })
      const override = overrides[`${method} ${path}`]
      if (override) return override()
      if (method === 'GET' && path === '/api/v1/workflows') {
        return json({ workflows: [QUICK, SHIP], issues: [] } satisfies WorkflowsResponse)
      }
      if (method === 'POST' && path === '/api/v1/workflows/parse') {
        return json({ name: SHIP.name, description: SHIP.description, steps: SHIP.steps })
      }
      return json({ error: 'not found' }, 404)
    }),
  )
  return sent
}

function renderAt(entry: string) {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[entry]}>
          <Routes>
            <Route path="/workflows" element={<WorkflowEditorRoute />} />
            <Route path="/workflows/:name" element={<WorkflowEditorRoute />} />
          </Routes>
          <Toaster />
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  )
}

const box = () => screen.findByLabelText<HTMLTextAreaElement>('Workflow YAML')
const saveButton = () => screen.getByRole<HTMLButtonElement>('button', { name: /^Save/ })
const sentTo = (sent: SentRequest[], method: string, path: string) => sent.filter((r) => r.method === method && r.path === path)

async function clickSave() {
  await waitFor(() => expect(saveButton().disabled).toBe(false))
  fireEvent.click(saveButton())
}

describe('WorkflowEditorRoute', () => {
  it('opens a saved workflow as YAML, and a built-in as a copy', async () => {
    stubFetch()
    renderAt('/workflows/ship-it')
    await waitFor(async () => expect((await box()).value).toContain('name: ship-it\n'))
    cleanup()
    renderAt('/workflows/quick-task')
    await waitFor(async () => expect((await box()).value).toContain('name: quick-task-copy'))
  })

  it('shows the server’s parse error and keeps Save disabled', async () => {
    stubFetch({ 'POST /api/v1/workflows/parse': () => json({ error: 'not valid YAML: bad indent' }, 400) })
    renderAt('/workflows')
    expect((await screen.findByRole('alert')).textContent).toContain('bad indent')
    expect(saveButton().disabled).toBe(true)
  })

  it('saves a pure skill stack in the compact form, overwriting its own file', async () => {
    const sent = stubFetch({ 'POST /api/v1/workflows': () => json({ path: '.ai/onni/workflows/ship-it.yaml', name: 'ship-it' }, 201) })
    renderAt('/workflows/ship-it')
    await box()
    await clickSave()
    await waitFor(() => expect(sentTo(sent, 'POST', '/api/v1/workflows')).toHaveLength(1))
    expect(sentTo(sent, 'POST', '/api/v1/workflows')[0]?.body).toEqual({
      name: 'ship-it',
      description: 'Fix then review.',
      skills: ['om-fix', 'om-review'],
      overwrite: true,
    })
  })

  it('saves anything richer as a version 2 graph, asking before replacing another file', async () => {
    let calls = 0
    const sent = stubFetch({
      'POST /api/v1/workflows/parse': () => json(VERIFY),
      'POST /api/v1/workflows/graph': () =>
        calls++ === 0 ? json({ error: 'workflow file already exists', exists: true }, 409) : json({ path: 'x/verify.yaml', name: 'verify' }, 201),
    })
    renderAt('/workflows')
    await box()
    await clickSave()
    fireEvent.click(await screen.findByRole('button', { name: 'Overwrite' }))
    await waitFor(() => expect(sentTo(sent, 'POST', '/api/v1/workflows/graph')).toHaveLength(2))
    const bodies = sentTo(sent, 'POST', '/api/v1/workflows/graph').map((r) => r.body as { name: string; overwrite: boolean })
    expect(bodies.map((b) => b.overwrite)).toEqual([false, true])
    expect(bodies[0]?.name).toBe('verify')
  })

  it('deletes a file workflow after a confirm, and offers no delete on a built-in', async () => {
    const sent = stubFetch({ 'DELETE /api/v1/workflows/ship-it': () => json({ ok: true }) })
    renderAt('/workflows/ship-it')
    fireEvent.click(await screen.findByRole('button', { name: /Delete workflow/ }))
    expect(sentTo(sent, 'DELETE', '/api/v1/workflows/ship-it')).toHaveLength(0)
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(sentTo(sent, 'DELETE', '/api/v1/workflows/ship-it')).toHaveLength(1))
    cleanup()
    renderAt('/workflows/quick-task')
    await box()
    expect(screen.queryByRole('button', { name: /Delete workflow/ })).toBeNull()
  })

  it('writes the planner’s chain into the box and exports the text', async () => {
    const sent = stubFetch({
      'POST /api/v1/plan': () => json({ name: 'fix-and-test', steps: VERIFY.steps, rationale: 'two steps', fallback: false }),
    })
    const downloads: string[] = []
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => undefined }))
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download)
    })
    renderAt('/workflows')
    await box()
    fireEvent.change(screen.getByPlaceholderText(/implement, run the tests/), { target: { value: 'fix it and test' } })
    fireEvent.click(screen.getByRole('button', { name: 'Build workflow' }))
    await waitFor(async () => expect((await box()).value).toContain('command: npm test'))
    expect(sentTo(sent, 'POST', '/api/v1/plan')[0]?.body).toEqual({ task: 'fix it and test' })
    await waitFor(() => expect(saveButton().disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'Export YAML' }))
    expect(downloads).toEqual(['ship-it.yaml'])
  })
})
