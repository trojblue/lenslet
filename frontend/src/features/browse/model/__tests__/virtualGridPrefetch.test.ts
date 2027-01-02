import { describe, expect, it } from 'vitest'
import { thumbnailSize } from '../thumbnailSize'
import {
  getDemandThumbPaths, nearbyThumbnailPaths, rowThumbnailPriority, thumbnailMotion, type ThumbnailMotion,
} from '../virtualGridPrefetch'

function move(steps: number[], busy = false, ms = 25, height = 640) {
  return steps.reduce<ThumbnailMotion>(
    (last, delta) => thumbnailMotion(last, delta, last.time + ms, height, busy),
    { time: 0, distance: 0 },
  )
}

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
      undefined, undefined, 'prefetch', 'adjacent', 'visible', 'visible', 'adjacent', 'prefetch', undefined, undefined,
    ])
  })

  it('skips speculative requests while covered or waiting for a viewport', () => {
    expect(rowThumbnailPriority(0, null, true)).toBeUndefined()
    expect(rowThumbnailPriority(0, { startIndex: 1, endIndex: 4 }, false)).toBeUndefined()
    expect(rowThumbnailPriority(1, { startIndex: 1, endIndex: 4 }, false)).toBe('visible')
  })

  it('borrows one row at speed and lowers its priority as the same gesture slows', () => {
    const range = { startIndex: 10, endIndex: 13 }
    const down = { ...range, lead: move([160, 160]).lead }
    expect(rowThumbnailPriority(16, down, true)).toBe('incoming')
    expect(rowThumbnailPriority(17, down, true)).toBeUndefined()
    expect(rowThumbnailPriority(8, down, true)).toBe('prefetch')
    expect(rowThumbnailPriority(7, down, true)).toBeUndefined()
    expect(rowThumbnailPriority(14, down, false)).toBeUndefined()
    const slower = { ...range, lead: move([160, 160, 10]).lead }
    expect(rowThumbnailPriority(16, slower, true)).toBe('prefetch')
    const up = { ...range, lead: move([-160, -160]).lead }
    expect(rowThumbnailPriority(7, up, true)).toBe('incoming')
    expect(rowThumbnailPriority(16, up, true)).toBeUndefined()
    expect(move([90, 90], false, 67, 724).lead?.priority).toBe('incoming')
    expect(move([160, 160, 10, -160]).lead).toBeUndefined()
    expect(move([10, 10]).lead).toBeUndefined()
    expect(move([160, 900]).lead).toBeUndefined()
    expect(move([160]).lead).toBeUndefined()
  })

  it('keeps slow local reads on visible photos during a small reversal after a jump', () => {
    const afterJump = (count: number, step: number) => {
      const { lead } = move([3000, ...Array<number>(count).fill(-step)], true, 16, 724)
      const range = { startIndex: 12, endIndex: 15, lead }
      return [12, 11, 9].map(row => rowThumbnailPriority(row, range, true))
    }
    expect(afterJump(9, 22)).toEqual(['visible', 'adjacent', 'prefetch'])
    // Longer travel and fast swipes can still borrow a slot for the incoming rows.
    expect(afterJump(20, 22)[2]).toBe('incoming')
    expect(afterJump(2, 160)[2]).toBe('incoming')
  })

  it('extends only the leading side of a fast pass over expensive thumbnails', () => {
    const range = { startIndex: 10, endIndex: 13 }
    const steps = Array<number>(8).fill(160)
    const pass = move(steps, true)
    const down = pass.lead
    const up = move(steps.map(x => -x), true).lead
    const priorities = (lead: typeof down) =>
      [3, 4, 5, 6, 8, 9, 10, 13, 14, 15, 17, 18, 19, 20].map(index =>
        rowThumbnailPriority(index, { ...range, lead }, true))
    expect(priorities(down)).toEqual([
      undefined, undefined, undefined, undefined, 'prefetch', 'adjacent', 'visible',
      'visible', 'adjacent', 'prefetch', 'prefetch', 'incoming', 'incoming', undefined,
    ])
    expect(priorities(up).reverse()).toEqual(priorities(down))
    const short = { direction: 'forward', priority: 'incoming', extended: false }
    expect(move(steps.slice(1), true).lead).toEqual(short)
    // One frame can be shorter than the wheel interval during steady scrolling.
    expect(move(steps.concat(steps), true, 33, 724).lead).toEqual(short)
    expect(move([...steps, -160], true).lead).toBeUndefined()
    expect(move([...steps, 800], true).lead).toBeUndefined()
    expect(move([...steps, 0, 160], true).lead).toEqual({ direction: 'forward', priority: 'adjacent' })
    expect(move([...steps, 0, 800], true).lead).toBeUndefined()
    expect(move([...steps, 0, 160, 0], true).lead).toBeUndefined()
    expect(priorities(move([...steps, 80], true).lead)).toEqual(priorities(down))
    expect(thumbnailMotion(pass, 160, pass.time + 25, 640, false).lead?.extended).toBe(false)
    expect(rowThumbnailPriority(19, { ...range, lead: down }, false)).toBeUndefined()
  })

  it('keeps the last two available rows incoming as a fast pass nears either edge', () => {
    const range = { startIndex: 4, endIndex: 7, rowCount: 12 }
    const priorities = (step: number, rows: number[]) => {
      const { lead } = move([step, step, step, step], true)
      return rows.map(i => rowThumbnailPriority(i, { ...range, lead }, true))
    }
    const expected = ['visible', 'adjacent', 'prefetch', 'incoming', 'incoming']
    expect(priorities(320, [7, 8, 9, 10, 11])).toEqual(expected)
    expect(priorities(-320, [4, 3, 2, 1, 0])).toEqual(expected)
  })

  it('recognizes repeated wheel steps over a screen while keeping isolated jumps local', () => {
    expect(move([800, 800], true, 100).lead?.extended).toBe(true)
    expect(move([800, 800], false, 100).lead).toBeUndefined()
    expect(move([800, -800], true, 100).lead).toBeUndefined()
    expect(move([800, 1280, 800], true, 100).lead).toBeUndefined()
  })

  it('finishes the next row first when local decoders are busy after a fling', () => {
    const priorities = (direction: 'forward' | 'backward') => {
      const step = direction === 'forward' ? 320 : -320
      const settled = move([step, step, step, step, 0], true)
      const { lead } = settled
      expect(thumbnailMotion(settled, step / 4, settled.time + 80, 640, true).lead).toEqual(lead)
      expect(thumbnailMotion(settled, -step / 4, settled.time + 80, 640, true).lead).toBeUndefined()
      const range = { startIndex: 10, endIndex: 12, lead }
      return [6, 7, 8, 9, 10, 12, 13, 14, 15, 16].map(i => rowThumbnailPriority(i, range, true))
    }
    expect(move([1800, 0], true).lead).toBeUndefined()
    expect(priorities('forward')).toEqual([
      undefined, undefined, undefined, 'prefetch', 'visible', 'visible', 'adjacent', 'prefetch', 'prefetch', undefined,
    ])
    expect(priorities('backward').reverse()).toEqual(priorities('forward'))
  })

  it('keeps the return trip ready at either end of a gallery', () => {
    const top = { startIndex: 0, endIndex: 2 }
    const bottom = { startIndex: 7, endIndex: 9 }
    expect(rowThumbnailPriority(3, top, true)).toBe('adjacent')
    expect(rowThumbnailPriority(4, top, true)).toBe('prefetch')
    expect(rowThumbnailPriority(6, bottom, true)).toBe('adjacent')
    expect(rowThumbnailPriority(5, bottom, true)).toBe('prefetch')
  })

  it('limits slow remote reads to the moving viewport and resumes one row in the last direction', () => {
    const range = { startIndex: 10, endIndex: 12, slowDirection: 'forward' } as const
    const moving = { ...range, lead: move([160, 160]).lead }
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
