import { describe, expect, it } from 'vitest'
import { makeItem } from '../../../../lib/__tests__/fixtures'
import {
  collectCategoricalBucketsByKey,
  getCategoricalBuckets,
  withCategoricalSelection,
} from '../categoricalValues'

describe('categorical value utilities', () => {
  it('collects categorical counts by key', () => {
    const photo = makeItem('/tmp/example.jpg', {
      width: 1,
      height: 1,
      has_thumbnail: false,
      has_metadata: false,
    })
    const styled = (style: string) => ({ ...photo, categoricals: { style } })
    const bucketsByKey = collectCategoricalBucketsByKey(
      [styled('anime'), styled('photographic'), styled('anime')],
      [styled('anime')],
      ['style'],
    )
    const distribution = getCategoricalBuckets(bucketsByKey, 'style')
    const selection = withCategoricalSelection(distribution, 'style', [styled('photographic')])
    expect(distribution.map(bucket => bucket.selectedCount)).toEqual([0, 0])
    expect(selection).toEqual([
      { value: 'anime', populationCount: 2, filteredCount: 1, selectedCount: 0 },
      { value: 'photographic', populationCount: 1, filteredCount: 0, selectedCount: 1 },
    ])
  })
})
