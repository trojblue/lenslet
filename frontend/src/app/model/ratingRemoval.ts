import type { InfiniteData, Query } from '@tanstack/react-query'
import type { BrowseQueryMeta } from '../../api/folders'
import { matchesAll } from '../../features/browse/model/filters'
import { histogramBin } from '../../features/metrics/model/histogram'
import { createFieldRecord, finiteMetricValue } from '../../lib/metrics'
import type {
  BrowseFacetFields, BrowseFacetsPayload, BrowseItemPayload, BrowseQueryPage, BrowseWindowProjection,
  MetricHistogramFacet,
} from '../../lib/types'
import { browseEntityStore, type BrowseEntityPatch } from './browseEntityStore'

// An automatically scaled rail can keep its endpoints if the removed value
// is interior or a visible tie survives. Sharing an outer bin isn't enough.
function keepsScale(
  { min, max, bins }: MetricHistogramFacet, value: number, key: string, page: BrowseQueryPage, removedPath: string,
): boolean {
  if (value < min || value > max) return false
  if (min === max || (min < value && value < max)) return true
  if (bins[value === min ? 0 : bins.length - 1] < 2) return false
  return page.item_paths.some(path =>
    path !== removedPath && browseEntityStore.get(path)?.metrics?.[key] === value)
}

function subtractContributions(
  response: BrowseFacetsPayload, fields: BrowseFacetFields, projection: BrowseWindowProjection, item: BrowseItemPayload,
  page: BrowseQueryPage,
): BrowseFacetsPayload | null {
  if (fields.include_ratings) return null
  const metrics = createFieldRecord(response.metrics)
  for (const key of fields.metric_keys) {
    if (!projection.metric_keys.includes(key)) return null
    const value = finiteMetricValue(item.metrics?.[key])
    if (value === null) continue
    const facet = metrics[key]
    const h = facet?.histogram
    if (!h?.count || facet.categories.length) return null
    const index = histogramBin(value, h.min, h.max, h.bins.length)
    if (!h.bins[index]) return null
    if (h.count === 1) {
      delete metrics[key]
      continue
    }
    if (!fields.histogram_domains?.[key] && !keepsScale(h, value, key, page, item.path)) return null
    const bins = [...h.bins]
    bins[index]--
    metrics[key] = { ...facet, histogram: { ...h, bins, count: h.count - 1 } }
  }
  const categoricals = createFieldRecord(response.categoricals)
  for (const key of fields.categorical_keys) {
    if (!projection.categorical_keys.includes(key)) return null
    const value = item.categoricals?.[key]
    if (!value) continue
    const buckets = categoricals[key]?.values
    const bucket = buckets?.find(entry => entry.value === value)
    if (!bucket?.population_count) return null
    const values = buckets.filter(entry => entry !== bucket)
    if (bucket.population_count > 1) values.push({ value, population_count: bucket.population_count - 1 })
    if (values.length) categoricals[key] = { values }
    else delete categoricals[key]
  }
  const total = response.total_items - 1
  const provenance = response.count_provenance
  return {
    ...response, metrics, categoricals, total_items: total,
    count_provenance: provenance && { ...provenance, query_filtered_total: total },
  }
}

function settled(query: Query) {
  const { fetchStatus, status, isInvalidated, dataUpdateCount } = query.state
  return fetchStatus === 'idle' && status === 'success' && !isInvalidated && dataUpdateCount > 0
}

// A confirmed rating can prove that a loaded photo left the result. It
// cannot prove that an unseen photo entered it. Update the window and all
// its visible counts as a unit, then let the server refill the last page.
export function projectRatingRemoval(queries: Query[], edit: BrowseEntityPatch): Query | undefined {
  const active = queries.filter(query => query.isActive())
  const window = active.find(query => query.queryKey[0] === 'folder-query')
  if (!window || !active.every(settled) || edit.star === undefined) return
  const eligibility = (window.meta as BrowseQueryMeta | undefined)?.ratingRemoval
  if (!eligibility) return
  const { ratings, projection, anchorPath } = eligibility
  const item = browseEntityStore.get(edit.path)
  if (!item || (item.star ?? 0) !== (edit.star ?? 0)) return
  if (matchesAll(item, ratings)) return

  const data = window.state.data as InfiniteData<BrowseQueryPage>
  const first = data.pages[0]
  const at = data.pages.findIndex(page => page.item_paths.includes(item.path))
  if (!first || at < 0 || first.excludedRatingPath || first.dependency_manifest.unknown) return
  if (data.pages.length === 1 && first.item_paths.length === 1 && first.filtered_total > 1) return
  // Re-centering on a surviving anchor can bring an unseen photo in at
  // the front. Removing the old one first would rearrange every row twice.
  if (first.offset > 0 && at === 0 && anchorPath && anchorPath !== edit.path) {
    const anchor = first.item_paths.indexOf(anchorPath)
    const atEnd = first.offset + first.item_paths.length === first.filtered_total
    if (anchor >= 0 && (atEnd || first.item_paths.indexOf(edit.path) < anchor)) return
  }

  const summaries = new Map<Query, BrowseFacetsPayload>()
  for (const query of active) {
    if (query === window) continue
    const fields = (query.meta as BrowseQueryMeta | undefined)?.facetFields
    if (query.queryKey[0] !== 'folder-facets' || !projection || !fields) return
    const summary = query.state.data as BrowseFacetsPayload
    if (!summary.analysis_query_key || summary.analysis_query_key !== first.analysis_query_key
      || summary.total_items !== first.filtered_total) return
    const next = subtractContributions(summary, fields, projection, item, data.pages[at])
    if (!next) return
    summaries.set(query, next)
  }

  const pages = data.pages.map((page, index) => ({
    ...page,
    item_paths: index === at ? page.item_paths.filter(path => path !== edit.path) : page.item_paths,
    offset: index > at ? page.offset - 1 : page.offset,
    filtered_total: first.filtered_total - 1,
    ...(index === 0 && { excludedRatingPath: edit.path }),
  }))
  for (const [query, summary] of summaries) query.setData(summary)
  window.setData({ ...data, pages })
  return window
}
