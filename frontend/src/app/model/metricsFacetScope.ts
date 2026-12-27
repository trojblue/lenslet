import type { BrowseQueryOptions } from '../../api/folders'
import { createFieldRecord } from '../../lib/metrics'
import type { BrowseFacetFields, BrowseFacetsPayload, DerivedMetricViewSpec } from '../../lib/types'

export function metricsPopulationFacetOptions({
  path,
  derivedMetric,
  facetFields,
}: {
  path: string
  derivedMetric: DerivedMetricViewSpec | null
  facetFields: BrowseFacetFields
}): BrowseQueryOptions {
  return {
    path,
    recursive: true,
    filters: { and: [] },
    sort: { kind: 'builtin', key: 'added', dir: 'desc' },
    textQuery: '',
    randomSeed: null,
    derivedMetric,
    unsupportedToken: null,
    facetFields,
  }
}

// The filtered series must use the population's scale. Using the narrower
// range of matching rows would put the same score in two different bins.
export function filteredFacetFields(
  fields: BrowseFacetFields, population: BrowseFacetsPayload | null,
): BrowseFacetFields {
  const domains = createFieldRecord<{ min: number; max: number }>()
  const metrics: string[] = []
  for (const key of fields.metric_keys) {
    const facet = population?.metrics[key]
    const histogram = facet?.histogram
    if (histogram?.count) domains[key] = { min: histogram.min, max: histogram.max }
    if (histogram?.count || facet?.categories?.length) metrics.push(key)
  }
  return {
    metric_keys: metrics,
    categorical_keys: fields.categorical_keys.filter(key => population?.categoricals[key]?.values?.length),
    histogram_domains: domains,
  }
}
