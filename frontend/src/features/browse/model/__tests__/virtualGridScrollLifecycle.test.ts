import { describe, expect, it, vi } from 'vitest'
import {
  cancelPendingScrollAnimationFrame,
  getRowScrollTop,
} from '../virtualGridScrollLifecycle'

describe('keyboard row reveal', () => {
  it('reveals only the obscured edge and leaves fully visible rows in place', () => {
    expect(getRowScrollTop(0, 675, 624, 215)).toBe(164)
    expect(getRowScrollTop(164, 675, 420, 204)).toBe(164)
    expect(getRowScrollTop(164, 675, 0, 215)).toBe(0)
  })

  it('uses the nearer edge of oversized rows and keeps the current crop when moving across them', () => {
    expect(getRowScrollTop(0, 240, 500, 500)).toBe(500)
    expect(getRowScrollTop(610, 240, 500, 500)).toBe(610)
    expect(getRowScrollTop(1050, 240, 500, 500)).toBe(760)
  })
})

describe('virtual grid scroll lifecycle', () => {
  it('cancels and clears a pending scroll animation frame', () => {
    const cancelFrame = vi.fn()
    const frameRef = { current: 17 }

    cancelPendingScrollAnimationFrame(frameRef, cancelFrame)

    expect(cancelFrame).toHaveBeenCalledWith(17)
    expect(frameRef.current).toBeNull()
  })

  it('leaves idle scroll animation state untouched', () => {
    const cancelFrame = vi.fn()
    const frameRef = { current: null }

    cancelPendingScrollAnimationFrame(frameRef, cancelFrame)

    expect(cancelFrame).not.toHaveBeenCalled()
    expect(frameRef.current).toBeNull()
  })

  it('clears the pending frame even when cancellation fails', () => {
    const cancelFrame = vi.fn(() => {
      throw new Error('cancel failed')
    })
    const frameRef = { current: 31 }

    expect(() => cancelPendingScrollAnimationFrame(frameRef, cancelFrame)).toThrow('cancel failed')
    expect(frameRef.current).toBeNull()
  })
})
