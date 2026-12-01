import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AppErrorBoundary, RouteErrorBoundary } from './app-error-boundary'
import { I18nProvider } from '@/lib/i18n'

function Boom({ message }: { message: string }): never {
  throw new Error(message)
}

describe('AppErrorBoundary & RouteErrorBoundary', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('catches root render errors and renders recovery UI instead of blanking', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    render(
      <AppErrorBoundary>
        <Boom message="root kaboom" />
      </AppErrorBoundary>,
    )

    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.getByText('Something went wrong')).toBeTruthy()
    expect(screen.getByText(/root kaboom/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Reload app' })).toBeTruthy()
  })

  it('catches route render errors and allows retrying', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    render(
      <I18nProvider>
        <MemoryRouter initialEntries={['/broken']}>
          <RouteErrorBoundary>
            <Routes>
              <Route path="/broken" element={<Boom message="route kaboom" />} />
            </Routes>
          </RouteErrorBoundary>
        </MemoryRouter>
      </I18nProvider>,
    )

    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.getByText('This view ran into an error')).toBeTruthy()
    expect(screen.getByText('route kaboom')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })
})
