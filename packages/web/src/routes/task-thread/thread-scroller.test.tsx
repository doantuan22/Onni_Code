import { Activity } from 'react'
import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearThreadScrollCaches, readThreadScroll, saveThreadScroll } from './thread-scroll'
import { ThreadRows, useThreadScroll, type ThreadRow } from './thread-scroller'

beforeEach(() => {
  // virtua measures with a ResizeObserver; jsdom has none and never lays anything out.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 1
  })
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(document, 'elementsFromPoint')
  Reflect.deleteProperty(document, 'visibilityState')
  clearThreadScrollCaches()
})

const rows = (count: number): ThreadRow[] =>
  Array.from({ length: count }, (_, index) => ({ key: `row-${index}`, node: <p>row {index}</p> }))

/** The mode is the caller's (threadRenderMode is pinned in thread-scroll.test.ts) — these
 *  tests pin what each mode RENDERS: the flat path keeps every row in the DOM with the
 *  content-visibility hint; the virtua path hands the same wrappers to the virtualizer. */
describe('ThreadRows — the threshold-switched renderer', () => {
  const controls = () => renderHook(() => useThreadScroll('r1')).result.current

  it('flat mode renders every row, marked and content-visibility-hinted', () => {
    render(<ThreadRows runId="r1" rows={rows(5)} mode="flat" controls={controls()} />)
    const region = document.querySelector('[data-slot="thread-rows"]')!
    expect(region.getAttribute('data-virtualized')).toBe('false')
    const rendered = document.querySelectorAll('[data-slot="thread-row"]')
    expect(rendered).toHaveLength(5)
    expect(rendered[0]!.className).toContain('[content-visibility:auto]')
    // Bubbles rely on flex alignment inside their row — every wrapper is a flex column.
    expect(rendered[0]!.className).toContain('flex-col')
    expect(rendered[0]!.className).toContain('w-full')
  })

  it('drops the content-visibility hint on an engine with no scroll anchoring (iOS)', () => {
    // WebKit answers `false` here and has no scroll anchoring to hide the row-height corrections
    // content-visibility causes, so the rows must render plainly there. See threadRowClass.
    // jsdom ships no `CSS` at all, which is why the probe's unknown answer has to be the
    // shipped behavior — every other test in this file asserts the hint IS there.
    const supports = vi.fn((property: string) => property !== 'overflow-anchor')
    vi.stubGlobal('CSS', { supports })

    render(<ThreadRows runId="r1" rows={rows(5)} mode="flat" controls={controls()} />)

    const rendered = document.querySelectorAll('[data-slot="thread-row"]')
    expect(rendered).toHaveLength(5)
    expect(rendered[0]!.className).not.toContain('content-visibility')
    expect(rendered[0]!.className).toContain('flex-col') // …and nothing else moved
    expect(supports).toHaveBeenCalledWith('overflow-anchor', 'auto')
  })

  it('virtual mode mounts the virtua container instead', () => {
    render(<ThreadRows runId="r1" rows={rows(400)} mode="virtual" controls={controls()} />)
    const region = document.querySelector('[data-slot="thread-rows"]')!
    expect(region.getAttribute('data-virtualized')).toBe('true')
    // jsdom gives virtua a 0-height viewport, so it mounts a window, not the full list —
    // the honest jsdom-visible half of "the DOM stays bounded" (the real-browser half is
    // thread-scroll.e2e.ts's).
    const rendered = document.querySelectorAll('[data-slot="thread-row"]')
    expect(rendered.length).toBeLessThan(400)
    for (const row of rendered) expect(row.className).toContain('w-full')
  })

  it('flat rows keep their content in render order', () => {
    render(<ThreadRows runId="r1" rows={rows(3)} mode="flat" controls={controls()} />)
    const texts = [...document.querySelectorAll('[data-slot="thread-row"]')].map((el) => el.textContent)
    expect(texts).toEqual(['row 0', 'row 1', 'row 2'])
  })
})

describe('useThreadScroll — outside a shell scroller (jsdom, tests, storybook-ish hosts)', () => {
  it.each([true, false])('respects reduced motion (%s) when jumping to the latest reply', async (reduced) => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' && reduced,
      addEventListener: () => {}, removeEventListener: () => {},
    }))
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1 })
    const { result } = renderHook(() => useThreadScroll(`motion-${reduced}`))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    const content = document.createElement('div')
    scroller.append(content)
    Object.defineProperties(scroller, { scrollHeight: { value: 1000 }, clientHeight: { value: 300 } })
    scroller.scrollTo = vi.fn()
    act(() => result.current.attachContent(content))
    await act(async () => { result.current.jumpToLatest(); await Promise.resolve() })
    expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 700, behavior: reduced ? 'instant' : 'smooth' })
  })

  it('attaches without a [data-slot=main] ancestor and stays inert', () => {
    const { result } = renderHook(() => useThreadScroll('r1'))
    const el = document.createElement('div')
    // No scroller to find — the controls must not throw, now or on use.
    act(() => result.current.attachContent(el))
    expect(result.current.scrollElRef.current).toBeNull()
    result.current.jumpToLatest()
    result.current.restickIfStuck()
    expect(result.current.pillVisible).toBe(false)
  })

  it('consumes one multi-event wheel gesture even when the page request settles quickly', async () => {
    vi.useFakeTimers()
    const onLoadOlder = vi.fn().mockResolvedValue(undefined)
    const Harness = () => {
      const controls = useThreadScroll('r1', { onLoadOlder })
      return <main data-slot="main"><div ref={controls.attachContent} /></main>
    }
    render(<Harness />)
    const scroller = document.querySelector<HTMLElement>('[data-slot="main"]')!
    Object.defineProperties(scroller, {
      scrollTop: { value: 0, writable: true },
      clientHeight: { value: 400 },
      scrollHeight: { value: 1_000 },
    })

    await act(async () => {
      fireEvent.wheel(scroller, { deltaY: -120 })
      await Promise.resolve()
    })
    await act(async () => {
      fireEvent.wheel(scroller, { deltaY: -80 })
      await Promise.resolve()
    })
    expect(onLoadOlder).toHaveBeenCalledTimes(1)

    act(() => vi.advanceTimersByTime(181))
    await act(async () => {
      fireEvent.wheel(scroller, { deltaY: -120 })
      await Promise.resolve()
    })
    expect(onLoadOlder).toHaveBeenCalledTimes(2)
  })

  it('a jump to the tail while an older page loads is not undone when that load settles', async () => {
    let settleOlder!: () => void
    const onLoadOlder = vi.fn(() => new Promise<void>((resolve) => {
      settleOlder = resolve
    }))
    const Harness = () => {
      const controls = useThreadScroll('r-jump', { onLoadOlder })
      return <main data-slot="main"><div ref={controls.attachContent} /><button onClick={controls.jumpToLatest} /></main>
    }
    render(<Harness />)
    const scroller = document.querySelector<HTMLElement>('[data-slot="main"]')!
    let scrollHeight = 1_000
    Object.defineProperties(scroller, {
      scrollTop: { value: 0, writable: true },
      clientHeight: { value: 400 },
      scrollHeight: { get: () => scrollHeight },
    })
    scroller.scrollTo = ((options: ScrollToOptions) => {
      scroller.scrollTop = options.top ?? scroller.scrollTop
    }) as typeof scroller.scrollTo

    await act(async () => {
      fireEvent.wheel(scroller, { deltaY: -120 })
      await Promise.resolve()
    })
    expect(onLoadOlder).toHaveBeenCalledTimes(1)

    scrollHeight = 1_500
    await act(async () => {
      fireEvent.click(document.querySelector('button')!)
      await Promise.resolve()
    })
    expect(scroller.scrollTop).toBe(1_100)

    // The cancelled load settles: its anchor restore must not pull the reader back up.
    await act(async () => {
      settleOlder()
      await Promise.resolve()
    })
    expect(scroller.scrollTop).toBe(1_100)
  })
})

/**
 * The phone case: a thread pinned to its tail keeps writing `scrollTop` as the agent's output
 * grows. On a touch device that write lands in the middle of a gesture the browser is already
 * animating, and the content jumps out from under the finger holding it — "scrolling the task
 * conversation jumps while the agent is working". The pin is not wrong, only its timing is.
 */
describe('useThreadScroll — growth must not scroll under a finger', () => {
  it('does not reapply virtual arrival when streamed rows render under a finger', () => {
    const writes = vi.fn()
    let top = 0
    let latestControls: ReturnType<typeof useThreadScroll> | undefined
    const attachScroller = (element: HTMLElement | null) => {
      if (!element) return
      Object.defineProperties(element, {
        scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = value; writes(value) } },
        clientHeight: { configurable: true, value: 500 },
        scrollHeight: { configurable: true, value: 20_000 },
      })
    }
    function Harness({ count }: { count: number }) {
      const controls = useThreadScroll('virtual-touch:main')
      latestControls = controls
      return <main ref={attachScroller} data-slot="main">
        <ThreadRows runId="virtual-touch" rows={rows(count)} mode="virtual" controls={controls} />
      </main>
    }
    const { rerender } = render(<Harness count={400} />)
    const scroller = document.querySelector<HTMLElement>('[data-slot="main"]')!
    const scrollTo = vi.spyOn(latestControls!.virtualizerRef.current!, 'scrollTo')
    fireEvent.touchStart(scroller, { touches: [{ clientY: 400 }] })
    scroller.scrollTop = 900
    writes.mockClear()
    rerender(<Harness count={401} />)
    expect(scrollTo).not.toHaveBeenCalled()
    expect(writes).not.toHaveBeenCalled()
    expect(scroller.scrollTop).toBe(900)
  })

  it('keeps virtual live-tail pinned directly on growth without arming virtua scrollTo retry loop', () => {
    const grow = stubGrowthObserver()
    let scrollHeight = 20_000
    let top = 19_500
    let latestControls: ReturnType<typeof useThreadScroll> | undefined
    const attachScroller = (element: HTMLElement | null) => {
      if (!element) return
      Object.defineProperties(element, {
        scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = value } },
        clientHeight: { configurable: true, value: 500 },
        scrollHeight: { configurable: true, get: () => scrollHeight },
      })
    }
    function LiveVirtualHarness() {
      const controls = useThreadScroll('virtual-live:main', { live: true })
      latestControls = controls
      return (
        <main ref={attachScroller} data-slot="main">
          <ThreadRows runId="virtual-live" rows={rows(400)} mode="virtual" controls={controls} />
        </main>
      )
    }

    render(<LiveVirtualHarness />)
    const scroller = document.querySelector<HTMLElement>('[data-slot="main"]')!
    const scrollTo = vi.spyOn(latestControls!.virtualizerRef.current!, 'scrollTo')
    scrollTo.mockClear()

    // Growth with no actual distance change (< 1px) is a no-op.
    grow()
    expect(scrollTo).not.toHaveBeenCalled()

    // Streaming appends content while pinned: updates scrollTop directly without virtua's scalar-offset retry loop.
    scrollHeight = 20_120
    grow()
    expect(scroller.scrollTop).toBe(19_620)
    expect(scrollTo).not.toHaveBeenCalled()
  })

  /** A ResizeObserver whose callback this test can fire — jsdom lays nothing out on its own. */
  function stubGrowthObserver(): () => void {
    let grow: (() => void) | undefined
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          grow = callback
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    )
    return () => act(() => grow?.())
  }

  function PinnedHarness({ viewKey }: { viewKey: string }) {
    const controls = useThreadScroll(viewKey)
    return (
      <main
        ref={(element) => {
          if (element) {
            Object.defineProperties(element, {
              scrollTop: { value: element.scrollTop, writable: true, configurable: true },
              clientHeight: { value: 500, configurable: true },
              scrollHeight: { value: 2_000, configurable: true },
            })
          }
        }}
        data-slot="main"
      >
        <div ref={controls.attachContent} />
      </main>
    )
  }

  it('holds the pin while a finger is on the scroller, then re-pins when it lifts', () => {
    const grow = stubGrowthObserver()
    render(<PinnedHarness viewKey="run-touch:main" />)
    const scroller = document.querySelector('[data-slot="main"]') as HTMLElement
    expect(scroller.scrollTop).toBe(1_500) // arrived at the live tail, pinned

    fireEvent.touchStart(scroller, { touches: [{ clientY: 400 }] })
    scroller.scrollTop = 900 // the drag itself — the browser's, not ours
    grow() // …and the agent appends another line mid-gesture

    expect(scroller.scrollTop).toBe(900) // the pin did NOT yank the content out from under it

    fireEvent.touchEnd(scroller)
    expect(scroller.scrollTop).toBe(1_500) // gesture over, still pinned: back to the tail
  })

  it('pins on growth as before when no finger is down', () => {
    const grow = stubGrowthObserver()
    render(<PinnedHarness viewKey="run-mouse:main" />)
    const scroller = document.querySelector('[data-slot="main"]') as HTMLElement
    scroller.scrollTop = 900

    grow()

    expect(scroller.scrollTop).toBe(1_500)
  })

  /**
   * The anchoring polyfill. Rows above the reader change height while an agent works — a
   * streaming tool box grows toward its cap, a finished one gains "Show all N lines", an image
   * loads — and an engine without scroll anchoring pushes the reader down by exactly that much.
   * Measured on a live thread at 390×844: 200 px of growth above the viewport = 200 px of drift.
   */
  describe('holding the reader’s row when content above it grows', () => {
    /** A scroller whose rows have stated heights, so the anchor math has real geometry to read
     *  (jsdom lays nothing out and reports every rect as zero). */
    function layOut(scroller: HTMLElement, heights: number[]) {
      let top = scroller.scrollTop === 0 ? 0 : -scroller.scrollTop
      const rows = [...scroller.querySelectorAll<HTMLElement>('[data-slot="thread-row"]')]
      const reads: ReturnType<typeof vi.fn>[] = []
      rows.forEach((row, index) => {
        const height = heights[index]!
        const rect = { top, bottom: top + height, height }
        const read = vi.fn(() => rect as DOMRect)
        reads.push(read)
        row.getBoundingClientRect = read
        top += height
      })
      scroller.getBoundingClientRect = () => ({ top: 0, bottom: 500, height: 500 }) as DOMRect
      return reads
    }

    function AnchorHarness({ rowCount }: { rowCount: number }) {
      const controls = useThreadScroll('run-anchor:main')
      return (
        <main
          ref={(element) => {
            if (element) {
              // `element.scrollTop`, not 0: a pill toggle re-renders this harness, React re-runs
              // an inline ref, and re-defining the property would silently rewind the very
              // position under test.
              Object.defineProperties(element, {
                scrollTop: { value: element.scrollTop, writable: true, configurable: true },
                clientHeight: { value: 500, configurable: true },
                scrollHeight: { value: 4_000, configurable: true },
              })
            }
          }}
          data-slot="main"
        >
          <ThreadRows runId="r1" rows={rows(rowCount)} mode="flat" controls={controls} />
        </main>
      )
    }

    it('gives back exactly what the growth above took, on an engine with no anchoring', () => {
      vi.stubGlobal('CSS', { supports: (property: string) => property !== 'overflow-anchor' })
      const grow = stubGrowthObserver()
      render(<AnchorHarness rowCount={6} />)
      const scroller = document.querySelector('[data-slot="main"]') as HTMLElement

      // The reader scrolls up (an upward touch drag is what unpins), landing on row 3.
      fireEvent.touchStart(scroller, { touches: [{ clientY: 100 }] })
      fireEvent.touchMove(scroller, { touches: [{ clientY: 200 }] })
      scroller.scrollTop = 600
      const reads = layOut(scroller, [200, 200, 200, 200, 200, 200])
      const visibleRow = scroller.querySelectorAll<HTMLElement>('[data-slot="thread-row"]')[3]!
      Object.defineProperty(document, 'elementsFromPoint', {
        configurable: true,
        value: vi.fn(() => [visibleRow]),
      })
      act(() => fireEvent.scroll(scroller)) // captures the anchor for the frame
      expect(reads.map((read) => read.mock.calls.length)).toEqual([0, 0, 0, 1, 0, 0])

      // …and a row ABOVE them grows by 120px, pushing everything below down.
      layOut(scroller, [200, 320, 200, 200, 200, 200])
      grow()

      // Without the polyfill the reader would be 120px further down the page.
      expect(scroller.scrollTop).toBe(720)
    })

    it('does not measure rows when the browser hit test misses the thread', () => {
      vi.stubGlobal('CSS', { supports: (property: string) => property !== 'overflow-anchor' })
      render(<AnchorHarness rowCount={6} />)
      const scroller = document.querySelector('[data-slot="main"]') as HTMLElement
      fireEvent.touchStart(scroller, { touches: [{ clientY: 100 }] })
      fireEvent.touchMove(scroller, { touches: [{ clientY: 200 }] })
      scroller.scrollTop = 600
      const reads = layOut(scroller, [200, 200, 200, 200, 200, 200])
      const viewportRead = vi.spyOn(scroller, 'getBoundingClientRect')
      Object.defineProperty(document, 'elementsFromPoint', {
        configurable: true,
        value: vi.fn(() => []),
      })

      act(() => fireEvent.scroll(scroller))

      expect(reads.map((read) => read.mock.calls.length)).toEqual([0, 0, 0, 0, 0, 0])
      expect(viewportRead).toHaveBeenCalledTimes(1)
    })

    it('seeds the anchor when a cached mid-thread restore settles without another scroll', () => {
      vi.stubGlobal('CSS', { supports: (property: string) => property !== 'overflow-anchor' })
      saveThreadScroll('run-anchor:main', { top: 600, atBottom: false })
      const grow = stubGrowthObserver()
      render(<AnchorHarness rowCount={6} />)
      const scroller = document.querySelector('[data-slot="main"]') as HTMLElement
      const visibleRow = scroller.querySelectorAll<HTMLElement>('[data-slot="thread-row"]')[3]!
      Object.defineProperty(document, 'elementsFromPoint', {
        configurable: true,
        value: vi.fn(() => [visibleRow]),
      })

      layOut(scroller, [200, 200, 200, 200, 200, 200])
      grow() // completes the cached restore and captures row 3 without a scroll event
      layOut(scroller, [200, 320, 200, 200, 200, 200])
      grow()

      expect(scroller.scrollTop).toBe(720)
    })

    it('leaves the scroller alone where the engine anchors natively', () => {
      vi.stubGlobal('CSS', { supports: () => true })
      const grow = stubGrowthObserver()
      render(<AnchorHarness rowCount={6} />)
      const scroller = document.querySelector('[data-slot="main"]') as HTMLElement

      fireEvent.touchStart(scroller, { touches: [{ clientY: 100 }] })
      fireEvent.touchMove(scroller, { touches: [{ clientY: 200 }] })
      scroller.scrollTop = 600
      layOut(scroller, [200, 200, 200, 200, 200, 200])
      act(() => fireEvent.scroll(scroller))

      layOut(scroller, [200, 320, 200, 200, 200, 200])
      grow()

      // The browser does this itself; a second corrector would only fight it.
      expect(scroller.scrollTop).toBe(600)
    })
  })

  it('a touch that ended away from the tail stays where the reader left it', () => {
    const grow = stubGrowthObserver()
    render(<PinnedHarness viewKey="run-away:main" />)
    const scroller = document.querySelector('[data-slot="main"]') as HTMLElement

    fireEvent.touchStart(scroller, { touches: [{ clientY: 200 }] })
    // Finger moving DOWN pans the content up — the gesture that unpins.
    fireEvent.touchMove(scroller, { touches: [{ clientY: 260 }] })
    scroller.scrollTop = 400
    fireEvent.touchEnd(scroller)

    expect(scroller.scrollTop).toBe(400)
    grow()
    expect(scroller.scrollTop).toBe(400)
  })

  it('ignores a window touchend that did not start in the thread', () => {
    render(<PinnedHarness viewKey="run-other-touch:main" />)
    const scroller = document.querySelector('[data-slot="main"]') as HTMLElement
    scroller.scrollTop = 900

    fireEvent.touchEnd(window)

    expect(scroller.scrollTop).toBe(900)
  })
})

describe('useThreadScroll — route arrival (#761)', () => {
  function ArrivalHarness({ viewKey }: { viewKey: string }) {
    const controls = useThreadScroll(viewKey)
    return (
      <main
        ref={(element) => {
          if (element) {
            Object.defineProperties(element, {
              scrollTop: { value: element.scrollTop, writable: true, configurable: true },
              clientHeight: { value: 500, configurable: true },
              scrollHeight: { value: 2_000, configurable: true },
            })
          }
        }}
        data-slot="main"
      >
        <div ref={controls.attachContent} />
      </main>
    )
  }

  it('restores an away-from-tail destination before passive effects observe it', () => {
    saveThreadScroll('run-a:main', { top: 640, atBottom: false })

    render(<ArrivalHarness viewKey="run-a:main" />)

    expect((document.querySelector('[data-slot="main"]') as HTMLElement).scrollTop).toBe(640)
  })

  it('lands a live-tail destination at the bottom before passive effects observe it', () => {
    saveThreadScroll('run-b:main', { top: 120, atBottom: true })

    render(<ArrivalHarness viewKey="run-b:main" />)

    expect((document.querySelector('[data-slot="main"]') as HTMLElement).scrollTop).toBe(1_500)
  })

  it('re-applies the destination owner when the task id changes in place', () => {
    saveThreadScroll('run-a:main', { top: 640, atBottom: false })
    saveThreadScroll('run-b:main', { top: 920, atBottom: false })
    const view = render(<ArrivalHarness viewKey="run-a:main" />)

    view.rerender(<ArrivalHarness viewKey="run-b:main" />)

    expect((document.querySelector('[data-slot="main"]') as HTMLElement).scrollTop).toBe(920)
  })
})

describe('useThreadScroll — tab switching without blank gaps or lost positions', () => {
  function stubResizeObserver(): () => void {
    const callbacks: ResizeObserverCallback[] = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          callbacks.push(callback)
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    )
    return () => act(() => {
      for (const callback of callbacks) callback([], {} as ResizeObserver)
    })
  }

  it('leaves no blank margin when a live thread shrinks or is hidden and re-shown', () => {
    const resize = stubResizeObserver()
    function LiveThread() {
      const controls = useThreadScroll('run-no-margin:main', { live: true })
      return (
        <main
          ref={(element) => {
            if (element) {
              Object.defineProperties(element, {
                scrollTop: { value: element.scrollTop, writable: true, configurable: true },
                clientHeight: { value: 500, configurable: true },
                scrollHeight: { value: 2_000, configurable: true },
              })
            }
          }}
          data-slot="main"
        >
          <div data-testid="content" ref={controls.attachContent} />
        </main>
      )
    }

    const { getByTestId } = render(<LiveThread />)
    const content = getByTestId('content')
    const measure = (height: number, width = 800) => {
      content.getBoundingClientRect = () => ({ height, width }) as DOMRect
      resize()
    }

    measure(1_000)
    measure(0) // hidden (e.g. background tab or collapsed layout)
    measure(700) // re-shown with smaller estimate/content
    expect(content.style.marginBottom).toBe('')

    measure(550) // shrinks while live
    expect(content.style.marginBottom).toBe('')
  })

  it('restores a parked mid-thread reader after an Activity hide and show resets scrollTop', () => {
    stubResizeObserver()
    let visible = true
    let scrollHeight = 2_000
    let top = 0
    function ActivityThread({ active }: { active: boolean }) {
      const controls = useThreadScroll('run-activity-parked:main', { live: true })
      return (
        <Activity mode={active ? 'visible' : 'hidden'}>
          <main
            ref={(element) => {
              if (element) {
                Object.defineProperties(element, {
                  scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = value } },
                  clientHeight: { configurable: true, get: () => (visible ? 500 : 0) },
                  scrollHeight: { configurable: true, get: () => (visible ? scrollHeight : 0) },
                })
              }
            }}
            data-slot="main"
          >
            <div data-testid="content" ref={controls.attachContent} />
          </main>
        </Activity>
      )
    }

    const { rerender, getByTestId } = render(<ActivityThread active />)
    const scroller = document.querySelector<HTMLElement>('[data-slot="main"]')!
    expect(scroller.scrollTop).toBe(1_500)

    // User scrolls up mid-thread and parks there.
    fireEvent.wheel(scroller, { deltaY: -120 })
    scroller.scrollTop = 640
    fireEvent.scroll(scroller)
    expect(readThreadScroll('run-activity-parked:main')).toEqual({ top: 640, atBottom: false })

    // Hidden via CSS display:none before effects clean up: scrollTop resets to 0 and a stray scroll event fires.
    visible = false
    top = 0
    fireEvent.scroll(scroller)
    rerender(<ActivityThread active={false} />)
    expect(readThreadScroll('run-activity-parked:main')).toEqual({ top: 640, atBottom: false })

    // Switching back to the Chat tab makes the panel visible again.
    visible = true
    scrollHeight = 2_400
    rerender(<ActivityThread active />)

    expect(scroller.scrollTop).toBe(640)
    expect(getByTestId('content').style.marginBottom).toBe('')
  })

  it('returns a pinned reader to the latest tail after an Activity hide and show', () => {
    stubResizeObserver()
    let visible = true
    let scrollHeight = 2_000
    let top = 0
    function ActivityPinnedThread({ active }: { active: boolean }) {
      const controls = useThreadScroll('run-activity-pinned:main', { live: true })
      return (
        <Activity mode={active ? 'visible' : 'hidden'}>
          <main
            ref={(element) => {
              if (element) {
                Object.defineProperties(element, {
                  scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = value } },
                  clientHeight: { configurable: true, get: () => (visible ? 500 : 0) },
                  scrollHeight: { configurable: true, get: () => (visible ? scrollHeight : 0) },
                })
              }
            }}
            data-slot="main"
          >
            <div data-testid="content" ref={controls.attachContent} />
          </main>
        </Activity>
      )
    }

    const { rerender, getByTestId } = render(<ActivityPinnedThread active />)
    const scroller = document.querySelector<HTMLElement>('[data-slot="main"]')!
    expect(scroller.scrollTop).toBe(1_500)

    visible = false
    top = 0
    rerender(<ActivityPinnedThread active={false} />)

    // Stream grows while on another tab, then user switches back.
    visible = true
    scrollHeight = 2_600
    rerender(<ActivityPinnedThread active />)

    expect(scroller.scrollTop).toBe(2_100)
    expect(getByTestId('content').style.marginBottom).toBe('')
  })

  it('syncs Virtualizer via handle.scrollTo for a parked reader after an Activity hide and show', async () => {
    const resize = stubResizeObserver()
    saveThreadScroll('run-activity-virtual:main', { top: 640, atBottom: false })
    let visible = true
    let top = 0
    let latestControls: ReturnType<typeof useThreadScroll> | undefined
    const attachScroller = (element: HTMLElement | null) => {
      if (!element) return
      Object.defineProperties(element, {
        scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = value } },
        clientHeight: { configurable: true, get: () => (visible ? 500 : 0) },
        scrollHeight: { configurable: true, get: () => (visible ? 20_000 : 0) },
      })
    }
    function ActivityVirtualThread({ active }: { active: boolean }) {
      const controls = useThreadScroll('run-activity-virtual:main')
      latestControls = controls
      return (
        <Activity mode={active ? 'visible' : 'hidden'}>
          <main ref={attachScroller} data-slot="main">
            <ThreadRows runId="run-activity-virtual" rows={rows(400)} mode="virtual" controls={controls} />
          </main>
        </Activity>
      )
    }

    const { rerender } = render(<ActivityVirtualThread active />)
    await act(async () => { await Promise.resolve() })
    const scroller = document.querySelector<HTMLElement>('[data-slot="main"]')!
    expect(scroller.scrollTop).toBe(640)
    resize() // completes initial restore so pendingRestoreRef is cleared

    visible = false
    top = 0
    rerender(<ActivityVirtualThread active={false} />)

    visible = true
    rerender(<ActivityVirtualThread active />)
    // Virtualizer.scrollTo awaits its scrollRef microtask, so top is still 0 right after
    // commit (attachContent did not write scrollTop directly before VirtualizerHandle existed),
    // then settles at 640 via handle.scrollTo once the microtask flushes.
    expect(scroller.scrollTop).toBe(0)
    await act(async () => { await Promise.resolve() })
    expect(scroller.scrollTop).toBe(640)
  })

  it('keeps VirtualRows startMargin intact when window resizes while hidden', async () => {
    stubResizeObserver()
    let visible = true
    let top = 0
    let latestControls: ReturnType<typeof useThreadScroll> | undefined
    const attachScroller = (element: HTMLElement | null) => {
      if (!element) return
      element.getBoundingClientRect = () => ({ top: 0 }) as DOMRect
      Object.defineProperties(element, {
        scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = value } },
        clientHeight: { configurable: true, get: () => (visible ? 500 : 0) },
        scrollHeight: { configurable: true, get: () => (visible ? 20_000 : 0) },
      })
    }
    function VirtualRowsMarginHarness() {
      const controls = useThreadScroll('run-virtual-margin:main')
      latestControls = controls
      return (
        <main ref={attachScroller} data-slot="main">
          <ThreadRows runId="run-virtual-margin" rows={rows(400)} mode="virtual" controls={controls} />
        </main>
      )
    }
    render(<VirtualRowsMarginHarness />)
    const container = document.querySelector<HTMLElement>('[data-slot="thread-rows"]')!
    container.getBoundingClientRect = () => ({ top: visible ? 120 : 0 }) as DOMRect
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(latestControls!.virtualizerRef.current!.findItemIndex(120)).toBe(0)

    // Hide the scroller and fire resize: startMargin must remain 120 rather than resetting to 0.
    visible = false
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(latestControls!.virtualizerRef.current!.findItemIndex(120)).toBe(0)
  })

  it('re-pins a pinned reader on browser visibilitychange while keeping a parked reader parked', () => {
    stubResizeObserver()
    let visibilityState: DocumentVisibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibilityState,
    })

    let scrollHeight = 2_000
    let top = 0
    function TabThread({ viewKey }: { viewKey: string }) {
      const controls = useThreadScroll(viewKey, { live: true })
      return (
        <main
          ref={(element) => {
            if (element) {
              Object.defineProperties(element, {
                scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = value } },
                clientHeight: { value: 500, configurable: true },
                scrollHeight: { configurable: true, get: () => scrollHeight },
              })
            }
          }}
          data-slot="main"
        >
          <div ref={controls.attachContent} />
        </main>
      )
    }

    const { rerender } = render(<TabThread viewKey="tab-pinned:main" />)
    const scroller = document.querySelector<HTMLElement>('[data-slot="main"]')!
    expect(scroller.scrollTop).toBe(1_500)

    // Browser tab backgrounded; content grows without ResizeObserver firing while hidden.
    visibilityState = 'hidden'
    scrollHeight = 2_400
    visibilityState = 'visible'
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(scroller.scrollTop).toBe(1_900)

    // Now switch to a parked view: visibilitychange must not jump it to the tail.
    saveThreadScroll('tab-parked:main', { top: 640, atBottom: false })
    rerender(<TabThread viewKey="tab-parked:main" />)
    expect(scroller.scrollTop).toBe(640)

    visibilityState = 'hidden'
    scrollHeight = 2_800
    visibilityState = 'visible'
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(scroller.scrollTop).toBe(640)
  })
})
