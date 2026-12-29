import { describe, expect, it } from 'vitest'
import {
  MAX_COMPARE_FILE_PREFETCH,
  MAX_VIEWER_FILE_PREFETCH,
  canPrefetchViewerFile,
  getCompareFilePrefetchPaths,
  getViewerFilePrefetchPaths,
} from '../prefetchPolicy'

describe('full-file prefetch policy', () => {
  it('only warms small viewer originals with a known size, including when connection hints are unavailable', () => {
    for (const size of [undefined, 0, -1, NaN, 0.5, 1024 * 1024 + 1, 20_000_000]) {
      expect(canPrefetchViewerFile('viewer', size, {})).toBe(false)
    }
    expect(canPrefetchViewerFile('viewer', 1024 * 1024, {})).toBe(true)
    expect(canPrefetchViewerFile('viewer', 120_000, { effectiveType: '4g' })).toBe(true)
  })

  it('keeps previews independent of original sizes on an unconstrained connection', () => {
    expect(canPrefetchViewerFile('preview', 0, {})).toBe(true)
    expect(canPrefetchViewerFile('preview', 20_000_000, {})).toBe(true)
  })

  it.each(['viewer', 'preview'] as const)('skips %s files with Data Saver or a slow connection', context => {
    expect(canPrefetchViewerFile(context, 5000, { saveData: true, effectiveType: '4g' })).toBe(false)
    for (const effectiveType of ['slow-2g', '2g', '3g']) {
      expect(canPrefetchViewerFile(context, 5000, { effectiveType })).toBe(false)
    }
  })

  it('prefetches bounded viewer neighbors only', () => {
    const paths = ['/a.jpg', '/b.jpg', '/c.jpg', '/d.jpg', '/e.jpg', '/f.jpg']
    const targets = getViewerFilePrefetchPaths(paths, 3)

    expect(targets).toEqual(['/e.jpg', '/c.jpg', '/f.jpg', '/b.jpg'])
    expect(targets).toHaveLength(MAX_VIEWER_FILE_PREFETCH)
    expect(targets).not.toContain('/d.jpg')
  })

  it('clamps viewer prefetch at list edges', () => {
    const paths = ['/a.jpg', '/b.jpg', '/c.jpg']
    const targets = getViewerFilePrefetchPaths(paths, 0)

    expect(targets).toEqual(['/b.jpg', '/c.jpg'])
    expect(targets.length).toBeLessThanOrEqual(MAX_VIEWER_FILE_PREFETCH)
  })

  it('prefetches bounded compare window around the active pair', () => {
    const paths = ['/a.jpg', '/b.jpg', '/c.jpg', '/d.jpg', '/e.jpg', '/f.jpg', '/g.jpg']
    const targets = getCompareFilePrefetchPaths(paths, 2)

    expect(targets).toEqual(['/a.jpg', '/b.jpg', '/c.jpg', '/d.jpg', '/e.jpg', '/f.jpg'])
    expect(targets).toHaveLength(MAX_COMPARE_FILE_PREFETCH)
    expect(targets).toContain('/c.jpg')
    expect(targets).toContain('/d.jpg')
  })

  it('disables compare prefetch when fewer than two items are selected', () => {
    expect(getCompareFilePrefetchPaths([], 0)).toEqual([])
    expect(getCompareFilePrefetchPaths(['/a.jpg'], 0)).toEqual([])
  })
})
