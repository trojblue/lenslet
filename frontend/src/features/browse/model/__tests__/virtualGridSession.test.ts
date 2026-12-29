import { describe, expect, it } from 'vitest'
import type { BrowseItemPayload } from '../../../../lib/types'
import {
  collectVisiblePaths,
  getAnchorScrollTop,
  getResumeWindowStart,
  trackViewportPhotos,
  visiblePhotoBounds,
  getRestoreScrollTopForPath,
  getSelectionScrollTop,
  getTopAnchorPathForVisibleCells,
  getTopAnchorPathForVisibleRows,
  resolveVirtualGridRestoreDecision,
  type VirtualGridLayoutLike,
} from '../virtualGridSession'

function makeItem(path: string): BrowseItemPayload {
  const name = path.split('/').pop() ?? path
  return {
    path,
    name,
    mime: 'image/jpeg',
    width: 1,
    height: 1,
    size: 1,
    has_thumbnail: true,
    has_metadata: true,
  }
}

function makePathToIndex(items: BrowseItemPayload[]): Map<string, number> {
  const map = new Map<string, number>()
  items.forEach((item, index) => {
    map.set(item.path, index)
  })
  return map
}

describe('virtual grid session contracts', () => {
  it('keeps the starting column and the last visible pixels of a photo on a distant page', () => {
    const grid = { mode: 'grid' as const, columns: 8, rowH: 141 }
    const windowStart = getResumeWindowStart(grid, 3200)
    expect(windowStart).toBe(2696)
    const saved = { path: '/near.jpg', index: 3200, windowStart, offset: 99, imageHeight: 100 }
    const row = { start: 500, height: 141 }
    expect(getAnchorScrollTop(saved, row, 41, 11)).toBe(610)
    expect(getAnchorScrollTop(saved, { ...row, start: 499.8 }, 41, 11)).toBe(610)
    expect(getAnchorScrollTop(saved, { start: 500, height: 241 }, 41, 11)).toBe(709)
    expect(getAnchorScrollTop({ ...saved, offset: -11 }, row, 41, 11)).toBe(500)
  })

  it('keeps a reordered pair together or gives the active image priority in a short window', () => {
    const grid = {
      pathToIndex: makePathToIndex(['a', 'b', 'c', 'd', 'e', 'f'].map(makeItem)),
      layout: { mode: 'grid' as const, columns: 2, rowH: 100 },
      adaptiveRowMeta: null,
    }
    const picks = { paths: ['f', 'c'], active: 'c' }
    const view = { scrollTop: 0, clientHeight: 220 }
    expect(getSelectionScrollTop(grid, picks, view)).toBe(80)
    const short = { ...view, clientHeight: 150 }
    expect(getSelectionScrollTop(grid, picks, short)).toBe(100)
    expect(getSelectionScrollTop(grid, { ...picks, active: 'f' }, short)).toBe(150)
    expect(getSelectionScrollTop(grid, { paths: ['z'], active: null }, short)).toBeNull()
  })

  it('excludes a caption and a subpixel sliver rounded below the fold from thumbnail demand', () => {
    const rows = [0, 1, 2].map(index => ({ start: 100.875 * index, end: 100.875 * (index + 1) }))
    expect(visiblePhotoBounds(rows, 71, 131, 30)).toEqual({ from: 1, to: 2 })
    expect(visiblePhotoBounds(rows, 71, 132, 30)).toEqual({ from: 1, to: 3 })
  })

  it.each(['grid', 'adaptive'] as const)('reports only visible photos for %s peer updates', (mode) => {
    const items = ['a', 'b', 'c', 'd', 'e', 'f'].map(makeItem)
    const rows = [0, 1, 2].map(index => ({ index, start: index * 100, end: (index + 1) * 100 }))
    const layout: VirtualGridLayoutLike = mode === 'grid' ? { mode, columns: 2, rowH: 100 } : {
      mode,
      rows: rows.map(({ index }) => ({
        items: [index * 2, index * 2 + 1].map(originalIndex => ({ originalIndex })),
      })),
    }
    const changes: string[][] = []
    const scroll = trackViewportPhotos(items, layout, rows, 30, paths => changes.push([...paths]))
    scroll(-11, 111) // Top padding, first photo row and caption. Next row is mounted below the fold.
    scroll(-10, 111) // One pixel of the next photo row appears.
    scroll(42, 111) // Same photos, no new report.
    scroll(70, 111) // Only the first caption remains on screen.
    scroll(70, 0)
    expect(changes).toEqual([['a', 'b'], ['a', 'b', 'c', 'd'], ['c', 'd'], []])
  })

  it('collects visible paths and top-anchor for grid layout rows', () => {
    const items = [
      makeItem('/set/0.jpg'),
      makeItem('/set/1.jpg'),
      makeItem('/set/2.jpg'),
      makeItem('/set/3.jpg'),
      makeItem('/set/4.jpg'),
      makeItem('/set/5.jpg'),
    ]
    const layout: VirtualGridLayoutLike = {
      mode: 'grid',
      columns: 3,
      rowH: 140,
    }
    const virtualRows = [{ index: 1 }, { index: 2 }]

    expect(Array.from(collectVisiblePaths(items, layout, virtualRows))).toEqual([
      '/set/3.jpg',
      '/set/4.jpg',
      '/set/5.jpg',
    ])
    expect(getTopAnchorPathForVisibleRows(items, layout, virtualRows, 0)).toBe('/set/3.jpg')
  })

  it('collects visible paths and top-anchor for adaptive rows', () => {
    const items = [
      makeItem('/adaptive/a.jpg'),
      makeItem('/adaptive/b.jpg'),
      makeItem('/adaptive/c.jpg'),
    ]
    const layout: VirtualGridLayoutLike = {
      mode: 'adaptive',
      rows: [
        {
          items: [
            { originalIndex: 0 },
            { originalIndex: 1 },
          ],
        },
        {
          items: [
            { originalIndex: 2 },
          ],
        },
      ],
    }
    const virtualRows = [{ index: 1 }]

    expect(Array.from(collectVisiblePaths(items, layout, virtualRows))).toEqual(['/adaptive/c.jpg'])
    expect(getTopAnchorPathForVisibleRows(items, layout, virtualRows, 0)).toBe('/adaptive/c.jpg')
  })

  it('derives top-anchor from the first truly visible row when virtual rows include overscan', () => {
    const items = [
      makeItem('/set/0.jpg'),
      makeItem('/set/1.jpg'),
      makeItem('/set/2.jpg'),
      makeItem('/set/3.jpg'),
      makeItem('/set/4.jpg'),
      makeItem('/set/5.jpg'),
      makeItem('/set/6.jpg'),
      makeItem('/set/7.jpg'),
      makeItem('/set/8.jpg'),
    ]
    const layout: VirtualGridLayoutLike = {
      mode: 'grid',
      columns: 3,
      rowH: 120,
    }
    const virtualRows = [
      { index: 0, start: 0, end: 120, size: 120 },
      { index: 1, start: 120, end: 240, size: 120 },
      { index: 2, start: 240, end: 360, size: 120 },
    ]

    expect(getTopAnchorPathForVisibleRows(items, layout, virtualRows, 145)).toBe('/set/3.jpg')
  })

  it('keeps the restored row as the anchor when scrollTop rounds down', () => {
    const items = [makeItem('/a.jpg'), makeItem('/b.jpg')]
    const layout: VirtualGridLayoutLike = {
      mode: 'adaptive',
      rows: items.map((_, originalIndex) => ({ items: [{ originalIndex }] })),
    }
    const rows = [
      { index: 0, start: 0, end: 351.386 },
      { index: 1, start: 351.386, end: 702.772 },
    ]

    expect(getTopAnchorPathForVisibleRows(items, layout, rows, 351)).toBe('/b.jpg')
    expect(getTopAnchorPathForVisibleRows(items, layout, rows, 350)).toBe('/a.jpg')
  })

  it('derives top-anchor from visible cells in viewport order', () => {
    const cells = [
      { path: '/set/offscreen.jpg', top: -120, left: 0, bottom: -10 },
      { path: '/set/c.jpg', top: 140, left: 140, bottom: 240 },
      { path: '/set/a.jpg', top: 120, left: 20, bottom: 220 },
      { path: '/set/b.jpg', top: 120, left: 90, bottom: 220 },
    ]

    expect(getTopAnchorPathForVisibleCells(cells, 0, 500)).toBe('/set/a.jpg')
  })

  it('prioritizes selection restore token but falls back to top-anchor token when selection path is unavailable', () => {
    const availablePaths = new Set(['/set/a.jpg', '/set/b.jpg'])
    const hasPath = (path: string) => availablePaths.has(path)

    const selectionDecision = resolveVirtualGridRestoreDecision({
      selectionToken: 4,
      appliedSelectionToken: 3,
      selectedPath: '/set/a.jpg',
      topAnchorToken: 9,
      appliedTopAnchorToken: 8,
      topAnchorPath: '/set/b.jpg',
      hasPath,
    })
    expect(selectionDecision).toEqual({
      source: 'selection',
      path: '/set/a.jpg',
      token: 4,
    })

    const topAnchorFallback = resolveVirtualGridRestoreDecision({
      selectionToken: 4,
      appliedSelectionToken: 3,
      selectedPath: '/set/missing.jpg',
      topAnchorToken: 9,
      appliedTopAnchorToken: 8,
      topAnchorPath: '/set/b.jpg',
      hasPath,
    })
    expect(topAnchorFallback).toEqual({
      source: 'top-anchor',
      path: '/set/b.jpg',
      token: 9,
    })
  })

  it('computes restore scroll offsets for grid and adaptive layouts', () => {
    const gridItems = [
      makeItem('/grid/a.jpg'),
      makeItem('/grid/b.jpg'),
      makeItem('/grid/c.jpg'),
      makeItem('/grid/d.jpg'),
    ]
    const gridPathToIndex = makePathToIndex(gridItems)
    const gridLayout: VirtualGridLayoutLike = {
      mode: 'grid',
      columns: 2,
      rowH: 100,
    }
    const gridTarget = {
      path: '/grid/d.jpg',
      pathToIndex: gridPathToIndex,
      layout: gridLayout,
      adaptiveRowMeta: null,
    }
    expect(getRestoreScrollTopForPath(gridTarget)).toBe(100)
    expect(getRestoreScrollTopForPath({
      ...gridTarget,
      revealWithin: { scrollTop: 30, clientHeight: 175 },
    })).toBe(30)

    const adaptiveItems = [
      makeItem('/adaptive/a.jpg'),
      makeItem('/adaptive/b.jpg'),
      makeItem('/adaptive/c.jpg'),
    ]
    const adaptivePathToIndex = makePathToIndex(adaptiveItems)
    const adaptiveLayout: VirtualGridLayoutLike = {
      mode: 'adaptive',
      rows: [
        {
          items: [
            { originalIndex: 0 },
            { originalIndex: 1 },
          ],
        },
        {
          items: [
            { originalIndex: 2 },
          ],
        },
      ],
    }
    const adaptiveTarget = {
      path: '/adaptive/c.jpg',
      pathToIndex: adaptivePathToIndex,
      layout: adaptiveLayout,
      adaptiveRowMeta: [
        { start: 0, height: 88 },
        { start: 88, height: 92 },
      ],
    }
    expect(getRestoreScrollTopForPath(adaptiveTarget)).toBe(88)
    expect(getRestoreScrollTopForPath({
      ...adaptiveTarget,
      revealWithin: { scrollTop: 5, clientHeight: 125 },
    })).toBe(55)
  })
})
