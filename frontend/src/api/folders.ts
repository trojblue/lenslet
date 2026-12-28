import { useEffect, useMemo } from 'react'
import {
  queryOptions,
  useInfiniteQuery,
  useQueries,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
  type UseQueryOptions,
} from '@tanstack/react-query'
import { BACKEND_BROWSE_PAGE_SIZE } from '../lib/constants'
import { api } from './client'
import { shareFieldData } from './fieldCache'
import { isImageColumnError, retryImageRead } from '../lib/fetcher'
import { usePollingEnabled } from './polling'
import { normalizeSearchQuery, normalizeSearchScopePath } from './search'
import { isRatingClause, normalizeFilterAst } from '../features/browse/model/filters'
import { normalizeDerivedMetricSpec } from '../features/metrics/model/derivedMetric'
import { createFieldRecord } from '../lib/metrics'
import { browseEntityStore, type BrowseEntityRequest } from '../app/model/browseEntityStore'
import { guardBrowseRead } from '../app/model/appShellStateSync'
import type {
  BrowseFacetsPayload,
  BrowseFacetFields,
  BrowseFieldCapabilitiesPayload,
  BrowseFolderPayload,
  BrowseQueryPage,
  BrowseQueryRequest,
  BrowseQueryResponse,
  BrowseWindowProjection,
  DerivedMetricViewSpec,
  FilterAST,
  SortSpec,
} from '../lib/types'
import type { AnalysisOwnershipChannel, GetFolderOptions } from './client'

export const DEFAULT_FOLDER_GC_TIME_MS = 5 * 60_000
export const RECURSIVE_FOLDER_GC_TIME_MS = 60_000
type RecursiveFolderQueryKey = readonly ['folder', string, 'recursive', number, number | null, 'items' | 'count']

type FolderQueryOptions = {
  recursive?: boolean
  countOnly?: boolean
  offset?: number
  limit?: number
}

export type BrowseQueryOptions = {
  path: string
  recursive?: boolean
  filters: FilterAST
  sort: SortSpec
  textQuery?: string | null
  randomSeed?: string | number | null
  derivedMetric?: DerivedMetricViewSpec | null
  limit?: number
  unsupportedToken?: string | null
  projection?: BrowseWindowProjection
  facetFields?: BrowseFacetFields
  generationToken?: string | null
  anchorPath?: string | null
  anchorBefore?: number
  anchorValue?: number
}

export type AnalysisQueryKey = readonly [
  'analysis-query',
  string,
  'recursive' | 'direct',
  FilterAST,
  SortSpec,
  string,
  string | number | null,
  DerivedMetricViewSpec | null,
  string | null,
]

export type WindowRequestToken = readonly [
  'folder-query',
  AnalysisQueryKey,
  number,
  number,
  string,
  string | number | null,
  string | null,
  number | null,
]

export const folderQueryKey = (
  path: string,
  options?: FolderQueryOptions,
) => (
  options?.recursive
    ? [
      'folder',
      path,
      'recursive',
      options.offset ?? 0,
      options.limit ?? null,
      options.countOnly ? 'count' : 'items',
    ] as const
    : options?.countOnly
      ? ['folder', path, 'count'] as const
      : ['folder', path] as const
)

export function normalizeBrowseQueryFilters(filters: FilterAST | null | undefined): FilterAST {
  return normalizeFilterAst(filters) ?? { and: [] }
}

function normalizeUnsupportedToken(value: string | null | undefined): string | null {
  const token = value?.trim().replace(/\s+/g, ' ') ?? ''
  return token || null
}

function normalizeProjection(projection: BrowseWindowProjection | undefined): BrowseWindowProjection {
  return {
    metric_keys: normalizeFieldKeys(projection?.metric_keys),
    categorical_keys: normalizeFieldKeys(projection?.categorical_keys),
  }
}

function normalizeFacetFields(fields: BrowseFacetFields): BrowseFacetFields {
  const normalized: BrowseFacetFields = {
    ...(fields.include_ratings && { include_ratings: true }),
    metric_keys: normalizeFieldKeys(fields.metric_keys),
    categorical_keys: normalizeFieldKeys(fields.categorical_keys),
  }
  if (fields.histogram_domains) {
    const domains = createFieldRecord<{ min: number; max: number }>()
    for (const key of normalized.metric_keys) {
      const domain = fields.histogram_domains[key]
      if (domain && Number.isFinite(domain.min) && Number.isFinite(domain.max)) {
        domains[key] = { min: domain.min, max: domain.max }
      }
    }
    if (Object.keys(domains).length) normalized.histogram_domains = domains
  }
  return normalized
}

function normalizeFieldKeys(values: readonly string[] | undefined): string[] {
  return Array.from(new Set(
    (values ?? []).map((value) => value.trim()).filter(Boolean),
  )).sort()
}

// The first anchored page can start between page boundaries. Prepend just
// the missing range, even when it starts at zero, without anchoring again.
type BrowsePageParam = number | { before: number }
type BrowsePages = InfiniteData<BrowseQueryPage, BrowsePageParam>

export function buildBrowseQueryRequest(
  options: BrowseQueryOptions,
  page: BrowsePageParam = 0,
): BrowseQueryRequest {
  const pageSize = options.limit ?? BACKEND_BROWSE_PAGE_SIZE
  const limit = typeof page === 'number' ? pageSize : Math.min(page.before, pageSize)
  const offset = typeof page === 'number' ? page : page.before - limit
  const textQuery = normalizeSearchQuery(options.textQuery ?? '')
  const derivedMetric = normalizeDerivedMetricSpec(options.derivedMetric ?? null)
  const facetFields = options.facetFields ? normalizeFacetFields(options.facetFields) : null
  const request: BrowseQueryRequest = {
    path: normalizeSearchScopePath(options.path),
    recursive: options.recursive ?? true,
    offset,
    limit,
    filters: normalizeBrowseQueryFilters(options.filters),
    sort: options.sort,
    text_query: textQuery || null,
    random_seed: options.randomSeed ?? null,
    derived_metric: derivedMetric,
    unsupported_metric_intent: normalizeUnsupportedToken(options.unsupportedToken),
    projection: normalizeProjection(options.projection),
    ...(facetFields ? { facet_fields: facetFields } : {}),
  }
  if (page !== 0) return request
  const anchorPath = normalizeSearchScopePath(options.anchorPath ?? '')
  if (anchorPath !== '/') {
    request.anchor_path = anchorPath
    if (options.anchorBefore != null) request.anchor_before = options.anchorBefore
  } else if (options.anchorValue != null) {
    request.anchor_value = options.anchorValue
  }
  return request
}

function activeRandomSeedForAnalysis(request: BrowseQueryRequest): string | number | null {
  if (request.sort.kind !== 'builtin' || request.sort.key !== 'random') return null
  return request.random_seed ?? null
}

function analysisQueryKeyFromRequest(
  request: BrowseQueryRequest,
  unsupportedToken: string | null | undefined,
): AnalysisQueryKey {
  return [
    'analysis-query',
    request.path,
    request.recursive ? 'recursive' : 'direct',
    request.filters,
    request.sort,
    request.text_query ?? '',
    activeRandomSeedForAnalysis(request),
    request.derived_metric ?? null,
    normalizeUnsupportedToken(unsupportedToken),
  ] as const
}

export const analysisQueryKey = (options: BrowseQueryOptions): AnalysisQueryKey => (
  analysisQueryKeyFromRequest(
    buildBrowseQueryRequest(options, 0),
    options.unsupportedToken,
  )
)

export const folderFacetsQueryKey = (options: BrowseQueryOptions) => {
  const analysisKey = analysisQueryKey(options)
  const generationToken = options.generationToken ?? null
  // The default hash copies object keys into {}. Serialize the canonical
  // fields first so every column's histogram domain contributes to identity.
  const fields = options.facetFields ? JSON.stringify(normalizeFacetFields(options.facetFields)) : null
  return ['folder-facets', analysisKey, fields, generationToken] as const
}

export const windowRequestToken = (
  options: BrowseQueryOptions,
  offset = 0,
  generationToken: string | null = null,
): WindowRequestToken => {
  const request = buildBrowseQueryRequest(options, offset)
  return [
    'folder-query',
    analysisQueryKeyFromRequest(request, options.unsupportedToken),
    request.offset,
    request.limit,
    JSON.stringify(request.projection),
    // A jump resolves to a photo. Follow that path on refresh without
    // discarding or reloading the window that delivered it.
    (offset === 0 ? options.anchorValue : undefined) ?? request.anchor_path ?? null,
    generationToken,
    request.anchor_before ?? null,
  ] as const
}

export const browseQueryKey = (options: BrowseQueryOptions) => (
  windowRequestToken(options, 0, options.generationToken ?? null)
)

type SemanticQueryRevisionState = {
  key: string
  revision: number
}

const semanticQueryRevisionByChannel = new Map<AnalysisOwnershipChannel, SemanticQueryRevisionState>()

export function semanticQueryRevision(
  key: AnalysisQueryKey,
  channel: AnalysisOwnershipChannel = 'browse',
): number {
  const serialized = JSON.stringify(key)
  const current = semanticQueryRevisionByChannel.get(channel)
  if (current?.key === serialized) return current.revision
  const revision = (current?.revision ?? Date.now() * 1000) + 1
  semanticQueryRevisionByChannel.set(channel, { key: serialized, revision })
  return revision
}

export function resetSemanticQueryRevisionForTests(): void {
  semanticQueryRevisionByChannel.clear()
}

function parseRecursiveFolderQueryKey(queryKey: readonly unknown[]): RecursiveFolderQueryKey | null {
  if (queryKey[0] !== 'folder' || queryKey[2] !== 'recursive') return null
  if (typeof queryKey[1] !== 'string') return null
  return queryKey as RecursiveFolderQueryKey
}

export function isRecursiveFolderQueryKey(queryKey: readonly unknown[]): boolean {
  return parseRecursiveFolderQueryKey(queryKey) !== null
}

export function shouldRetainRecursiveFolderQuery(
  queryKey: readonly unknown[],
  currentPath: string,
  keepRoot = true,
): boolean {
  if (!isRecursiveFolderQueryKey(queryKey)) return true
  const recursiveKey = parseRecursiveFolderQueryKey(queryKey)
  if (recursiveKey == null) return false
  const [, keyPath] = recursiveKey
  if (keyPath === currentPath) return true
  if (keepRoot && keyPath === '/') return true
  return false
}

export function shouldRemoveRecursiveFolderQuery(
  queryKey: unknown,
  currentPath: string,
  keepRoot = true,
): boolean {
  if (!Array.isArray(queryKey)) return false
  if (queryKey[0] !== 'folder') return false
  return !shouldRetainRecursiveFolderQuery(queryKey, currentPath, keepRoot)
}

const FALLBACK_REFETCH_INTERVAL = 15_000

function fetchFolder(path: string, options?: GetFolderOptions): Promise<BrowseFolderPayload> {
  return api.getFolder(path, options)
}

// A refresh fetches pages in order but publishes their paths together. Keep
// incoming rows referenced until the rendered window takes over. Retrying
// the same offset replaces its reservation, even if membership has changed.
class IncomingPages {
  private readonly releases = new Map<number, () => void>()

  ingest(response: BrowseQueryResponse, request: BrowseEntityRequest): BrowseQueryPage {
    const { items, ...page } = response
    const paths = items.map(item => item.path)
    const release = browseEntityStore.subscribe(paths)
    this.releases.get(page.offset)?.()
    this.releases.set(page.offset, release)
    browseEntityStore.ingest(items, request)
    return { ...page, item_paths: paths }
  }

  release = () => {
    for (const release of this.releases.values()) release()
    this.releases.clear()
  }
}

export function pruneBrowseQueryVariants(
  queryClient: QueryClient,
  path: string,
  activeKey: readonly unknown[],
  retain = 3,
): void {
  const activeHash = JSON.stringify(activeKey)
  const candidates = queryClient.getQueryCache().findAll({ queryKey: ['folder-query'] })
    .filter((query) => {
      const key = query.queryKey
      const analysis = Array.isArray(key) ? key[1] : null
      return Array.isArray(analysis) && analysis[1] === path
    })
    .sort((a, b) => (
      b.state.dataUpdatedAt - a.state.dataUpdatedAt
      || a.queryHash.localeCompare(b.queryHash)
    ))
  const keep = new Set<string>([activeHash])
  for (const query of candidates) {
    if (keep.size >= retain) break
    keep.add(JSON.stringify(query.queryKey))
  }
  for (const query of candidates) {
    if (keep.has(JSON.stringify(query.queryKey))) continue
    queryClient.removeQueries({ queryKey: query.queryKey, exact: true })
  }
}

// Adding a column does not change membership. Seed the infinite query with
// the loaded page boundaries so TanStack refreshes the whole visible window
// in place. The seed is stale and isFetched remains false until the refresh.
export function projectedWindowSeed(
  client: QueryClient,
  target: WindowRequestToken,
): BrowsePages | undefined {
  const [, analysis, offset, limit, , anchor, generation, before] = target
  const scope = JSON.stringify(analysis)
  const matches = client.getQueryCache().findAll({
    queryKey: ['folder-query'],
    predicate: ({ queryKey, state }) => (
      state.dataUpdateCount > 0 && !state.isInvalidated
      && queryKey[2] === offset && queryKey[3] === limit
      && queryKey[5] === anchor && queryKey[6] === generation && queryKey[7] === before
      && JSON.stringify(queryKey[1]) === scope
    ),
  })
  const latest = matches.sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)[0]
  return latest?.state.data as BrowsePages | undefined
}

// The first request has no server dependency manifest yet. A star edit only
// needs to restart an order, filter or aggregate that actually reads ratings.
function browseQueryMeta({
  sort, filters, facetFields, unsupportedToken, derivedMetric, projection, anchorPath,
}: BrowseQueryOptions) {
  const ratings = filters.and.filter(isRatingClause)
  return {
    facetFields,
    dependsOnRatings: !!unsupportedToken || !!facetFields?.include_ratings
      || (sort.kind === 'builtin' && sort.key === 'rating') || ratings.length > 0,
    // A formula may need to recompute every score on a new population.
    ratingRemoval: ratings.length && !unsupportedToken && !derivedMetric && !facetFields
      ? { ratings, projection, anchorPath } : undefined,
  }
}

export type BrowseQueryMeta = ReturnType<typeof browseQueryMeta>

export function useBrowseQuery(options: BrowseQueryOptions & { enabled?: boolean; resumeWindow?: boolean }) {
  const pollingEnabled = usePollingEnabled()
  const queryClient = useQueryClient()
  const queryKey = browseQueryKey(options)
  const queryRevision = semanticQueryRevision(analysisQueryKey(options))
  const incoming = useMemo(() => new IncomingPages(), [JSON.stringify(queryKey)])
  const query = useInfiniteQuery<BrowseQueryPage, Error, BrowsePages, WindowRequestToken, BrowsePageParam>({
    queryKey,
    meta: browseQueryMeta(options),
    structuralSharing: shareFieldData,
    queryFn: async (context) => {
      const { pageParam, signal } = context
      const request = buildBrowseQueryRequest(options, pageParam)
      // Page zero names the initial window, which can start far into the
      // result. Refresh from its settled offset if the anchor no longer matches.
      if (request.anchor_path) {
        request.offset = queryClient.getQueryData<BrowsePages>(queryKey)?.pages[0]?.offset ?? 0
      }
      const entityRequest = browseEntityStore.beginRequest(request.projection)
      const pending = browseEntityStore.withLiveEdits(api.queryFolder(request, { signal, queryRevision }))
      const response = await guardBrowseRead(context, pending)
      const page = incoming.ingest(response, entityRequest)
      pruneBrowseQueryVariants(queryClient, response.path, queryKey)
      return page
    },
    initialPageParam: 0,
    initialData: () => projectedWindowSeed(queryClient, queryKey),
    initialDataUpdatedAt: 0,
    getPreviousPageParam: (first) => first.offset > 0 ? { before: first.offset } : undefined,
    getNextPageParam: (lastPage) => {
      const loadedThrough = lastPage.offset + lastPage.item_paths.length
      return lastPage.item_paths.length && loadedThrough < lastPage.filtered_total ? loadedThrough : undefined
    },
    enabled: options.enabled ?? true,
    // A cancelled score jump returns to the still-visible, subscribed rows.
    // Avoid refetching every page. Invalidated data still requires a refresh.
    staleTime: options.resumeWindow && queryClient.getQueryState(queryKey)?.dataUpdateCount ? Infinity : 0,
    gcTime: RECURSIVE_FOLDER_GC_TIME_MS,
    retry: retryImageRead(1),
    retryDelay: (attempt) => Math.min(1000 * Math.pow(2, attempt), 5000),
    refetchOnWindowFocus: false,
    refetchInterval: pollingEnabled ? FALLBACK_REFETCH_INTERVAL : false,
    refetchIntervalInBackground: pollingEnabled,
  })

  useEffect(() => incoming.release, [incoming])
  useEffect(() => {
    if (!query.isFetching) incoming.release()
  }, [incoming, query.isFetching, query.dataUpdatedAt, query.errorUpdatedAt])
  // An inactive query can outlive its rows. Reuse the order only when
  // every path is available. Check at publication, never as individual
  // pages arrive, so the previous order cannot surface during a refetch.
  const data = useMemo(() => {
    const result = query.data
    return result?.pages.every(page => page.item_paths.every(path => browseEntityStore.get(path)))
      ? result
      : undefined
  }, [query.data, query.dataUpdatedAt])
  // An edit invalidates membership before the replacement window is ready.
  // Keep the page boundaries and field requests, but suppress promotion.
  const refreshing = !!data && !!queryClient.getQueryState(queryKey)?.isInvalidated
    && (!query.isError || query.isRefetching) && !query.isFetchingNextPage && !query.isFetchingPreviousPage
  return { query, data, refreshing }
}

type FolderObserverOptions = FolderQueryOptions & {
  enabled?: boolean
}

export function folderQueryOptions(path: string, pollingEnabled: boolean, options?: FolderObserverOptions) {
  const folderOptions: GetFolderOptions = {
    recursive: options?.recursive ?? false,
    countOnly: options?.countOnly,
    offset: options?.offset,
    limit: options?.limit,
  }
  const recursiveQuery = !!folderOptions.recursive
  return queryOptions({
    queryKey: folderQueryKey(path, folderOptions),
    queryFn: () => fetchFolder(path, folderOptions),
    enabled: options?.enabled ?? true,
    staleTime: 10_000,
    gcTime: recursiveQuery ? RECURSIVE_FOLDER_GC_TIME_MS : DEFAULT_FOLDER_GC_TIME_MS,
    retry: retryImageRead(2),
    retryDelay: (attempt) => Math.min(1000 * Math.pow(2, attempt), 5000),
    refetchOnWindowFocus: false,
    refetchInterval: pollingEnabled ? FALLBACK_REFETCH_INTERVAL : false,
    refetchIntervalInBackground: pollingEnabled,
  })
}

export type UseFolderFacetsOptions = BrowseQueryOptions & {
  enabled?: boolean
  analysisChannel?: AnalysisOwnershipChannel
}

export function useFolderFacets(options: UseFolderFacetsOptions) {
  const pollingEnabled = usePollingEnabled()
  const { enabled = true, analysisChannel = 'browse', ...queryOptions } = options
  const queryRevision = semanticQueryRevision(analysisQueryKey(queryOptions), analysisChannel)
  const batches = facetFieldBatches(queryOptions.facetFields)
  const client = useQueryClient()
  const queries = batches.map((facetFields): UseQueryOptions<BrowseFacetsPayload> => {
    const batchOptions = facetFields ? { ...queryOptions, facetFields } : queryOptions
    return {
      queryKey: folderFacetsQueryKey(batchOptions),
      meta: browseQueryMeta(batchOptions),
      structuralSharing: shareFieldData,
      queryFn: (context) => guardBrowseRead(context, api.queryFolderFacets(
        buildBrowseQueryRequest(batchOptions, 0),
        { signal: context.signal, queryRevision, analysisChannel },
      )),
      enabled,
      staleTime: analysisChannel === 'rating-options' ? 0 : 10_000,
      gcTime: RECURSIVE_FOLDER_GC_TIME_MS,
      retry: retryImageRead(2),
      retryDelay: (attempt: number) => Math.min(1000 * Math.pow(2, attempt), 5000),
      refetchOnWindowFocus: false,
      refetchInterval: pollingEnabled ? FALLBACK_REFETCH_INTERVAL : false,
      refetchIntervalInBackground: pollingEnabled,
    }
  })
  const observers = useQueries({ queries })
  const results = observers.map((result, index) => {
    if (!result.data || !client.getQueryState(queries[index].queryKey)?.isInvalidated) return result
    // Retention belongs to the presented view. A cached response that
    // predates an edit cannot satisfy a new request or mask a failed retry.
    return {
      data: undefined,
      isLoading: !result.isError || result.isFetching,
      isFetching: result.isFetching,
      isError: result.isError && !result.isFetching,
      error: result.error,
      refetch: result.refetch,
    }
  })
  const fieldStates = buildFacetFieldQueryStates(batches, results)
  const failure = results.find((result) => result.isError && !isImageColumnError(result.error))
  return {
    data: mergeBrowseFacetPayloads(
      results.flatMap((result) => result.data ? [result.data] : []),
    ),
    isLoading: results.some((result) => result.isLoading),
    isFetching: results.some((result) => result.isFetching),
    isError: !!failure,
    error: failure?.error ?? null,
    fieldStates,
    refetch: () => Promise.all(results.map((result) => result.refetch())),
    retryFailed: () => Promise.all(
      results.filter(isFailedFacetBatch).map((result) => result.refetch({ cancelRefetch: false })),
    ),
  }
}

type FacetBatchResult = { data?: unknown; error?: unknown; isError?: boolean; isFetching?: boolean }

function isFailedFacetBatch(result?: FacetBatchResult): boolean {
  return !!result?.isError && !result.isFetching && !result.data && !isImageColumnError(result.error)
}

export function buildFacetFieldQueryStates(
  batches: readonly (BrowseFacetFields | undefined)[],
  results: readonly FacetBatchResult[],
): {
  metrics: Record<string, 'pending' | 'error' | 'settled'>
  categoricals: Record<string, 'pending' | 'error' | 'settled'>
} {
  const states = {
    metrics: createFieldRecord<'pending' | 'error' | 'settled'>(),
    categoricals: createFieldRecord<'pending' | 'error' | 'settled'>(),
  }
  batches.forEach((fields, index) => {
    if (!fields) return
    const result = results[index]
    const state = result?.data ? 'settled' : isFailedFacetBatch(result) ? 'error' : 'pending'
    fields.metric_keys.forEach((key) => { states.metrics[key] = state })
    fields.categorical_keys.forEach((key) => { states.categoricals[key] = state })
  })
  return states
}

export function facetFieldBatches(fields: BrowseFacetFields | undefined): Array<BrowseFacetFields | undefined> {
  if (!fields) return [undefined]
  const normalized = normalizeFacetFields(fields)
  const entries = [
    ...normalized.metric_keys.map((key) => ({ kind: 'metric' as const, key })),
    ...normalized.categorical_keys.map((key) => ({ kind: 'categorical' as const, key })),
  ]
  const batches: BrowseFacetFields[] = []
  for (let offset = 0; offset < entries.length; offset += 24) {
    const batch = entries.slice(offset, offset + 24)
    batches.push(normalizeFacetFields({
      metric_keys: batch.filter((entry) => entry.kind === 'metric').map((entry) => entry.key),
      categorical_keys: batch
        .filter((entry) => entry.kind === 'categorical')
        .map((entry) => entry.key),
      histogram_domains: normalized.histogram_domains,
    }))
  }
  if (normalized.include_ratings) {
    if (!batches.length) return [normalized]
    batches[0].include_ratings = true
  }
  return batches
}

export function mergeBrowseFacetPayloads(
  payloads: readonly BrowseFacetsPayload[],
): BrowseFacetsPayload | undefined {
  const first = payloads[0]
  if (!first) return undefined
  const metricKeys = new Set<string>()
  const categoricalKeys = new Set<string>()
  const fields = new Set<string>()
  const dependencyMetricKeys = new Set<string>()
  const dependencyCategoricalKeys = new Set<string>()
  for (const payload of payloads) {
    payload.metric_keys.forEach((key) => metricKeys.add(key))
    payload.categorical_keys.forEach((key) => categoricalKeys.add(key))
    payload.dependency_manifest.fields.forEach((key) => fields.add(key))
    payload.dependency_manifest.metric_keys.forEach((key) => dependencyMetricKeys.add(key))
    payload.dependency_manifest.categorical_keys.forEach((key) => dependencyCategoricalKeys.add(key))
  }
  return {
    ...first,
    metric_keys: Array.from(metricKeys).sort(),
    categorical_keys: Array.from(categoricalKeys).sort(),
    metrics: createFieldRecord(...payloads.map((payload) => payload.metrics)),
    categoricals: createFieldRecord(...payloads.map((payload) => payload.categoricals)),
    field_capabilities: mergeFacetFieldCapabilities(payloads),
    dependency_manifest: {
      fields: Array.from(fields).sort(),
      metric_keys: Array.from(dependencyMetricKeys).sort(),
      categorical_keys: Array.from(dependencyCategoricalKeys).sort(),
      unknown: payloads.some((payload) => payload.dependency_manifest.unknown),
    },
  }
}

function mergeFacetFieldCapabilities(
  payloads: readonly BrowseFacetsPayload[],
): BrowseFacetsPayload['field_capabilities'] {
  const capabilities = payloads.flatMap((payload) => (
    payload.field_capabilities ? [payload.field_capabilities] : []
  ))
  const first = capabilities[0]
  if (!first) return null
  const mergeKeys = (key: keyof typeof first) => Array.from(new Set(
    capabilities.flatMap((entry) => {
      const value = entry[key]
      return Array.isArray(value) ? value as string[] : []
    }),
  )).sort()
  return {
    ...first,
    metrics: createFieldRecord(...capabilities.map((entry) => entry.metrics)),
    categoricals: createFieldRecord(...capabilities.map((entry) => entry.categoricals)),
    display_metrics: mergeKeys('display_metrics'),
    sortable_metrics: mergeKeys('sortable_metrics'),
    filterable_metrics: mergeKeys('filterable_metrics'),
    numeric_formula_inputs: mergeKeys('numeric_formula_inputs'),
    categorical_inputs: mergeKeys('categorical_inputs'),
  }
}

type UseFolderCountOptions = {
  enabled?: boolean
}

export const folderCountQueryKey = (path: string) => ['folder-count', path] as const

export function folderCountQueryOptions(path: string, pollingEnabled: boolean, options?: UseFolderCountOptions) {
  return queryOptions({
    queryKey: folderCountQueryKey(path),
    queryFn: () => api.getFolderCount(path),
    enabled: options?.enabled ?? true,
    staleTime: 10_000,
    gcTime: DEFAULT_FOLDER_GC_TIME_MS,
    retry: retryImageRead(2),
    retryDelay: (attempt) => Math.min(1000 * Math.pow(2, attempt), 5000),
    refetchOnWindowFocus: false,
    refetchInterval: pollingEnabled ? FALLBACK_REFETCH_INTERVAL : false,
    refetchIntervalInBackground: pollingEnabled,
  })
}

export function useFolderFields(path: string, options?: UseFolderCountOptions) {
  return useQuery<BrowseFieldCapabilitiesPayload>({
    queryKey: ['folder-fields', normalizeSearchScopePath(path)] as const,
    structuralSharing: shareFieldData,
    queryFn: () => api.getFolderFields(path),
    enabled: options?.enabled ?? true,
    staleTime: 30_000,
    gcTime: DEFAULT_FOLDER_GC_TIME_MS,
    retry: retryImageRead(2),
    retryDelay: (attempt) => Math.min(1000 * Math.pow(2, attempt), 5000),
    refetchOnWindowFocus: false,
  })
}

export function usePrefetchFolder() {
  const queryClient = useQueryClient()
  
  return (path: string, recursive = false) => {
    const folderOptions: GetFolderOptions = { recursive }
    queryClient.prefetchQuery({
      queryKey: folderQueryKey(path, folderOptions),
      queryFn: () => fetchFolder(path, folderOptions),
      staleTime: 10_000,
      gcTime: recursive ? RECURSIVE_FOLDER_GC_TIME_MS : DEFAULT_FOLDER_GC_TIME_MS,
    })
  }
}

export function useInvalidateFolder() {
  const queryClient = useQueryClient()
  
  return (path: string, recursive = false) => {
    queryClient.invalidateQueries({ queryKey: folderQueryKey(path, { recursive }) })
  }
}

export function useOptimisticFolderUpdate() {
  const queryClient = useQueryClient()
  
  return (
    path: string,
    updater: (old: BrowseFolderPayload | undefined) => BrowseFolderPayload | undefined,
    recursive = false
  ) => {
    const key = folderQueryKey(path, { recursive })
    const previous = queryClient.getQueryData<BrowseFolderPayload>(key)
    queryClient.setQueryData<BrowseFolderPayload | undefined>(key, updater)
    return () => queryClient.setQueryData(key, previous)
  }
}
