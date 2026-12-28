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
import { applyFilterAst } from '../../features/browse/model/filters'
import { hasVisibleGridSelection } from '../../features/browse/model/gridFocus'
import type { MetricJump } from './useMetricNavigation'
import { closestMetricPathForValue } from '../../features/browse/model/metricRail'
import type { GridScrollAnchor } from '../../features/browse/model/virtualGridSession'
import { BACKEND_BROWSE_PAGE_SIZE } from '../../lib/constants'
import { FetchError, isImageColumnError } from '../../lib/fetcher'
import type { SimilarityState } from './useSimilarityState'
import {
  getBackendBrowseDerivedMetricUnsupportedReason,
  resolveCategoricalKeys,
  resolveMetricDisplayNames,
  resolveMetricKeys,
} from '../model/appShellSelectors'
import {
  derivedMetricKey,
  evaluateBackendDerivedMetric,
  evaluateDerivedMetric,
  normalizeDerivedMetricSpec,
  type DerivedMetricEvaluation,
} from '../../features/metrics/model/derivedMetric'
import { usePanelFields, EMPTY_PANEL_FIELDS, type PanelRequest } from './usePanelFields'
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
}

type BrowseAnchor = BrowseWindowKey & {
  path: string | null
  value?: number
  before?: number
  mode: 'entry' | 'reorder' | 'start' | 'metric'
  revision: number
}

type MetricJumpRequest = {
  origin: BrowseAnchor
  target: BrowseAnchor
  keepSelection: boolean
}

// Choose the destination before requesting page one. Selecting or opening
// another photo in the same order must not recenter the gallery underneath.
export function resolveBrowseAnchor(
  previous: BrowseAnchor | null,
  key: BrowseWindowKey,
  viewer: string | null,
  selection: readonly string[] | null,
  folderPosition: GridScrollAnchor | null,
): BrowseAnchor {
  const entering = previous?.sessionResetToken !== key.sessionResetToken
    || (key.positionToken != null && previous?.positionToken !== key.positionToken)
  const linked = !previous || previous.viewerEntryToken !== key.viewerEntryToken
  if (!entering && !linked && previous?.identity === key.identity) return previous
  const next = { ...key, revision: (previous?.revision ?? 0) + 1 }
  if (key.identity === null) return { ...next, path: null, mode: 'entry' }
  if (linked && viewer) return { ...next, path: viewer, mode: 'entry' }
  if (entering) {
    if (folderPosition && (folderPosition.index >= BACKEND_BROWSE_PAGE_SIZE || folderPosition.windowStart > 0)) {
      const { index, path, windowStart } = folderPosition
      const before = windowStart > 0 ? index - windowStart : undefined
      return { ...next, path, before, mode: 'entry' }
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

type UseAppDataScopeResult = {
  panelFields: ReturnType<typeof usePanelFields>
  data: BrowseFolderPayload | undefined
  browseQueryOptions: BrowseQueryOptions
  isLoading: boolean
  isFetching: boolean
  isError: boolean
  selectionFailed: boolean
  selectionPending: boolean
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
  metricJump: MetricJump
  windowRevision: number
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
  isLoadingMoreFolderItems: boolean
  loadMoreFolderItems?: () => void
  retryBrowse: () => void
  browseQueryUnavailableReason: string | null
  analysisUnsupportedMetricIntent: string | null
  browseTargetIdentity: string
  browseTargetSettled: boolean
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
  addMetric(viewState.selectedMetric)
  if (viewState.sort.kind === 'metric') addMetric(viewState.sort.key)
  const derived = normalizeDerivedMetricSpec(viewState.derivedMetric)
  if (derived) addMetric(derivedMetricKey(derived))
  for (const clause of viewState.filters.and) {
    if ('metricRange' in clause) addMetric(clause.metricRange.key)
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
  const browseQueryUnavailableReason = useMemo(() => (
    getBackendBrowseDerivedMetricUnsupportedReason(
      viewState.sort,
      viewState.filters,
      similarityActive,
    ) ?? browseProjectionUnavailableReason(browseProjection)
  ), [browseProjection, similarityActive, viewState.filters, viewState.sort])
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
  const windowKey = { identity: similarityActive ? null : identity, sessionResetToken, viewerEntryToken, positionToken }
  const [previousAnchor, setAnchor] = useState<BrowseAnchor | null>(null)
  const origin = resolveBrowseAnchor(previousAnchor, windowKey, initialViewerPath, gallerySelection, folderPosition)
  if (previousAnchor !== origin) setAnchor(origin)
  // A seek requests a single window from the same order. Keep the origin
  // available until the new photo is decoded, including on failure or Escape.
  const [request, setRequest] = useState<MetricJumpRequest | null>(null)
  const jumpRevision = useRef(0)
  const [resumeWindow, setResumeWindow] = useState(false)
  useEffect(() => { if (resumeWindow) setResumeWindow(false) }, [resumeWindow])
  const jump = request?.origin === origin ? request.target : null
  if (request && !jump) setRequest(null)
  const startJump = useCallback((value: number, keepSelection: boolean) => {
    // A cancelled page may still be cached when trying the same score again.
    jumpRevision.current = Math.max(jumpRevision.current, origin.revision) + 1
    const target: BrowseAnchor = {
      ...origin, mode: 'metric', value, path: null, before: undefined, revision: jumpRevision.current,
    }
    setRequest({ origin, target, keepSelection })
  }, [origin])
  const anchor = jump ?? origin
  const anchorPath = anchor.path
  const goToStart = useCallback(() => setAnchor(prev => prev && { ...prev, path: null, before: undefined, value: undefined, mode: 'start' }), [])
  // A prior visit to this image might have loaded many surrounding pages.
  // Re-enter at its current position, without refetching that entire range.
  const windowOptions = useMemo(() => anchorPath || anchor.value != null ? {
    ...browseQueryOptions,
    anchorPath,
    anchorBefore: anchor.before,
    anchorValue: anchor.value,
    generationToken: `${browseQueryOptions.generationToken}:${anchor.revision}`,
  } : browseQueryOptions, [browseQueryOptions, anchorPath, anchor.before, anchor.value, anchor.revision])
  const browseTargetIdentity = useMemo(() => (
    similarityState
      ? JSON.stringify(['similarity', similarityState.createdAt, viewState.filters])
      : JSON.stringify(browseQueryKey(windowOptions))
  ), [windowOptions, similarityState, viewState.filters])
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
  const { query: browseQuery, data: browseData, refreshing } = useBrowseQuery({
    ...windowOptions,
    resumeWindow,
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
  const derivedMetric = useMemo(() => {
    if (!similarityActive) {
      return evaluateBackendDerivedMetric({
        items: rawPoolItems,
        metricKeys: sourceMetricKeys,
        categoricalKeys: sourceCategoricalKeys,
        spec: viewState.derivedMetric ?? null,
        backendStatus: backendScore ?? null,
        loadedCount: rawPoolItems.length,
        totalItems: firstBrowsePage?.filtered_total ?? rawPoolItems.length,
      })
    }
    const sourceItems = rawSimilarityItems
    return evaluateDerivedMetric({
      items: sourceItems,
      metricKeys: sourceMetricKeys,
      categoricalKeys: sourceCategoricalKeys,
      spec: viewState.derivedMetric ?? null,
      loadedCount: sourceItems.length,
      totalItems: sourceItems.length,
    })
  }, [
    backendScore,
    firstBrowsePage?.filtered_total,
    rawPoolItems,
    rawSimilarityItems,
    similarityActive,
    sourceCategoricalKeys,
    sourceMetricKeys,
    viewState.derivedMetric,
  ])
  const metricDisplayNames = useMemo(
    () => resolveMetricDisplayNames(derivedMetric, browseProjection),
    [derivedMetric, browseProjection],
  )
  const panelFields = usePanelFields(panelRequest, viewState, derivedMetric)
  // The server owns the applied score schema. Reconcile tool demand during
  // render, so the first committed query and its visible controls agree.
  const previous = columns.identity === identity ? columns.fields : EMPTY_PANEL_FIELDS
  const requested = similarityActive ? EMPTY_PANEL_FIELDS : panelFields.panelFacetFields
  const numeric = retainPanelColumns(previous.metric_keys, requested.metric_keys)
  const categorical = retainPanelColumns(previous.categorical_keys, requested.categorical_keys)
  if (columns.identity !== identity || numeric !== previous.metric_keys || categorical !== previous.categorical_keys) {
    setColumns({ identity, fields: { metric_keys: numeric, categorical_keys: categorical } })
  }
  const poolItems = similarityActive ? rawPoolItems : derivedMetric.items
  const similarityItems = similarityActive ? derivedMetric.items : rawSimilarityItems
  const metricKeys = panelFields.metricKeys
  const categoricalKeys = derivedMetric.categoricalKeys

  const items = useMemo((): BrowseItemPayload[] => {
    if (similarityState) {
      return applyFilterAst(similarityItems, viewState.filters)
    }
    return poolItems
  }, [similarityState, similarityItems, poolItems, viewState.filters])

  // Only the query knows the complete population across pages. A similarity
  // result is already complete and applies its filters locally.
  const filteredCount = similarityActive ? items.length : (firstBrowsePage?.filtered_total ?? 0)
  const scopeTotal = similarityActive ? similarityItems.length : (firstBrowsePage?.scope_total ?? 0)
  // Only a server page can establish that another page exists.
  const hasMoreFolderItems = !similarityActive && browseQueryUnavailableReason === null && browseQuery.hasNextPage
  const windowOffset = similarityActive ? 0 : firstBrowsePage?.offset ?? 0
  const initialPage = browseData?.pages[browseData.pageParams.indexOf(0)]
  const jumpPath = useMemo(() => (
    jump?.value != null && viewState.sort.kind === 'metric' && initialPage
      ? closestMetricPathForValue(items, viewState.sort.key, jump.value, viewState.sort.dir) : null
  ), [initialPage, items, jump, viewState.sort])
  const finishJump = useCallback((accept: boolean) => {
    if (accept && jump && jumpPath) setAnchor({ ...jump, path: jumpPath })
    else if (jump) setResumeWindow(true)
    setRequest(null)
  }, [jump, jumpPath])
  // An anchored response either contains the linked image or establishes
  // its absence. Closing an excluded image needs no additional lookup.
  const excluded = firstBrowsePage?.excludedRatingPath
  const unchecked = useMemo(() => (
    excluded && gallerySelection ? gallerySelection.filter(path => path !== excluded) : gallerySelection
  ), [excluded, gallerySelection])
  const anchorChecked = initialPage && unchecked?.length === 1 && unchecked[0] === anchorPath
  const checkSelection = (!jump || request?.keepSelection) && (hasMoreFolderItems || windowOffset > 0)
    && browseQuery.isFetched && !anchorChecked
  // Viewer return has an explicit destination even if a live reorder moved
  // the photo out of the gallery while its selection was suppressed.
  const lastViewer = useRef(initialViewerPath)
  useLayoutEffect(() => { lastViewer.current = initialViewerPath }, [initialViewerPath])
  const ratingOrder = !similarityActive && viewState.sort.kind === 'builtin' && viewState.sort.key === 'rating'
  const rating = useRatingDestination(ratingOrder ? browseTargetIdentity : null, gallerySelection, browsePaths)
  const single = checkSelection && unchecked?.length === 1 ? unchecked[0] : null
  const loaded = useMemo(() => single !== null && browsePaths.includes(single), [single, browsePaths])
  const follow = ratingOrder && single && !loaded && single !== anchorPath
    && (single === lastViewer.current || single === rating.missing || hasVisibleGridSelection(single, true))
  if (follow) setAnchor({ ...anchor, path: single, mode: 'reorder', revision: anchor.revision + 1 })
  // Selected positions belong to the order and its generation. Moving
  // the viewport within that order does not change a verified position.
  const selectionIdentity = jump && !firstBrowsePage ? null
    : JSON.stringify([identity, browseProjection, firstBrowsePage?.generation_token, excluded])
  const selectedWindow = useSelectedWindow(
    browseQueryOptions,
    selectionIdentity,
    checkSelection && !loaded && !follow ? unchecked : null,
    browsePaths,
  )
  const offPageItems = useBrowseEntities(selectedWindow.paths)
  const { fetchNextPage, fetchPreviousPage } = browseQuery
  const loadPrevious = useCallback(() => {
    void fetchPreviousPage({ cancelRefetch: false })
  }, [fetchPreviousPage])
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
  const fetchMore = useCallback(() => {
    void fetchNextPage({ cancelRefetch: false })
  }, [fetchNextPage])
  const rejected = isImageColumnError(browseQuery.error)
  const browseFailed = browseQuery.isError && !refreshing && !browseQuery.isFetchPreviousPageError && !rejected
  let jumpError = null
  if (jump && !rejected && !browseQuery.isFetching) {
    if (browseQuery.error) jumpError = browseQuery.error
    else if (selectedWindow.failed) jumpError = new Error('Couldn’t check the selection.')
    else if (initialPage && !jumpPath) jumpError = new Error('No matching score is available.')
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
    selectionFailed: selectedWindow.failed,
    selectionPending: selectedWindow.pending,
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
    anchored: anchor.value ?? anchorPath,
    metricJump: { start: startJump, finish: finishJump, pending: !!jump, path: jumpPath, error: jumpError },
    windowRevision: anchor.revision,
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
    isLoadingMoreFolderItems: !similarityActive && browseQuery.isFetchingNextPage,
    loadMoreFolderItems,
    retryBrowse: selectedWindow.failed ? selectedWindow.retry : browseQuery.isFetchNextPageError ? fetchMore : refetch,
    browseQueryUnavailableReason,
    analysisUnsupportedMetricIntent,
    browseTargetIdentity,
    browseTargetSettled: similarityState ? similarityState.status === 'ready' : (
      firstBrowsePage !== undefined && browseQuery.isFetched && !refreshing && !rejected && !selectedWindow.pending
      && !restoringPosition && (!jump || (!!jumpPath && !jumpError))
    ),
  }
}
