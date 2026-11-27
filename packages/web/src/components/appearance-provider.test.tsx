import * as React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DEFAULT_SCENE_PREFERENCES, type Appearance } from '@/lib/appearance'
import { AppearanceProvider, useAppearance } from './appearance-provider'

const { queryState, putWorkspaceUiState } = vi.hoisted(() => ({
  queryState: { data: undefined as { appearance?: Appearance } | undefined },
  putWorkspaceUiState: vi.fn(),
}))

vi.mock('@/api/client', () => ({ putWorkspaceUiState }))
vi.mock('@/api/queries', () => ({
  useWorkspaceUiState: () => queryState,
  workspaceQueryKeys: { uiState: ['workspace', 'ui-state'] },
}))
vi.mock('@/components/ui/toaster', () => ({ toast: vi.fn() }))

const serverAppearance: Appearance = {
  accent: 'violet',
  density: 'ultra',
  width: 'narrow',
  scene: {
    ...DEFAULT_SCENE_PREFERENCES,
    on: true,
    id: 'vn-halong',
    visibility: 0.4,
    speed: 0.75,
    timeSource: 'fixed',
    time: 'night',
  },
}

function Controls() {
  const appearance = useAppearance()
  return (
    <>
      <output data-testid={'density'}>{appearance.density}</output>
      <output data-testid={'width'}>{appearance.width}</output>
      <output data-testid={'scene-speed'}>{appearance.scene.speed}</output>
      <button onClick={() => appearance.setDensity('compact')}>Compact density</button>
      <button onClick={() => appearance.setWidth('wide')}>Wide width</button>
      <button onClick={() => appearance.setScene({ ...appearance.scene, speed: 1.5 })}>Faster scene</button>
    </>
  )
}

function app(queryClient: QueryClient) {
  return (
    <QueryClientProvider client={queryClient}>
      <AppearanceProvider><Controls /></AppearanceProvider>
    </QueryClientProvider>
  )
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

let queryClient: QueryClient

beforeEach(() => {
  queryState.data = undefined
  putWorkspaceUiState.mockReset()
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
})

afterEach(() => {
  cleanup()
  queryClient.clear()
})

describe('AppearanceProvider', () => {
  it('rebases edits made before the initial GET without saving mirror defaults', async () => {
    const rendered = render(app(queryClient))
    fireEvent.click(screen.getByRole('button', { name: 'Compact density' }))
    fireEvent.click(screen.getByRole('button', { name: 'Faster scene' }))
    expect(putWorkspaceUiState).not.toHaveBeenCalled()

    queryState.data = { appearance: serverAppearance }
    rendered.rerender(app(queryClient))

    await waitFor(() => expect(putWorkspaceUiState).toHaveBeenCalledTimes(1))
    expect(putWorkspaceUiState.mock.calls[0]![0]).toEqual({
      appearance: { ...serverAppearance, density: 'compact', scene: { ...serverAppearance.scene, speed: 1.5 } },
    })
    expect(screen.getByTestId('width').textContent).toBe('narrow')
  })

  it('serializes writes and merges successive field edits from the latest appearance', async () => {
    queryState.data = { appearance: serverAppearance }
    const first = deferred<{ appearance: Appearance }>()
    const second = deferred<{ appearance: Appearance }>()
    putWorkspaceUiState.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    render(app(queryClient))
    await waitFor(() => expect(screen.getByTestId('density').textContent).toBe('ultra'))

    fireEvent.click(screen.getByRole('button', { name: 'Compact density' }))
    fireEvent.click(screen.getByRole('button', { name: 'Wide width' }))
    await waitFor(() => expect(putWorkspaceUiState).toHaveBeenCalledTimes(1))
    expect(putWorkspaceUiState).toHaveBeenCalledTimes(1)
    expect(putWorkspaceUiState.mock.calls[0]![0]).toEqual({ appearance: { ...serverAppearance, density: 'compact' } })

    await act(async () => { first.resolve({ appearance: { ...serverAppearance, density: 'compact' } }) })
    await waitFor(() => expect(putWorkspaceUiState).toHaveBeenCalledTimes(2))
    expect(putWorkspaceUiState.mock.calls[1]![0]).toEqual({
      appearance: { ...serverAppearance, density: 'compact', width: 'wide' },
    })
    await act(async () => { second.resolve({ appearance: { ...serverAppearance, density: 'compact', width: 'wide' } }) })
  })
})
