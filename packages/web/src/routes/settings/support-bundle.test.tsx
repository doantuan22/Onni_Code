import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { I18nProvider } from '@/lib/i18n'
import { SupportBundle } from './support-bundle'

const setInvoke = (invoke: unknown) => {
  ;(globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = invoke === undefined ? undefined : { invoke }
}

afterEach(() => {
  cleanup()
  setInvoke(undefined)
})

describe('SupportBundle', () => {
  it('renders nothing outside the desktop shell', () => {
    const { container } = render(<I18nProvider><SupportBundle /></I18nProvider>)
    expect(container.querySelector('[data-slot="support-bundle"]')).toBeNull()
  })

  it('asks the shell for the bundle and reports the folder', async () => {
    const invoke = vi.fn(async () => '/home/u/.onni/support-bundles/1')
    setInvoke(invoke)
    render(<I18nProvider><SupportBundle /></I18nProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'Export support bundle' }))
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('export_support_bundle'))
    await waitFor(() => expect((screen.getByRole('button', { name: 'Export support bundle' }) as HTMLButtonElement).disabled).toBe(false))
  })
})
