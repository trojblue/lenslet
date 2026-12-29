import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useFolderFacets, type BrowseQueryOptions } from '../../api/folders'
import { withoutRatings } from '../../features/browse/model/filters'
import { buildStarCounts, evaluateSimilarityView } from '../model/appShellSelectors'
import type { PresentedBrowseSnapshot } from './useGridPresentation'

type Params = {
  options: BrowseQueryOptions
  presentation: PresentedBrowseSnapshot
  similarityActive: boolean
}

type SettledCounts = { scope: string, counts: Record<string, number>, local: boolean }

export function useRatingMenu({ options, presentation, similarityActive }: Params) {
  const [filtersOpen, setFiltersOpen] = useState(false)
  const filters = useMemo(() => withoutRatings(options.filters), [options.filters])
  const hasRatingFilter = filters.and.length !== options.filters.and.length
  const { ratingItems, retained, metricsFilteredItemsComplete } = presentation
  const local = similarityActive || (!hasRatingFilter && metricsFilteredItemsComplete)
  const scope = JSON.stringify([options.generationToken, options.path, options.textQuery, filters, options.derivedMetric])
  const previous = useRef<SettledCounts | null>(null)

  // A rating is an alternative within one filter. A menu option must count
  // all matching photos, including those outside the loaded page or another
  // currently selected star value.
  const summary = useFolderFacets({
    ...options,
    filters,
    facetFields: { metric_keys: [], categorical_keys: [], include_ratings: true },
    analysisChannel: 'rating-options',
    enabled: filtersOpen && !local && !retained && !options.unsupportedToken,
  })
  const localCounts = useMemo(() => {
    if (!similarityActive) return buildStarCounts(ratingItems)
    if (!metricsFilteredItemsComplete || retained) return
    // Removing a rating changes the normalization population, so reapply
    // the other filters and score together in the original result order.
    const rows = hasRatingFilter
      ? evaluateSimilarityView(ratingItems, filters, options.derivedMetric).items
      : presentation.items
    return buildStarCounts(rows)
  }, [filters, hasRatingFilter, metricsFilteredItemsComplete, options.derivedMetric,
    presentation.items, ratingItems, retained, similarityActive])

  const last = previous.current
  const current = local ? localCounts : summary.data?.rating_counts
  const starCounts = retained
    ? last?.local && !similarityActive ? localCounts : last?.counts
    : current ?? (last?.scope === scope && summary.isFetching ? last.counts : undefined)

  useLayoutEffect(() => {
    // The query cache owns reuse between openings. Retain a server count
    // only within an open menu, never across invalidation or a failed read.
    if (!local && (!filtersOpen || summary.isError)) previous.current = null
    else if (!retained && current) previous.current = { scope, counts: current, local }
  }, [current, filtersOpen, local, retained, scope, summary.isError])

  return { starCounts, filtersOpen, setFiltersOpen }
}
