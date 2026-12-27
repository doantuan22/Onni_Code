import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { TerminalSession } from '@onni/api-client'

/**
 * The pane's output pull (spec `.ai/specs/2026-10-07-task-workspace.md` §6).
 *
 * The regression this pins: `pull()` read `cursorRef.current`, awaited the fetch, and advanced
 * the cursor only AFTER the response. The per-session topic rings once per output chunk, so a
 * burst — an interrupt, a fast-printing build, or the mount's own immediate pull racing the
 * first ring — started several reads before any had returned. All of them asked from the same
 * cursor, all of them got the same bytes, and all of them wrote those bytes to the emulator.
 *
 * Observed live on 2026-10-08 against a real PTY: the server's buffer held one `^C`, one copy of
 * the typed command and three prompt lines, while the screen showed five, three and eleven. It
 * also explains the doubled opening prompt (`… % %`).
 */

/** The server's scrollback, as a cursor-addressed buffer — the shape the real endpoint has. */
let serverBuffer = ''
/** Resolves the in-flight reads, so a test decides when (and in what order) they land. */
let pendingReads: Array<() => void> = []

const readRunTerminal = vi.fn(async (_runId: string, _sessionId: string, cursor: number) => {
  // Snapshot the answer at CALL time, the way a server would, then park it.
  const answer = { data: serverBuffer.slice(cursor), cursor: serverBuffer.length, truncated: false, exitCode: null as number | null }
  await new Promise<void>((resolve) => pendingReads.push(resolve))
  return answer
})

let type: (data: string) => void
const writeRunTerminal = vi.fn(async (_runId: string, _sessionId: string, _data: string) => {})
vi.mock('@/api/client', () => ({
  readRunTerminal: (...args: unknown[]) => readRunTerminal(...(args as [string, string, number])),
  resizeRunTerminal: vi.fn(async () => ({ resized: true })),
  writeRunTerminal: (...args: [string, string, string]) => writeRunTerminal(...args),
}))

/** Captured so a test can ring the topic the way the server does. */
let ring: (() => void) | null = null
vi.mock('@/api/ws', () => ({
  subscribeTopic: (_topic: string, onMessage: () => void) => {
    ring = onMessage
    return () => { ring = null }
  },
}))
vi.mock('@/api/host-usage', () => ({ useHostTransport: () => 'local' as const }))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))

/** Records what actually reached the emulator — the thing the user sees. */
let written: string[] = []

class FakeTerminal {
  cols = 80
  rows = 24
  onResize() {}
  onData(handler: typeof type) { type = handler }
  attachCustomKeyEventHandler() {}
  hasSelection() { return false }
  getSelection() { return '' }
  loadAddon() {}
  open() {}
  focus() {}
  write(chunk: string) { written.push(chunk) }
  dispose() {}
}

vi.mock('@xterm/xterm', () => ({
  Terminal: class { constructor() { return new FakeTerminal() as unknown as this } },
}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }))

const { TerminalPane } = await import('./terminal-pane')

const SESSION: TerminalSession = {
  id: 's-1', runId: 'r1', cwd: '/tmp/wt/r1', shell: '/bin/zsh',
  cols: 80, rows: 24, startedAt: '2026-10-08T01:00:00.000Z',
  exitCode: null, label: 'Terminal 1', busy: false, topic: 'terminal:s-1',
}

/** Let every parked read return, then let the microtasks they queue settle. */
async function settleReads() {
  for (let round = 0; round < 6; round += 1) {
    const due = pendingReads
    pendingReads = []
    for (const resolve of due) resolve()
    await new Promise((r) => setTimeout(r, 0))
  }
}

beforeEach(() => {
  serverBuffer = ''
  pendingReads = []
  written = []
  ring = null
  readRunTerminal.mockClear()
  writeRunTerminal.mockReset()
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1016)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(223)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('TerminalPane — pulling output', () => {
  async function mount() {
    const pane = render(<TerminalPane runId="r1" session={SESSION} active />)
    await waitFor(() => expect(readRunTerminal).toHaveBeenCalled())
    await settleReads()
    vi.useFakeTimers()
    return pane
  }

  async function answer() {
    pendingReads.shift()?.()
    await vi.advanceTimersByTimeAsync(0)
  }

  it('shows delayed echo and idle output without a single bell', async () => {
    await mount()
    type('x')
    await vi.advanceTimersByTimeAsync(0)
    await answer()
    serverBuffer = 'x'
    await vi.advanceTimersByTimeAsync(150)
    await answer()
    expect(written).toEqual(['x'])
    serverBuffer += ' background'
    await vi.advanceTimersByTimeAsync(3000)
    await answer()
    expect(written.join('')).toBe(serverBuffer)
  })

  it('recovers a coalesced ring after a rejected read', async () => {
    await mount()
    serverBuffer = 'prompt'
    readRunTerminal.mockRejectedValueOnce(new Error('offline'))
    ring?.()
    ring?.()
    await vi.advanceTimersByTimeAsync(500)
    await answer()
    expect(written).toEqual(['prompt'])
  })

  it('stops polling and sending after draining final output', async () => {
    await mount()
    readRunTerminal.mockResolvedValueOnce({ data: 'bye', cursor: 3, truncated: false, exitCode: 0 })
    ring?.()
    await vi.advanceTimersByTimeAsync(5000)
    type('x')
    ring?.()
    expect(written).toEqual(['bye'])
    expect(readRunTerminal).toHaveBeenCalledTimes(2)
    expect(writeRunTerminal).not.toHaveBeenCalled()
  })

  it('reads a topicless archive once without polling', async () => {
    serverBuffer = 'archive'
    render(<TerminalPane runId="r1" session={{ ...SESSION, topic: null }} active />)
    await waitFor(() => expect(readRunTerminal).toHaveBeenCalled())
    vi.useFakeTimers()
    await answer()
    await vi.advanceTimersByTimeAsync(5000)
    expect(written).toEqual(['archive'])
    expect(readRunTerminal).toHaveBeenCalledTimes(1)
    expect(ring).toBeNull()
  })

  it('recovers from a hung read and ignores its late response', async () => {
    await mount()
    serverBuffer = 'prompt'
    ring?.()
    const late = pendingReads.shift()!
    await vi.advanceTimersByTimeAsync(5500)
    await answer()
    expect(written).toEqual(['prompt'])
    late()
    await vi.advanceTimersByTimeAsync(0)
    expect(written).toEqual(['prompt'])
  })

  it('batches fast typing behind one outstanding write in order', async () => {
    await mount()
    let release!: () => void
    writeRunTerminal.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    type('a')
    type('b')
    type('\r')
    expect(writeRunTerminal).toHaveBeenCalledTimes(1)
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(writeRunTerminal.mock.calls.map(call => call[2])).toEqual(['a', 'b\r'])
  })

  it('reports uncertain delivery without replaying input or sending a queued Enter', async () => {
    await mount()
    writeRunTerminal.mockRejectedValueOnce(new Error('offline'))
    type('command')
    type('\r')
    await vi.advanceTimersByTimeAsync(2000)
    expect(writeRunTerminal).toHaveBeenCalledTimes(1)
    expect(written.join('')).toMatch(/input/i)
  })

  it('cancels trailing reads while hidden and drains once on return', async () => {
    const pane = await mount()
    serverBuffer = 'prompt'
    ring?.()
    ring?.()
    pane.rerender(<TerminalPane runId="r1" session={SESSION} active={false} />)
    await answer()
    await vi.advanceTimersByTimeAsync(6000)
    expect(readRunTerminal).toHaveBeenCalledTimes(2)
    pane.rerender(<TerminalPane runId="r1" session={SESSION} active />)
    await answer()
    expect(written).toEqual(['prompt'])
  })

  it('writes a burst exactly once, however many times the topic rings', async () => {
    serverBuffer = 'prompt$ sleep 120\r\n^C\r\nprompt$ '
    render(<TerminalPane runId="r1" session={SESSION} active />)
    await waitFor(() => expect(readRunTerminal).toHaveBeenCalled())

    // Three rings arriving while the first read is still in flight — zsh emits the interrupt,
    // the newline and the fresh prompt as separate chunks, and each one rings.
    ring?.()
    ring?.()
    ring?.()
    await settleReads()

    expect(written.join('')).toBe(serverBuffer)
  })

  it('never asks twice from the same cursor', async () => {
    serverBuffer = 'abcdef'
    render(<TerminalPane runId="r1" session={SESSION} active />)
    await waitFor(() => expect(readRunTerminal).toHaveBeenCalled())
    ring?.()
    ring?.()
    await settleReads()

    const cursors = readRunTerminal.mock.calls.map((call) => call[2])
    expect(new Set(cursors).size).toBe(cursors.length)
  })

  it('still picks up output that arrived while a read was in flight', async () => {
    // The coalesced ring must not be DROPPED — it has to run again afterwards, or the last
    // chunk of a burst never reaches the screen.
    serverBuffer = 'first'
    render(<TerminalPane runId="r1" session={SESSION} active />)
    await waitFor(() => expect(readRunTerminal).toHaveBeenCalled())

    serverBuffer = 'firstsecond'
    ring?.()
    await settleReads()

    expect(written.join('')).toBe('firstsecond')
  })
})
