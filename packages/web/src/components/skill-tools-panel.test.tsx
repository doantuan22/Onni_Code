import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SKILL_TOOLS } from '@onni/api-client'
import { createQueryClient } from '@/api/query-client'
import { workspaceQueryKeys } from '@/api/queries'
import { SkillToolsPanel } from './skill-tools-panel'

function show(skillTools: unknown) {
  const client = createQueryClient()
  client.setQueryData(workspaceQueryKeys.config, { skillTools })
  render(<QueryClientProvider client={client}><SkillToolsPanel /></QueryClientProvider>)
}

describe('SkillToolsPanel', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals() })

  it('sends only the switch that changed and shows the saved answer', async () => {
    const off = { enabled: true, tools: { ...DEFAULT_SKILL_TOOLS.tools, find_impact: false } }
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => init?.method === 'PUT'
      ? new Response(JSON.stringify({ skillTools: off }), { status: 200, headers: { 'content-type': 'application/json' } })
      : new Promise<never>(() => {}))
    vi.stubGlobal('fetch', fetch)
    show(DEFAULT_SKILL_TOOLS)
    fireEvent.click(screen.getByRole('switch', { name: 'Find impact' }))
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Find impact' }).getAttribute('aria-checked')).toBe('false'))
    const put = fetch.mock.calls.find(([, init]) => init?.method === 'PUT')
    expect(JSON.parse(String(put?.[1]?.body))).toEqual({ skillTools: { tools: { find_impact: false } } })
  })

  it('locks the single switches while the group is off, and hides on a server without them', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<never>(() => {})))
    show({ ...DEFAULT_SKILL_TOOLS, enabled: false })
    expect(screen.getByRole('switch', { name: 'Use skill' }).hasAttribute('disabled')).toBe(true)
    cleanup()
    show(undefined)
    expect(screen.queryByText('Skill tools')).toBeNull()
  })
})
