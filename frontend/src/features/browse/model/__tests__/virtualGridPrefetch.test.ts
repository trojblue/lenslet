import { describe, expect, it } from 'vitest'
import { getDemandThumbPaths, rowThumbnailPriority } from '../virtualGridPrefetch'

describe('virtual grid thumb prefetch paths', () => {
  it('limits prefetch to neighbors of the visible range, independent of mounted overscan', () => {
    const range = { startIndex: 10, endIndex: 11 }
    expect([1, 7, 8, 9, 10, 11, 12, 13, 14, 20].map(i => rowThumbnailPriority(i, range, true))).toEqual([
      undefined, undefined, 'prefetch', 'prefetch', 'visible', 'visible', 'prefetch', 'prefetch', undefined, undefined,
    ])
  })

  it('skips speculative requests while covered or waiting for a viewport', () => {
    expect(rowThumbnailPriority(0, null, true)).toBeUndefined()
    expect(rowThumbnailPriority(0, { startIndex: 1, endIndex: 4 }, false)).toBeUndefined()
    expect(rowThumbnailPriority(1, { startIndex: 1, endIndex: 4 }, false)).toBe('visible')
  })

  it('collects viewport-intersecting rows as visible thumbnail demand', () => {
    const items = [
      { path: '/a.jpg' },
      { path: '/b.jpg' },
      { path: '/c.jpg' },
      { path: '/d.jpg' },
      { path: '/e.jpg' },
      { path: '/f.jpg' },
    ]
    const virtualRows = [
      { index: 0, start: 0, end: 100 },
      { index: 1, start: 100, end: 200 },
      { index: 2, start: 200, end: 300 },
    ]
    const layout = { mode: 'grid' as const, columns: 2 }

    expect(getDemandThumbPaths(virtualRows, layout, items, 125, 60)).toEqual(['/c.jpg', '/d.jpg'])
  })

  it('treats rows without geometry as demand so visible loads are not starved', () => {
    const items = [{ path: '/a.jpg' }, { path: '/b.jpg' }]
    const virtualRows = [{ index: 0 }]
    const layout = { mode: 'grid' as const, columns: 2 }

    expect(getDemandThumbPaths(virtualRows, layout, items, 0, 100)).toEqual(['/a.jpg', '/b.jpg'])
  })
})
