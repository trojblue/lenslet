import { describe, expect, it } from 'vitest'
import {
  getBrowserZoomWarningBucket,
  resolveExplicitViewerForScope,
  resolveVisibleBrowserZoomPercent,
} from '../utils/appShellHelpers'

describe('resolveExplicitViewerForScope', () => {
  it('preserves explicit viewer hashes only inside the active scope', () => {
    expect(resolveExplicitViewerForScope('/parent', '/parent', '/parent/a.jpg')).toBe('/parent/a.jpg')
    expect(resolveExplicitViewerForScope('/other', '/parent', '/parent/a.jpg')).toBeNull()
    expect(resolveExplicitViewerForScope('/parent', '/parent', null)).toBeNull()
  })
})

describe('browser zoom warning helpers', () => {
  it('does not warn at effective 100% zoom', () => {
    expect(getBrowserZoomWarningBucket(null)).toBe(null)
    expect(getBrowserZoomWarningBucket(100)).toBe(null)
    expect(getBrowserZoomWarningBucket(101)).toBe(null)
    expect(resolveVisibleBrowserZoomPercent(101, null)).toBe(null)
  })

  it('keeps dismissal stable across measurement jitter', () => {
    const dismissedBucket = getBrowserZoomWarningBucket(110)

    expect(resolveVisibleBrowserZoomPercent(110, dismissedBucket)).toBe(null)
    expect(resolveVisibleBrowserZoomPercent(111, dismissedBucket)).toBe(null)
    expect(resolveVisibleBrowserZoomPercent(113, dismissedBucket)).toBe(113)
  })
})
