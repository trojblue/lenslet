import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  completeBrowseLoad,
  getBrowseHotpathSnapshot,
  markFirstGridItemVisible,
  markFirstThumbnailRendered,
  reportBrowseRequestBudget,
  resetBrowseHotpathForTests,
  startBrowseLoad,
} from '../browseHotpath'

beforeEach(() => {
  resetBrowseHotpathForTests()
})

afterEach(() => {
  delete (globalThis as { window?: unknown }).window
})

describe('browse hotpath instrumentation', () => {
  it('does not publish browser globals during module import', async () => {
    vi.resetModules()
    const windowStub: Window = {} as Window
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: windowStub,
    })

    await import('../browseHotpath')

    expect(windowStub.__lensletBrowseHotpath).toBeUndefined()
  })

  it('captures first-thumbnail latency once per browse request', () => {
    startBrowseLoad(9)
    markFirstThumbnailRendered('/retained.jpg')
    expect(getBrowseHotpathSnapshot().firstThumbnailPath).toBeNull()
    markFirstGridItemVisible('/gallery/a.jpg')

    markFirstThumbnailRendered('/gallery/a.jpg')
    markFirstThumbnailRendered('/gallery/b.jpg')

    const snapshot = getBrowseHotpathSnapshot()
    expect(snapshot.firstThumbnailPath).toBe('/gallery/a.jpg')
    expect(snapshot.firstThumbnailLatencyMs).not.toBeNull()
    expect((snapshot.firstThumbnailLatencyMs ?? -1) >= 0).toBe(true)
  })

  it('captures first-grid-item latency once per browse request', () => {
    startBrowseLoad(12)

    markFirstGridItemVisible('/root/a.jpg')
    markFirstGridItemVisible('/root/b.jpg')

    const snapshot = getBrowseHotpathSnapshot()
    expect(snapshot.firstGridItemPath).toBe('/root/a.jpg')
    expect(snapshot.firstGridItemLatencyMs).not.toBeNull()
    expect((snapshot.firstGridItemLatencyMs ?? -1) >= 0).toBe(true)
  })

  it('keeps only the current browse timings without removing other marks and measures', () => {
    performance.mark('other-view:start')
    performance.measure('other-view:elapsed', 'other-view:start')
    try {
      for (let requestId = 1; requestId <= 12; requestId++) {
        startBrowseLoad(requestId)
        completeBrowseLoad(requestId - 1)
        completeBrowseLoad(requestId)
        completeBrowseLoad(requestId)
        markFirstGridItemVisible('/a.jpg')
        markFirstThumbnailRendered('/a.jpg')
      }
      const timings = performance.getEntries().filter(entry => entry.name.startsWith('lenslet:browse:'))
      expect(timings).toHaveLength(6)
      expect(timings.every(entry => entry.name.endsWith(':12'))).toBe(true)
      expect(timings.filter(entry => entry.entryType === 'measure')).toHaveLength(2)
      expect(performance.getEntriesByName('other-view:start')).toHaveLength(1)
      expect(performance.getEntriesByName('other-view:elapsed')).toHaveLength(1)
    } finally {
      performance.clearMarks('other-view:start')
      performance.clearMeasures('other-view:elapsed')
    }
  })

  it('reports the latest snapshot when a browser cannot record timing entries', () => {
    vi.stubGlobal('performance', { mark: () => { throw new Error('unsupported') } })
    try {
      startBrowseLoad(1)
      markFirstGridItemVisible('/old.jpg')
      startBrowseLoad(2)
      markFirstThumbnailRendered('/old.jpg')
      expect(getBrowseHotpathSnapshot().firstThumbnailPath).toBeNull()
      markFirstGridItemVisible('/new.jpg')
      markFirstThumbnailRendered('/new.jpg')
      expect(getBrowseHotpathSnapshot()).toMatchObject({
        firstGridItemPath: '/new.jpg', firstThumbnailPath: '/new.jpg',
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('stores in-flight request budget counters', () => {
    reportBrowseRequestBudget({
      limits: { folders: 2, thumb: 8, file: 3 },
      inflight: { folders: 1, thumb: 6, file: 2 },
      queued: { folders: 0, thumb: 4, file: 1 },
      peakInflight: { folders: 2, thumb: 8, file: 3 },
      updatedAtMs: 123,
    })

    expect(getBrowseHotpathSnapshot().requestBudget).toMatchObject({
      inflight: { folders: 1, thumb: 6, file: 2 },
      queued: { folders: 0, thumb: 4, file: 1 },
    })
  })
})
