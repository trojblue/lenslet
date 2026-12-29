import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
  analysisQueryKey,
  browseQueryKey,
  shouldRemoveRecursiveFolderQuery,
  useBrowseQuery,
  useFolderFields,
  type BrowseQueryOptions,
} from '../../api/folders'
import { buildCanonicalSearchRequest, normalizeSearchScopePath } from '../../api/search'
import { useSelectedWindow } from '../../api/selectedWindow'
import { pendingSidecarEdit, subscribeSyncStatus } from '../../api/items'
import { useBrowseEntities } from './useBrowseEntities'
import { useEmbeddings } from '../../api/embeddings'
import { cancelBrowseRequests } from '../../api/client'
import { metricFilterKey } from '../../features/browse/model/filters'
import { hasVisibleGridSelection } from '../../features/browse/model/gridFocus'
import type { Destination, GalleryJump } from './useGalleryJump'
import { closestMetricPathForValue } from '../../features/browse/model/metricRail'
import type { GridScrollAnchor } from '../../features/browse/model/virtualGridSession'
import { resumeFolderPosition } from '../model/folderPositions'
import { BACKEND_BROWSE_PAGE_SIZE } from '../../lib/constants'
import { metricSortKeys, sortsByRating } from '../../lib/sort'
import { INVALID_SORT_ORDER } from '../routing/viewStateUrl'
import { FetchError, isImageColumnError } from '../../lib/fetcher'
import type { SimilarityState } from './useSimilarityState'
import {
  evaluateSimilarityView,
  resolveCategoricalKeys,
  resolveMetricDisplayNames,
  resolveMetricKeys,
  sortUnavailableReason,
} from '../model/appShellSelectors'
import {
  derivedMetricKey,
  evaluateBackendDerivedMetric,
  evaluateDerivedMetric,
  normalizeDerivedMetricSpec,
  type DerivedMetricEvaluation,
} from '../../features/metrics/model/derivedMetric'
import { usePanelFields, EMPTY_PANEL_FIELDS, panelRowFields, type PanelRequest } from './usePanelFields'
import type { FacetSchemaRequest } from '../../features/metrics/model/facetPresentation'
import {
  completeBrowseLoad,
  startBrowseLoad,
} from '../../lib/browseHotpath'
import type {
  BrowseQueryPage,
  BrowseFieldCapabilitiesPayload,
  EmbeddingRejected,
  EmbeddingSpec,
  BrowseFolderPayload,
  BrowseItemPayload,
  ViewState,
  BrowseWindowProjection,
} from '../../lib/types'

const NO_PATHS: readonly string[] = []

type UseAppDataScopeParams = {
  panelRequest: PanelRequest
  gallerySelection: string[] | null
  initialViewerPath: string | null
  viewerEntryToken: number
  positionToken?: number
  folderPosition: GridScrollAnchor | null
  current: string
  query: string
  similarityState: SimilarityState | null
  viewState: ViewState
  randomSeed: number
  urlUnsupportedMetricIntent?: string | null
  sessionResetToken?: number
}

type BrowseWindowKey = {
  identity: string | null
  sessionResetToken: number
  viewerEntryToken: number
  positionToken?: number
  initialLimit?: number
}

type BrowseAnchor = BrowseWindowKey & {
  path: string | null
  destination?: Destination
  before?: number
  fallbackOffset?: number
  mode: 'entry' | 'reorder' | 'start' | 'jump'
  revision: number
}

type GalleryJumpRequest = {
  origin: BrowseAnchor
  destination: Destination
  target: BrowseAnchor | null
  keepSelection: boolean
  viewerOrder?: string
}

// Choose the destination before requesting page one. Selecting or opening
// another photo in the same order must not recenter the gallery underneath.
export function resolveBrowseAnchor(
  previous: BrowseAnchor | null,
  key: BrowseWindowKey,
  viewer: string | null,
  selection: readonly string[] | null,
  folderPosition: GridScrollAnchor | null,
  latestRevision = 0,
): BrowseAnchor {
  const entering = previous?.sessionResetToken !== key.sessionResetToken
    || (key.positionToken != null && previous?.positionToken !== key.positionToken)
  const linked = !previous || previous.viewerEntryToken !== key.viewerEntryToken
  if (!entering && !linked && previous?.identity === key.identity) return previous
  const next = { ...key, revision: Math.max(previous?.revision ?? 0, latestRevision) + 1 }
  if (key.identity === null) return { ...next, path: null, mode: 'entry' }
  if (linked && viewer) return { ...next, path: viewer, mode: 'entry' }
  if (entering) {
    // Even a photo on the first page can move beyond it after a peer edit.
    // Only an unscrolled visit should always open on the first result.
    if (folderPosition && (folderPosition.index > 0 || folderPosition.offset > 0)) {
      const { index, path, windowStart } = folderPosition
      const before = index - windowStart < BACKEND_BROWSE_PAGE_SIZE ? index - windowStart : undefined
      const fallbackOffset = before != null ? windowStart : Math.max(0, index - Math.floor(BACKEND_BROWSE_PAGE_SIZE / 2))
      return { ...next, path, before, fallbackOffset, mode: 'entry' }
    }
    return { ...next, path: null, mode: 'entry' }
  }
  // Reorders and returns from similarity follow one photo. Multiple
  // selections still use the sparse lookup against the complete order.
  const path = selection?.length === 1 ? selection[0] : viewer
  return { ...next, path, mode: 'reorder' }
}

// An Inspector edit leaves focus on its button. Only the visible, locally
// rated photo can ask the next order to reveal it. Scrolling away, changing
// selection or leaving the query cancels that request.
function useRatingDestination(key: string | null, selection: string[] | null, order: string[]) {
  const [pending, setPending] = useState<{
    key: string; selection: string[]; order: string[]
  } | null>(null)
  const [revision, setRevision] = useState(0)

  // Observe the single local queue shared by shortcuts, Inspector and
  // Retry. An edit that was already pending on entry belongs to that view.
  useLayoutEffect(() => {
    if (!key || selection?.length !== 1) return
    const path = selection[0]
    let previous = pendingSidecarEdit(path)
    return subscribeSyncStatus(() => {
      const edit = pendingSidecarEdit(path)
      if (edit === previous) return
      previous = edit
      if (edit?.fields.star === undefined) return
      if (edit.failed || edit.conflict || edit.fields.star === (edit.baseline?.star ?? null)) {
        setPending(null)
      } else if (hasVisibleGridSelection(path)) {
        setPending({ key, selection, order })
      }
    })
  }, [key, selection, order])

  let missing: string | null = null
  if (pending && (pending.key !== key || pending.selection !== selection || pending.order !== order)) {
    setPending(null)
    const path = pending.selection[0]
    if (pending.key === key && pending.selection === selection && hasVisibleGridSelection(path)) {
      const index = order.indexOf(path)
      if (index < 0) missing = path
      else if (index !== pending.order.indexOf(path)) setRevision(revision + 1)
    }
  }
  return { ratingRestoreToken: revision, missing }
}

export type PageFailure = { direction: -1 | 1; at: number; retry: () => void }

type UseAppDataScopeResult = {
  panelFields: ReturnType<typeof usePanelFields>
  data: BrowseFolderPayload | undefined
  browseQueryOptions: BrowseQueryOptions
  isLoading: boolean
  isFetching: boolean
  isError: boolean
  selectionFailed: boolean
  selectionPending: boolean
  viewerProjection?: { status: 'pending' | 'excluded' } | { status: 'error'; retry: () => void }
  offPageItems: BrowseItemPayload[]
  offPagePositions: ReadonlyMap<string, number>
  searching: boolean
  normalizedQ: string
  similarityActive: boolean
  embeddings: EmbeddingSpec[]
  embeddingsRejected: EmbeddingRejected[]
  embeddingsAvailable: boolean
  embeddingsLoading: boolean
  embeddingsError: string | null
  poolItems: BrowseItemPayload[]
  similarityItems: BrowseItemPayload[]
  metricKeys: string[]
  categoricalKeys: string[]
  browseCapabilityKeysReady: boolean
  metricsSchema?: FacetSchemaRequest
  metricDisplayNames: DerivedMetricEvaluation['metricDisplayNames']
  derivedMetric: DerivedMetricEvaluation
  items: BrowseItemPayload[]
  filteredCount: number
  scopeTotal: number
  anchored: string | number | null
  galleryJump: GalleryJump
  windowRevision: number
  orderToken?: string | null
  resumePosition: GridScrollAnchor | null
  ratingRestoreToken: number
  startAtTop: boolean
  windowOffset: number
  earlierPage: {
    pending: boolean
    loadingPrevious: boolean
    failed: boolean
    loadPrevious: () => void
    goToStart: () => void
  }
  hasMoreFolderItems: boolean
  pageFailure: PageFailure | null
  isLoadingMoreFolderItems: boolean
  loadMoreFolderItems?: () => void
  retryBrowse: () => void
  browseQueryUnavailableReason: string | null
  orderError: string | null
  analysisUnsupportedMetricIntent: string | null
  browseTargetIdentity: string
  browseTargetSettled: boolean
  commitBrowseVisit: () => void
}

export type BrowseCapabilityKeys = {
  path: string
  metricKeys: string[]
  categoricalKeys: string[]
  ready: boolean
}

type BrowseCapabilityFieldSource = Pick<
  BrowseFieldCapabilitiesPayload,
  'path' | 'metric_keys' | 'categorical_keys'
> & {
  field_capabilities?: BrowseFieldCapabilitiesPayload['field_capabilities']
}

function getEmbeddingsError(isError: boolean, error: unknown): string | null {
  if (!isError) return null
  if (error instanceof FetchError) return error.message
  if (error instanceof Error) return error.message
  return 'Failed to load embeddings.'
}

function buildFolderPayloadFromBrowseQuery(
  firstPage: BrowseQueryPage | undefined,
  items: BrowseItemPayload[],
): BrowseFolderPayload | undefined {
  if (!firstPage) return undefined
  return {
    version: 1,
    path: firstPage.path,
    generated_at: firstPage.generated_at,
    items,
    folders: firstPage.folders,
    metric_keys: firstPage.metric_keys,
    categorical_keys: firstPage.categorical_keys,
    total_items: firstPage.scope_total,
    offset: firstPage.offset,
    limit: items.length,
  }
}

function emptyBrowseCapabilityKeys(path: string): BrowseCapabilityKeys {
  return {
    path,
    metricKeys: [],
    categoricalKeys: [],
    ready: false,
  }
}

export function resolveBrowseCapabilityKeys(
  currentPath: string,
  fields: BrowseCapabilityFieldSource | undefined,
  previous: BrowseCapabilityKeys,
): BrowseCapabilityKeys {
  const scopePath = normalizeSearchScopePath(currentPath)
  if (fields?.path === scopePath) {
    return {
      path: scopePath,
      metricKeys: fieldCapabilityMetricKeys(fields),
      categoricalKeys: fieldCapabilityCategoricalKeys(fields),
      ready: true,
    }
  }
  if (previous.path === scopePath) return previous
  return emptyBrowseCapabilityKeys(scopePath)
}

function sameBrowseCapabilityKeys(a: BrowseCapabilityKeys, b: BrowseCapabilityKeys): boolean {
  return a.path === b.path
    && a.ready === b.ready
    && sameStringArray(a.metricKeys, b.metricKeys)
    && sameStringArray(a.categoricalKeys, b.categoricalKeys)
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  return a.every((value, index) => value === b[index])
}

function fieldCapabilityMetricKeys(
  page: Pick<BrowseCapabilityFieldSource, 'metric_keys' | 'field_capabilities'>,
): string[] {
  const capabilities = page.field_capabilities
  if (capabilities) return [...capabilities.display_metrics]
  return [...page.metric_keys]
}

function fieldCapabilityCategoricalKeys(
  page: Pick<BrowseCapabilityFieldSource, 'categorical_keys' | 'field_capabilities'>,
): string[] {
  const capabilities = page.field_capabilities
  if (capabilities) return [...capabilities.categorical_inputs]
  return [...page.categorical_keys]
}

function folderQueryKeyPath(queryKey: readonly unknown[]): string {
  if (queryKey[0] !== 'folder-query') return ''
  const analysisKey = queryKey[1]
  if (!Array.isArray(analysisKey)) return ''
  return typeof analysisKey[1] === 'string' ? analysisKey[1] : ''
}

// Keep a small set of already requested columns for sibling tools. Large
// virtual batches are retained only until the user moves beyond the batch.
export function retainPanelColumns(previous: string[], requested: string[]): string[] {
  if (requested.every((key) => previous.includes(key))) return previous
  const combined = new Set([...requested, ...previous])
  return combined.size <= 8 ? [...combined].sort() : requested
}

export function browseProjectionForViewState(
  viewState: ViewState,
  panel?: BrowseWindowProjection,
): BrowseWindowProjection {
  const metricKeys: string[] = []
  const categoricalKeys: string[] = []
  const addMetric = (key: string | undefined) => {
    const normalized = key?.trim()
    if (normalized && !metricKeys.includes(normalized)) metricKeys.push(normalized)
  }
  const addCategorical = (key: string | undefined) => {
    const normalized = key?.trim()
    if (normalized && !categoricalKeys.includes(normalized)) categoricalKeys.push(normalized)
  }
  for (const key of metricSortKeys(viewState.sort)) addMetric(key)
  const derived = normalizeDerivedMetricSpec(viewState.derivedMetric)
  if (derived) addMetric(derivedMetricKey(derived))
  for (const clause of viewState.filters.and) {
    addMetric(metricFilterKey(clause))
    if ('categoricalIn' in clause) addCategorical(clause.categoricalIn.key)
  }
  // Active sort and filter fields have priority over optional chart overlays.
  for (const key of panel?.metric_keys ?? []) {
    if (metricKeys.length < 64) addMetric(key)
  }
  for (const key of panel?.categorical_keys ?? []) {
    if (categoricalKeys.length < 32) addCategorical(key)
  }
  return {
    metric_keys: metricKeys.sort(),
    categorical_keys: categoricalKeys.sort(),
  }
}

export function browseProjectionUnavailableReason(
  projection: BrowseWindowProjection,
): string | null {
  if (projection.metric_keys.length > 64) {
    return 'This view needs more than 64 metric columns. Remove metric filters to continue.'
  }
  if (projection.categorical_keys.length > 32) {
    return 'This view needs more than 32 categorical columns. Remove categorical filters to continue.'
  }
  return null
}

export function useAppDataScope({
  panelRequest,
  gallerySelection,
  initialViewerPath,
  viewerEntryToken,
  positionToken,
  folderPosition,
  current,
  query,
  similarityState,
  viewState,
  randomSeed,
  urlUnsupportedMetricIntent = null,
  sessionResetToken = 0,
}: UseAppDataScopeParams): UseAppDataScopeResult {
  const queryClient = useQueryClient()
  const loadTokenRef = useRef(0)
  const currentScopePath = useMemo(() => normalizeSearchScopePath(current), [current])
  const [browseCapabilityKeys, setBrowseCapabilityKeys] = useState<BrowseCapabilityKeys>(() => (
    emptyBrowseCapabilityKeys(currentScopePath)
  ))
  const similarityActive = similarityState !== null
  const similarityReady = similarityState?.status === 'ready'
  const searchRequest = useMemo(() => (
    similarityActive ? null : buildCanonicalSearchRequest(query, current)
  ), [similarityActive, query, current])
  const searching = searchRequest !== null
  const normalizedQ = searchRequest?.q ?? ''
  const folderFields = useFolderFields(current, { enabled: !similarityActive })
  const effectiveBrowseCapabilityKeys = useMemo(
    () => resolveBrowseCapabilityKeys(currentScopePath, folderFields.data, browseCapabilityKeys),
    [currentScopePath, folderFields.data, browseCapabilityKeys],
  )
  if (!sameBrowseCapabilityKeys(browseCapabilityKeys, effectiveBrowseCapabilityKeys)) {
    setBrowseCapabilityKeys(effectiveBrowseCapabilityKeys)
  }
  const [columns, setColumns] = useState({ identity: '', fields: EMPTY_PANEL_FIELDS })
  const browseProjection = useMemo(() => browseProjectionForViewState(
    viewState, columns.fields,
  ), [columns, viewState])
  const orderError = similarityActive ? null : urlUnsupportedMetricIntent === INVALID_SORT_ORDER
    ? INVALID_SORT_ORDER
    : sortUnavailableReason(
      viewState.sort,
      viewState.derivedMetric,
      effectiveBrowseCapabilityKeys.ready ? effectiveBrowseCapabilityKeys.metricKeys : undefined,
    )
  const browseQueryUnavailableReason = orderError ?? browseProjectionUnavailableReason(browseProjection)
  const analysisUnsupportedMetricIntent = browseQueryUnavailableReason
    ?? urlUnsupportedMetricIntent
  const browseQueryOptions = useMemo<BrowseQueryOptions>(() => ({
    path: current,
    recursive: true,
    filters: viewState.filters,
    sort: viewState.sort,
    textQuery: normalizedQ,
    randomSeed,
    derivedMetric: viewState.derivedMetric ?? null,
    limit: BACKEND_BROWSE_PAGE_SIZE,
    unsupportedToken: analysisUnsupportedMetricIntent,
    projection: browseProjection,
    generationToken: String(sessionResetToken),
  }), [
    analysisUnsupportedMetricIntent,
    browseProjection,
    current,
    normalizedQ,
    randomSeed,
    sessionResetToken,
    viewState.derivedMetric,
    viewState.filters,
    viewState.sort,
  ])
  const identity = JSON.stringify([sessionResetToken, analysisQueryKey(browseQueryOptions)])
  const [previousAnchor, setAnchor] = useState<BrowseAnchor | null>(null)
  const [resumeWindow, setResumeWindow] = useState(false)
  const presented = useRef<{ anchor: BrowseAnchor; key: string; path: string; scopeTotal: number } | null>(null)
  // A fresh interval or category should paint the first screen promptly.
  // Remember its page size for this visit so a later click cannot refetch
  // or reset the window. Restores, jumps and continued scrolling use 1k.
  const fastStart = presented.current?.path === current && presented.current.scopeTotal > BACKEND_BROWSE_PAGE_SIZE
    && !initialViewerPath && !gallerySelection?.length && !folderPosition
    && viewState.filters.and.some(clause => metricFilterKey(clause) || 'categoricalIn' in clause)
  const windowKey = {
    identity: similarityActive ? null : identity, sessionResetToken, viewerEntryToken, positionToken,
    initialLimit: fastStart ? 256 : undefined,
  }
  const visibleAnchor = presented.current?.anchor
  // Reselecting the visible order cancels a pending sort. Keep the exact
  // window on screen, including pages loaded before the request began.
  const resume = previousAnchor?.identity !== windowKey.identity && visibleAnchor?.identity === windowKey.identity
    ? visibleAnchor : null
  // A cancelled visit can already own a cached page. A subsequent
  // attempt must await its own response, even if it has the same sort.
  const latestRevision = useRef(0)
  const origin = resolveBrowseAnchor(
    resume ?? previousAnchor, windowKey, initialViewerPath, gallerySelection, folderPosition, latestRevision.current,
  )
  useLayoutEffect(() => {
    latestRevision.current = Math.max(latestRevision.current, origin.revision)
  }, [origin])
  if (previousAnchor !== origin) {
    setAnchor(origin)
    if (origin === resume) setResumeWindow(true)
  }
  // A seek requests a single window from the same order. Keep the origin
  // available until the new photo is decoded, including on failure or Escape.
  const [request, setRequest] = useState<GalleryJumpRequest | null>(null)
  useEffect(() => { if (resumeWindow) setResumeWindow(false) }, [resumeWindow])
  const jump = request?.origin === origin ? request : null
  if (request && !jump) setRequest(null)
  const anchor = jump?.target ?? origin
  const anchorPath = anchor.path
  const fallbackOffset = anchor.mode === 'entry' ? anchor.fallbackOffset : undefined
  const { destination } = anchor
  const goToStart = useCallback(() => setAnchor(prev => prev && { ...prev, path: null, before: undefined, destination: undefined, mode: 'start' }), [])
  // A new visit needs its own page boundaries even without a selected
  // photo. Reusing the previous order's infinite query would refetch
  // every page. Extra fields still belong to the current visit.
  const windowOptions = useMemo(() => ({
    ...browseQueryOptions,
    initialLimit: anchor.mode === 'reorder' ? anchor.initialLimit : undefined,
    anchorPath,
    anchorBefore: anchor.before,
    anchorOffset: fallbackOffset,
    anchorValue: destination?.kind === 'score' ? destination.value : undefined,
    anchorIndex: destination?.kind === 'position' ? destination.index : undefined,
    generationToken: `${browseQueryOptions.generationToken}:${anchor.revision}`,
  }), [browseQueryOptions, anchorPath, anchor.before, fallbackOffset, destination, anchor.revision, anchor.mode, anchor.initialLimit])
  const browseTargetIdentity = useMemo(() => (
    similarityState
      ? JSON.stringify(['similarity', similarityState.createdAt, viewState.filters, viewState.derivedMetric])
      : JSON.stringify(browseQueryKey(windowOptions))
  ), [windowOptions, similarityState, viewState.filters, viewState.derivedMetric])
  // A settled schema, including an empty list, stays usable on a refetch.
  // During an explicit retry, keep the error action and gallery available.
  const metricsSchema: FacetSchemaRequest | undefined = similarityActive || effectiveBrowseCapabilityKeys.ready
    ? undefined
    : (folderFields.isPending && !folderFields.errorUpdatedAt) || isImageColumnError(folderFields.error)
      ? { state: 'pending' }
      : { state: 'error', retry: folderFields.refetch, retrying: folderFields.isFetching }
  // A visible analysis tool needs this folder's field list to choose columns.
  // Avoid issuing a first page with an empty projection and replacing it
  // moments later. Ordinary folder browsing can still load both in parallel.
  const waitingForFields = panelRequest.tool !== 'folders' && metricsSchema?.state === 'pending'
  const { query: browseQuery, data: browseData, refreshing, loadPrevious, fetchMore } = useBrowseQuery({
    ...windowOptions,
    viewerEntry: !!initialViewerPath && anchor.mode === 'entry' && anchorPath === initialViewerPath,
    resumeWindow,
    visibleKey: presented.current?.key,
    enabled: !similarityActive && browseQueryUnavailableReason === null && !waitingForFields,
  })
  const refetch = useCallback(() => browseQuery.refetch(), [browseQuery.refetch])

  useEffect(() => {
    queryClient.removeQueries({
      predicate: ({ queryKey }) => {
        if (Array.isArray(queryKey) && queryKey[0] === 'folder-query') {
          const keyPath = folderQueryKeyPath(queryKey)
          return keyPath !== current
        }
        return shouldRemoveRecursiveFolderQuery(queryKey, current, false)
      },
    })
  }, [current, queryClient])

  useEffect(() => {
    loadTokenRef.current += 1
    startBrowseLoad({ requestId: loadTokenRef.current, path: current })
  }, [
    browseQueryUnavailableReason,
    current,
    normalizedQ,
    randomSeed,
    sessionResetToken,
    viewState.filters,
    viewState.sort,
    analysisUnsupportedMetricIntent,
  ])

  useEffect(() => {
    return () => {
      cancelBrowseRequests()
    }
  }, [current])

  useEffect(() => {
    if (!browseData?.pages[0]) return
    const requestId = loadTokenRef.current
    completeBrowseLoad(requestId)
  }, [browseData])

  useEffect(() => {
    if (browseQueryUnavailableReason === null) return
    completeBrowseLoad(loadTokenRef.current)
  }, [browseQueryUnavailableReason])

  const embeddingsQuery = useEmbeddings()
  const embeddings = embeddingsQuery.data?.embeddings ?? []
  const embeddingsRejected = embeddingsQuery.data?.rejected ?? []
  const embeddingsAvailable = embeddings.length > 0
  const embeddingsError = getEmbeddingsError(embeddingsQuery.isError, embeddingsQuery.error)

  const firstBrowsePage = browseData?.pages[0]
  const backendScore = firstBrowsePage?.derived_metric_status
  const browsePaths = useMemo((): string[] => (
    browseData?.pages.flatMap((page) => page.item_paths) ?? []
  ), [browseData])
  const rawPoolItems = useBrowseEntities(browsePaths)

  const data = useMemo(() => (
    buildFolderPayloadFromBrowseQuery(firstBrowsePage, rawPoolItems)
  ), [firstBrowsePage, rawPoolItems])

  // Keep the full ranked population subscribed while filters narrow its visible subset.
  const rawSimilarityItems = useBrowseEntities(similarityState?.paths ?? NO_PATHS)

  const sourceMetricKeys = useMemo(() => (
    resolveMetricKeys(effectiveBrowseCapabilityKeys.metricKeys, similarityActive, rawSimilarityItems)
  ), [effectiveBrowseCapabilityKeys.metricKeys, similarityActive, rawSimilarityItems])
  const sourceCategoricalKeys = useMemo(() => (
    resolveCategoricalKeys(effectiveBrowseCapabilityKeys.categoricalKeys, similarityActive, rawSimilarityItems)
  ), [effectiveBrowseCapabilityKeys.categoricalKeys, similarityActive, rawSimilarityItems])
  const population = useMemo(() => {
    const params = {
      items: similarityActive ? rawSimilarityItems : rawPoolItems,
      metricKeys: sourceMetricKeys,
      categoricalKeys: sourceCategoricalKeys,
      spec: viewState.derivedMetric ?? null,
      totalItems: similarityActive ? rawSimilarityItems.length : firstBrowsePage?.filtered_total ?? rawPoolItems.length,
    }
    // Until the ranked population arrives, its empty schema cannot tell
    // us that a linked formula is unavailable. Keep the pending score key.
    if (similarityReady) return evaluateDerivedMetric(params)
    return evaluateBackendDerivedMetric({ ...params, backendStatus: similarityActive ? null : backendScore })
  }, [
    backendScore,
    firstBrowsePage?.filtered_total,
    rawPoolItems,
    rawSimilarityItems,
    similarityActive,
    similarityReady,
    sourceCategoricalKeys,
    sourceMetricKeys,
    viewState.derivedMetric,
  ])
  const similarity = useMemo(() => similarityReady ? evaluateSimilarityView(
    rawSimilarityItems, viewState.filters, viewState.derivedMetric, population,
  ) : null, [population, rawSimilarityItems, similarityReady, viewState.derivedMetric, viewState.filters])
  const derivedMetric = similarity?.derivedMetric ?? population
  const metricDisplayNames = useMemo(
    () => resolveMetricDisplayNames(derivedMetric, browseProjection),
    [derivedMetric, browseProjection],
  )
  const panelFields = usePanelFields(panelRequest, viewState, derivedMetric)
  // The server owns the applied score schema. Reconcile tool demand during
  // render, so the first committed query and its visible controls agree.
  const previous = columns.identity === identity ? columns.fields : EMPTY_PANEL_FIELDS
  const requested = similarityActive ? EMPTY_PANEL_FIELDS : panelRowFields(
    panelRequest.tool, panelFields.panelFacetFields, viewState.filters,
    gallerySelection?.length ?? 0, firstBrowsePage?.filtered_total,
  )
  const numeric = retainPanelColumns(previous.metric_keys, requested.metric_keys)
  const categorical = retainPanelColumns(previous.categorical_keys, requested.categorical_keys)
  if (columns.identity !== identity || numeric !== previous.metric_keys || categorical !== previous.categorical_keys) {
    setColumns({ identity, fields: { metric_keys: numeric, categorical_keys: categorical } })
  }
  const poolItems = similarityActive ? rawPoolItems : derivedMetric.items
  const similarityItems = similarityActive ? population.items : rawSimilarityItems
  const metricKeys = panelFields.metricKeys
  const categoricalKeys = derivedMetric.categoricalKeys

  const items = similarity?.items ?? population.items

  // Only the query knows the complete population across pages. A similarity
  // result is already complete and applies its filters locally.
  const filteredCount = similarityActive ? items.length : (firstBrowsePage?.filtered_total ?? 0)
  const scopeTotal = similarityActive ? similarityItems.length : (firstBrowsePage?.scope_total ?? 0)
  const commitBrowseVisit = useCallback(() => {
    presented.current = { anchor: origin, key: browseTargetIdentity, path: current, scopeTotal }
  }, [origin, browseTargetIdentity, current, scopeTotal])
  // Only a server page can establish that another page exists.
  const hasMoreFolderItems = !similarityActive && browseQueryUnavailableReason === null && browseQuery.hasNextPage
  const windowOffset = similarityActive ? 0 : firstBrowsePage?.offset ?? 0
  const resumePosition = useMemo(() => (
    anchor.mode === 'entry' && !similarityActive && (!anchorPath || fallbackOffset != null)
      ? resumeFolderPosition(folderPosition, browsePaths, windowOffset)
      : folderPosition
  ), [anchor.mode, similarityActive, anchorPath, fallbackOffset, folderPosition, browsePaths, windowOffset])
  const initialPage = browseData?.pages[browseData.pageParams.indexOf(0)]
  const startJump = useCallback((destination: Destination, keepSelection: boolean) => {
    // A loaded row can still have a cold thumbnail. Use the same media
    // handoff for both jumps, and request a page only for a missing row.
    const loaded = destination.kind === 'position'
      ? !!items[destination.index - windowOffset] : items.length >= filteredCount
    let target: BrowseAnchor | null = null
    if (!loaded) {
      target = { ...origin, mode: 'jump', destination, path: null, before: undefined, revision: ++latestRevision.current }
    }
    setRequest({
      origin, destination, target, keepSelection,
      viewerOrder: initialViewerPath ? firstBrowsePage?.order_token : undefined,
    })
  }, [origin, items, windowOffset, filteredCount, initialViewerPath, firstBrowsePage])
  // A peer's rating can move a distant row without changing the count.
  // Reject the new order before preparing a replacement grid or viewer.
  const orderChanged = jump?.viewerOrder != null && !!initialPage
    && jump.viewerOrder !== initialPage.order_token
  const jumpPath = useMemo(() => {
    if (!jump || orderChanged || (jump.target && !initialPage)) return null
    const target = jump.destination
    if (target.kind === 'position') return items[target.index - windowOffset]?.path ?? null
    return viewState.sort.kind === 'metric'
      ? closestMetricPathForValue(items, viewState.sort.key, target.value, viewState.sort.dir) : null
  }, [initialPage, items, windowOffset, jump, viewState.sort, orderChanged])
  const finishJump = useCallback((accept: boolean) => {
    if (accept && jump?.target && jumpPath) setAnchor({ ...jump.target, path: jumpPath })
    else if (jump?.target) setResumeWindow(true)
    setRequest(null)
  }, [jump, jumpPath])
  // An anchored response either contains the linked image or establishes
  // its absence. Closing an excluded image needs no additional lookup.
  const excluded = firstBrowsePage?.excludedRatingPath
  const unchecked = useMemo(() => (
    excluded && gallerySelection ? gallerySelection.filter(path => path !== excluded) : gallerySelection
  ), [excluded, gallerySelection])
  const anchorChecked = initialPage && unchecked?.length === 1 && unchecked[0] === anchorPath
  const checkSelection = (!jump?.target || jump.keepSelection) && (hasMoreFolderItems || windowOffset > 0)
    && browseQuery.isFetched && !anchorChecked
  const ratingOrder = !similarityActive && sortsByRating(viewState.sort)
  const rating = useRatingDestination(ratingOrder ? browseTargetIdentity : null, gallerySelection, browsePaths)
  const single = checkSelection && unchecked?.length === 1 ? unchecked[0] : null
  // The viewer can still follow the old order after a re-sort. A raw
  // /item/detail cannot supply a score normalized over this new result.
  const inspect = initialViewerPath && !similarityActive && backendScore?.status === 'applied'
    ? initialViewerPath : null
  const target = single ?? inspect
  const loaded = useMemo(() => target !== null && browsePaths.includes(target), [target, browsePaths])
  const offPage = !jump && single && !loaded && single !== anchorPath
  const followRating = offPage && ratingOrder && (single === rating.missing || hasVisibleGridSelection(single, true))
  // Selected positions belong to the order and its generation. Moving
  // the viewport within that order does not change a verified position.
  const selectionIdentity = jump && !firstBrowsePage ? null
    : JSON.stringify([identity, browseProjection, firstBrowsePage?.generation_token, excluded])
  const inspected = useMemo(() => inspect ? [inspect] : null, [inspect])
  const selectedWindow = useSelectedWindow(
    browseQueryOptions,
    selectionIdentity,
    checkSelection && !loaded && !followRating ? inspected ?? unchecked : null,
    browsePaths,
  )
  // When a filter changed during review, confirm membership before
  // replacing the current page. A score lookup may already have done so.
  // A missing image or a failed lookup must leave the grid intact.
  const lastViewer = useRef(initialViewerPath)
  const returning = offPage && single === lastViewer.current
  useLayoutEffect(() => {
    if (returning && (selectedWindow.pending || selectedWindow.failed)) return
    lastViewer.current = initialViewerPath
  }, [initialViewerPath, returning, selectedWindow.pending, selectedWindow.failed])
  if (followRating || (returning && selectedWindow.positions.has(single))) {
    const revision = Math.max(anchor.revision, latestRevision.current) + 1
    setAnchor({ ...anchor, path: single, destination: undefined, mode: 'reorder', revision })
  }
  const offPageItems = useBrowseEntities(selectedWindow.paths)
  // Fill a small gap automatically. A distant image must never cause a
  // full scan, even when the user later pages back toward the beginning.
  const fillPrefix = anchor.mode === 'entry' && anchor.before == null && anchorPath !== null && windowOffset > 0
    && initialPage !== undefined && initialPage.offset <= 2 * BACKEND_BROWSE_PAGE_SIZE
  // Restoring the visible row needs the final row layout. Publishing a
  // temporary slice first can move a selected photo when the prefix arrives.
  const restoringPosition = fillPrefix && anchorPath === folderPosition?.path && !browseQuery.isError
  useEffect(() => {
    if (fillPrefix && !browseQuery.isFetching && !browseQuery.isError) loadPrevious()
  }, [fillPrefix, windowOffset, browseQuery.isFetching, browseQuery.isError, loadPrevious])
  const rejected = isImageColumnError(browseQuery.error)
  const browseFailed = browseQuery.isError && !refreshing && !browseQuery.isFetchPreviousPageError && !rejected
  let jumpError = null
  if (jump && !rejected && !browseQuery.isFetching) {
    if (browseQuery.error) jumpError = browseQuery.error
    else if (selectedWindow.failed) jumpError = new Error('Couldn’t check the selection.')
    else if ((!jump.target || initialPage) && !jumpPath) jumpError = new Error(jump.destination.kind === 'position'
      ? 'The number of results changed. Try another position.' : 'No matching score is available.')
  }
  const loadMoreFolderItems = hasMoreFolderItems && !browseQuery.isFetching && !browseFailed && !rejected
    ? fetchMore
    : undefined

  return {
    panelFields,
    browseQueryOptions,
    data,
    isLoading: similarityState ? similarityState.status === 'pending' : browseQuery.isLoading || waitingForFields,
    isFetching: !similarityActive && browseQuery.isFetching && !browseQuery.isFetchingNextPage && !browseQuery.isFetchingPreviousPage,
    isError: similarityState ? similarityState.status === 'failed' : browseFailed && !jump,
    selectionFailed: !inspect && selectedWindow.failed,
    selectionPending: !inspect && selectedWindow.pending,
    viewerProjection: !inspect || loaded || selectedWindow.positions.has(inspect) ? undefined
      : selectedWindow.pending ? { status: 'pending' }
      : selectedWindow.failed ? { status: 'error', retry: selectedWindow.retry } : { status: 'excluded' },
    offPageItems,
    offPagePositions: selectedWindow.positions,
    searching,
    normalizedQ,
    similarityActive,
    embeddings,
    embeddingsRejected,
    embeddingsAvailable,
    embeddingsLoading: embeddingsQuery.isLoading,
    embeddingsError,
    poolItems,
    similarityItems,
    metricKeys,
    categoricalKeys,
    browseCapabilityKeysReady: effectiveBrowseCapabilityKeys.ready,
    metricsSchema,
    metricDisplayNames,
    derivedMetric,
    items,
    filteredCount,
    scopeTotal,
    anchored: destination ? (destination.kind === 'score' ? destination.value : destination.index) : anchorPath,
    galleryJump: {
      kind: jump?.destination.kind, start: startJump, finish: finishJump,
      pending: !!jump, path: jumpPath, error: jumpError, orderChanged,
    },
    windowRevision: anchor.revision,
    // A projected removal still carries the order token from before the edit.
    orderToken: similarityActive ? undefined : excluded ? null : firstBrowsePage?.order_token,
    resumePosition,
    ratingRestoreToken: rating.ratingRestoreToken,
    startAtTop: anchor.mode === 'start',
    windowOffset,
    earlierPage: {
      pending: browseQuery.isFetching || rejected,
      loadingPrevious: browseQuery.isFetchingPreviousPage,
      failed: browseQuery.isFetchPreviousPageError && !rejected,
      loadPrevious,
      goToStart,
    },
    hasMoreFolderItems,
    pageFailure: similarityActive || rejected ? null
      : browseQuery.isFetchNextPageError ? { direction: 1, at: browseQuery.errorUpdatedAt, retry: fetchMore }
      : browseQuery.isFetchPreviousPageError ? { direction: -1, at: browseQuery.errorUpdatedAt, retry: loadPrevious }
      : null,
    isLoadingMoreFolderItems: !similarityActive && browseQuery.isFetchingNextPage,
    loadMoreFolderItems,
    retryBrowse: !inspect && selectedWindow.failed ? selectedWindow.retry : browseQuery.isFetchNextPageError ? fetchMore : refetch,
    browseQueryUnavailableReason,
    orderError,
    analysisUnsupportedMetricIntent,
    browseTargetIdentity,
    commitBrowseVisit,
    browseTargetSettled: similarityState ? similarityState.status === 'ready' : (
      firstBrowsePage !== undefined && browseQuery.isFetched && !refreshing && !rejected && (!!inspect || !selectedWindow.pending)
      && !restoringPosition && (!jump || (!!jumpPath && !jumpError))
    ),
  }
}
