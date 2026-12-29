import type { BrowseQueryOptions } from '../../api/folders'
import { isScoreFilter } from '../../features/browse/model/filters'
import type { FacetResultKey } from '../../features/metrics/model/facetPresentation'
import { BACKEND_BROWSE_PAGE_SIZE } from '../../lib/constants'
import { createFieldRecord, isDerivedMetricKey } from '../../lib/metrics'
import type { BrowseFacetFields, BrowseFacetsPayload, DerivedMetricViewSpec } from '../../lib/types'

// Request counts alongside broad filters. A positive text search often
// fits on one page, so let that page supply the counts when it can.
export function needsFilteredFacets(
  { filters, textQuery }: Pick<BrowseQueryOptions, 'filters' | 'textQuery'>,
  total: number,
  projected: boolean,
  rowsComplete: boolean | null,
): boolean {
  if (!projected) return true
  if (rowsComplete !== null) return !rowsComplete
  if (total <= BACKEND_BROWSE_PAGE_SIZE || textQuery) return false
  return !filters.and.some(clause => 'nameContains' in clause || 'notesContains' in clause || 'urlContains' in clause)
}

// Editing a formula always changes its chart, but only a score filter
// changes which images contribute to the other fields.
export function metricsResultKey(
  scope: string,
  { path, textQuery, filters, derivedMetric }: Pick<BrowseQueryOptions, 'path' | 'textQuery' | 'filters' | 'derivedMetric'>,
  similarity?: number,
): FacetResultKey {
  const source = [scope, path, similarity, textQuery, filters]
  const score = JSON.stringify([...source, derivedMetric])
  return { rows: filters.and.some(isScoreFilter) ? score : JSON.stringify(source), score }
}

export function metricsPopulationFacetOptions({
  path,
  derivedMetric,
  facetFields,
  scoreInputs,
}: {
  path: string
  derivedMetric: DerivedMetricViewSpec | null
  facetFields: BrowseFacetFields
  scoreInputs?: Pick<BrowseQueryOptions, 'filters' | 'textQuery'>
}): BrowseQueryOptions {
  // Metrics needs the full folder as a baseline. Score terms and bonus
  // choices use the rows that feed normalization, before score cutoffs.
  const sourceFilters = scoreInputs?.filters.and.filter(clause => !isScoreFilter(clause))
  return {
    path,
    recursive: true,
    filters: { and: sourceFilters ?? [] },
    sort: { kind: 'builtin', key: 'added', dir: 'desc' },
    textQuery: scoreInputs?.textQuery ?? '',
    randomSeed: null,
    // Applying a formula doesn't change its source distributions. Reuse
    // them unless this request also plots the calculated score itself.
    derivedMetric: facetFields.metric_keys.some(isDerivedMetricKey) ? derivedMetric : null,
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
