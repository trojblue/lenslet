import { useViewHistory } from './hooks/useViewHistory'
import { useImageLabels } from './hooks/useImageLabels'
import { useSearchSubmission, useSearchTerm } from './hooks/useSearchTerm'
import { viewerZoom, type ViewerZoom } from '../lib/imageTransform'
import { previewSizeFor } from '../lib/previewSize'
import { GRID_ITEM_SIZE_CONTRACT } from '../lib/gridItemSize'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import Toolbar from '../shared/ui/Toolbar'
import type { ChangeSort } from '../shared/ui/toolbar/SortControls'
import { useMediaQuery } from '../shared/hooks/useMediaQuery'
import { IMAGE_COLUMN_SWITCHING, type GallerySettings } from '../shared/ui/ThemeSettingsMenu'
import VirtualGrid from '../features/browse/components/VirtualGrid'
import PositionDialog from '../features/browse/components/PositionDialog'
import SimilarityModal from '../features/embeddings/SimilarityModal'
import Viewer, { type ViewerStatus } from '../features/viewer/Viewer'
import { inspectorIdentity } from '../features/inspector/model/inspectorPresentation'
import type { InspectorViewerStatus } from '../features/inspector/hooks/useInspectorPresentation'
import { cancelBrowseRequests } from '../api/client'
import { allowsPrefetch, useOverlayPrefetch } from './hooks/useOverlayPrefetch'
import { useFolderFacets } from '../api/folders'
import {
  switchSidecarColumn,
  updateItemDetailQueryDataForPath,
  useLongRunningSidecarSave,
  useSyncStatus,
} from '../api/items'
import { usePollingEnabled } from '../api/polling'
import { getPathName, readGalleryRoute, viewerReturnsToImage, writeHash } from './routing/hash'
import { hasColumnMismatch, resetHistoryForImageColumn } from './routing/workspaceHistory'
import {
  INVALID_SORT_ORDER,
  buildViewLink,
  readSharedViewStateFromCurrentUrl,
  readSharedTool,
  shareableView,
} from './routing/viewStateUrl'
import { getParentPath, sanitizePath } from '../lib/paths'
import { middleTruncate } from '../lib/util'
import { isImageColumnError } from '../lib/fetcher'
import { setImagePublication } from '../lib/workspace'
import {
  countActiveFilters,
  setCategoricalInFilter,
  getStarsInFilter,
  toggleRating,
  setNotesContainsFilter,
  setNotesNotContainsFilter,
  setDateRangeFilter,
  setHeightCompareFilter,
  setMetricRangeFilter,
  setNameContainsFilter,
  setNameNotContainsFilter,
  setStarsInFilter,
  setStarsNotInFilter,
  setUrlContainsFilter,
  setUrlNotContainsFilter,
  setWidthCompareFilter,
} from '../features/browse/model/filters'
import { useSidebars } from './layout/useSidebars'
import {
  linksToResults,
  resolveLeftToolToggle,
  type LeftTool,
} from './layout/sidebarLayout'
import {
  buildResponsiveLayoutModel,
  type OverlayMode,
} from './layout/responsiveLayoutPolicy'
import { useQueryClient } from '@tanstack/react-query'
import type {
  CompareOrderMode,
  FilterAST,
  MetricFilter,
  HealthResponse,
  TableSourceColumnsPayload,
  ViewMode,
  ViewState,
} from '../lib/types'
import { getMetricDisplayName } from '../lib/metricDisplay'
import { cssVars } from '../lib/cssVars'
import { SidebarPane } from './components/SidebarPane'
import { usePanelVisibility } from './layout/usePanelVisibility'
import LeftSidebar from './components/LeftSidebar'
import GridTopStack from './components/GridTopStack'
import { ActionNotice } from './components/StatusBar'
import { deriveIndicatorState } from './presenceUi'
import { canPrefetchViewerFile, getCompareFilePrefetchPaths } from '../features/browse/model/prefetchPolicy'
import { hasVisibleGridSelection } from '../features/browse/model/gridFocus'
import {
  computeMetricRailHistogram,
  resolveMetricRailPresentation,
} from '../features/browse/model/metricRail'
import { isDerivedMetricKey } from '../lib/metrics'
import { metricSortKeys } from '../lib/sort'
import {
  collectMetricValuesByKey,
  getMetricValues,
  metricHistogramFromFacet,
} from '../features/metrics/model/metricValues'
import { LAYOUT_BREAKPOINTS } from '../lib/breakpoints'
import AppContextMenuItems from './menu/AppContextMenuItems'
import { useLatestRef } from '../shared/hooks/useLatestRef'
import {
  applyDerivedMetricToViewState,
  buildDerivedMetricWarning,
  getDerivedMetricRankDisabledReason,
  getUnavailableMetricFilterKeys,
  rankByDerivedMetricInViewState,
} from './model/appShellSelectors'
import { metricsResultKey } from './model/metricsFacetScope'
import { resolveGridStatus } from './model/loadingState'
import { useMetricsFacetQueries, useMetricsPopulation } from './hooks/useMetricsPopulation'
import { useMetricsSelection } from './hooks/useMetricsSelection'
import {
  resolveExplicitViewerForScope,
} from './utils/appShellHelpers'
import { useAppDataScope } from './hooks/useAppDataScope'
import { useDismissalGuard } from './hooks/useDismissalGuard'
import { useRatingMenu } from './hooks/useRatingMenu'
import { reconcileTableSourceColumn, retireTableSource, useTableSourceColumns } from './hooks/useTableSourceColumns'
import {
  useAppSelectionViewerCompare,
  useSelectionState,
} from './hooks/useAppSelectionViewerCompare'
import { useAppPresenceSync } from './hooks/useAppPresenceSync'
import { useAppActions } from './hooks/useAppActions'
import { useAppHashRouting, useBrowseScope } from './hooks/useAppHashRouting'
import { useAppKeyboardShortcuts } from './hooks/useAppKeyboardShortcuts'
import { useImageAnnotations } from './hooks/useImageAnnotations'
import type { FolderRestoreReason } from './model/folderPositions'
import { useFolderPositions } from './hooks/useFolderPositions'
import { useGalleryJump } from './hooks/useGalleryJump'
import { useGalleryFocus } from './hooks/useGalleryFocus'
import type { GridScrollAnchor } from '../features/browse/model/virtualGridSession'
import { useFolderRefreshActions } from './hooks/useFolderRefreshActions'
import { useBrowserZoomWarning } from './hooks/useBrowserZoomWarning'
import { useGridResizeGestures } from './hooks/useGridResizeGestures'
import { GRID_PRESENTATION_GRACE_MS, useGridPresentation, usePresentedValue } from './hooks/useGridPresentation'
import {
  readInitialPersistedAppShellSettings,
  usePersistedAppShellSettings,
} from './hooks/usePersistedAppShellSettings'
import { useSimilaritySearchWorkflow } from './hooks/useSimilaritySearchWorkflow'
import { similarityFailure, useSimilarityState } from './hooks/useSimilarityState'
import { useSmartFolders } from './hooks/useSmartFolders'
import { buildFilterChips } from './model/filterChips'
import { buildActionErrorMessage, retryFeedback, type ActionFeedback } from './model/actionFeedback'
import { resolveLensletDocumentTitle } from './model/launchSessionTitle'
import {
  ItemQueryPathIndex,
  patchIndexedItemQueries,
  type ItemCacheUpdatePayload,
  type ItemCacheUpdateOptions,
  type ViewerQuality,
} from './model/appShellStateSync'
import { browseEntityStore, patchBrowseEntity } from './model/browseEntityStore'
import { applyThemePreset, type ThemePresetId } from '../theme/runtime'
import { writeStoredThemePreset } from '../theme/storage'
import { useDelayedVisibility } from '../shared/hooks/useDelayedVisibility'
import {
  CompareTool,
  InspectorTool,
  LazySurfaceBoundary,
  OverlayFallback,
  useReviewTools,
} from './components/ReviewTools'

const NO_SELECTION: string[] = []

type AppShellProps = {
  initialTheme: ThemePresetId
  initialHealth: HealthResponse
  themeWorkspaceId: string | null
}

const COLUMN_MISMATCH: ActionFeedback = {
  kind: 'status', message: 'This view uses a different image column. Showing the full folder.',
}
type GalleryFeedback = ActionFeedback & { imageColumnChanged?: boolean }

export default function AppShell({
  initialHealth,
  initialTheme,
  themeWorkspaceId,
}: AppShellProps) {
  const themeHealthMode = initialHealth.mode ?? null
  const { current, setCurrent, generation: scopeSessionResetToken, viewerEntryToken, resetScope } = useBrowseScope()
  const [initialSharedViewState] = useState(() => readSharedViewStateFromCurrentUrl())
  const [initialPersistedSettings] = useState(() => readInitialPersistedAppShellSettings())
  const { query, setQuery, requestedQuery, restoreQuery } = useSearchTerm(initialSharedViewState.query)
  const [leftTool, setLeftTool] = useState<LeftTool>(() => readSharedTool(window.location.search))
  const [similarityDialog, setSimilarityDialog] = useState<{ path: string | null } | 'adjust' | null>(null)
  const { similarityState, setSimilarityState, location: similarityLocation } = useSimilarityState(
    current,
    scopeSessionResetToken,
  )
  
  const [requestedZoom, setRequestedZoom] = useState<number | 'fit' | null>(null)
  const [currentZoom, setCurrentZoom] = useState<ViewerZoom | null>(null)
  const [presentedViewer, setPresentedViewer] = useState<ViewerStatus | null>(null)
  // An unmounted Inspector has no content to retain. Once mounted, only
  // the image and revision it has staged can replace a visible selection.
  const [viewerInspector, setViewerInspector] = useState<InspectorViewerStatus>()
  const [pendingInspectorRefresh, setPendingInspectorRefresh] = useState<{ resetKey: string; path: string } | null>(null)

  const {
    visibleBrowserZoomPercent,
    dismissBrowserZoomWarning,
  } = useBrowserZoomWarning()
  
  const [viewState, setViewState] = useState<ViewState>(() => initialSharedViewState.viewState)
  const [randomSeed, setRandomSeed] = useState<number>(() => initialSharedViewState.randomSeed ?? Date.now())
  const [viewMode, setViewMode] = useState<ViewMode>(
    () => initialPersistedSettings.viewMode ?? 'adaptive',
  )
  const [gridItemSize, setGridItemSize] = useState<number>(
    () => initialPersistedSettings.gridItemSize ?? GRID_ITEM_SIZE_CONTRACT.default,
  )
  const [multiSelectMode, setMultiSelectMode] = useState(false)
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false)
  const dismissalGuard = useDismissalGuard()
  const {
    viewportWidth, viewportHeight,
    compact, panel, closePanel, dockedLeft, dockedRight, leftPreference, rightPreference,
    leftOpen, rightOpen, setLeftOpen, setRightOpen, restoreLeftPanel,
  } = usePanelVisibility(
    initialPersistedSettings, setMobileDrawerOpen, leftTool !== 'folders',
    !!similarityState || window.location.hash.startsWith('#!') || linksToResults(initialSharedViewState),
  )
  const hasTouch = useMediaQuery('(any-pointer: coarse)')
  // Widening a split window must leave Done available until the user exits Select.
  const showSelect = multiSelectMode || hasTouch || viewportWidth <= LAYOUT_BREAKPOINTS.narrowMax
  const [mobileSearchOpen, setMobileSearchOpen] = useState(() => viewportWidth <= LAYOUT_BREAKPOINTS.phoneMax && !!query)
  const [compactCaptions, setCompactCaptions] = useState(() => initialPersistedSettings.compactCaptions ?? false)
  const [showMagnifier, setShowMagnifier] = useState(() => initialPersistedSettings.showMagnifier ?? true)
  // Only a choice made in this tab belongs in its settings writes.
  const [viewerQuality, setViewerQuality] = useState<ViewerQuality>()
  const compressedPreviews = (viewerQuality ?? initialPersistedSettings.viewerQuality) !== 'original'
  const [preloadThumbnails, setPreloadThumbnails] = useState(() => initialPersistedSettings.preloadThumbnails ?? false)
  const [themePreset, setThemePreset] = useState(initialTheme)
  const [autoloadImageMetadata, setAutoloadImageMetadata] = useState(
    () => initialPersistedSettings.autoloadImageMetadata ?? true,
  )
  const [proxyHttpOriginals, setProxyHttpOriginals] = useState(
    () => initialPersistedSettings.proxyHttpOriginals ?? false,
  )
  const [compareOrderMode, setCompareOrderMode] = useState<CompareOrderMode>(
    () => initialPersistedSettings.compareOrderMode ?? 'selection',
  )
  const [tableSourceColumns, setTableSourceColumns] = useState<TableSourceColumnsPayload | null>(null)
  // Directory indexes use the same media guards as tables. Their generated
  // path and source fields both refer to the file the user opened.
  const hasImageColumns = !!initialHealth.table_launch_status && initialHealth.storage_origin !== 'preindex'
  const bootColumn = initialHealth.table_launch_status?.source_column ?? null
  const activeColumn = tableSourceColumns?.current ?? bootColumn
  const localColumnRequest = useRef<string | null>(null)
  const [urlUnsupportedMetricIntent, setUrlUnsupportedMetricIntent] = useState(
    () => initialSharedViewState.unsupportedMetricIntent,
  )
  const [dismissedTableSourceWarning, setDismissedTableSourceWarning] = useState<string | null>(null)
  const [feedback, setActionFeedback] = useState<GalleryFeedback | null>(() => hasColumnMismatch() ? COLUMN_MISMATCH : null)
  useLayoutEffect(() => {
    const onPop = () => {
      if (hasColumnMismatch()) setActionFeedback(COLUMN_MISMATCH)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  const [columnStatusVisible, setColumnStatusVisible] = useState(false)
  
  const browseShellRef = useRef<HTMLDivElement>(null)
  const gridScrollRef = useRef<HTMLDivElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const [viewerNameSlot, setViewerNameSlot] = useState<HTMLDivElement | null>(null)
  const focusSearchRef = useRef<() => void>(null)
  const [itemQueryIndex] = useState(() => new ItemQueryPathIndex())
  const previousScopeRef = useRef(current)
  const initialUrlAnalysisRef = useRef({
    query: initialSharedViewState.query,
    randomSeed: initialSharedViewState.randomSeed,
    viewState: initialSharedViewState.viewState,
  })

  const { leftW, rightW, leftResize, rightResize } = useSidebars({
    viewportWidth,
    userLeftOpen: !compact && leftOpen,
    userRightOpen: !compact && rightOpen,
  })
  const {
    savePosition, syncScroll, flushPosition, requestGridRestore, restoreGridAnchor, restoreToken, invalidateFolderSessionSubtree,
    restoreVisit, captureGalleryReturn, searchChanged, searchOrigin, positionToken, resetPositions,
  } = useFolderPositions(current, { query, viewState, randomSeed }, gridScrollRef)

  usePersistedAppShellSettings({
    viewMode,
    gridItemSize,
    leftOpen: leftPreference,
    rightOpen: rightPreference,
    compactCaptions,
    showMagnifier,
    viewerQuality,
    preloadThumbnails,
    autoloadImageMetadata,
    compareOrderMode,
    proxyHttpOriginals,
  })

  const queryClient = useQueryClient()
  const [reviewAfter, setReviewAfter] = useState(0)
  const syncStatus = useSyncStatus(reviewAfter)
  const pollingEnabled = usePollingEnabled()
  const longSync = useLongRunningSidecarSave()
  const [hasDraft, setHasDraft] = useState(false)
  const {
    columns: requestedColumns,
    loading: loadingColumns,
    loadFailed: columnsFailed,
    retryLoad: retryColumns,
    switching: tableSourceSwitching,
    rejected: rejectedColumn,
    error: sourceChangeError,
    dismissError: dismissColumnError,
    change: handleTableSourceColumnChange,
  } = useTableSourceColumns(hasImageColumns, (column) => {
    localColumnRequest.current = column
    setActionFeedback(null)
  }, () => {
    localColumnRequest.current = null
  })
  const imageColumnBlocked = tableSourceSwitching || !!rejectedColumn
  const sourceColumnError = sourceChangeError
    ? buildActionErrorMessage('Couldn’t change the image column', sourceChangeError)
    : null
  // Settings can cover the gallery notice. Announce a failure in one place.
  const actionFeedback: ActionFeedback | null = sourceColumnError && !columnStatusVisible
    ? { kind: 'error', message: sourceColumnError }
    : feedback
  const clearActionFeedback = useCallback(() => {
    dismissColumnError?.()
    setActionFeedback(null)
  }, [dismissColumnError])
  const reportActionError = useCallback((action: string, error: unknown) => {
    setActionFeedback({
      kind: 'error',
      message: buildActionErrorMessage(action, error),
      imageColumnChanged: isImageColumnError(error),
    })
  }, [])

  useEffect(() => itemQueryIndex.subscribe(queryClient), [itemQueryIndex, queryClient])

  const currentGalleryId = useMemo(() => sanitizePath(current || '/'), [current])
  // A new folder resets its tools when the gallery is ready. A different
  // workspace or image column must retire the entire presentation at once.
  const browsePresentationResetKey = JSON.stringify([themeWorkspaceId, currentGalleryId, activeColumn])
  const inspectorPresentationResetKey = JSON.stringify([browsePresentationResetKey, scopeSessionResetToken])
  // A new image column changes the score preview. The editable formula
  // and its requested fields still belong to this table.
  const derivedDraftResetKey = themeWorkspaceId ?? ''
  const sourceKey = JSON.stringify([themeWorkspaceId, activeColumn])
  const selection = useSelectionState()
  const {
    data,
    browseQueryOptions,
    selectionFailed,
    selectionPending,
    viewerProjection,
    offPageItems,
    offPagePositions,
    isLoading,
    isFetching,
    isError,
    searching,
    normalizedQ,
    similarityActive,
    embeddings,
    embeddingsRejected,
    embeddingsAvailable,
    embeddingsLoading,
    embeddingsError,
    poolItems,
    similarityItems,
    metricKeys,
    categoricalKeys,
    browseCapabilityKeysReady,
    metricsSchema,
    panelFields: {
      selectedMetric, metricsFacetDemand, panelFacetFields,
      handleDerivedFacetFieldsChange, handleMetricsFacetDemandAction,
    },
    metricDisplayNames,
    derivedMetric,
    items,
    filteredCount,
    scopeTotal,
    anchored,
    galleryJump,
    windowRevision,
    orderToken,
    resumePosition,
    ratingRestoreToken,
    startAtTop,
    windowOffset,
    earlierPage,
    hasMoreFolderItems: hasNextPage,
    pageFailure,
    isLoadingMoreFolderItems: fetchingNextPage,
    loadMoreFolderItems: fetchNextPage,
    retryBrowse,
    browseQueryUnavailableReason,
    orderError,
    analysisUnsupportedMetricIntent,
    browseTargetIdentity,
    browseTargetSettled,
    commitBrowseVisit,
  } = useAppDataScope({
    gallerySelection: selection.viewer ? null : selection.selectedPaths,
    initialViewerPath: window.history.state?.updates ? null : selection.viewer,
    viewerEntryToken,
    positionToken,
    folderPosition: restoreGridAnchor,
    current,
    query: requestedQuery,
    panelRequest: { tool: leftTool, resetKey: browsePresentationResetKey, draftKey: derivedDraftResetKey },
    similarityState,
    viewState,
    randomSeed,
    urlUnsupportedMetricIntent,
    sessionResetToken: scopeSessionResetToken,
  })
  useEffect(() => {
    if (!urlUnsupportedMetricIntent) return
    const initial = initialUrlAnalysisRef.current
    if (
      query !== initial.query
      || viewState !== initial.viewState
      || (
        initial.randomSeed !== null
        && randomSeed !== initial.randomSeed
      )
    ) {
      setUrlUnsupportedMetricIntent(null)
    }
  }, [query, randomSeed, urlUnsupportedMetricIntent, viewState])
  const { openGalleryFromViewer, restoreView } = useViewHistory({
    folder: current,
    flushPosition,
    generation: scopeSessionResetToken,
    similarity: similarityLocation,
    privateSearchId: similarityState?.privateSearchId,
    viewState,
    query,
    searchOrigin,
    randomSeed,
    tool: leftTool,
    // Re-evaluate missing fields and projection limits against the current
    // folder on every visit. Only preserve intent supplied by the link.
    unsupportedMetricIntent: urlUnsupportedMetricIntent,
    restore: (snapshot, tool, similarity, privateSearchId) => {
      const changedSearch = restoreSimilarity(similarity, privateSearchId)
      // Traverse edits in an open tool without dismissing its draft.
      const showImages = compact && (changedSearch || !!readGalleryRoute().imageTarget
        || (tool !== leftTool && linksToResults(snapshot)))
      if (showImages) closePanel()
      initialUrlAnalysisRef.current = snapshot
      restoreQuery(snapshot.query)
      setViewState(snapshot.viewState)
      if (snapshot.randomSeed !== null) setRandomSeed(snapshot.randomSeed)
      setUrlUnsupportedMetricIntent(snapshot.unsupportedMetricIntent)
      if (tool !== leftTool) {
        setLeftTool(tool)
        restoreLeftPanel(!compact || (!showImages && tool !== 'folders'))
      }
      if (viewportWidth <= LAYOUT_BREAKPOINTS.phoneMax) setMobileSearchOpen(Boolean(snapshot.query))
      return changedSearch
    },
  })
  const starsInFilter = useMemo(() => getStarsInFilter(viewState.filters), [viewState.filters])
  const targetSelectionPool = similarityState ? similarityItems : poolItems
  const activeFilterCount = useMemo(() => countActiveFilters(viewState.filters), [viewState.filters])
  const metricSortKey = similarityState ? null : (viewState.sort.kind === 'metric' ? viewState.sort.key : null)
  const targetMetricsFilteredItemsComplete = browseTargetSettled && (
    similarityState !== null || items.length >= filteredCount
  )
  const unfilteredFolder = !similarityState && viewState.filters.and.length === 0 && normalizedQ === ''
  const targetMetricsPopulationItemsComplete = browseTargetSettled && (
    similarityState !== null || (unfilteredFolder && items.length >= scopeTotal)
  )
  const needsBackendMetricRailSummary = metricSortKey !== null && (
    isDerivedMetricKey(metricSortKey) || !targetMetricsFilteredItemsComplete
  )
  const hasPanelFacetFields = (
    panelFacetFields.metric_keys.length + panelFacetFields.categorical_keys.length > 0
  )
  const overlayMode: OverlayMode = selection.compareIndex !== null ? 'compare' : selection.viewer ? 'viewer' : 'none'
  const layoutInput = {
    viewportWidth,
    viewportHeight,
    userLeftOpen: !compact && leftOpen,
    userRightOpen: !compact && rightOpen,
    leftPreferredWidth: leftW,
    rightPreferredWidth: rightW,
    overlay: overlayMode,
    mobileSearchOpen,
    mobileDrawerOpen,
  }
  const layoutModel = buildResponsiveLayoutModel(layoutInput)
  const showLeft = compact ? panel === 'left' : layoutModel.effectiveLeftOpen
  const showRail = compact ? showLeft : layoutModel.leftRailVisible
  const showRight = compact ? panel === 'right' : layoutModel.effectiveRightOpen

  const metricsPopulationFacetObserverEnabled = (
    showRail
    && showLeft
    && (leftTool === 'metrics' || leftTool === 'derived')
    && hasPanelFacetFields
    && browseCapabilityKeysReady
    && !similarityState
    && !orderError
  )
  const metricsQueries = useMetricsFacetQueries({
    options: browseQueryOptions,
    fields: panelFacetFields,
    enabled: metricsPopulationFacetObserverEnabled,
    showCounts: leftTool === 'metrics',
    scoreKey: leftTool === 'derived' && derivedMetric.status === 'valid'
      && derivedMetric.key !== metricSortKey && derivedMetric.validCount > 0 ? derivedMetric.key : null,
    matchesAll: unfilteredFolder || (browseTargetSettled && filteredCount === scopeTotal),
    rowsComplete: browseTargetSettled ? targetMetricsFilteredItemsComplete && !isError : null,
  })
  const metricRailFacetsQuery = useFolderFacets({
    path: current,
    recursive: true,
    filters: viewState.filters,
    sort: viewState.sort,
    textQuery: normalizedQ,
    randomSeed,
    derivedMetric: viewState.derivedMetric ?? null,
    unsupportedToken: analysisUnsupportedMetricIntent,
    generationToken: String(scopeSessionResetToken),
    facetFields: {
      metric_keys: metricSortKey ? [metricSortKey] : [],
      categorical_keys: [],
    },
    enabled: (
      needsBackendMetricRailSummary
      && !similarityState
      && !orderError
    ),
  })
  const metricRailFacets = metricRailFacetsQuery.data?.path === (data?.path ?? current)
    ? metricRailFacetsQuery.data
    : null
  const facetMetricRailHistogram = metricSortKey
    ? metricHistogramFromFacet(metricRailFacets?.metrics[metricSortKey]?.histogram)
    : null
  const localMetricRailHistogram = useMemo(() => {
    if (!metricSortKey || !targetMetricsFilteredItemsComplete) return null
    const valuesByKey = collectMetricValuesByKey(items, [metricSortKey])
    return computeMetricRailHistogram(getMetricValues(valuesByKey, metricSortKey), 48)
  }, [items, metricSortKey, targetMetricsFilteredItemsComplete])
  const metricRailFacetState = metricSortKey
    ? metricRailFacetsQuery.fieldStates.metrics[metricSortKey] ?? 'pending'
    : 'settled'
  const targetMetricRail = resolveMetricRailPresentation({
    active: metricSortKey !== null && !orderError,
    localComplete: targetMetricsFilteredItemsComplete,
    localHistogram: localMetricRailHistogram,
    facetHistogram: facetMetricRailHistogram,
    facetState: metricRailFacetState,
  })
  const orderSeed = viewState.sort.kind === 'builtin' && viewState.sort.key === 'random' ? randomSeed : null
  const gridOrderKey = JSON.stringify([
    anchored,
    typeof anchored === 'number' ? windowRevision : null,
    normalizedQ,
    viewState.sort,
    orderSeed,
    metricSortKeys(viewState.sort).some(isDerivedMetricKey) ? viewState.derivedMetric : null,
    similarityState?.createdAt,
  ])
  const similarityError = rejectedColumn ? null : similarityFailure(similarityState)
  const emptySimilarity = similarityState?.status === 'ready' && similarityState.paths.length === 0
  const targetGridStatus = similarityError ?? resolveGridStatus({
    similarityActive,
    searching,
    itemCount: items.length,
    filtersActive: !emptySimilarity && activeFilterCount > 0,
    isLoading: isLoading || !browseTargetSettled,
    isFetching,
    isError: !rejectedColumn && isError,
    unavailableReason: browseQueryUnavailableReason,
    filteredCount,
  })
  const gridPresentation = useGridPresentation({
    targetKey: browseTargetIdentity,
    resetKey: sourceKey,
    targetItems: items,
    targetRatingItems: targetSelectionPool,
    targetFilteredCount: filteredCount,
    targetScopeTotal: scopeTotal,
    targetWindowOffset: windowOffset,
    targetMetricsPopulationItemsComplete,
    targetMetricsFilteredItemsComplete,
    targetMetricRailState: targetMetricRail.state,
    targetMetricRailHistogram: targetMetricRail.histogram,
    targetMetricRailKey: metricSortKey,
    targetMetricRailSortDir: viewState.sort.dir,
    targetSettled: browseTargetSettled && targetMetricRail.state !== 'pending',
    // Counts and a refreshed selection must agree with the first visible rows.
    // Only wait for an inspected photo still present in the new result.
    waitForDetails: metricsQueries.waitForCounts || (
      pendingInspectorRefresh?.resetKey === inspectorPresentationResetKey
      && pendingInspectorRefresh.path === (selection.viewer ?? selection.selectedPaths[0])
      && items.some(item => item.path === pendingInspectorRefresh.path)
    ),
    prepareOnEntry: !!restoreGridAnchor || similarityActive,
    jumping: galleryJump.path ? selection.viewer ? 'viewer' : 'grid' : null,
    searchPending: query !== requestedQuery,
    targetStatus: targetGridStatus,
  })

  useLayoutEffect(() => {
    if (gridPresentation.phase === 'steady') commitBrowseVisit()
  }, [gridPresentation.phase, commitBrowseVisit])

  // Keep the rail and toolbar tied to the rows whose thumbnails are on screen.
  const presentedSimilarity = usePresentedValue(similarityState, gridPresentation.retained)
  const filterKey = JSON.stringify([normalizedQ, viewState.filters, viewState.derivedMetric])
  const sortKey = JSON.stringify([viewState.sort, orderSeed])
  const folder = usePresentedValue({
    path: current, data, generation: scopeSessionResetToken, key: browsePresentationResetKey,
    inspectorKey: inspectorPresentationResetKey, filterKey, sortKey, sort: viewState.sort, orderSeed, metricDisplayNames,
    facets: metricsResultKey(inspectorPresentationResetKey, browseQueryOptions, similarityState?.createdAt),
    railFacets: unfilteredFolder ? metricRailFacets : null,
  }, gridPresentation.retained)
  const waitForGallery = folder.generation !== scopeSessionResetToken
  const changingFolder = folder.path !== current
  // Matches span the dataset. Keep the originating folder for Exit and shared links.
  const visibleFolder = presentedSimilarity && similarityError?.kind !== 'unsupported' ? '/' : folder.path
  const changingSimilarity = presentedSimilarity !== similarityState
  const retainGallery = changingSimilarity || waitForGallery
  const adjustableSearch = gridPresentation.phase === 'steady'
    && typeof similarityLocation === 'object' ? similarityLocation : null
  const adjustSimilaritySearch = adjustableSearch ? () => setSimilarityDialog('adjust') : undefined
  // A history traversal can close a viewer and restore a search together.
  // Leave its origin intact for Exit, but never inspect an unavailable hit.
  const inGallery = !selection.viewer && selection.compareIndex === null
  const waitingForResults = inGallery && similarityState && !browseTargetSettled
  const itemPaths = gridPresentation.membershipPaths
  const imageLabel = useImageLabels(itemPaths, visibleFolder)
  const membershipSettled = (
    browseTargetSettled && (!isError || (!!selection.viewer && pageFailure?.direction === 1)) && !selectionFailed
    && gridPresentation.phase === 'steady'
    && gridPresentation.targetKey === browseTargetIdentity
  )
  const gridBlocked = gridPresentation.retained || !!rejectedColumn
  const { preparingPage } = gridPresentation
  const hasMoreFolderItems = hasNextPage || preparingPage === 'after'
  const isLoadingMoreFolderItems = fetchingNextPage || preparingPage === 'after'
  const loadMoreFolderItems = preparingPage ? undefined : fetchNextPage
  // A jump supplies an explicit keyboard destination as its page settles.
  // Keep automatic tab-stop restoration parked until that decision is made.
  const { focusGridTabStop, focusGridCell } = useGalleryFocus(gridScrollRef, gridBlocked || galleryJump.pending)
  const submitSearch = useSearchSubmission(
    query,
    restoreQuery,
    query !== requestedQuery || gridPresentation.phase !== 'steady',
    membershipSettled && itemPaths.length ? focusGridTabStop : undefined,
  )
  const {
    selectedPaths,
    range,
    setSelectedPaths,
    viewer,
    viewerPosition,
    viewerJump,
    viewerOrderFrozen,
    requestViewerOrder,
    overlayItems,
    viewerNeighbors,
    nextViewerPath,
    compareOpen,
    restoreGridToSelectionToken,
    bumpRestoreGridToSelectionToken,
    selectedItems,
    compareItems,
    comparePaths,
    compareIndexClamped,
    compareA,
    compareB,
    canComparePrev,
    canCompareNext,
    compareEnabled,
    viewerPaging,
    canPrevImage: hasPreviousImage,
    canNextImage: hasNextImage,
    overlayActive,
    rememberFocusedPath,
    openViewer,
    closeViewer,
    openCompare,
    closeCompare,
    handleCompareNavigate,
    handleNavigate,
    returnFromViewer,
    resetViewerState,
    resetForScopeBoundary,
    syncHistorySelection,
  } = useAppSelectionViewerCompare({
    selection: waitingForResults ? { ...selection, selectedPaths: NO_SELECTION, range: undefined } : selection,
    retainGallery: retainGallery || (!!selection.viewer && galleryJump.pending),
    multiSelectMode,
    offPageItems,
    offPagePositions,
    windowOffset: gridPresentation.windowOffset,
    filteredCount: gridPresentation.filteredCount,
    loadMore: loadMoreFolderItems,
    hasMore: hasMoreFolderItems,
    pageFailure,
    pagingBlocked: !!panel || !!similarityDialog || imageColumnBlocked
      || (!membershipSettled && (isError || selectionFailed || targetGridStatus.kind === 'unsupported')),
    loadPrevious: windowOffset > 0 && !preparingPage && !earlierPage.pending && !earlierPage.failed
      ? earlierPage.loadPrevious : undefined,
    current,
    order: gridPresentation.order,
    windowRevision,
    orderToken,
    browseQueryOptions,
    viewState,
    items: gridPresentation.items,
    selectionPool: gridPresentation.ratingItems,
    compareOrderMode,
    membershipSettled,
    focusGridCell,
    captureGalleryReturn,
  })
  const unavailable = targetGridStatus.kind === 'unsupported'
  const membershipError = unavailable || targetGridStatus.kind === 'failed'
    ? targetGridStatus.title
    : selectionFailed ? 'Couldn’t check the selection' : null
  const membershipBlocked = retainGallery || selectionPending || membershipError !== null
  const selectionBlocked = imageColumnBlocked || (!viewer && membershipBlocked)
  const compareSelection = compareEnabled && !selectionBlocked && !gridBlocked && query === requestedQuery
    ? openCompare : undefined
  // A peer rating may reorder an unfiltered gallery without changing who
  // belongs to it. Keep an editor live unless a new scope or a missing
  // selection actually needs a membership check.
  const sameMembership = !changingFolder && folder.filterKey === filterKey && (
    folder.sortKey !== sortKey || (
      unfilteredFolder && query === requestedQuery && gridPresentation.targetKey === browseTargetIdentity
    )
  )
  const editsBlocked = selectionBlocked || (!viewer && gridPresentation.retained && !sameMembership)
  const canPrevImage = hasPreviousImage && !rejectedColumn
  const canNextImage = hasNextImage && !rejectedColumn
  const viewerSelection = useMemo(() => viewer ? [viewer] : null, [viewer])
  const viewerIdentity = viewer && viewerSelection
    ? inspectorIdentity(inspectorPresentationResetKey, viewer, viewerSelection, viewerSelection)
    : null
  const presentedIdentity = presentedViewer?.identity ?? null
  const viewerCurrent = viewerIdentity === presentedIdentity
  const viewerRepeatFrom = viewerCurrent ? undefined : selection.viewerRepeatFrom
  const shownPosition = usePresentedValue({
    scope: inspectorPresentationResetKey, position: viewerPosition,
  }, !!viewer && !viewerCurrent)
  const viewerItem = viewer ? overlayItems?.get(viewer) : undefined
  // A sort can replace the viewer's off-page score lookup. That score is
  // available to the Inspector only when the new page has been promoted.
  const waitForViewerScore = viewerProjection?.status === 'pending'
    || (gridPresentation.retained && !!viewState.derivedMetric && !similarityActive)
  // Stage the target row, including its score, with the target photo. The
  // gallery selection follows only after the viewer has decoded that photo.
  const inspectorItems = useMemo(() => viewerItem ? [viewerItem] : selectedItems, [viewerItem, selectedItems])
  useLayoutEffect(() => {
    // A history target may eagerly change selection. Returning to the
    // retained photo cancels that target without another decode event.
    if (!viewer || !viewerCurrent || (selectedPaths.length === 1 && selectedPaths[0] === viewer)) return
    setSelectedPaths([viewer])
  }, [selectedPaths, setSelectedPaths, viewer, viewerCurrent])

  useLayoutEffect(() => {
    setRequestedZoom(null)
    if (!viewer) {
      setPresentedViewer(null)
      setCurrentZoom(null)
    }
  }, [viewer])

  useLayoutEffect(() => {
    // Compare owns the whole workspace. A single-image viewer still allows
    // editing in the visible inspector and using its toolbar.
    for (const element of [toolbarRef.current, browseShellRef.current]) {
      if (!element) continue
      element.toggleAttribute('inert', compareOpen)
      if (compareOpen) element.setAttribute('aria-hidden', 'true')
      else element.removeAttribute('aria-hidden')
    }
  }, [compareOpen])

  const leftOpenRef = useLatestRef(leftOpen)
  const leftToolRef = useLatestRef(leftTool)

  useAppHashRouting({
    current,
    loaded: membershipSettled ? gridPresentation.order.pathToIndex : null,
    setCurrent,
    syncHistorySelection: (target) => {
      const { changedSearch, snapshot } = restoreView()
      // A single photo has its own destination. Picks can span pages, so
      // a group returns to the saved row of the destination gallery.
      restoreVisit(changedSearch || selection.viewer || selection.selectedPaths.length === 1 ? null : snapshot)
      syncHistorySelection(target, changedSearch)
    },
    bumpRestoreGridToSelectionToken,
  })
  const metricsFilteredItemsComplete = gridPresentation.metricsFilteredItemsComplete
  const updateItemCaches = useCallback((
    payload: ItemCacheUpdatePayload,
    options?: ItemCacheUpdateOptions,
  ) => {
    browseEntityStore.patch(payload, {
      replaceMutableMetrics: options?.replaceMutableMetrics,
    })
    updateItemDetailQueryDataForPath(queryClient, payload.path, (current) => (
      current
        ? patchBrowseEntity(current, payload, {
          replaceMutableMetrics: options?.replaceMutableMetrics,
        })
        : current
    ))
    patchIndexedItemQueries(queryClient, itemQueryIndex, payload, options)
  }, [itemQueryIndex, queryClient])

  const {
    connectionStatus,
    connectionLabel,
    viewerCount,
    recentEditActive,
    hasEdits,
    lastEditedLabel,
    persistenceEnabled,
    refreshEnabled,
    indexing,
    tableLaunchStatus: reportedTableStatus,
    launchSession,
    highlightedPaths,
    onVisiblePathsChange: handleVisiblePathsChange,
    offViewPaths,
    recentTouchesDisplay,
    clearOffViewActivity,
  } = useAppPresenceSync({
    initialHealth,
    presentedGalleryId: sanitizePath(visibleFolder),
    itemPaths: gridPresentation.membershipPaths,
    queryClient,
    updateItemCaches,
  })
  const canSwitchSource = reportedTableStatus?.can_switch_source === true
  const columnWarning = hasImageColumns ? tableSourceColumns?.warning : null
  const tableSourceWarningKey = columnWarning ? `${activeColumn ?? ''}:${columnWarning}` : null
  const tableSourceWarning = columnWarning && dismissedTableSourceWarning !== tableSourceWarningKey
    ? columnWarning + (canSwitchSource ? ' Choose another image column in Settings.' : '')
    : null

  useLayoutEffect(() => {
    const column = reportedTableStatus?.source_column
    if (column) reconcileTableSourceColumn(
      queryClient, column, bootColumn, reportedTableStatus.source_column_id, reportedTableStatus.source_publication,
    )
  }, [bootColumn, queryClient, reportedTableStatus])

  useEffect(() => {
    if (typeof document === 'undefined') return
    document.title = resolveLensletDocumentTitle(launchSession)
  }, [launchSession])

  const handleThemePresetChange = useCallback((nextThemePreset: ThemePresetId) => {
    const appliedTheme = applyThemePreset(nextThemePreset)
    writeStoredThemePreset(themeWorkspaceId, themeHealthMode, appliedTheme)
    setThemePreset(appliedTheme)
  }, [themeHealthMode, themeWorkspaceId])

  const handleGridPositionChange = useCallback((anchor: GridScrollAnchor) => {
    if (!presentedSimilarity) savePosition(folder.path, anchor, gridPresentation.windowOffset)
  }, [folder.path, savePosition, gridPresentation.windowOffset, presentedSimilarity])
  const requestGridContextRestore = useCallback((reason: FolderRestoreReason) => {
    bumpRestoreGridToSelectionToken()
    requestGridRestore(selectedPaths.length ? 'resume' : reason)
  }, [bumpRestoreGridToSelectionToken, selectedPaths.length])
  const refreshCurrentScope = useCallback(() => {
    // Request the page containing the visible photo before replacing the grid.
    resetScope()
    requestGridRestore('resume')
  }, [resetScope])

  const {
    headerRefreshBusy,
    refreshFolderPath,
    handlePullRefreshFolders,
    handleHeaderRefresh,
  } = useFolderRefreshActions({
    current,
    refreshEnabled,
    queryClient,
    invalidateFolderSessionSubtree,
    resetScope: refreshCurrentScope,
    onActionStart: clearActionFeedback,
    onActionError: reportActionError,
  })

  const { starCounts, filtersOpen, setFiltersOpen } = useRatingMenu({
    options: browseQueryOptions,
    presentation: gridPresentation,
    similarityActive,
  })

  const connecting = connectionStatus === 'connecting' || connectionStatus === 'idle'
  const isUnstable = connectionStatus === 'reconnecting' || pollingEnabled || syncStatus.state === 'error' || longSync
  const indicatorState = connecting && !isUnstable ? 'connecting' : deriveIndicatorState({
    isOffline: connectionStatus === 'offline',
    isUnstable,
    recentEditActive,
  })
  const handleSearchChange = (nextQuery: string) => {
    searchChanged(nextQuery, selectedPaths.length > 0)
    if (nextQuery) setQuery(nextQuery)
    else restoreQuery('')
  }
  const updateFilters = useCallback((updater: (filters: FilterAST) => FilterAST) => {
    requestGridContextRestore('filter')
    setViewState((prev) => ({
      ...prev,
      filters: updater(prev.filters),
    }))
  }, [requestGridContextRestore])

  const handleFiltersChange = useCallback((filters: FilterAST) => {
    requestGridContextRestore('filter')
    setViewState((prev) => ({
      ...prev,
      filters,
    }))
  }, [requestGridContextRestore])

  const handleClearStarsIn = useCallback(() => {
    updateFilters((filters) => setStarsInFilter(filters, []))
  }, [updateFilters])

  const handleClearFilters = useCallback(() => {
    requestGridContextRestore('filter')
    setViewState((prev) => ({
      ...prev,
      filters: { and: [] },
    }))
  }, [requestGridContextRestore])

  const { position, openPosition, onJumpToMetricValue } = useGalleryJump({
    gridRef: gridScrollRef,
    positionBlocked: gridBlocked || !!panel || (!!viewer && !viewerCurrent),
    viewer: viewerJump,
    gallery: gridPresentation,
    jump: galleryJump,
    keepSelection: multiSelectMode || selectedPaths.length > 1,
    overlayActive,
    membershipSettled,
    setSelectedPaths,
    rememberFocusedPath,
    focusGridCell,
    clearActionFeedback,
    reportActionError,
  })

  const {
    cancelPendingSimilaritySearch,
    clearSimilarity,
    restoreSimilarity,
    retrySimilarity,
    handleSimilaritySearch,
  } = useSimilaritySearchWorkflow({
    similarityState,
    setSimilarityState,
    selectedPaths,
    setSelectedPaths,
    focusGridCell,
    bumpRestoreGridToSelectionToken,
    scopePath: current,
    sessionResetToken: scopeSessionResetToken,
  })
  const retryResults = similarityError ? retrySimilarity : retryBrowse
  const closeSimilarityDialog = useCallback(() => {
    cancelPendingSimilaritySearch()
    setSimilarityDialog(null)
  }, [cancelPendingSimilaritySearch])

  const handleMetricRange = useCallback((key: string, range: MetricFilter) => {
    updateFilters((filters) => setMetricRangeFilter(filters, key, range))
  }, [updateFilters])

  const handleCategoricalValues = useCallback((key: string, values: string[] | null) => {
    updateFilters((filters) => setCategoricalInFilter(filters, key, values))
  }, [updateFilters])

  const fieldsReady = similarityState ? similarityState.status === 'ready' : browseCapabilityKeysReady
  const unavailableMetricFilterKeys = useMemo(() => getUnavailableMetricFilterKeys(
    viewState.filters, derivedMetric, fieldsReady ? derivedMetric.metricKeys : undefined,
  ), [derivedMetric, fieldsReady, viewState.filters])
  const derivedMetricWarning = useMemo(
    () => browseQueryUnavailableReason ?? buildDerivedMetricWarning(viewState.sort, viewState.filters, derivedMetric),
    [browseQueryUnavailableReason, derivedMetric, viewState.filters, viewState.sort],
  )

  const filterChips = useMemo(() => buildFilterChips(
    viewState.filters,
    {
      clearStarsIn: handleClearStarsIn,
      clearStarsNotIn: () => updateFilters((filters) => setStarsNotInFilter(filters, [])),
      clearNameContains: () => updateFilters((filters) => setNameContainsFilter(filters, '')),
      clearNameNotContains: () => updateFilters((filters) => setNameNotContainsFilter(filters, '')),
      clearNotesContains: () => updateFilters((filters) => setNotesContainsFilter(filters, '')),
      clearNotesNotContains: () => updateFilters((filters) => setNotesNotContainsFilter(filters, '')),
      clearUrlContains: () => updateFilters((filters) => setUrlContainsFilter(filters, '')),
      clearUrlNotContains: () => updateFilters((filters) => setUrlNotContainsFilter(filters, '')),
      clearDateRange: () => updateFilters((filters) => setDateRangeFilter(filters, null)),
      clearWidthCompare: () => updateFilters((filters) => setWidthCompareFilter(filters, null)),
      clearHeightCompare: () => updateFilters((filters) => setHeightCompareFilter(filters, null)),
      clearMetricRange: (key: string) => handleMetricRange(key, null),
      clearCategoricalIn: (key: string) => handleCategoricalValues(key, null),
    },
    {
      unavailableMetricKeys: unavailableMetricFilterKeys,
      metricDisplayNames,
    },
  ), [
    viewState.filters,
    handleClearStarsIn,
    handleMetricRange,
    handleCategoricalValues,
    updateFilters,
    unavailableMetricFilterKeys,
    metricDisplayNames,
  ])

  const handleToggleStarsIn = useCallback((value: number) => {
    updateFilters((filters) => toggleRating(filters, 'include', value))
  }, [updateFilters])

  const openMetricsPanel = useCallback(() => {
    setLeftOpen(true)
    setLeftTool('metrics')
  }, [setLeftOpen])
  const closeRightPanel = useCallback(() => {
    setRightOpen(false)
  }, [setRightOpen])

  const handleLeftToolChange = useCallback((nextTool: LeftTool) => {
    const nextState = resolveLeftToolToggle({
      activeTool: leftToolRef.current,
      contentOpen: leftOpenRef.current,
      clickedTool: nextTool,
    })
    setLeftTool(nextState.nextTool)
    setLeftOpen(nextState.contentOpen)
  }, [leftOpenRef, leftToolRef, setLeftOpen])
  const handleSortChange = useCallback<ChangeSort>((next, intent) => {
    setUrlUnsupportedMetricIntent(null)
    setViewState((prev) => ({ ...prev, sort: next }))
    if (next.kind === 'builtin' && next.key === 'random') {
      // Cancelling a pending sort restores the exact permutation still on screen.
      setRandomSeed(intent === 'restore' && folder.orderSeed !== null ? folder.orderSeed : Date.now())
    }
  }, [folder.orderSeed])

  const handleApplyDerivedMetric = useCallback((spec: Parameters<typeof applyDerivedMetricToViewState>[1]) => {
    requestGridContextRestore('resume')
    setViewState((prev) => applyDerivedMetricToViewState(prev, spec))
  }, [requestGridContextRestore])

  const handleRankByDerivedMetric = useCallback((spec: Parameters<typeof rankByDerivedMetricInViewState>[1]) => {
    const next = rankByDerivedMetricInViewState(viewState, spec)
    setViewState(next)
    // Apply can move the next photo outside the current page. Re-anchor
    // even if its separate score lookup is still pending or has failed.
    if (viewer && !gridPresentation.order.pathToIndex.has(viewer)) setCurrent(current, true)
    requestViewerOrder(next)
    if (panel !== 'left') return
    // Closing the score editor starts review at the same photo. An ordinary
    // dismissal or a group of picks still returns to the tool opener.
    if (!overlayActive && !multiSelectMode && selectedPaths.length === 1 && hasVisibleGridSelection(selectedPaths[0])) {
      focusGridCell(selectedPaths[0])
    }
    closePanel()
  }, [panel, viewer, overlayActive, multiSelectMode, selectedPaths, focusGridCell, closePanel,
    viewState, requestViewerOrder, gridPresentation.order, setCurrent, current])

  const derivedRankDisabledReason = getDerivedMetricRankDisabledReason(similarityActive || changingSimilarity)

  useLayoutEffect(() => setMultiSelectMode(false), [folder.path])

  useGridResizeGestures({
    gridRef: gridScrollRef,
    disabled: Boolean(viewer) || compareOpen,
    gridItemSize,
    onGridItemSizeChange: setGridItemSize,
  })

  const fitWidth = viewportWidth - layoutModel.leftWidth - layoutModel.rightWidth
  const fitHeight = viewportHeight - layoutModel.shellReserves.toolbarHeightPx
  const previewFrame = useMemo(() => compressedPreviews ? { width: fitWidth, height: fitHeight } : undefined,
    [compressedPreviews, fitWidth, fitHeight])
  const viewerReady = viewerCurrent && presentedViewer?.preview === compressedPreviews
  const warmViewer = viewer && (!viewerReady || allowsPrefetch(viewer, compressedPreviews))
  const nextItem = warmViewer && viewerReady && showRight && !pollingEnabled && !imageColumnBlocked && nextViewerPath
    ? overlayItems?.get(nextViewerPath) : undefined
  // Embedded metadata can require a full source read. Only prepare one
  // small local neighbor, and only while live edits reach this Inspector.
  const nextDetails = nextItem?.original_media?.source_kind === 'local'
    && canPrefetchViewerFile('viewer', nextItem.size) && allowsPrefetch(nextItem.path, compressedPreviews)
    ? nextItem : undefined
  const compareNeighbors = useMemo(
    () => compareOpen ? getCompareFilePrefetchPaths(comparePaths, compareIndexClamped) : [],
    [compareIndexClamped, compareOpen, comparePaths],
  )
  useOverlayPrefetch({
    scope: inspectorPresentationResetKey,
    context: compressedPreviews ? 'preview' : 'viewer',
    previewFrame,
    neighbors: viewerNeighbors,
    next: nextViewerPath,
    pending: viewerReady ? null : viewer,
    items: warmViewer ? overlayItems : null,
    proxyHttpOriginals,
  })
  useOverlayPrefetch({
    scope: inspectorPresentationResetKey,
    context: 'compare',
    neighbors: compareNeighbors,
    items: overlayItems,
    proxyHttpOriginals,
  })

  const openFolder = useCallback((p: string) => {
    const safe = sanitizePath(p)
    if (viewer && safe === current && !similarityState) returnFromViewer()
    else resetViewerState()
    if (similarityState) clearSimilarity()
    setCurrent(safe)
    if (safe !== current) writeHash(safe)
    else if (viewer) openGalleryFromViewer()
  }, [clearSimilarity, current, openGalleryFromViewer, resetViewerState, returnFromViewer, setCurrent, similarityState, viewer])

  const {
    ctx,
    setCtx,
    openGridActions,
    openViewerActions,
    openFolderActions,
  } = useAppActions({
    multiSelectMode,
    viewerPath: viewerCurrent && !imageColumnBlocked && !panel && !similarityDialog && viewerPaging !== 'pending'
      ? viewer : null,
    selectedPaths,
    setSelectedPaths,
  })
  const imagePath = ctx && ctx.kind !== 'tree' && ctx.payload.paths.length === 1 ? ctx.payload.paths[0] : undefined
  // A frozen viewer visit can still include a photo that its new rating
  // removed from the results. Only offer a link to an order it belongs to.
  const shareImage = imagePath && (ctx?.kind !== 'viewer' || (
    imagePath === viewer && (gridPresentation.order.pathToIndex.has(imagePath) || offPagePositions.has(imagePath))
  ))
  const shareView = (shareImage || (ctx?.kind === 'tree' && ctx.payload.path === visibleFolder))
    && membershipSettled && !changingSimilarity && query === requestedQuery && !analysisUnsupportedMetricIntent
  const viewLink = shareView
    ? buildViewLink(window.location.href, current, { viewState, query, randomSeed, similarityActive, imagePath })
    : null

  useLayoutEffect(() => {
    if (gridPresentation.retained && ctx?.kind !== 'viewer') setCtx(null)
  }, [ctx, gridPresentation.retained, setCtx])

  useLayoutEffect(() => {
    if (!requestedColumns || requestedColumns === tableSourceColumns) return
    setTableSourceColumns(requestedColumns)
    setImagePublication(requestedColumns.source_publication)
    if (!requestedColumns.current || requestedColumns.current === activeColumn) return

    // A peer may have switched while a field was focused. Capture it
    // under its original owner before focus or the request owner changes.
    const hasReview = switchSidecarColumn({
      id: requestedColumns.source_column_id ?? null, name: requestedColumns.current,
    })
    resetHistoryForImageColumn(requestedColumns.source_column_id)
    const focused = document.activeElement
    if (focused instanceof HTMLElement && focused.closest('[data-inspector-panel]')) focused.blur()
    if (overlayActive || focused?.closest('[data-inspector-panel], [role="grid"], .context-menu-panel, .gallery-notice .notice-retry, [aria-modal="true"]')) {
      focusGridCell(null)
    }
    if (localColumnRequest.current !== requestedColumns.current) {
      const name = middleTruncate(requestedColumns.current)
      dismissColumnError?.()
      setActionFeedback((previous) => previous?.kind === 'error' ? previous : hasReview ? null : {
        kind: 'status', message: `Image column changed to ${name}.`,
      })
    }
    localColumnRequest.current = null
    cancelBrowseRequests(['thumb', 'file'])
    retireTableSource(queryClient)
    resetPositions()
    setDismissedTableSourceWarning(null)
    setCtx(null)
    closeSimilarityDialog()
    setSimilarityState(null)
    setMultiSelectMode(false)
    resetForScopeBoundary()
    previousScopeRef.current = '/'
    resetScope('/')
  }, [
    activeColumn, closeSimilarityDialog, dismissColumnError, focusGridCell, resetPositions, overlayActive, queryClient,
    requestedColumns, resetForScopeBoundary, resetScope, setCtx, tableSourceColumns,
  ])

  useLayoutEffect(() => {
    const previousScope = previousScopeRef.current
    if (previousScope === current) return
    previousScopeRef.current = current

    const { folderTarget, imageTarget } = readGalleryRoute()
    const explicitViewerPath = resolveExplicitViewerForScope(current, folderTarget, imageTarget)

    // Returning to the still-visible folder cancels an unpresented destination.
    // Its ordered picks and range anchor still belong to this gallery.
    const canceled = waitForGallery && !changingFolder && !changingSimilarity
    resetForScopeBoundary(explicitViewerPath, canceled)
    setCtx(null)
    closeSimilarityDialog()
    if (!similarityState) setSimilarityState(null)
    requestGridRestore('resume')
    cancelBrowseRequests(explicitViewerPath ? ['thumb'] : ['thumb', 'file'])
  }, [changingFolder, changingSimilarity, closeSimilarityDialog, current,
    resetForScopeBoundary, setCtx, setSimilarityState, similarityState, waitForGallery])

  const smartFolders = useSmartFolders({
    current,
    query,
    retained: gridPresentation.retained || query !== requestedQuery,
    setQuery: restoreQuery,
    randomSeed,
    setRandomSeed,
    viewState,
    setViewState,
    openFolder: (path) => { closePanel(); openFolder(path) },
    onInvalidOrder: () => {
      closePanel()
      setActionFeedback({ kind: 'error', message: INVALID_SORT_ORDER })
    },
    canWrite: persistenceEnabled,
  })

  useLayoutEffect(() => {
    if (overlayMode !== 'none') {
      closePanel()
      setMobileDrawerOpen(false)
    }
  }, [closePanel, overlayMode])

  const showActionOverlay = compact || overlayActive
  const inspectorMounted = useReviewTools(showRight, !overlayActive && selectedPaths.length > 0)

  const selectable = membershipSettled && !selectionBlocked && !browseQueryUnavailableReason
    && query === requestedQuery && !overlayActive && !panel
  const annotations = useImageAnnotations({
    compact, syncStatus, reviewAfter, setReviewAfter,
    gridRef: gridScrollRef,
    access: imageColumnBlocked || compareOpen ? 'blocked' : persistenceEnabled ? 'write' : 'read-only',
    viewerPending: !viewerCurrent || viewerPaging === 'pending',
    sourceKey, viewer, selectedPaths, selectedItems, showRight, setRightOpen,
    loaded: selectable ? gridPresentation.order.pathToIndex : null,
    setSelectedPaths, openViewer, clearActionFeedback,
  })
  const earlierImages = gridPresentation.windowOffset > 0 ? {
    ...earlierPage,
    offset: gridPresentation.windowOffset,
    loaded: gridPresentation.items.length,
    pending: earlierPage.pending || !!preparingPage || gridPresentation.retained,
    loadingPrevious: earlierPage.loadingPrevious || preparingPage === 'before',
  } : null
  const selectionNotice = useAppKeyboardShortcuts({
    current,
    gallery: gridPresentation,
    closeTemporaryPanel: panel ? closePanel : undefined,
    earlierImages,
    onRate: annotations.rate,
    canSelectAll: selectable,
    hasMore: hasMoreFolderItems,
    loadingMore: isLoadingMoreFolderItems,
    selectedPaths,
    viewerOpen: Boolean(viewer),
    compareOpen,
    mobileSelectMode: multiSelectMode,
    leftOpen,
    rightOpen,
    openFolder,
    setSelectedPaths,
    setLeftOpen,
    setRightOpen,
    setMobileSelectMode: setMultiSelectMode,
    focusSearch: presentedSimilarity || changingSimilarity ? undefined : () => focusSearchRef.current?.(),
  })

  const metricsPopulation = useMetricsPopulation({
    queries: metricsQueries,
    presentation: gridPresentation,
    resultKey: folder.facets.rows,
    railFacets: folder.filterKey === filterKey ? folder.railFacets : null,
    settled: browseTargetSettled && (!similarityActive || gridPresentation.phase === 'steady'),
    // An unavailable order disables the page query before it can report an error.
    failed: isError || browseQueryUnavailableReason !== null,
  })
  const preparingResults = similarityState?.status === 'ready' && gridPresentation.phase === 'loading'
  const presentedInspectorKey = viewer || !changingFolder ? inspectorPresentationResetKey : folder.inspectorKey
  const { selection: metricsSelection, retainFields, waitForSelection } = useMetricsSelection({
    active: showRail && showLeft && leftTool === 'metrics' && hasPanelFacetFields,
    viewer, viewerCurrent, scope: presentedInspectorKey, item: viewerItem,
    projected: metricsQueries.projected,
    projectionFailed: !!metricsPopulation.fieldStates?.projectionFailed,
    projectionStatus: viewerProjection?.status,
    scoreKey: derivedMetric.key,
    selectedPaths, selectedItems, membershipSettled,
  })
  const analysis = usePresentedValue({
    metricsSelection,
    metricKeys, categoricalKeys, metricDisplayNames, selectedMetric, metricsFacetDemand, derivedMetric,
    similarityPopulation: similarityActive ? similarityItems : null,
    // An edited definition keeps the same key. Its distribution belongs to
    // the new query only after the gallery has promoted that query's rows.
    appliedScoreHistogram: browseTargetSettled && !gridPresentation.retained
      && gridPresentation.metricRailState === 'ready' && gridPresentation.metricRailKey === derivedMetric.key
      ? gridPresentation.metricRailHistogram : metricsPopulation.scoreHistogram,
    metricsSchema,
    metricsFacets: metricsPopulation.facets,
    metricsFilteredFacets: metricsPopulation.filteredFacets,
    filteredItems: metricsPopulation.filteredItems,
    metricsFacetsState: metricsPopulation.state,
    metricsFacetFieldStates: metricsPopulation.fieldStates,
    metricsPopulationItemsComplete: metricsPopulation.populationComplete,
    metricsFilteredItemsComplete: metricsPopulation.filteredComplete,
  }, changingFolder || changingSimilarity || preparingResults || retainFields)

  const showCaptionField = viewportWidth <= LAYOUT_BREAKPOINTS.compactSortMax && gridPresentation.metricRailKey !== null
  const captionFields = useMemo(() => showCaptionField
    ? analysis.metricKeys.map(key => ({ label: getMetricDisplayName(key, folder.metricDisplayNames) }))
    : undefined, [showCaptionField, analysis.metricKeys, folder.metricDisplayNames])

  const leftCol = `${layoutModel.gridInsets.left}px`
  const rightCol = `${layoutModel.gridInsets.right}px`
  const overlayLeft = `${layoutModel.overlayInsets.left}px`
  const overlayRight = `${layoutModel.overlayInsets.right}px`
  const toolbarHeight = `${layoutModel.shellReserves.toolbarHeightPx}px`
  const gallerySettings: GallerySettings = {
    canWrite: persistenceEnabled,
    value: themePreset,
    onChange: handleThemePresetChange,
    compactCaptions,
    onCompactCaptionsChange: setCompactCaptions,
    showMagnifier,
    onShowMagnifierChange: setShowMagnifier,
    compressedPreviews,
    onCompressedPreviewsChange: (enabled) => setViewerQuality(enabled ? 'preview' : 'original'),
    preloadThumbnails,
    onPreloadThumbnailsChange: ['http', 's3'].includes(reportedTableStatus?.media_source_kind ?? '')
      ? undefined : setPreloadThumbnails,
    autoloadImageMetadata,
    onAutoloadImageMetadataChange: setAutoloadImageMetadata,
    proxyHttpOriginals,
    onProxyHttpOriginalsChange: setProxyHttpOriginals,
    compareOrderMode,
    onCompareOrderModeChange: setCompareOrderMode,
    sourceColumns: hasImageColumns ? tableSourceColumns : null,
    sourceColumnLoad: hasImageColumns && activeColumn && !tableSourceColumns?.columns.length && (
      loadingColumns || columnsFailed || requestedColumns !== tableSourceColumns
    ) ? { value: activeColumn, pending: loadingColumns || !columnsFailed, retry: retryColumns } : undefined,
    tableLaunchStatus: hasImageColumns ? reportedTableStatus : null,
    launchSession,
    sourceColumnSwitching: tableSourceSwitching,
    sourceColumnError,
    onSourceColumnStatusVisibilityChange: setColumnStatusVisible,
    onSourceColumnChange: canSwitchSource ? handleTableSourceColumnChange : undefined,
  }

  // Only a visible drawer depends on the presented order, via its sort row.
  const { mobileDrawerHeightPx } = presentedSimilarity && layoutModel.shellReserves.mobileDrawerHeightPx
    ? buildResponsiveLayoutModel({ ...layoutInput, fixedOrder: true }).shellReserves
    : layoutModel.shellReserves
  const mobileDrawerHeight = mobileDrawerHeightPx > 0
    ? `calc(${mobileDrawerHeightPx}px + env(safe-area-inset-bottom, 0px))`
    : '0px'
  const columnIssue = rejectedColumn && {
    message: feedback?.imageColumnChanged ? feedback.message : rejectedColumn.message,
    onRetry: () => {
      if (!overlayActive && !panel) focusGridCell(null)
      if (overlayActive && !panel) {
        document.querySelector<HTMLElement>('.compare-dialog, [data-viewer-loading-state]')?.focus({ preventScroll: true })
      }
      rejectedColumn.onRetry()
    },
  }
  const resetSort = {
    label: 'Reset sort',
    run: () => {
      if (viewer) document.querySelector<HTMLElement>('[data-viewer-loading-state]')?.focus({ preventScroll: true })
      handleSortChange(hasImageColumns
        ? { kind: 'builtin', key: 'row', dir: 'asc' }
        : { kind: 'builtin', key: 'added', dir: 'desc' })
    },
  }
  // Keep the recovery label with its message while the next view is preparing.
  const { status: gridStatus, recovery } = usePresentedValue({
    status: gridPresentation.phase !== 'steady'
      ? resolveGridStatus({ similarityActive, searching, itemCount: 0, isLoading: true })
      : targetGridStatus,
    recovery: similarityError ? { label: 'Return to gallery', run: clearSimilarity }
      : orderError ? resetSort
      : emptySimilarity ? adjustSimilaritySearch
        ? { label: 'Adjust search', run: adjustSimilaritySearch }
        : { label: 'Exit similarity', run: clearSimilarity }
      : searching && activeFilterCount ? {
        label: 'Clear search and filters',
        run: () => { restoreQuery(''); handleClearFilters() },
      }
      : searching ? { label: 'Clear search', run: () => handleSearchChange('') }
      : activeFilterCount ? { label: 'Clear filters', run: handleClearFilters }
      : similarityActive ? { label: 'Exit similarity', run: clearSimilarity }
      : current !== '/' ? { label: 'Open parent folder', run: () => openFolder(getParentPath(current)) }
      : refreshEnabled && !headerRefreshBusy ? { label: 'Refresh folder', run: handleHeaderRefresh }
      : undefined,
  }, gridPresentation.retained)
  // Keep Retry in view at any scroll position when photos are already loaded.
  const retryInView = !columnIssue && gridStatus.kind === 'failed' && !gridStatus.showCentered
  const showColumnInInspector = showRight && !compareOpen && !!(viewer || selectedPaths.length)
  const notice = columnIssue ? null : actionFeedback ?? (compareOpen ? null : annotations.notice)
  const dismissNotice = actionFeedback ? clearActionFeedback : annotations.dismiss
  const showColumnProgress = useDelayedVisibility(tableSourceSwitching, GRID_PRESENTATION_GRACE_MS)
  const viewerIssue: ActionFeedback | null = !viewer || !viewerCurrent || notice ? null
    : orderError ? { kind: 'error', message: orderError, recovery: resetSort }
    // The viewer retries a failed page with the same arrow and completes
    // the step. A generic grid retry would only refill the hidden gallery.
    : targetGridStatus.kind === 'failed' && !pageFailure
      ? retryFeedback('Couldn’t update the results.', retryResults)
      : viewerProjection?.status === 'error'
        ? retryFeedback('Couldn’t load the score for this image.', viewerProjection.retry) : null
  const ratingNotice = !notice && !columnIssue && !viewerIssue && !panel
    && (!viewerPaging || viewerPaging === 'pending') ? annotations.confirmation : null
  const issue = columnIssue
    ? (showColumnInInspector ? null : retryFeedback(columnIssue.message, columnIssue.onRetry)) : viewerIssue
  const retryNotice = issue && <ActionNotice feedback={issue} floating />
  // Keep recovery inside the active dialog's keyboard order.
  const dialogNotice = !panel && (viewer || (compareOpen && compareEnabled)) && retryNotice
  const actionNotice = columnIssue || viewerIssue
    ? !dialogNotice && retryNotice
    : !notice && tableSourceSwitching && showColumnProgress && !columnStatusVisible
      ? <ActionNotice feedback={{ kind: 'status', message: IMAGE_COLUMN_SWITCHING }} floating />
      : showActionOverlay && notice && <ActionNotice feedback={notice} onDismiss={dismissNotice} floating />

  return (
    <div
      className="app-shell grid h-full grid-cols-[var(--grid-left)_1fr_var(--grid-right)]"
      {...dismissalGuard}
      data-layout-mode={layoutModel.mode}
      data-short-height={layoutModel.shortHeight ? 'true' : 'false'}
      data-left-suppression-reason={compact && dockedLeft ? 'viewport-too-narrow' : layoutModel.leftSuppressionReason}
      data-right-suppression-reason={compact && dockedRight ? 'viewport-too-narrow' : layoutModel.rightSuppressionReason}
      data-inspector-suppression-reason={layoutModel.inspector.suppressionReason}
      data-overlay-mode={overlayMode}
      data-mobile-search-open={mobileSearchOpen ? 'true' : 'false'}
      data-mobile-drawer-open={mobileDrawerOpen ? 'true' : 'false'}
      data-metrics-facet-observer-enabled={metricsPopulationFacetObserverEnabled ? 'true' : 'false'}
      data-effective-left-width={layoutModel.leftWidth}
      data-effective-right-width={layoutModel.rightWidth}
      data-view-mode={viewMode}
      data-grid-item-size={gridItemSize}
      data-user-left-open={leftOpen ? 'true' : 'false'}
      data-user-right-open={rightOpen ? 'true' : 'false'}
      data-autoload-image-metadata={autoloadImageMetadata ? 'true' : 'false'}
      data-compare-order-mode={compareOrderMode}
      data-proxy-http-originals={proxyHttpOriginals ? 'true' : 'false'}
      data-query={query}
      data-sort-kind={folder.sort.kind}
      data-sort-key={folder.sort.key}
      data-sort-dir={folder.sort.dir}
      style={cssVars({
        '--grid-left': leftCol,
        '--grid-right': rightCol,
        '--overlay-left': overlayLeft,
        '--overlay-right': overlayRight,
        '--toolbar-h': toolbarHeight,
        '--mobile-drawer-h': mobileDrawerHeight,
      })}
    >
      <Toolbar
        rootRef={toolbarRef}
        viewerNameRef={setViewerNameSlot}
        focusSearchRef={focusSearchRef}
        onSearch={handleSearchChange}
        onSubmitSearch={submitSearch}
        viewerActive={!!viewer}
        onViewerActions={openViewerActions}
        viewerMenuOpen={ctx?.kind === 'viewer'}
        viewerPreview={presentedViewer?.preview}
        viewerPosition={shownPosition.scope === inspectorPresentationResetKey ? shownPosition.position : null}
        backLabel={viewer && viewerReturnsToImage() ? 'Back to previous image' : 'Back to grid'}
        onBack={closeViewer}
        zoom={currentZoom ?? (typeof requestedZoom === 'number' ? viewerZoom(1, requestedZoom / 100) : null)}
        onZoomPercentChange={setRequestedZoom}
        query={query}
        itemCount={gridPresentation.filteredCount ?? undefined}
        totalCount={gridPresentation.scopeTotal ?? undefined}
        sortSpec={folder.sort}
        pendingSort={folder.sortKey !== sortKey ? viewState.sort : undefined}
        tableOrder={hasImageColumns}
        metricKeys={analysis.metricKeys}
        metricDisplayNames={folder.metricDisplayNames}
        onSortChange={handleSortChange}
        similarityActive={!!presentedSimilarity}
        similarityPending={changingSimilarity}
        filterCount={activeFilterCount}
        onOpenFilters={openMetricsPanel}
        starsInFilter={starsInFilter}
        onToggleStarsIn={handleToggleStarsIn}
        onClearFilters={handleClearFilters}
        filtersOpen={filtersOpen}
        setFiltersOpen={setFiltersOpen}
        starCounts={starCounts}
        viewMode={viewMode}
        onViewMode={setViewMode}
        gridItemSize={gridItemSize}
        onGridItemSize={setGridItemSize}
        leftTool={leftTool}
        leftOpen={leftOpen}
        rightOpen={rightOpen}
        onToggleLeft={() => setLeftOpen(!leftOpen)}
        onToggleRight={() => setRightOpen(!rightOpen)}
        onRefreshRoot={refreshEnabled || headerRefreshBusy ? handleHeaderRefresh : undefined}
        refreshBusy={headerRefreshBusy}
        onPrevImage={() => handleNavigate(-1)}
        onNextImage={() => handleNavigate(1)}
        canPrevImage={canPrevImage}
        canNextImage={canNextImage}
        mobileSearchOpen={mobileSearchOpen}
        onMobileSearchOpenChange={setMobileSearchOpen}
        mobileDrawerOpen={mobileDrawerOpen}
        onMobileDrawerOpenChange={(open) => { closePanel(); setMobileDrawerOpen(open) }}
        settings={gallerySettings}
        navigation={{
          folder: folder.path !== '/' && !presentedSimilarity ? {
            name: getPathName(folder.path),
            path: folder.path,
            openParent: () => {
              const parent = getParentPath(folder.path)
              closePanel()
              openFolder(parent)
              if (parent === '/') focusGridCell(null)
            },
          } : undefined,
          onClearSelection: () => {
            setSelectedPaths([])
            focusGridTabStop()
          },
          selectionDisabled: gridBlocked,
          onGoToPosition: openPosition,
          onCompare: compareSelection,
        }}
        multiSelectMode={multiSelectMode}
        selectedCount={selectedPaths.length}
        onToggleMultiSelectMode={showSelect ? (() => setMultiSelectMode((prev) => !prev)) : undefined}
        syncIndicator={{
          state: indicatorState,
          viewerCount,
          syncStatus,
          readOnly: !persistenceEnabled,
          review: annotations.review,
          connectionLabel,
          lastEditedLabel,
          hasEdits,
          hasDraft,
          recentTouches: recentTouchesDisplay,
        }}
      />
      <div
        ref={browseShellRef}
        className="browse-shell"
      >
        {panel && <div className="sidebar-backdrop" onClick={closePanel} data-dismiss-overlay />}
        <SidebarPane title="Folders and tools" side="left" temporary={panel === 'left'} resize={leftResize} onClose={closePanel}>
          <LeftSidebar
            visible={showRail}
            leftTool={leftTool}
            contentOpen={showLeft}
            onToolChange={handleLeftToolChange}
            smartFolders={smartFolders}
            canSaveView={!similarityActive}
            hasSelection={selectedPaths.length > 0}
            resultCount={gridPresentation.filteredCount}
            current={visibleFolder}
            data={folder.data}
            initialRootCount={initialHealth.indexing?.scope === '/' && initialHealth.indexing.state === 'ready'
              ? initialHealth.indexing.total : undefined}
            onOpenFolder={(p) => { closePanel(); smartFolders.clearActiveView(); openFolder(p) }}
            onOpenFolderActions={openFolderActions}
            folderMenuPath={ctx?.kind === 'tree' ? ctx.payload.path : undefined}
            onPullRefreshFolders={refreshEnabled ? handlePullRefreshFolders : undefined}
            items={analysis.similarityPopulation ?? gridPresentation.ratingItems}
            {...analysis}
            onRetryMetrics={changingSimilarity ? undefined : metricsPopulation.retry}
            metricsPresentationResetKey={folder.key}
            metricsResultKey={folder.facets}
            derivedPresentationResetKey={sourceKey}
            derivedDraftResetKey={derivedDraftResetKey}
            derivedMetricBackendAuthoritative={!presentedSimilarity}
            derivedRankDisabledReason={derivedRankDisabledReason}
            sortedByScore={!viewerOrderFrozen && folder.sort.kind === 'metric' && folder.sort.dir === 'desc'
              && folder.sort.key === analysis.derivedMetric.key && folder.filterKey === filterKey}
            metricsSelection={analysis.metricsSelection}
            onSelectMetric={(key) => setViewState((prev) => ({ ...prev, selectedMetric: key }))}
            onApplyDerivedMetric={handleApplyDerivedMetric}
            onRankByDerivedMetric={handleRankByDerivedMetric}
            filters={viewState.filters}
            onChangeRange={handleMetricRange}
            onChangeCategoricalValues={handleCategoricalValues}
            onChangeFilters={handleFiltersChange}
            onMetricsFacetDemandAction={(action) => {
              if (action.type === 'select-categorical') {
                setViewState((previous) => ({ ...previous, selectedCategorical: action.key }))
              } else {
                handleMetricsFacetDemandAction(action)
              }
            }}
            onDerivedFacetFieldsChange={handleDerivedFacetFieldsChange}
            settings={gallerySettings}
          />
          {panel === 'left' && actionNotice}
        </SidebarPane>
        <main
          className="grid-shell col-start-2 row-start-2 relative overflow-hidden flex flex-col"
          data-browse-shell
          tabIndex={-1}
          data-overlay-inert={overlayActive ? 'true' : 'false'}
          data-browse-presentation-target={gridPresentation.targetKey ?? ''}
          data-browse-requested-target={gridPresentation.requestedTargetKey}
          data-browse-presentation-epoch={gridPresentation.epoch}
          data-browse-rating-counts={JSON.stringify(starCounts)}
          data-selected-paths={JSON.stringify(selectedPaths)}
          ref={(element) => element?.toggleAttribute('inert', overlayActive || Boolean(panel))}
          aria-hidden={overlayActive || Boolean(panel) || undefined}
        >
          <div aria-live="polite" aria-atomic="true" className="sr-only">
            {selectionNotice?.message ?? (selectedPaths.length ? `${selectedPaths.length} selected` : '')}
          </div>
          {(!presentedSimilarity || similarityError?.kind === 'unsupported') && (
            <h1 className="sr-only">{similarityError?.title || getPathName(folder.path) || 'All images'}</h1>
          )}
          <GridTopStack
            onReturnToGrid={focusGridTabStop}
            resultCount={selectedPaths.length ? gridPresentation.filteredCount : null}
            scopeTotal={gridPresentation.scopeTotal}
            onGoToPosition={openPosition}
            earlierImages={earlierImages}
            statusBarProps={{
              onRetrySelection: selectionFailed ? retryBrowse : undefined,
              resultsFailure: retryInView ? {
                retrying: gridPresentation.retained || isFetching || isLoadingMoreFolderItems,
                onRetry: () => { focusGridTabStop(); retryResults() },
              } : undefined,
              partialSelection: selectionNotice && {
                message: selectionNotice.message,
                onDismiss: () => {
                  selectionNotice.dismiss()
                  focusGridTabStop()
                },
              },
              indexing,
              updateCount: offViewPaths.length,
              onRevealOffView: () => {
                if (!offViewPaths.length) return
                openViewer(offViewPaths[0], offViewPaths)
                clearOffViewActivity()
              },
              onClearOffView: clearOffViewActivity,
              browserZoomPercent: visibleBrowserZoomPercent,
              onDismissBrowserZoomWarning: dismissBrowserZoomWarning,
              tableSourceWarning,
              derivedMetricWarning: gridStatus.kind === 'unsupported' && gridStatus.showCentered ? null : derivedMetricWarning,
              onDismissTableSourceWarning: tableSourceWarningKey
                ? () => setDismissedTableSourceWarning(tableSourceWarningKey)
                : undefined,
            }}
            actionFeedback={showActionOverlay ? null : notice}
            onDismissActionFeedback={dismissNotice}
            similarity={similarityError?.kind === 'unsupported' ? null : presentedSimilarity}
            similarityPending={!!presentedSimilarity !== !!similarityState}
            onAdjustSearch={adjustSimilaritySearch}
            onExitSimilarity={clearSimilarity}
            collapsedSearch={viewportWidth <= LAYOUT_BREAKPOINTS.phoneMax && !mobileSearchOpen
              && !presentedSimilarity && query.trim()
              ? { value: query, onClear: () => handleSearchChange('') }
              : undefined}
            filterChips={filterChips}
            onClearFilters={handleClearFilters}
          />
          <VirtualGrid
            order={gridPresentation.order}
            items={gridPresentation.items}
            imageLabel={imageLabel}
            media={gridPresentation.media}
            captionFields={captionFields}
            metricRail={gridPresentation.metricRailKey !== null ? {
              metricKey: gridPresentation.metricRailKey,
              metricLabel: getMetricDisplayName(gridPresentation.metricRailKey, folder.metricDisplayNames),
              sortDir: gridPresentation.metricRailSortDir,
              state: gridPresentation.metricRailState,
              histogram: gridPresentation.metricRailHistogram,
              populationComplete: metricsFilteredItemsComplete,
              onJumpToMetricValue,
              onRetry: () => { void metricRailFacetsQuery.refetch() },
            } : undefined}
            orderKey={gridOrderKey}
            jumpTarget={galleryJump.path}
            viewerPath={viewerRepeatFrom ? null : viewer}
            startAtTop={startAtTop}
            onGoToStart={earlierImages && !earlierImages.pending ? earlierImages.goToStart : undefined}
            previewResetToken={scopeSessionResetToken}
            interactionDisabled={gridBlocked}
            preloadThumbnails={preloadThumbnails && !overlayActive && !galleryJump.pending && query === requestedQuery}
            presentationPhase={gridPresentation.phase}
            proxyHttpOriginals={proxyHttpOriginals}
            previewFrame={previewFrame}
            selected={selectedPaths}
            range={range}
            comparisonOrder={comparePaths}
            restoreToSelectionToken={restoreGridToSelectionToken + ratingRestoreToken}
            targetSelection={selection.selectedPaths}
            restoreToTopAnchorToken={restoreToken}
            restoreToTopAnchor={resumePosition}
            multiSelectMode={multiSelectMode}
            onSelectionChange={selection.setSelectedPaths}
            onOpenViewer={openViewer}
            onCompare={compareSelection}
            onGoToPosition={openPosition}
            highlight={searching ? normalizedQ : ''}
            recentlyUpdated={highlightedPaths}
            onVisiblePathsChange={handleVisiblePathsChange}
            onPositionChange={query === requestedQuery ? handleGridPositionChange : undefined}
            syncScroll={syncScroll}
            suppressSelectionHighlight={overlayActive}
            viewMode={viewMode}
            targetCellSize={gridItemSize}
            compactCaptions={compactCaptions}
            ratingOrder={!presentedSimilarity && folder.sort.kind === 'builtin' && folder.sort.key === 'rating'}
            showMagnifier={showMagnifier}
            onContextMenuItem={(e, path) => {
              e.preventDefault()
              openGridActions(path, { x: e.clientX, y: e.clientY })
            }}
            onOpenItemActions={openGridActions}
            menuPath={ctx?.kind === 'grid' ? ctx.payload.triggerPath : undefined}
            scrollRef={gridScrollRef}
            gridStatus={columnIssue || retryInView || (!gridPresentation.retained && gridPresentation.phase === 'grace')
              ? { ...gridStatus, title: '', message: '' } : gridStatus}
            showUpdate={gridPresentation.retained && gridPresentation.phase === 'loading' && !columnIssue && !retryInView}
            recovery={recovery}
            filteredCount={gridPresentation.filteredCount ?? gridPresentation.items.length}
            onRetry={retryResults}
            hasMore={!gridPresentation.retained && gridPresentation.targetKey === browseTargetIdentity
              ? hasMoreFolderItems
              : false}
            isLoadingMore={!gridPresentation.retained && isLoadingMoreFolderItems}
            onLoadMore={viewer ? undefined : loadMoreFolderItems}
          />
        </main>
        <SidebarPane title="Inspector" side="right" temporary={panel === 'right'} resize={rightResize} onClose={closePanel}>
          {inspectorMounted && (
            <InspectorTool
              onClose={closeRightPanel}
              imageColumn={hasImageColumns ? activeColumn : null}
              columnIssue={showColumnInInspector ? columnIssue : null}
              similarityScores={presentedSimilarity?.scores}
              selectionBlocked={editsBlocked && !!(viewer || selectedPaths.length)}
              repeatFrom={overlayActive ? viewerRepeatFrom : gridBlocked ? undefined : selection.repeatFrom}
              waitForGallery={waitForGallery}
              projectionStatus={viewerProjection?.status}
              path={viewer ?? selectedPaths[0] ?? null}
              selectedPaths={viewerSelection ?? selectedPaths}
              gallerySelection={viewer || retainGallery ? null : selectedPaths}
              comparePaths={viewerSelection ?? comparePaths}
              presentedViewer={viewer ? presentedIdentity : undefined}
              onViewerStatus={setViewerInspector}
              onPendingRefreshChange={setPendingInspectorRefresh}
              items={inspectorItems}
              nextDetails={nextDetails}
              presentationScopeKey={viewer ? browsePresentationResetKey : folder.key}
              presentationResetKey={presentedInspectorKey}
              sourceKey={sourceKey}
              visible={showRight}
              canWrite={persistenceEnabled}
              sortSpec={presentedSimilarity ? undefined : folder.sort}
              metricDisplayNames={folder.metricDisplayNames}
              {...annotations.inspector}
              onFindSimilar={() => setSimilarityDialog({ path: viewer ?? selectedPaths[0] ?? null })}
              embeddingsAvailable={embeddingsAvailable}
              autoloadImageMetadata={autoloadImageMetadata}
              onDraftChange={setHasDraft}
              onActionStart={clearActionFeedback}
            />
          )}
          {panel === 'right' && actionNotice}
        </SidebarPane>
      </div>
      {!panel && actionNotice}
      {position && <PositionDialog {...position} />}
      <div role="status" className="rating-confirmation">{ratingNotice}</div>
      {similarityDialog && (
        <SimilarityModal
          embeddings={embeddings}
          rejected={embeddingsRejected}
          selectedPath={similarityDialog === 'adjust' ? selectedPaths[0] ?? null : similarityDialog.path}
          initialSearch={similarityDialog === 'adjust' ? adjustableSearch ?? undefined : undefined}
          embeddingsLoading={embeddingsLoading}
          embeddingsError={embeddingsError}
          onClose={closeSimilarityDialog}
          onSearch={async (request) => {
            const applied = await handleSimilaritySearch(request)
            if (!applied) return false
            closePanel()
            setMobileDrawerOpen(false)
            if (viewer) {
              resetViewerState()
              openGalleryFromViewer()
            }
            return true
          }}
        />
      )}
      {viewer && viewerIdentity && (
        <LazySurfaceBoundary
          resetKey={`viewer:${viewerIdentity}`}
          fallback={<OverlayFallback label="Image viewer" message="Viewer could not load." onClose={closeViewer} />}
        >
          <Viewer
            key={browsePresentationResetKey}
            identity={viewerIdentity}
            path={viewer}
            item={viewerItem ?? null}
            proxyHttpOriginals={proxyHttpOriginals}
            preview={previewFrame && previewSizeFor(viewerItem, previewFrame)}
            heldTarget={viewerRepeatFrom ? viewerPosition : undefined}
            onClose={closeViewer}
            onPresented={setPresentedViewer}
            columnRejected={!!columnIssue}
            columnNotice={dialogNotice}
            onImageActions={openViewerActions}
            onRate={annotations.rate}
            onRatingSkipped={annotations.skipRating}
            ratingNoticeVisible={!!ratingNotice}
            onGoToPosition={openPosition}
            nameSlot={showRight && viewerInspector?.hasFilename && !columnIssue ? null : viewerNameSlot}
            blocked={Boolean(panel) || !!similarityDialog}
            onZoomChange={setCurrentZoom}
            waitForPresentation={waitForGallery || waitForSelection || waitForViewerScore || (
              showRight && !viewerCurrent && !!viewerInspector && viewerInspector.readyFor !== viewerIdentity
            )}
            requestedZoomPercent={requestedZoom}
            onZoomRequestConsumed={()=> setRequestedZoom(null)}
            paging={viewerPaging}
            canPrev={canPrevImage}
            canNext={canNextImage}
            onNavigate={handleNavigate}
          />
        </LazySurfaceBoundary>
      )}
      {compareOpen && !compareEnabled && (
        <OverlayFallback
          label="Compare images"
          message={membershipError ?? 'Loading images…'}
          onClose={closeCompare}
          onRetry={membershipError && !unavailable ? retryResults : undefined}
          busy={membershipError === null}
        />
      )}
      {compareOpen && compareEnabled && (
        <CompareTool
          aItem={compareA}
          bItem={compareB}
          proxyHttpOriginals={proxyHttpOriginals}
          index={compareIndexClamped}
          total={compareItems.length}
          columnNotice={dialogNotice}
          canPrev={canComparePrev && !rejectedColumn}
          canNext={canCompareNext && !rejectedColumn}
          onNavigate={handleCompareNavigate}
          onClose={closeCompare}
        />
      )}
      {ctx && (
        <AppContextMenuItems
          ctx={ctx}
          folderOrder={browseQueryOptions}
          filteredView={searching || activeFilterCount > 0 || similarityActive}
          viewLink={viewLink}
          previousOrder={viewerOrderFrozen && !!shareView && (!!viewLink || !shareableView(viewState, query))}
          galleryItems={gridPresentation.items}
          imageHeading={imagePath && !selectedPaths.includes(imagePath) ? imageLabel(imagePath) : undefined}
          selectionOrder={comparePaths}
          selectedItems={selectedItems}
          itemDetailScope={presentedInspectorKey}
          targetBlocked={ctx.kind === 'grid' ? selectionBlocked : imageColumnBlocked}
          setCtx={setCtx}
          refreshEnabled={refreshEnabled}
          onRefreshFolder={refreshFolderPath}
          onOpenViewer={hasTouch || !showMagnifier ? openViewer : undefined}
          onGoToPosition={selectedPaths.length && gridPresentation.filteredCount !== 1 ? openPosition : undefined}
          onFindSimilar={embeddingsAvailable ? (path) => setSimilarityDialog({ path }) : undefined}
          onActionStart={clearActionFeedback}
          onActionError={reportActionError}
        />
      )}
    </div>
  )
}
