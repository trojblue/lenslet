import { describe, expect, it } from 'vitest'
import { makeItem } from '../../../../lib/__tests__/fixtures'
import type { BrowseItemPayload } from '../../../../lib/types'
import {
  collectMetricCategoriesByKey,
  collectMetricValuesByKey,
  getMetricCategories,
  withMetricSelection,
  getMetricValues,
} from '../metricValues'

const photo = makeItem('/tmp/example.jpg', {
  width: 1,
  height: 1,
  has_thumbnail: false,
  has_metadata: false,
})

function metricItem(
  metrics?: BrowseItemPayload['metrics'],
  labels?: BrowseItemPayload['metric_labels'],
) {
  return { ...photo, metrics, metric_labels: labels }
}

describe('metrics value map utilities', () => {
  it('collects values by metric key and drops null or non-finite inputs', () => {
    const valuesByKey = collectMetricValuesByKey([
      metricItem({ score: 1.2, quality: 0.9 }),
      metricItem({ score: null, quality: Number.NaN }),
      metricItem({ score: Number.POSITIVE_INFINITY, quality: Number.NEGATIVE_INFINITY }),
      metricItem({ score: 4.8 }),
      metricItem(),
    ])

    expect(getMetricValues(valuesByKey, 'score')).toEqual([1.2, 4.8])
    expect(getMetricValues(valuesByKey, 'quality')).toEqual([0.9])
    expect(getMetricValues(valuesByKey, 'missing')).toEqual([])
  })

  it('restricts collection to provided metric key set', () => {
    const valuesByKey = collectMetricValuesByKey(
      [
        metricItem({ score: 1, quality: 5 }),
        metricItem({ score: 2, quality: 6 }),
      ],
      ['quality']
    )

    expect(Array.from(valuesByKey.keys())).toEqual(['quality'])
    expect(getMetricValues(valuesByKey, 'quality')).toEqual([5, 6])
    expect(getMetricValues(valuesByKey, 'score')).toEqual([])
  })

  it('collects one scoped key with finite-value filtering', () => {
    const items = [1.2, null, NaN, Infinity, -Infinity, 4].map(score => metricItem({ score }))
    const valuesByKey = collectMetricValuesByKey([...items, metricItem()], ['score'])

    expect(getMetricValues(valuesByKey, 'score')).toEqual([1.2, 4])
  })

  it('collects category counts by metric key', () => {
    const categoriesByKey = collectMetricCategoriesByKey(
      [
        metricItem({ style: 0 }, { style: 'anime' }),
        metricItem({ style: 1 }, { style: 'photographic' }),
        metricItem({ style: 0 }, { style: 'anime' }),
        metricItem({ style: Number.POSITIVE_INFINITY }, { style: 'invalid' }),
      ],
      [
        metricItem({ style: 0 }, { style: 'anime' }),
        metricItem({ style: Number.NaN }, { style: 'invalid' }),
      ],
      ['style'],
    )

    const distribution = getMetricCategories(categoriesByKey, 'style')
    const selection = withMetricSelection(distribution, 'style', [
      metricItem({ style: 1 }, { style: 'photographic' }),
      metricItem({ style: Number.NEGATIVE_INFINITY }, { style: 'invalid' }),
    ])
    expect(distribution.map(bucket => bucket.selectedCount)).toEqual([0, 0])
    expect(selection).toEqual([
      { code: 0, label: 'anime', populationCount: 2, filteredCount: 1, selectedCount: 0 },
      { code: 1, label: 'photographic', populationCount: 1, filteredCount: 0, selectedCount: 1 },
    ])
  })
})
