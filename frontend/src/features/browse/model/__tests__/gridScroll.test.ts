import { describe, expect, it, vi } from 'vitest'
import {
  gridOrigin, gridScrollTop, MAX_GRID_HEIGHT, observeGridScroll, setGridExtent, setGridScrollTop,
} from '../gridScroll'

function viewport() {
  const changed = vi.fn()
  let height = 0
  let offset = 0
  const grid = {
    clientHeight: 600,
    get scrollHeight() { return Math.min(MAX_GRID_HEIGHT, height) },
    get scrollTop() { return offset },
    set scrollTop(top) { offset = Math.max(0, Math.min(top, grid.scrollHeight - grid.clientHeight)) },
  } as HTMLElement
  function resize(next: number) {
    height = next
    setGridExtent(grid, height, changed)
  }
  function scroll(top: number) {
    grid.scrollTop = top
    return observeGridScroll(grid, grid.scrollTop, true)
  }
  return { grid, changed, resize, scroll }
}

describe('gallery rows beyond the native scroll range', () => {
  it('keeps the current pixel on page growth and releases the translation on shrink', () => {
    const { grid, changed, resize } = viewport()
    resize(MAX_GRID_HEIGHT - 1)
    const top = MAX_GRID_HEIGHT - 823
    setGridScrollTop(grid, top)
    expect(changed).not.toHaveBeenCalled()
    for (const height of [MAX_GRID_HEIGHT + 50, 120_000_000, MAX_GRID_HEIGHT - 1]) {
      resize(height)
      expect(gridScrollTop(grid)).toBe(top)
      expect(grid.scrollTop + gridOrigin(grid)).toBe(top)
    }
    expect(gridOrigin(grid)).toBe(0)
  })

  it('reaches either endpoint and the middle even before the native scroll event', () => {
    const { grid, resize, scroll } = viewport()
    resize(128_000_000)
    const end = 128_000_000 - grid.clientHeight
    const nativeEnd = grid.scrollHeight - grid.clientHeight
    grid.scrollTop = nativeEnd / 2
    expect(gridScrollTop(grid)).toBe(end / 2)
    expect(scroll(grid.scrollTop)).toBe(end / 2)
    expect(scroll(nativeEnd)).toBe(end)
    expect(scroll(0)).toBe(0)
    setGridScrollTop(grid, end - 17)
    expect(gridScrollTop(grid)).toBe(end - 17)
    setGridScrollTop(grid, 0)
    expect(gridScrollTop(grid)).toBe(0)
  })

  it('keeps small movements one-to-one through rebasing, settling and reversal', () => {
    const { grid, resize, scroll } = viewport()
    resize(128_000_000)
    let expected = scroll(grid.scrollHeight - 6_000)
    const origin = gridOrigin(grid)
    for (const delta of [1800, 1600, 900, -1800, -1900, -1500]) {
      expected += delta
      expect(scroll(grid.scrollTop + delta)).toBe(expected)
    }
    expect(gridOrigin(grid)).not.toBe(origin)
    expect(observeGridScroll(grid, grid.scrollTop, false)).toBe(expected)
    expect(gridScrollTop(grid)).toBe(expected)
  })
})
