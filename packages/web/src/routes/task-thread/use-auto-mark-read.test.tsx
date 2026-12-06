import { createElement, type ReactNode } from 'react'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAutoMarkRead } from './use-auto-mark-read'

type Run = Parameters<typeof useAutoMarkRead>[0] & object

const live: Run = {
  id: 'run-1',
  status: 'running',
  finishedAt: undefined,
  seenAt: undefined,
  archived: false,
  autoResumeAt: undefined,
  awaitingAnswerSince: undefined,
  lastSeq: 40,
  lastViewedSeq: 12,
}
const finished: Run = { ...live, status: 'done', finishedAt: '2026-12-06T10:00:00.000Z', lastSeq: undefined, lastViewedSeq: undefined }

let reads = 0

beforeEach(() => {
  reads = 0
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).endsWith('/read')) reads += 1
    return new Response(JSON.stringify({ id: 'run-1', seenAt: '2026-12-06T10:05:00.000Z' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function mount(initial: { run: Run; id: string }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
  const suppressed = { current: undefined as string | undefined }
  const view = renderHook((props: { run: Run; id: string }) => useAutoMarkRead(props.run, props.id, suppressed), {
    initialProps: initial,
    wrapper,
  })
  return { view, suppressed }
}

describe('useAutoMarkRead', () => {
  // The regression: a running manager with unseen events is "unread" by sequence, `/read` never
  // clears that, and the optimistic seenAt re-ran the effect — dozens of posts that cancelled the
  // runs-list refetch the sidebar and graph depend on.
  it('never posts a receipt for a live run, however its read fields move', async () => {
    const { view } = mount({ run: live, id: 'run-1' })
    for (let i = 0; i < 5; i += 1) {
      view.rerender({ run: { ...live, seenAt: `2026-12-06T10:0${i}:00.000Z`, lastSeq: 41 + i }, id: 'run-1' })
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(reads).toBe(0)
  })

  it('posts one receipt for a finished unread run, even when seenAt flips back and forth', async () => {
    const { view } = mount({ run: finished, id: 'run-1' })
    await waitFor(() => expect(reads).toBe(1))
    view.rerender({ run: { ...finished, seenAt: '2026-12-06T09:00:00.000Z' }, id: 'run-1' })
    view.rerender({ run: { ...finished, seenAt: undefined }, id: 'run-1' })
    view.rerender({ run: { ...finished, seenAt: '2026-12-06T09:30:00.000Z' }, id: 'run-1' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(reads).toBe(1)
  })

  it('marks a run that finishes again, and a task reopened after leaving it', async () => {
    const { view } = mount({ run: finished, id: 'run-1' })
    await waitFor(() => expect(reads).toBe(1))
    view.rerender({ run: { ...finished, finishedAt: '2026-12-06T11:00:00.000Z' }, id: 'run-1' })
    await waitFor(() => expect(reads).toBe(2))
    view.rerender({ run: { ...finished, id: 'run-2' }, id: 'run-2' })
    await waitFor(() => expect(reads).toBe(3))
    view.rerender({ run: { ...finished, finishedAt: '2026-12-06T11:00:00.000Z' }, id: 'run-1' })
    await waitFor(() => expect(reads).toBe(4))
  })

  it('leaves a run alone while it is suppressed after "Mark unread"', async () => {
    const { view, suppressed } = mount({ run: { ...finished, seenAt: '2026-12-06T10:30:00.000Z' }, id: 'run-1' })
    suppressed.current = 'run-1'
    view.rerender({ run: { ...finished, seenAt: undefined }, id: 'run-1' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(reads).toBe(0)
  })
})
