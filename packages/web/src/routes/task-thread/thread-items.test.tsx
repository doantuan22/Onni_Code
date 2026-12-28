import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { RunEvent } from '@onni/api-client'
import type { UiToolItem } from '@onni/api-client'
import { createQueryClient } from '@/api/query-client'
import { workspaceQueryKeys } from '@/api/queries'

import bashAndScreenshot from '../../../../work/src/core/__fixtures__/claude/bash-and-screenshot.expected.json'
import failedAndDenied from '../../../../work/src/core/__fixtures__/claude/failed-and-denied.expected.json'
import subagentTask from '../../../../work/src/core/__fixtures__/claude/subagent-task.expected.json'
import thinkingEditWriteTodo from '../../../../work/src/core/__fixtures__/claude/thinking-edit-write-todo.expected.json'
import codexCommandLifecycle from '../../../../work/src/core/__fixtures__/codex/command-lifecycle.expected.json'
import { groupThreadItems, type ActivityBlock } from './thread-groups'
import {
  ActivityBox,
  AgentUpdateRequiredCard,
  AssistantMessage,
  isNearBottom,
  OUTPUT_CLAMP_LINES,
  ProviderAuthRequiredCard,
  ReasoningItem,
  ToolCard,
  UserBubble,
  WorkingIndicator,
} from './thread-items'
import { ThreadCardCache, clearOpenCardCache } from './thread-open-cards'
import { reduceThread } from './thread-state'
import { SessionTranscript } from './session-transcript'
import { I18nProvider } from '@/lib/i18n'
import { setViMessages } from '@/lib/i18n/messages'
import { viMessages } from '@/lib/i18n/vi-messages'

afterEach(cleanup)

describe('assistant response controls', () => {
  it('copies the complete Markdown response', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    try {
      const text = '**Verified** with `npm test`.'
      render(<AssistantMessage text={text} />)
      fireEvent.click(screen.getByRole('button', { name: 'Copy response' }))
      await act(async () => {})
      expect(writeText).toHaveBeenCalledWith(text)
    } finally { vi.unstubAllGlobals() }
  })

  it('keeps historical and reduced-motion text static', () => {
    const { rerender } = render(<AssistantMessage text="A settled answer." />)
    expect(document.querySelector('[data-sd-animate]')).toBeNull()
    const media = vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    vi.stubGlobal('matchMedia', media)
    try {
      rerender(<AssistantMessage text="A streaming answer." streaming />)
      expect(document.querySelector('[data-sd-animate]')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Copy response' })).toBeNull()
    } finally { vi.unstubAllGlobals() }
  })
})

describe('ProviderAuthRequiredCard', () => {
  it.each([
    ['claude', 'Claude Code'],
    ['codex', 'Codex'],
    ['opencode', 'OpenCode'],
  ] as const)('renders accessible fixed recovery guidance for %s', (provider, label) => {
    render(
      <MemoryRouter initialEntries={['/p/acme/tasks/r1']}>
        <ProviderAuthRequiredCard incident={{
          kind: 'provider-auth-required',
          id: 'v1:2',
          provider,
          authFailureId: 'incident-1',
        }} />
      </MemoryRouter>,
    )

    expect(screen.getByRole('alert').textContent).toContain(`This run needed ${label} authorization`)
    expect(screen.getByRole('alert').textContent).toContain(
      `Review ${label} settings before retrying.`,
    )
    expect(screen.getByRole('alert').textContent).not.toContain(`${label} needs authorization`)
    const link = screen.getByRole('link', { name: 'Open provider settings' })
    expect(link.getAttribute('href')).toBe('/p/acme/settings/agents#providers')
    expect(link.getAttribute('tabindex')).not.toBe('-1')
  })

  it('names the rejected agent account and links to Agent accounts (telemetry 9e4a95db)', () => {
    // The listing never answers, so the label below can only come from the seeded cache.
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
    const client = createQueryClient()
    client.setQueryData(workspaceQueryKeys.agentProfiles, { profiles: [
      { id: 'work', provider: 'codex', label: 'Codex work' },
      { id: 'work', provider: 'claude', label: 'Work login' },
    ] })
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/p/acme/tasks/r1']}>
          <ProviderAuthRequiredCard incident={{
            kind: 'provider-auth-required',
            id: 'v1:2',
            provider: 'claude',
            authFailureId: 'incident-1',
            profileId: 'work',
          }} />
        </MemoryRouter>
      </QueryClientProvider>,
    )

    expect(screen.getByRole('alert').textContent).toContain('This run needed Claude Code account “Work login” to be signed in')
    expect(screen.queryByRole('link', { name: 'Open provider settings' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Open agent accounts' }).getAttribute('href')).toBe('/settings/global/accounts')
    vi.unstubAllGlobals()
  })
})

describe('AgentUpdateRequiredCard', () => {
  const renderCard = () =>
    render(
      <QueryClientProvider client={createQueryClient()}>
        <AgentUpdateRequiredCard incident={{ kind: 'agent-update-required', id: 'v2:3:update', provider: 'opencode' }} />
      </QueryClientProvider>,
    )

  it('asks the server to open the CLI update', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ opened: true, command: "'opencode' upgrade" }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    try {
      renderCard()
      expect(screen.getByRole('alert').textContent).toContain('OpenCode needs an update')
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Update OpenCode' })))
      expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain('/providers/opencode/update')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('shows the command to run when no terminal could be opened', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({
        error: 'No terminal emulator could be opened. Run this command manually.',
        command: "'opencode' upgrade",
      }), { status: 409, headers: { 'content-type': 'application/json' } }),
    ))
    try {
      renderCard()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Update OpenCode' })))
      const manual = await screen.findByText("'opencode' upgrade")
      expect(manual.tagName).toBe('CODE')
      expect(screen.getByText(/No terminal emulator could be opened/)).toBeTruthy()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('offers no button for a CLI that cannot update itself', () => {
    render(
      <QueryClientProvider client={createQueryClient()}>
        <AgentUpdateRequiredCard incident={{ kind: 'agent-update-required', id: 'v2:3:update', provider: 'codex' }} />
      </QueryClientProvider>,
    )
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByRole('alert').textContent).toContain('the way you installed it')
  })
})

/**
 * The tool cards, driven by REAL items: every fixture item below is pulled verbatim out of the
 * golden `.expected.json` mapper outputs (the exact v2 wire shapes the R2 mappers are pinned
 * to), never hand-invented.
 */

/** The `item` payload of a fixture's `item.*` event, by id + status. */
function goldenItem(events: object[], id: string, status: UiToolItem['status']): UiToolItem {
  for (const event of events as Array<{ item?: UiToolItem }>) {
    if (event.item?.kind === 'tool' && event.item.id === id && event.item.status === status) return event.item
  }
  throw new Error(`no golden tool item ${id} with status ${status}`)
}

const asRunEvents = (events: object[]): RunEvent[] =>
  events.map((event, index) => ({ seq: index + 1, ts: '2026-07-14T12:00:00.000Z', ...event }) as RunEvent)

const card = () => document.querySelector('[data-slot="tool-card"]')!
const trigger = (name: RegExp) => screen.getByRole('button', { name })

describe('ToolCard — states', () => {
  it('closes a manually expanded command once it succeeds, and allows reopening the result', () => {
    const item = { ...goldenItem(bashAndScreenshot, 'toolu_mock_1', 'running'), output: 'working' }
    const { rerender } = render(<ToolCard item={item} />)
    fireEvent.click(trigger(/Ran/))
    fireEvent.click(trigger(/Ran/))
    expect(document.querySelector('[data-slot="tool-output"]')).toBeTruthy()
    rerender(<ToolCard item={{ ...item, status: 'completed', output: 'done' }} />)
    expect(document.querySelector('[data-slot="tool-output"]')).toBeNull()
    fireEvent.click(trigger(/Ran/))
    expect(document.querySelector('[data-slot="tool-output"]')?.textContent).toContain('done')
    rerender(<ToolCard item={{ ...item, status: 'completed', output: 'done' }} />)
    expect(document.querySelector('[data-slot="tool-output"]')).toBeTruthy()
  })

  it('running without output: shimmering verb, spinner, locked (disabled trigger, no chevron)', () => {
    const item = goldenItem(bashAndScreenshot, 'toolu_mock_1', 'running')
    render(<ToolCard item={item} />)
    expect(card().getAttribute('data-status')).toBe('running')
    const button = trigger(/Ran.*git status --short/)
    expect((button as HTMLButtonElement).disabled).toBe(true)
    expect(button.querySelector('.shimmer')?.textContent).toBe('Ran')
    expect(screen.getByRole('status', { name: 'Running' })).toBeTruthy()
    expect(document.querySelector('[data-slot="tool-output"]')).toBeNull()
  })

  it('completed execute: closed by default, expands to the mono output on click', () => {
    const item = goldenItem(bashAndScreenshot, 'toolu_mock_1', 'completed')
    render(<ToolCard item={item} />)
    expect(card().getAttribute('data-status')).toBe('completed')
    const button = trigger(/Ran.*git status --short/)
    expect((button as HTMLButtonElement).disabled).toBe(false)
    expect(button.querySelector('.shimmer')).toBeNull()
    expect(screen.queryByText(/M src\/example\.ts/)).toBeNull() // closed by default
    fireEvent.click(button)
    expect(document.querySelector('[data-slot="tool-output"] pre')?.textContent).toBe(' M src/example.ts')
    fireEvent.click(button) // the user's toggle wins both ways
    expect(document.querySelector('[data-slot="tool-output"]')).toBeNull()
  })

  it('expanding grows the header to the FULL command from the raw input, shown once', () => {
    const item = goldenItem(bashAndScreenshot, 'toolu_mock_1', 'completed')
    const long = `for f in a b c; do\n  echo ${'x'.repeat(300)} "$f"\ndone`
    const capped = `${long.slice(0, 119)}…`
    render(<ToolCard item={{ ...item, title: `Ran ${capped}`, input: { command: long } }} />)
    const codeTexts = () => [...card().querySelectorAll('code')].map((code) => code.textContent)
    expect(codeTexts()).toEqual([capped]) // collapsed: the one-line capped title
    fireEvent.click(trigger(/Ran/))
    const commands = document.querySelectorAll('[data-slot="tool-command"]')
    expect(commands).toHaveLength(1)
    expect(commands[0]?.textContent).toBe(long)
    expect(codeTexts()).toEqual([long]) // printed once, never alongside the capped title
    expect(screen.getByRole('button', { name: 'Copy command' })).toBeTruthy()
  })

  it('a running command too long for the header is expandable before any output arrives', () => {
    const running = goldenItem(bashAndScreenshot, 'toolu_mock_1', 'running')
    const long = `npm test -- ${'packages/web/src/routes/task-thread '.repeat(5)}`
    render(<ToolCard item={{ ...running, title: `Ran ${long.slice(0, 119)}…`, input: { command: long } }} />)
    const button = trigger(/Ran/) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    fireEvent.click(button)
    expect(document.querySelector('[data-slot="tool-command"]')?.textContent).toBe(long)
  })

  it('a short command that fits the header shows no copy button when expanded', () => {
    const item = goldenItem(bashAndScreenshot, 'toolu_mock_1', 'completed')
    render(<ToolCard item={item} />)
    fireEvent.click(trigger(/Ran.*git status --short/))
    expect(document.querySelector('[data-slot="tool-command"]')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Copy command' })).toBeNull()
  })

  it('falls back to the title when the raw input carries no command', () => {
    const item = goldenItem(bashAndScreenshot, 'toolu_mock_1', 'completed')
    const long = `echo ${'y'.repeat(100)}`
    render(<ToolCard item={{ ...item, title: `Ran ${long}`, input: undefined }} />)
    fireEvent.click(trigger(/Ran/))
    expect(document.querySelector('[data-slot="tool-command"]')?.textContent).toBe(long)
  })

  it('copy writes the full command and leaves the card open', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    try {
      const item = goldenItem(bashAndScreenshot, 'toolu_mock_1', 'completed')
      const long = `for f in a b; do\n  echo ${'z'.repeat(120)} "$f"\ndone`
      render(<ToolCard item={{ ...item, input: { command: long } }} />)
      fireEvent.click(trigger(/Ran/))
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Copy command' }))
      })
      expect(writeText).toHaveBeenCalledWith(long)
      expect(card().getAttribute('data-state')).toBe('open')
      expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('joins an argv-array command (Codex shape)', () => {
    const item = goldenItem(bashAndScreenshot, 'toolu_mock_1', 'completed')
    render(<ToolCard item={{ ...item, input: { command: ['bash', '-lc', 'npm test'] } }} />)
    fireEvent.click(trigger(/Ran/))
    expect(document.querySelector('[data-slot="tool-command"]')?.textContent).toBe('bash -lc npm test')
  })

  it('running execute WITH output: open by default — the live tail is visible while streaming', () => {
    const running = goldenItem(bashAndScreenshot, 'toolu_mock_1', 'running')
    // What the reducer holds mid-stream: the running golden item + accumulated `item.delta{output}`.
    render(<ToolCard item={{ ...running, output: 'npm warn deprecated\n' }} />)
    expect(document.querySelector('[data-slot="tool-output"] pre')?.textContent).toContain('npm warn deprecated')
  })

  it('failed: closed by default with a faint tint; expands to the danger-toned error', () => {
    const item = goldenItem(failedAndDenied, 'toolu_fail_01', 'failed')
    render(<ToolCard item={item} />)
    expect(card().getAttribute('data-status')).toBe('failed')
    // A faint danger tint still identifies it, but the loud outline and auto-open are gone.
    expect(card().className).toContain('bg-danger/[0.04]')
    expect(screen.getByText('failed')).toBeTruthy()
    // Calm by default: the red error body only appears once the reader opens the card.
    expect(document.querySelector('[data-slot="tool-error"]')).toBeNull()
    fireEvent.click(trigger(/failed/))
    const error = document.querySelector('[data-slot="tool-error"]')
    expect(error?.textContent).toContain('npm ERR! Missing script: "lint"')
    expect(error?.className).toContain('text-danger')
  })

  it('declined: labeled, and locked when the backend reported no detail', () => {
    const item = goldenItem(failedAndDenied, 'toolu_denied_01', 'declined')
    render(<ToolCard item={item} />)
    expect(card().getAttribute('data-status')).toBe('declined')
    expect(screen.getByText('declined')).toBeTruthy()
    expect((screen.getByRole('button', { name: /declined/ }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('a non-execute tool with no detail stays locked', () => {
    const item = goldenItem(failedAndDenied, 'toolu_denied_01', 'declined')
    render(<ToolCard item={{ ...item, toolKind: 'read', input: undefined }} />)
    expect((screen.getByRole('button', { name: /declined/ }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('edit with diffs: old/new render as a tinted unified block inside InlineDiffPreview', () => {
    const item = goldenItem(thinkingEditWriteTodo, 'toolu_01AB', 'completed')
    render(<ToolCard item={item} />)
    fireEvent.click(trigger(/Edit.*\/repo\/src\/middleware\.ts/))
    const preview = document.querySelector('[data-slot="diff-preview"]')!
    expect(preview.textContent).toContain('/repo/src/middleware.ts')
    expect(preview.textContent).toContain("- return redirect('/login')")
    expect(preview.textContent).toContain("+ return redirect('/login', { preserveSession: true })")
  })

  it('a new file (oldText null, the golden Write) renders only added lines', () => {
    const item = goldenItem(thinkingEditWriteTodo, 'toolu_01CD', 'completed')
    render(<ToolCard item={item} />)
    fireEvent.click(trigger(/Write.*\/repo\/src\/middleware\.test\.ts/))
    const preview = document.querySelector('[data-slot="diff-preview"]')!
    expect(preview.textContent).toContain("+ import { test } from 'vitest'")
    expect(preview.textContent).not.toContain('- ')
  })
})

describe('ToolCard — exit-code pill (execute kind)', () => {
  it('exit 0 (the golden codex bash item) → success pill', () => {
    const item = goldenItem(codexCommandLifecycle, 'item_cmd_1', 'completed')
    expect(item.exitCode).toBe(0)
    render(<ToolCard item={item} />)
    const pill = document.querySelector('[data-slot="tool-exit"]')!
    expect(pill.textContent).toBe('0')
    expect(pill.className).toContain('text-success')
  })

  it('a non-zero exit → danger pill', () => {
    const item = goldenItem(codexCommandLifecycle, 'item_cmd_2', 'failed')
    expect(item.exitCode).toBe(1)
    render(<ToolCard item={item} />)
    const pill = document.querySelector('[data-slot="tool-exit"]')!
    expect(pill.textContent).toBe('1')
    expect(pill.className).toContain('text-danger')
  })

  it('no exit code reported (the golden claude Bash) → no pill invented', () => {
    render(<ToolCard item={goldenItem(bashAndScreenshot, 'toolu_mock_1', 'completed')} />)
    expect(document.querySelector('[data-slot="tool-exit"]')).toBeNull()
  })
})

describe('ToolCard — long output clamps behind the fade and expands on demand', () => {
  const longOutput = Array.from({ length: OUTPUT_CLAMP_LINES + 8 }, (_, i) => `line ${i + 1}`).join('\n')
  const base = goldenItem(bashAndScreenshot, 'toolu_mock_1', 'completed')

  it('clamps, fades, and offers "Show all N lines"; expanding removes the clamp', () => {
    render(<ToolCard item={{ ...base, output: longOutput }} />)
    fireEvent.click(trigger(/Ran.*git status --short/))
    const output = () => document.querySelector('[data-slot="tool-output"]')!
    expect(output().getAttribute('data-clamped')).toBe('true')
    expect(document.querySelector('[data-slot="tool-output-fade"]')).toBeTruthy()

    const toggle = screen.getByRole('button', { name: `Show all ${OUTPUT_CLAMP_LINES + 8} lines` })
    fireEvent.click(toggle)
    expect(output().getAttribute('data-clamped')).toBeNull()
    expect(document.querySelector('[data-slot="tool-output-fade"]')).toBeNull()
    expect(screen.getByRole('button', { name: 'Show less' })).toBeTruthy()
  })

  it('short output renders whole — no fade, no toggle', () => {
    render(<ToolCard item={base} />)
    fireEvent.click(trigger(/Ran.*git status --short/))
    expect(document.querySelector('[data-slot="tool-output"]')?.getAttribute('data-clamped')).toBeNull()
    expect(document.querySelector('[data-slot="tool-output-fade"]')).toBeNull()
    expect(screen.queryByRole('button', { name: /Show all/ })).toBeNull()
  })
})

describe('isNearBottom — the live-tail stick rule', () => {
  it.each([
    [{ scrollTop: 0, scrollHeight: 0, clientHeight: 0 }, true], // empty box sticks
    [{ scrollTop: 780, scrollHeight: 1000, clientHeight: 216 }, true], // at the bottom
    [{ scrollTop: 770, scrollHeight: 1000, clientHeight: 216 }, true], // within the 24px grace
    [{ scrollTop: 400, scrollHeight: 1000, clientHeight: 216 }, false], // reader scrolled up
  ])('%o → %s', (box, expected) => {
    expect(isNearBottom(box)).toBe(expected)
  })
})

describe('ReasoningItem', () => {
  const text = 'The redirect drops the session cookie — the middleware needs to preserve it.'

  it('collapses to a dim "Thinking — {first line}" row; expands to the full text', () => {
    const twoLines = `Orienting on the project structure…\nThen I will read the README.`
    render(<ReasoningItem text={twoLines} />)
    const button = screen.getByRole('button', { name: /Thinking — Orienting on the project structure/ })
    expect(document.querySelector('[data-slot="reasoning"]')?.textContent).toContain('…')
    expect(screen.queryByText(/Then I will read the README/)).toBeNull()
    fireEvent.click(button)
    expect(screen.getByText(/Then I will read the README/)).toBeTruthy()
  })

  it('a single-line reasoning (the golden fixture text) shows whole with no ellipsis', () => {
    render(<ReasoningItem text={text} />)
    expect(screen.getByRole('button', { name: `Thinking — ${text}` })).toBeTruthy()
    expect(document.querySelector('[data-slot="reasoning"]')?.textContent).toContain(`Thinking — ${text}`)
  })

  it('renders Markdown in the compact preview and expanded reasoning without nested controls', () => {
    render(<ReasoningItem text={'**Assessing the lock** with `gh api`.\n\n- inspect owner\n- release safely'} />)

    const trigger = screen.getByRole('button', { name: /Thinking — Assessing the lock/ })
    const reasoning = document.querySelector('[data-slot="reasoning"]')!
    expect(reasoning.querySelector('[data-streamdown="strong"]')?.textContent).toBe('Assessing the lock')
    expect(trigger.querySelector('a, button')).toBeNull()
    expect(reasoning.textContent).not.toContain('**')

    fireEvent.click(trigger)
    expect(reasoning.querySelector('[data-streamdown="inline-code"]')?.textContent).toBe('gh api')
    expect(reasoning.querySelectorAll('[data-streamdown="list-item"]')).toHaveLength(2)
  })

  // #528 — an empty item must not leave a bare, un-expandable "Thinking —" row.
  it.each([['', 'empty'], ['   ', 'spaces'], ['\n\t ', 'whitespace']])(
    'renders nothing for %s text (%s)',
    (empty) => {
      const { container } = render(<ReasoningItem text={empty} />)
      expect(container.innerHTML).toBe('')
      expect(screen.queryByRole('button')).toBeNull()
    },
  )
})

describe('ActivityBox', () => {
  afterEach(() => {
    clearOpenCardCache()
    localStorage.clear()
  })

  it('starts collapsed with a single-line summary button and opens to a bounded scroll area', () => {
    const read = goldenItem(subagentTask, 'toolu_sub_01', 'completed')
    const exec = goldenItem(bashAndScreenshot, 'toolu_mock_1', 'completed')
    const blocks = groupThreadItems([exec, read, { ...read, id: 'toolu_sub_02' }], { settled: true })
    const activity = blocks.find((b): b is ActivityBlock => b.kind === 'activity')!
    render(<ActivityBox block={activity} scope="turn-1" cacheKey="turn-1:activity:toolu_mock_1" />)

    const button = screen.getByRole('button', { name: /1 command · 2 searches/ })
    expect(button.tagName).toBe('BUTTON')
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.className).toContain('h-9')
    expect(document.querySelectorAll('[data-slot="tool-card"]')).toHaveLength(0)

    fireEvent.click(button)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    const list = document.querySelector('[data-slot="activity-list"]')!
    expect(list.className).toContain('max-h-[420px]')
    expect(list.className).toContain('overflow-y-auto')
    expect(document.querySelectorAll('[data-slot="tool-card"]')).toHaveLength(3)
  })

  it('shows live action, running indicator, count and failures while running', () => {
    const failed = goldenItem(failedAndDenied, 'toolu_fail_01', 'failed')
    const running = goldenItem(bashAndScreenshot, 'toolu_mock_1', 'running')
    const blocks = groupThreadItems([failed, running])
    const activity = blocks.find((b): b is ActivityBlock => b.kind === 'activity')!

    render(<ActivityBox block={activity} scope="turn-1" />)
    expect(screen.getByRole('status', { name: 'Running' })).toBeTruthy()
    expect(document.querySelector('[data-slot="activity-current"]')?.textContent).toContain('git status --short')
    expect(document.querySelector('[data-slot="activity-failed"]')?.textContent).toBe('1 failed')
    expect(document.querySelector('[data-slot="activity-count"]')?.textContent).toBe('2')
  })

  it('shows failed count in the settled summary when a call failed', () => {
    const failed = goldenItem(failedAndDenied, 'toolu_fail_01', 'failed')
    const ok = goldenItem(bashAndScreenshot, 'toolu_mock_1', 'completed')
    const blocks = groupThreadItems([ok, failed], { settled: true })
    const activity = blocks.find((b): b is ActivityBlock => b.kind === 'activity')!

    render(<ActivityBox block={activity} scope="turn-1" />)
    expect(screen.queryByRole('status', { name: 'Running' })).toBeNull()
    expect(document.querySelector('[data-slot="activity-summary"]')?.textContent).toBe('2 commands')
    expect(document.querySelector('[data-slot="activity-failed"]')?.textContent).toBe('1 failed')
  })

  it('persists open state of both the box and inner tool cards across remounts via ThreadCardCache', () => {
    const ok = goldenItem(bashAndScreenshot, 'toolu_mock_1', 'completed')
    const blocks = groupThreadItems([ok], { settled: true })
    const activity = blocks.find((b): b is ActivityBlock => b.kind === 'activity')!

    const first = render(
      <ThreadCardCache runId="r1">
        <ActivityBox block={activity} scope="turn-1" cacheKey={`turn-1:${activity.id}`} />
      </ThreadCardCache>,
    )
    fireEvent.click(screen.getByRole('button', { name: /1 command/ }))
    fireEvent.click(screen.getByRole('button', { name: /Ran.*git status/ }))
    expect(document.querySelector('[data-slot="tool-output"]')).toBeTruthy()
    first.unmount()

    render(
      <ThreadCardCache runId="r1">
        <ActivityBox block={activity} scope="turn-1" cacheKey={`turn-1:${activity.id}`} />
      </ThreadCardCache>,
    )
    expect(document.querySelector('[data-slot="activity-box"]')?.getAttribute('data-state')).toBe('open')
    expect(document.querySelector('[data-slot="tool-output"]')).toBeTruthy()
  })

  it('translates summary labels in Vietnamese locale', () => {
    setViMessages(viMessages)
    localStorage.setItem('onni-language', 'vi')
    const failed = goldenItem(failedAndDenied, 'toolu_fail_01', 'failed')
    const blocks = groupThreadItems([failed], { settled: true })
    const activity = blocks.find((b): b is ActivityBlock => b.kind === 'activity')!

    render(
      <I18nProvider>
        <ActivityBox block={activity} scope="turn-1" />
      </I18nProvider>,
    )
    expect(document.querySelector('[data-slot="activity-summary"]')?.textContent).toBe('1 lệnh')
    expect(document.querySelector('[data-slot="activity-failed"]')?.textContent).toBe('1 thất bại')
  })

  it('renders folded notes in one collapsed Execution details (n) group at the end of the expanded box without marking failure', () => {
    const ok = goldenItem(bashAndScreenshot, 'toolu_mock_1', 'completed')
    const blocks = groupThreadItems(
      [
        { kind: 'note', id: 'n1', text: 'worktree ready', tone: 'dim' },
        ok,
        { kind: 'note', id: 'n2', text: 'session warning', tone: 'danger' },
      ],
      { settled: true, collapseDiagnostics: true },
    )
    const activity = blocks.find((b): b is ActivityBlock => b.kind === 'activity')!

    render(<ActivityBox block={activity} scope="turn-1" />)
    const box = document.querySelector('[data-slot="activity-box"]')!
    expect(box.getAttribute('data-failed')).toBeNull()
    expect(document.querySelector('[data-slot="activity-failed"]')).toBeNull()
    expect(document.querySelector('[data-slot="activity-summary"]')?.textContent).toBe('1 command')
    expect(document.querySelector('[data-slot="execution-details"]')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /1 command/ }))
    const list = document.querySelector('[data-slot="activity-list"]')!
    const details = list.querySelector('[data-slot="execution-details"]') as HTMLDetailsElement
    expect(details).not.toBeNull()
    expect(details.open).toBe(false)
    expect(details.querySelector('summary')?.textContent).toContain('Execution details (2)')
    expect(list.lastElementChild?.lastElementChild).toBe(details)

    fireEvent.click(details.querySelector('summary')!)
    expect(details.open).toBe(true)
    expect(details.textContent).toContain('worktree ready')
    expect(details.textContent).toContain('session warning')
  })

  it('renders a notes-only box with a fixed-height non-failing header in EN and VI and readable notes on open', () => {
    const blocks = groupThreadItems(
      [
        { kind: 'note', id: 'n1', text: 'Backend exited', tone: 'dim' },
        { kind: 'note', id: 'n2', text: 'Run failed', tone: 'danger' },
      ],
      { settled: true, collapseDiagnostics: true },
    )
    const activity = blocks.find((b): b is ActivityBlock => b.kind === 'activity')!

    const { unmount } = render(<ActivityBox block={activity} scope="turn-1" />)
    const button = screen.getByRole('button', { name: /Execution details \(2\)/ })
    expect(button.className).toContain('h-9')
    expect(document.querySelector('[data-slot="activity-box"]')?.getAttribute('data-failed')).toBeNull()
    expect(document.querySelector('[data-slot="activity-failed"]')).toBeNull()
    expect(document.querySelector('[data-slot="note-line"]')).toBeNull()

    fireEvent.click(button)
    expect(document.querySelectorAll('[data-slot="note-line"]')).toHaveLength(2)
    expect(document.querySelector('[data-slot="activity-list"]')?.textContent).toContain('Backend exited')
    expect(document.querySelector('[data-slot="activity-list"]')?.textContent).toContain('Run failed')
    unmount()

    setViMessages(viMessages)
    localStorage.setItem('onni-language', 'vi')
    render(
      <I18nProvider>
        <ActivityBox block={activity} scope="turn-1" />
      </I18nProvider>,
    )
    expect(document.querySelector('[data-slot="activity-summary"]')?.textContent).toBe('Chi tiết thực thi (2)')
  })

  it('shows Execution details and the note count while a notes-only box is live', () => {
    const blocks = groupThreadItems(
      [
        { kind: 'note', id: 'n1', text: 'starting', tone: 'dim' },
        { kind: 'note', id: 'n2', text: 'preparing', tone: 'dim' },
      ],
      { settled: false, collapseDiagnostics: true },
    )
    const activity = blocks.find((b): b is ActivityBlock => b.kind === 'activity')!
    render(<ActivityBox block={activity} scope="turn-1" />)
    expect(document.querySelector('[data-slot="activity-current"]')?.textContent).toBe('Execution details')
    expect(document.querySelector('[data-slot="activity-count"]')?.textContent).toBe('2')
  })
})

describe('sub-agent nesting (golden subagent-task fixture, end to end through the reducer)', () => {
  it("the Task card's body lists the nested items flat inside the expanded activity box", () => {
    const { turns } = reduceThread(asRunEvents(subagentTask))
    render(
      <SessionTranscript
        runId="r1"
        viewId="main"
        sections={[{ id: 'turn-1', entries: turns[0]!.items }]}
        mode="document"
      />,
    )

    fireEvent.click(document.querySelector('[data-slot="activity-box"] button')!)
    const button = document.querySelector('[data-slot="tool-card"] button') as HTMLButtonElement
    expect(button.disabled).toBe(false) // nested children ARE detail — the card is not locked
    fireEvent.click(button)
    const nested = document.querySelector('[data-slot="tool-nested"]')!
    expect(nested.querySelector('[data-slot="assistant-message"]')?.textContent).toContain('Scanning the auth middleware')
    expect(nested.querySelectorAll('[data-slot="tool-card"]')).toHaveLength(1)
    expect(nested.querySelector('[data-slot="activity-box"]')).toBeNull()
  })
})


/**
 * #950 — images and files share one list of URLs on the record, so the bubble has to tell them
 * apart by the persisted NAME. Rendering a `.pdf` in an `<img>` is what the user would see as a
 * broken attachment, on the one screen that is supposed to show them their own message back.
 */
describe('UserBubble attachments', () => {
  const withQueries = (child: ReactNode) => (
    <QueryClientProvider client={createQueryClient()}>{child}</QueryClientProvider>
  )

  it('shows an image inline and a file as a download chip', () => {
    render(withQueries(
      <MemoryRouter>
        <UserBubble
          text="read the brief"
          imageCount={2}
          images={['/api/v1/runs/r1/images/pasted-1.png', '/api/v1/runs/r1/images/pasted-2.pdf']}
        />
      </MemoryRouter>,
    ))
    const img = screen.getByAltText('attached') as HTMLImageElement
    expect(img.getAttribute('src')).toBe('/api/v1/runs/r1/images/pasted-1.png')
    const chip = screen.getByText('pasted-2.pdf').closest('a') as HTMLAnchorElement
    expect(chip.getAttribute('href')).toBe('/api/v1/runs/r1/images/pasted-2.pdf')
    expect(chip.hasAttribute('download')).toBe(true)
    // The file must not have been rendered as an image anywhere.
    expect(screen.queryAllByAltText('attached')).toHaveLength(1)
  })

  it('renders a .md and a .txt as chips too', () => {
    render(withQueries(
      <MemoryRouter>
        <UserBubble
          text="two briefs"
          imageCount={2}
          images={['/api/v1/runs/r1/images/pasted-1.md', '/api/v1/runs/r1/images/pasted-2.txt']}
        />
      </MemoryRouter>,
    ))
    expect(screen.queryAllByAltText('attached')).toHaveLength(0)
    expect(screen.getByText('pasted-1.md')).toBeTruthy()
    expect(screen.getByText('pasted-2.txt')).toBeTruthy()
  })
})

describe('WorkingIndicator — live clock', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('ticks the elapsed time and names the last activity', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-23T10:01:30.000Z'))
    render(<WorkingIndicator since="2026-09-23T10:00:00.000Z" lastActivityAt="2026-09-23T10:01:18.000Z" />)
    const elapsed = () => document.querySelector('[data-slot="working-elapsed"]')?.textContent
    const last = () => document.querySelector('[data-slot="working-last-activity"]')?.textContent
    expect(elapsed()).toBe('1m 30s')
    expect(last()).toContain('(12s ago)')
    act(() => {
      vi.advanceTimersByTime(5000)
    })
    expect(elapsed()).toBe('1m 35s')
    expect(last()).toContain('(17s ago)')
  })

  it('stays a bare spinner when there are no stamps', () => {
    render(<WorkingIndicator />)
    expect(screen.getByRole('status', { name: 'Working' })).toBeTruthy()
    expect(document.querySelector('[data-slot="working-elapsed"]')).toBeNull()
    expect(document.querySelector('[data-slot="working-last-activity"]')).toBeNull()
  })
})

describe('chat column layout', () => {
  afterEach(() => cleanup())

  it('renders the user message as a plain rounded bubble without the YOU label or accent rail', () => {
    render(<QueryClientProvider client={createQueryClient()}><MemoryRouter><UserBubble text="hello" /></MemoryRouter></QueryClientProvider>)
    const bubble = document.querySelector('[data-slot="user-bubble"]')!
    expect(bubble.className).toContain('rounded-2xl')
    expect(bubble.className).toContain('self-end')
    expect(bubble.className).toContain('bg-muted/40')
    expect(bubble.className).not.toContain('border-l-2')
    expect(bubble.textContent).not.toContain('You')
  })

  it('lets the assistant message fill the centred chat column instead of a 78ch cap', () => {
    render(<AssistantMessage text="answer" copyable={false} />)
    const message = document.querySelector('[data-slot="assistant-message"]')!
    expect(message.className).toContain('w-full')
    expect(message.className).not.toContain('78ch')
  })
})
