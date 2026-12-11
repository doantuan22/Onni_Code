import { cleanup, render } from '@testing-library/react'
import { createElement, useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { computeFlip, flipElement, useFlipGroup, type FlipRect } from './flip'

afterEach(() => {
  cleanup()
})

const rect = (left: number, top: number, width: number, height: number) => ({ left, top, width, height })

describe('computeFlip', () => {
  it('returns null when the boxes already coincide', () => {
    const box = rect(0, 0, 100, 50)
    expect(computeFlip(box, box)).toBeNull()
  })

  it('inverts a pure translation', () => {
    expect(computeFlip(rect(100, 40, 100, 50), rect(200, 40, 100, 50))).toEqual({
      dx: -100,
      dy: 0,
      sx: 1,
      sy: 1,
    })
  })

  it('inverts a pure resize about the top-left corner', () => {
    expect(computeFlip(rect(0, 0, 100, 50), rect(0, 0, 50, 50))).toEqual({
      dx: 0,
      dy: 0,
      sx: 2,
      sy: 1,
    })
  })

  it('combines translation and scale (full-width pane shrinking to half beside a new pane)', () => {
    expect(computeFlip(rect(0, 0, 1000, 800), rect(0, 0, 500, 800))).toEqual({
      dx: 0,
      dy: 0,
      sx: 2,
      sy: 1,
    })
    expect(computeFlip(rect(0, 0, 1000, 800), rect(500, 0, 500, 800))).toEqual({
      dx: -500,
      dy: 0,
      sx: 2,
      sy: 1,
    })
  })

  it('guards a zero-size last box from dividing by zero', () => {
    expect(computeFlip(rect(0, 0, 100, 50), rect(10, 20, 0, 0))).toEqual({
      dx: -10,
      dy: -20,
      sx: 1,
      sy: 1,
    })
    expect(computeFlip(rect(0, 0, 100, 50), rect(0, 0, 0, 0))).toBeNull()
  })
})

describe('useFlipGroup', () => {
  /** Simulates Chromium WAAPI where an active el.animate() transform overrides getBoundingClientRect(). */
  function mountFlipBox(initial: FlipRect) {
    let layoutRect = initial
    let animatedRect: FlipRect | null = null
    const animateCalls: Array<{ keyframes: Keyframe[]; options?: number | KeyframeAnimationOptions }> = []
    const cancelSpy = vi.fn()

    function Harness({ tick }: { tick: number }) {
      const containerRef = useRef<HTMLDivElement>(null)
      useFlipGroup(containerRef, { selector: '[data-slot="pane"]', keyAttribute: 'data-pane-id' })
      return createElement(
        'div',
        { ref: containerRef, 'data-tick': tick },
        createElement('div', {
          'data-slot': 'pane',
          'data-pane-id': 'p1',
          ref: (el: HTMLDivElement | null) => {
            if (!el) return
            el.getBoundingClientRect = () => (animatedRect ?? layoutRect) as DOMRect
            el.animate = ((keyframes: Keyframe[], options?: number | KeyframeAnimationOptions) => {
              animateCalls.push({ keyframes, options })
              // At t=0 the browser applies the inverted transform, so getBoundingClientRect reads `first`.
              animatedRect = { ...initial }
              return {
                cancel: () => {
                  cancelSpy()
                  animatedRect = null
                },
                addEventListener: () => {},
              } as unknown as Animation
            }) as typeof el.animate
          },
        }),
      )
    }

    const view = render(createElement(Harness, { tick: 0 }))
    return {
      rerender: (tick: number, nextRect?: FlipRect) => {
        if (nextRect) layoutRect = nextRect
        view.rerender(createElement(Harness, { tick }))
      },
      finishAnimation: () => {
        animatedRect = null
      },
      animateCalls,
      cancelSpy,
    }
  }

  it('does not replay FLIP animations on subsequent renders when WAAPI transforms getBoundingClientRect', () => {
    const harness = mountFlipBox(rect(264, 0, 1000, 800))

    // Pane resizes once (e.g., sidebar collapses) -> plays one FLIP animation.
    harness.rerender(1, rect(48, 0, 1216, 800))
    expect(harness.animateCalls).toHaveLength(1)

    // Animation finishes and layout stays at the new rect; subsequent SSE-driven re-renders must not animate.
    harness.finishAnimation()
    harness.rerender(2)
    harness.rerender(3)
    expect(harness.animateCalls).toHaveLength(1)
  })

  it('cancels an in-flight FLIP animation before measuring so mid-flight renders do not stack loops', () => {
    const harness = mountFlipBox(rect(264, 0, 1000, 800))

    harness.rerender(1, rect(48, 0, 1216, 800))
    expect(harness.animateCalls).toHaveLength(1)

    // Re-render while animation is still active (animatedRect !== null): cancels active FLIP, measures true layoutRect.
    harness.rerender(2)
    expect(harness.cancelSpy).toHaveBeenCalledTimes(1)
    expect(harness.animateCalls).toHaveLength(1)
  })

  it('ignores subpixel noise below 0.5px', () => {
    const el = document.createElement('div')
    const animate = vi.fn()
    el.animate = animate as typeof el.animate

    flipElement(el, rect(10, 20, 800, 600), rect(10.2, 20.3, 800.1, 599.8))
    expect(animate).not.toHaveBeenCalled()
  })
})
