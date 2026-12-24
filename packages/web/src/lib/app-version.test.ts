import { afterEach, describe, expect, it, vi } from 'vitest'

import { appVersion } from './app-version'

describe('appVersion', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('shows the installed package version inside the desktop app, whatever engine it runs', () => {
    vi.stubGlobal('__ONNI_DESKTOP__', { platform: 'windows', version: '0.1.0' })
    expect(appVersion('0.9.0-dev')).toBe('0.1')
    expect(appVersion(undefined)).toBe('0.1')
  })

  it('keeps a real patch number', () => {
    vi.stubGlobal('__ONNI_DESKTOP__', { version: '0.1.10' })
    expect(appVersion('0.9.0')).toBe('0.1.10')
  })

  it('falls back to the engine version in a browser or an older shell', () => {
    expect(appVersion('0.1.0')).toBe('0.1.0')
    expect(appVersion(undefined)).toBeNull()
    vi.stubGlobal('__ONNI_DESKTOP__', { platform: 'macos' })
    expect(appVersion('0.1.0')).toBe('0.1.0')
  })
})
