import { describe, expect, it } from 'vitest'
import { thumbnailSize } from '../thumbnailSize'
import { getDemandThumbPaths, nearbyThumbnailPaths, rowThumbnailPriority, settledLead, thumbnailLead } from '../virtualGridPrefetch'

describe('thumbnail sizing', () => {
  const portrait = { width: 600, height: 900 }
  const wide = { width: 1350, height: 600 }

  it('matches the rendered short edge after cropping and display scaling', () => {
    expect(thumbnailSize(wide, 300, 160)).toBe('compact')
    expect(thumbnailSize(portrait, 300, 160)).toBe('standard')
    expect(thumbnailSize(portrait, 300, 160, 'contain')).toBe('compact')
    expect(thumbnailSize(wide, 300, 160, undefined, 2)).toBe('standard')
    expect(thumbnailSize({ width: 0, height: 0 }, 300, 160)).toBe('standard')
  })

  it('avoids churn during small resizes and for tiny originals', () => {
    expect(thumbnailSize(portrait, 205, 150)).toBe('compact')
    expect(thumbnailSize(portrait, 206, 150)).toBe('either')
    expect(thumbnailSize(portrait, 256, 150)).toBe('either')
    expect(thumbnailSize(portrait, 257, 150)).toBe('standard')
    expect(thumbnailSize({ width: 100, height: 80 }, 300, 160)).toBe('either')
  })
})

describe('virtual grid thumb prefetch paths', () => {
  const local = { source_kind: 'local', mode: 'local_streaming', proxy_available: true } as const
  const photos = Array.from({ length: 72 }, (_, i) => ({
    path: String(i), size: 1024, original_media: local,
  }))

  it('keeps the idle window adjacent to the ordinary lookahead in either direction', () => {
    const grid = { mode: 'grid', columns: 3 } as const
    const range = { startIndex: 8, endIndex: 10 }
    expect(nearbyThumbnailPaths(grid, photos, range, false)).toEqual(photos.slice(39, 51).map(p => p.path))
    expect(nearbyThumbnailPaths(grid, photos, range, true)).toEqual(photos.slice(6, 18).map(p => p.path).reverse())
    const rows = [[0], [1, 2], [3], [4, 5, 6], [7], [8], [9, 10]].map(indices => ({
      items: indices.map(originalIndex => ({ originalIndex })),
    }))
    const single = { startIndex: 3, endIndex: 3 }
    const layout = { mode: 'adaptive', rows } as const
    expect(nearbyThumbnailPaths(layout, photos.slice(0, 11), single, false)).toEqual(['9', '10'])
    expect(nearbyThumbnailPaths(layout, photos, single, true)).toEqual(['0'])
    expect(nearbyThumbnailPaths(layout, photos, range, false)).toEqual([])
  })

  it('skips remote, unknown and oversized sources without extending the idle window', () => {
    const mixed = [
      ...photos.slice(0, 3), { path: 'missing', size: 4 },
      { path: 'unknown size', size: 0, original_media: local },
      ...(['http', 's3', 'unknown'] as const).map(source_kind => ({
        path: source_kind, size: 4, original_media: { ...local, source_kind },
      })),
      { path: 'large', size: 255 * 1024 ** 2, original_media: local },
      { path: 'over budget', size: 2 * 1024 ** 2, original_media: local },
      ...photos,
    ]
    expect(nearbyThumbnailPaths(
      { mode: 'grid', columns: 1 }, mixed, { startIndex: 0, endIndex: 0 }, false,
    )).toEqual(['large', '0', '1', '2', '3', '4'])
  })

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

  it('borrows one row at speed and lowers its priority as the same gesture slows', () => {
    const range = { startIndex: 10, endIndex: 13 }
    const down = { ...range, lead: thumbnailLead('forward', 160, 25, 640) }
    expect(rowThumbnailPriority(16, down, true)).toBe('incoming')
    expect(rowThumbnailPriority(17, down, true)).toBeUndefined()
    expect(rowThumbnailPriority(8, down, true)).toBe('prefetch')
    expect(rowThumbnailPriority(7, down, true)).toBeUndefined()
    expect(rowThumbnailPriority(14, down, false)).toBeUndefined()
    const slower = { ...range, lead: thumbnailLead('forward', 10, 25, 640, down.lead) }
    expect(rowThumbnailPriority(16, slower, true)).toBe('prefetch')
    const up = { ...range, lead: thumbnailLead('backward', -160, 25, 640) }
    expect(rowThumbnailPriority(7, up, true)).toBe('incoming')
    expect(rowThumbnailPriority(16, up, true)).toBeUndefined()
    expect(thumbnailLead('forward', 90, 67, 724)?.priority).toBe('incoming')
    expect(thumbnailLead('forward', -160, 25, 640, slower.lead)).toBeUndefined()
    expect(thumbnailLead('forward', 10, 25, 640)).toBeUndefined()
    expect(thumbnailLead('forward', 900, 25, 640)).toBeUndefined()
    expect(thumbnailLead(null, 160, 25, 640)).toBeUndefined()
  })

  it('extends only the leading side of a fast pass over expensive thumbnails', () => {
    const range = { startIndex: 10, endIndex: 13 }
    const down = thumbnailLead('forward', 160, 25, 640, undefined, true)
    const up = thumbnailLead('backward', -160, 25, 640, undefined, true)
    const priorities = (lead: typeof down) =>
      [3, 4, 8, 10, 13, 15, 19, 20].map(index => rowThumbnailPriority(index, { ...range, lead }, true))
    expect(priorities(down)).toEqual([
      undefined, undefined, 'prefetch', 'visible', 'visible', 'incoming', 'incoming', undefined,
    ])
    expect(priorities(up)).toEqual([
      undefined, 'incoming', 'incoming', 'visible', 'visible', 'prefetch', undefined, undefined,
    ])
    expect(thumbnailLead('forward', -160, 25, 640, down, true)).toBeUndefined()
    expect(thumbnailLead('forward', 800, 25, 640, down, true)).toBeUndefined()
    expect(priorities(thumbnailLead('forward', 80, 25, 640, down, true))).toEqual(priorities(down))
    expect(thumbnailLead('forward', 160, 25, 640, down, false)?.window).toBeUndefined()
    expect(rowThumbnailPriority(19, { ...range, lead: down }, false)).toBeUndefined()
  })

  it('stays near the leading edge after a cold pass unless the gallery ends there', () => {
    const range = { startIndex: 5, endIndex: 7, lead: settledLead('backward', 5, 7, 10) }
    expect([2, 3, 4, 5, 7, 8].map(i => rowThumbnailPriority(i, range, true))).toEqual([
      undefined, 'prefetch', 'prefetch', 'visible', 'visible', undefined,
    ])
    expect(settledLead('backward', 0, 2, 10)).toBeUndefined()
    expect(settledLead('forward', 7, 9, 10)).toBeUndefined()
    expect(settledLead(undefined, 5, 7, 10)).toBeUndefined()
  })

  it('limits slow remote reads to the moving viewport and resumes one row in the last direction', () => {
    const range = { startIndex: 10, endIndex: 12, slowDirection: 'forward' } as const
    const moving = { ...range, lead: thumbnailLead('forward', 160, 25, 640) }
    expect([9, 10, 12, 13].map(i => rowThumbnailPriority(i, moving, true))).toEqual([
      undefined, 'incoming', 'incoming', undefined,
    ])
    expect(rowThumbnailPriority(10, moving, false)).toBe('visible')
    expect([9, 10, 12, 13, 14].map(i => rowThumbnailPriority(i, range, true))).toEqual([
      undefined, 'visible', 'visible', 'prefetch', undefined,
    ])
    const reversed = { ...range, slowDirection: 'backward' } as const
    expect(rowThumbnailPriority(9, reversed, true)).toBe('prefetch')
    expect(rowThumbnailPriority(13, reversed, true)).toBeUndefined()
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
