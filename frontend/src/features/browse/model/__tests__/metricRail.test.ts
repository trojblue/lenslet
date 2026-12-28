import { describe, expect, it } from 'vitest'
import type { BrowseItemPayload } from '../../../../lib/types'
import {
  closestMetricPathForValue,
  computeMetricRailHistogram,
  formatGalleryScore,
  galleryScorePrecision,
  metricRailProgressFromValue,
  metricRailStopForKey,
  metricValueFromRailProgress,
  resolveMetricRailPresentation,
} from '../metricRail'

describe('metric-sorted captions', () => {
  it('uses short exact labels and flags rounded values without dropping the exponent', () => {
    const digits = galleryScorePrecision({ min: -Number.MAX_VALUE, max: Number.MAX_VALUE })
    expect(formatGalleryScore(0, digits)).toBe('0')
    expect(formatGalleryScore(0.953, digits)).toBe('0.953')
    expect(formatGalleryScore(Number.MAX_SAFE_INTEGER, digits)).toBe(String(Number.MAX_SAFE_INTEGER))
    expect(formatGalleryScore(-2.978123456e-103, digits)).toBe('≈-2.97812e-103')
    expect(formatGalleryScore(Number.MIN_VALUE, digits)).toBe('5e-324')
  })

  it('preserves the differences within a narrow range of scores', () => {
    const min = 0.1019915391993
    const max = 0.1019919091993
    const digits = galleryScorePrecision({ min, max })
    expect(formatGalleryScore(min, digits)).not.toBe(formatGalleryScore(min + 1e-8, digits))
    const next = 1 + Number.EPSILON
    expect(formatGalleryScore(next, galleryScorePrecision({ min: 1, max: next }))).toBe(String(next))
  })
})

function makeItem(path: string, score: number | null): BrowseItemPayload {
  return {
    path,
    name: path.split('/').pop() ?? path,
    mime: 'image/jpeg',
    width: 1,
    height: 1,
    size: 1,
    has_thumbnail: true,
    has_metadata: true,
    metrics: { score },
  }
}

describe('metric rail model', () => {
  it('steps through populated values in gallery order on every keyboard', () => {
    const step = (key: string, index = 50) => metricRailStopForKey(key, index, 100)
    expect(step('ArrowUp')).toBe(49)
    expect(step('ArrowDown')).toBe(51)
    expect(step('ArrowUp', 0)).toBe(0)
    expect(step('ArrowDown', 99)).toBe(99)
    expect(step('PageUp')).toBe(40)
    expect(step('PageDown')).toBe(60)
    expect(step('Home')).toBe(0)
    expect(step('End')).toBe(99)
    expect(step('Tab')).toBeNull()
    expect(metricRailStopForKey('PageDown', 0, 1)).toBe(0)
    expect(metricRailStopForKey('Home', 0, 0)).toBeNull()
  })

  it('maps rail progress through the metric value domain in both sort directions', () => {
    const domain = { min: 0, max: 100 }

    expect(metricValueFromRailProgress(0.25, domain, 'asc')).toBe(25)
    expect(metricValueFromRailProgress(0.25, domain, 'desc')).toBe(75)
    expect(metricRailProgressFromValue(25, domain, 'asc')).toBe(0.25)
    expect(metricRailProgressFromValue(75, domain, 'desc')).toBe(0.25)
  })

  it('keeps a lone score centered and reports it across the entire rail', () => {
    for (const score of [0.6251, 0, -2.125, 1.0000000000000002]) {
      const histogram = computeMetricRailHistogram([score], 40)!
      for (const direction of ['asc', 'desc'] as const) {
        expect(metricRailProgressFromValue(score, histogram, direction)).toBe(0.5)
        for (const progress of [0, 0.013, 0.5, 1]) {
          expect(metricValueFromRailProgress(progress, histogram, direction)).toBe(score)
        }
      }
    }
  })

  it('chooses the nearest metric item instead of treating histogram y as rank progress', () => {
    const items = [
      makeItem('/high.jpg', 100),
      makeItem('/mid.jpg', 65),
      makeItem('/low.jpg', 4),
      makeItem('/missing.jpg', null),
    ]

    expect(closestMetricPathForValue(items, 'score', 63, 'desc')).toBe('/mid.jpg')
    expect(closestMetricPathForValue(items, 'score', 2, 'desc')).toBe('/low.jpg')
  })

  it('keeps extreme finite distributions aligned when inspecting or scrubbing the rail', () => {
    for (const [min, middle, max] of [[-1e308, 0, 1e308], [0, 1e-313, 2e-313]]) {
      const domain = { min, max }
      expect(computeMetricRailHistogram([min, middle, max], 4)?.bins).toEqual([1, 0, 1, 1])
      expect(metricValueFromRailProgress(0, domain, 'asc')).toBe(min)
      // Halving a subnormal span can shift the midpoint by one representable value.
      expect(Math.abs(metricValueFromRailProgress(0.5, domain, 'asc') - middle)).toBeLessThanOrEqual(Number.MIN_VALUE)
      expect(metricValueFromRailProgress(0, domain, 'desc')).toBe(max)
      expect(metricRailProgressFromValue(middle, domain, 'desc')).toBeCloseTo(0.5)
    }
  })

  it('resolves ties in gallery order, ignoring the unscored tail even at extremes', () => {
    const missing = makeItem('/missing.jpg', null)
    const same = [makeItem('/first.jpg', 2), makeItem('/second.jpg', 2)]
    const higher = makeItem('/higher.jpg', 6)
    const ascending = [...same, higher, missing]
    const descending = [higher, ...same, missing]
    expect(closestMetricPathForValue(ascending, 'score', 4, 'asc')).toBe('/first.jpg')
    expect(closestMetricPathForValue(descending, 'score', 4, 'desc')).toBe('/higher.jpg')
    expect(closestMetricPathForValue(descending, 'score', -10, 'desc')).toBe('/first.jpg')
    expect(closestMetricPathForValue(ascending, 'score', 22, 'asc')).toBe('/higher.jpg')
    expect(closestMetricPathForValue([missing], 'score', 1, 'desc')).toBeNull()
    const extreme = [makeItem('/a.jpg', 1.7e308), makeItem('/b.jpg', 1.6e308)]
    expect(closestMetricPathForValue(extreme, 'score', -1e308, 'desc')).toBe('/b.jpg')
  })

  it('builds a value-domain histogram from finite values', () => {
    const histogram = computeMetricRailHistogram([0, 0, 1, 2], 2)

    expect(histogram).toEqual({
      bins: [2, 2],
      min: 0,
      max: 2,
      count: 4,
    })
  })

  it('treats backend empty and error rail summaries as terminal states', () => {
    expect(resolveMetricRailPresentation({
      active: true,
      localComplete: false,
      localHistogram: null,
      facetHistogram: null,
      facetState: 'settled',
    })).toEqual({ state: 'empty', histogram: null })
    expect(resolveMetricRailPresentation({
      active: true,
      localComplete: false,
      localHistogram: null,
      facetHistogram: null,
      facetState: 'error',
    })).toEqual({ state: 'error', histogram: null })
  })

  it('prefers a complete local population over a failed backend summary', () => {
    const histogram = computeMetricRailHistogram([1, 2, 3], 3)

    expect(resolveMetricRailPresentation({
      active: true,
      localComplete: true,
      localHistogram: histogram,
      facetHistogram: null,
      facetState: 'error',
    })).toEqual({ state: 'ready', histogram })
  })

  it('keeps an authoritative backend summary when local pagination completes', () => {
    const localHistogram = computeMetricRailHistogram([1, 2, 3], 3)
    const facetHistogram = computeMetricRailHistogram([1, 1, 2, 3], 2)

    expect(resolveMetricRailPresentation({
      active: true,
      localComplete: true,
      localHistogram,
      facetHistogram,
      facetState: 'settled',
    })).toEqual({ state: 'ready', histogram: facetHistogram })
  })
})
