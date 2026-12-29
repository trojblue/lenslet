import { getEventListeners } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  applyAccumulatedGridWheelDelta,
  bindGridResizeGestures,
  isGridResizeWheel,
} from '../useGridResizeGestures'

function wheel(deltaY: number, modifiers: Pick<WheelEvent, 'ctrlKey' | 'metaKey'>) {
  return Object.assign(new Event('wheel'), { ...modifiers, deltaY, preventDefault: vi.fn() })
}

describe('grid resize wheel policy', () => {
  it('targets Control and Meta modifiers only', () => {
    expect(isGridResizeWheel({ ctrlKey: true, metaKey: false })).toBe(true)
    expect(isGridResizeWheel({ ctrlKey: false, metaKey: true })).toBe(true)
    expect(isGridResizeWheel({ ctrlKey: false, metaKey: false })).toBe(false)
  })

  it.each([
    [220, 60, 220, 60],
    [220, 120, 230, 20],
    [220, -100, 210, 0],
    [490, 300, 500, 0],
    [90, -300, 80, 0],
  ])('applies wheel delta to size %i with accumulated delta %i', (size, delta, gridItemSize, remainingDelta) => {
    expect(applyAccumulatedGridWheelDelta(size, delta)).toEqual({ gridItemSize, remainingDelta })
  })

  it('coalesces one target wheel burst per frame and leaves other targets alone', () => {
    const gallery = new EventTarget()
    const other = new EventTarget()
    let gridItemSize = 220
    const requestFrame = vi.fn((_callback: FrameRequestCallback) => 7)
    const onGridItemSizeChange = vi.fn((nextSize: number) => {
      gridItemSize = nextSize
    })
    const cleanup = bindGridResizeGestures({
      target: gallery as HTMLElement,
      getGridItemSize: () => gridItemSize,
      onGridItemSizeChange,
      requestFrame,
      cancelFrame: vi.fn(),
    })
    const event = wheel(-60, { ctrlKey: true, metaKey: false })
    other.dispatchEvent(event)
    gallery.dispatchEvent(event)
    gallery.dispatchEvent(event)

    expect(event.preventDefault).toHaveBeenCalledTimes(2)
    expect(requestFrame).toHaveBeenCalledTimes(1)
    expect(onGridItemSizeChange).not.toHaveBeenCalled()
    const frame = requestFrame.mock.calls[0][0]
    expect(frame).toBeTypeOf('function')
    frame(0)
    expect(onGridItemSizeChange).toHaveBeenCalledOnce()
    expect(gridItemSize).toBe(230)

    cleanup()
    for (const type of ['wheel', 'touchstart', 'touchmove', 'touchend', 'touchcancel']) {
      expect(getEventListeners(gallery, type)).toHaveLength(0)
    }
  })

  it('does not consume ordinary wheel input and cancels a pending frame on cleanup', () => {
    const gallery = new EventTarget()
    const cancelFrame = vi.fn()
    const requestFrame = vi.fn((_callback: FrameRequestCallback) => 11)
    const cleanup = bindGridResizeGestures({
      target: gallery as HTMLElement,
      getGridItemSize: () => 220,
      onGridItemSizeChange: vi.fn(),
      requestFrame,
      cancelFrame,
    })
    const ordinary = wheel(100, { ctrlKey: false, metaKey: false })
    gallery.dispatchEvent(ordinary)
    expect(ordinary.preventDefault).not.toHaveBeenCalled()
    expect(requestFrame).not.toHaveBeenCalled()

    gallery.dispatchEvent(wheel(-100, { ctrlKey: false, metaKey: true }))
    cleanup()
    expect(cancelFrame).toHaveBeenCalledWith(11)
  })
})
