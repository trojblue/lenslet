import { useFolderFacets, type BrowseQueryOptions } from '../../api/folders'
import { isRatingClause } from '../../features/browse/model/filters'
import { useFacetFieldPresentation, type FacetFieldQueryStates } from '../../features/metrics/model/facetPresentation'
import { metricHistogramFromFacet } from '../../features/metrics/model/metricValues'
import { createFieldRecord } from '../../lib/metrics'
import type { BrowseFacetFields, BrowseFacetsPayload } from '../../lib/types'
import { filteredFacetFields, metricsPopulationFacetOptions, needsFilteredFacets } from '../model/metricsFacetScope'
import type { PresentedBrowseSnapshot } from './useGridPresentation'
import { projectedPanelFields } from './usePanelFields'

type FacetOptions = {
  options: BrowseQueryOptions
  fields: BrowseFacetFields
  enabled: boolean
  showCounts: boolean
  scoreKey: string | null
  matchesAll: boolean
  rowsComplete: boolean | null
}

export function useMetricsFacetQueries({
  options, fields, enabled, showCounts, matchesAll, rowsComplete, scoreKey,
}: FacetOptions) {
  const { path, derivedMetric = null, generationToken } = options
  const population = useFolderFacets({
    ...metricsPopulationFacetOptions({
      path, derivedMetric, facetFields: fields, scoreInputs: showCounts ? undefined : options,
    }),
    generationToken,
    analysisChannel: 'metrics-population',
    keepVerifiedFields: showCounts,
    enabled,
  })
  const facets = enabled && population.data?.path === path ? population.data : null
  const projected = !enabled || !options.projection || projectedPanelFields(fields, options.projection)
  // In an unrated gallery every row can match until the first edit. Keep
  // its filtered distribution ready to subtract that rating atomically.
  const trackMatches = !matchesAll || options.filters.and.some(isRatingClause)
  const needsCounts = enabled && showCounts && trackMatches
    && needsFilteredFacets(options, facets?.total_items ?? 0, projected, rowsComplete)
  const request = needsCounts && !population.isLoading
  // Metrics overlays share the source scale. Derived needs only the applied
  // score on its own scale when the gallery is sorted by something else.
  const matches = useFolderFacets({
    ...options,
    anchorPath: null,
    projection: undefined,
    keepVerifiedFields: showCounts,
    facetFields: scoreKey ? { metric_keys: [scoreKey], categorical_keys: [] }
      : filteredFacetFields(fields, request ? facets : null),
    enabled: request || (enabled && !!scoreKey),
  })

  const loading = enabled && (population.isLoading || matches.isLoading)
  return {
    key: JSON.stringify([path, derivedMetric, fields, showCounts]),
    path, population, matches, facets, enabled, showCounts, scoreKey, loading, projected,
    // The input charts can change even when the score rail is already ready.
    waitForCounts: (needsCounts || !showCounts) && loading,
  }
}

export function useMetricsPopulation({
  queries, presentation, resultKey, railFacets, settled, failed,
}: {
  queries: ReturnType<typeof useMetricsFacetQueries>
  presentation: PresentedBrowseSnapshot
  resultKey: string
  railFacets: BrowseFacetsPayload | null
  settled: boolean
  failed: boolean
}) {
  const { population, matches, enabled, showCounts, loading, scoreKey } = queries
  // A failed projection can leave the right paths and totals in place
  // without the requested columns. Only server facets can count those rows.
  const complete = queries.projected && !failed && presentation.metricsFilteredItemsComplete
  const all = presentation.filteredCount !== null && presentation.filteredCount === presentation.scopeTotal
  // Wait for a matching scale and overlay as one unit. During a filter edit
  // the settled chart stays live so Tab from Min to Max preserves the editor.
  // Neither a pending page nor its empty defaults can replace the old counts.
  const key = JSON.stringify([resultKey, queries.key])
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
      populationComplete: queries.projected && !failed && presentation.metricsPopulationItemsComplete,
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
  const states = !enabled || cold || unavailable ? undefined
    : retrying ? { ...data.fieldStates, retrying } : data.fieldStates
  // On tab return the current gallery may already own the full server
  // histogram. A partial or locally binned plot cannot supply this scale.
  const railKey = presentation.metricRailKey
  const rail = enabled && showCounts && !failed && !unavailable && !data.facets && all
    && railKey && presentation.metricRailState === 'ready' && railFacets?.total_items === presentation.scopeTotal
    && railFacets?.metrics[railKey]?.histogram ? railFacets : null
  const available: FacetFieldQueryStates | undefined = rail && railKey ? {
    ...states,
    metrics: createFieldRecord(states?.metrics, { [railKey]: 'settled' as const }),
    categoricals: states?.categoricals ?? {},
  } : states
  return {
    facets: rail ?? (cold ? null : data.facets),
    // The applied score can succeed even if its input distributions fail.
    scoreHistogram: scoreKey && !failed && !waiting && matches.data?.path === queries.path
      ? metricHistogramFromFacet(matches.data.metrics[scoreKey]?.histogram) : null,
    filteredFacets: rail ?? (cold ? null : data.filteredFacets),
    filteredItems: data.filteredItems,
    state: pending ? 'pending' : error ? 'error' : 'settled',
    fieldStates: available,
    retry: canRetryFacets ? () => Promise.all([population.retryFailed(), matches.retryFailed()]) : undefined,
    populationComplete: !cold && data.populationComplete,
    filteredComplete: !cold && data.filteredComplete,
  } as const
}
