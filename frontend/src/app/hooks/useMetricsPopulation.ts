import { useFolderFacets, type BrowseQueryOptions } from '../../api/folders'
import { useFacetFieldPresentation } from '../../features/metrics/model/facetPresentation'
import { createFieldRecord } from '../../lib/metrics'
import type { BrowseFacetFields } from '../../lib/types'
import { filteredFacetFields, metricsPopulationFacetOptions } from '../model/metricsFacetScope'
import type { PresentedBrowseSnapshot } from './useGridPresentation'

type FacetOptions = {
  options: BrowseQueryOptions
  fields: BrowseFacetFields
  enabled: boolean
  showCounts: boolean
  partialResult: boolean
}

export function useMetricsFacetQueries({
  options, fields, enabled, showCounts, partialResult,
}: FacetOptions) {
  const { path, derivedMetric = null, generationToken } = options
  const population = useFolderFacets({
    ...metricsPopulationFacetOptions({ path, derivedMetric, facetFields: fields }),
    generationToken,
    analysisChannel: 'metrics-population',
    enabled,
  })
  // The grid prepares its next window while these counts are in flight.
  // Complete results use local rows. Clear reuses the population.
  const facets = enabled && population.data?.path === path ? population.data : null
  const needsCounts = enabled && showCounts && partialResult
  const request = needsCounts && !population.isLoading
  const matches = useFolderFacets({
    ...options,
    anchorPath: null,
    projection: undefined,
    facetFields: filteredFacetFields(fields, request ? facets : null),
    enabled: request,
  })

  const loading = enabled && (population.isLoading || matches.isLoading)
  return {
    key: JSON.stringify([path, derivedMetric, fields, showCounts]),
    population, matches, facets, enabled, showCounts, loading,
    waitForCounts: needsCounts && loading,
  }
}

export function useMetricsPopulation({
  queries, presentation, settled, failed,
}: {
  queries: ReturnType<typeof useMetricsFacetQueries>
  presentation: PresentedBrowseSnapshot
  settled: boolean
  failed: boolean
}) {
  const { population, matches, enabled, showCounts, loading } = queries
  // A failed projection can leave the right paths and totals in place
  // without the requested columns. Only server facets can count those rows.
  const complete = !failed && presentation.metricsFilteredItemsComplete
  const all = presentation.filteredCount !== null && presentation.filteredCount === presentation.scopeTotal
  // Wait for a matching scale and overlay as one unit. During a filter edit
  // the settled chart stays live so Tab from Min to Max preserves the editor.
  // Neither a pending page nor its empty defaults can replace the old counts.
  const key = JSON.stringify([presentation.resetKey, queries.key])
  const waiting = !settled || presentation.retained
  const facets = waiting ? null : queries.facets
  const error = failed || (enabled && (population.isError || matches.isError))
  const pending = presentation.retained || (settled ? loading : !failed)
  const filteredFacets = !showCounts || complete || !facets ? null : all ? facets : matches.data ?? null
  const fieldStates = {
    metrics: createFieldRecord(population.fieldStates.metrics, matches.fieldStates.metrics),
    categoricals: createFieldRecord(population.fieldStates.categoricals, matches.fieldStates.categoricals),
    projectionFailed: failed,
  }
  const { presentation: batch, retained } = useFacetFieldPresentation({
    key,
    state: pending ? 'pending' : error ? 'error' : 'ready',
    value: {
      facets,
      filteredFacets,
      filteredItems: presentation.items,
      filteredComplete: complete,
      populationComplete: !failed && presentation.metricsPopulationItemsComplete,
      fieldStates,
    },
  }, key)
  // A new field has no compatible counts yet. Delegate retention to the
  // metric and category cards, which keep the last settled field visible.
  const cold = pending && !retained && (waiting || queries.waitForCounts)
  const data = batch.value
  // The gallery owns recovery of the projected rows. Keep that ownership
  // and the selected photo's fallback through the whole retry.
  const canRetryFacets = enabled && !failed && !data.fieldStates.projectionFailed
  const retrying = canRetryFacets && retained && batch.state === 'error'
  // A successful background request without a matching population cannot
  // establish an empty field. Fall back to the gallery error in that case.
  const unavailable = data.fieldStates.projectionFailed && !data.facets
  return {
    facets: cold ? null : data.facets,
    filteredFacets: cold ? null : data.filteredFacets,
    filteredItems: data.filteredItems,
    state: pending ? 'pending' : error ? 'error' : 'settled',
    fieldStates: !enabled || cold || unavailable ? undefined
      : retrying ? { ...data.fieldStates, retrying } : data.fieldStates,
    retry: canRetryFacets ? () => Promise.all([population.retryFailed(), matches.retryFailed()]) : undefined,
    populationComplete: !cold && data.populationComplete,
    filteredComplete: !cold && data.filteredComplete,
  } as const
}
