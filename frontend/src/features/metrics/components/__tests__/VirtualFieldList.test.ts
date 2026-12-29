import { describe, expect, it } from 'vitest'
import { fieldKeyboardTarget } from '../../model/fieldNavigation'

import { facetViewportBatchKeys, initialFacetBatchKeys } from '../../model/facetDemand'
import { virtualFieldViewportIndices } from '../VirtualFieldList'

describe('virtual field facet demand', () => {
  it('aligns mounted cards to stable 24-field request batches', () => {
    const keys = Array.from({ length: 300 }, (_, index) => `metric_${index}`)

    expect(facetViewportBatchKeys(keys, [0, 1, 8])).toEqual(keys.slice(0, 24))
    expect(facetViewportBatchKeys(keys, [22, 24, 25])).toEqual(keys.slice(0, 48))
    expect(facetViewportBatchKeys(keys, [296, 299])).toEqual(keys.slice(288, 300))
  })

  it('retains the first range on measurement and drops a second batch when leaving a boundary', () => {
    const keys = Array.from({ length: 80 }, (_, index) => `field_${index}`)
    const opening = initialFacetBatchKeys(keys, 24)
    expect(facetViewportBatchKeys(keys, [22, 23, 24, 25], opening)).toBe(opening)
    const crossing = facetViewportBatchKeys(keys, [46, 47, 48, 49], opening)
    expect(crossing).toEqual(keys.slice(24, 72))
    expect(facetViewportBatchKeys(keys, [48, 49, 50], crossing)).toEqual(keys.slice(48, 72))
  })

  it('seeds the first aligned batch before virtual measurement', () => {
    const keys = Array.from({ length: 30 }, (_, index) => `field_${index}`)

    expect(initialFacetBatchKeys(keys)).toEqual(keys.slice(0, 24))
    expect(initialFacetBatchKeys([])).toEqual([])
  })

  it('covers the first painted rows and overscan in one batch at any chosen index', () => {
    for (const count of [2, 24, 25, 76]) {
      const keys = Array.from({ length: count }, (_, index) => `field_${index}`)
      for (let index = 0; index < count; index++) {
        const opening = initialFacetBatchKeys(keys, index)
        expect(opening).toHaveLength(Math.min(count, 24))
        for (const viewport of [188, 312, 500]) {
          const height = Math.min(244, viewport)
          const stride = height + 12
          const top = Math.min(index * stride, count * stride - 12 - viewport)
          const indices = virtualFieldViewportIndices(top, viewport, count, height)
          expect(indices).toContain(index)
          expect(indices.every(i => opening.includes(keys[i]))).toBe(true)
        }
      }
    }
  })

  it('maps keyboard navigation to bounded virtual field indices', () => {
    expect(fieldKeyboardTarget('End', 0, 300, 4)).toBe(299)
    expect(fieldKeyboardTarget('Home', 299, 300, 4)).toBe(0)
    expect(fieldKeyboardTarget('PageDown', 20, 300, 4)).toBe(24)
    expect(fieldKeyboardTarget('PageUp', 2, 300, 4)).toBe(0)
    expect(fieldKeyboardTarget('ArrowDown', 299, 300, 4)).toBe(299)
    expect(fieldKeyboardTarget('Tab', 0, 300, 4)).toBeNull()
  })

  it('computes the overscanned target range synchronously from a scroll event', () => {
    expect(virtualFieldViewportIndices(24 * 256, 500, 30, 244)).toEqual(
      Array.from({ length: 10 }, (_, offset) => offset + 20),
    )
  })
})
