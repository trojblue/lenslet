import type { BrowseItemPayload } from '../../../lib/types'
import type { FacetSource } from './metricValues'

export type CategoricalBucket = {
  value: string
  populationCount: number
  filteredCount: number
  selectedCount: number
}

export type CategoricalBucketsByKey = Map<string, CategoricalBucket[]>

const EMPTY_BUCKETS: CategoricalBucket[] = []

export function collectCategoricalBucketsByKey(
  population: FacetSource,
  filtered: FacetSource | null,
  selectedItems: BrowseItemPayload[] | undefined,
  categoricalKeys: readonly string[],
): CategoricalBucketsByKey {
  const bucketsByKey: CategoricalBucketsByKey = new Map()
  for (const key of categoricalKeys) {
    const byValue = new Map<string, CategoricalBucket>()
    if (Array.isArray(population)) {
      addCategoricalCounts(byValue, key, population, 'populationCount')
    } else {
      for (const entry of population.categoricals[key]?.values ?? []) {
        const value = entry.value.trim()
        if (!value) continue
        byValue.set(value, {
          value,
          populationCount: entry.population_count,
          filteredCount: 0,
          selectedCount: 0,
        })
      }
    }
    if (!byValue.size) continue
    if (filtered === population) {
      for (const bucket of byValue.values()) bucket.filteredCount = bucket.populationCount
    } else if (Array.isArray(filtered)) {
      addCategoricalCounts(byValue, key, filtered, 'filteredCount')
    } else {
      for (const entry of filtered?.categoricals[key]?.values ?? []) {
        const bucket = byValue.get(entry.value.trim())
        if (bucket) bucket.filteredCount = entry.population_count
      }
    }
    if (selectedItems?.length) {
      addCategoricalCounts(byValue, key, selectedItems, 'selectedCount')
    }
    bucketsByKey.set(key, Array.from(byValue.values()).sort(compareBuckets))
  }
  return bucketsByKey
}

export function getCategoricalBuckets(
  bucketsByKey: CategoricalBucketsByKey,
  key: string,
): CategoricalBucket[] {
  return bucketsByKey.get(key) ?? EMPTY_BUCKETS
}

function addCategoricalCounts(
  byValue: Map<string, CategoricalBucket>,
  key: string,
  items: BrowseItemPayload[],
  countKey: 'populationCount' | 'filteredCount' | 'selectedCount',
): void {
  for (const item of items) {
    const raw = item.categoricals?.[key]
    const value = raw?.trim()
    if (!value) continue
    let bucket = byValue.get(value)
    if (!bucket) {
      bucket = {
        value,
        populationCount: 0,
        filteredCount: 0,
        selectedCount: 0,
      }
      byValue.set(value, bucket)
    }
    bucket[countKey] += 1
  }
}

function compareBuckets(a: CategoricalBucket, b: CategoricalBucket): number {
  if (b.populationCount !== a.populationCount) return b.populationCount - a.populationCount
  return a.value.localeCompare(b.value)
}
