import { galleryPathLabel } from '../../lib/imageLabels'
import React, { Fragment, useImperativeHandle, useMemo, useCallback, useLayoutEffect, useRef, useState } from 'react'
import {
  DndContext, KeyboardSensor, PointerSensor, pointerWithin, useSensor, useSensors,
  type CollisionDetection, type DragEndEvent,
} from '@dnd-kit/core'
import { SortableContext, sortableKeyboardCoordinates, verticalListSortingStrategy } from '@dnd-kit/sortable'
import type { BrowseItemPayload, MetricDisplayNames, ScoreProjectionStatus, Sidecar, SortSpec } from '../../lib/types'
import MediaErrorMessage from '../../shared/ui/MediaErrorMessage'
import { isDerivedMetricKey } from '../../lib/metrics'
import { withAppliedScore } from '../metrics/model/derivedMetric'
import { copyToClipboard } from '../../shared/ui/toolbar/clipboard'
import {
  buildMetadataPathCopyPayload,
  buildJsonRenderNode,
  buildCompareMetadataMatrixFromNormalized,
  buildDisplayMetadataFromNormalized,
  compareImageLabel,
  hasPilInfoMetadata,
  normalizeMetadataRecord,
} from './model/metadataCompare'
import {
  isInspectorWidgetId,
  sanitizeInspectorWidgetOrder,
} from './model/inspectorWidgetOrder'
import {
  buildQuickViewRows,
  shouldShowQuickViewSection,
} from './model/quickViewFields'
import { useEditorInterruption } from './hooks/useEditorInterruption'
import { EmptyInspector } from './sections/EmptyInspector'
import { InspectorCopyFallback } from './sections/InspectorCopyFallback'
import { InspectorFilename } from './sections/InspectorFilename'
import './inspector.css'
import { INSPECTOR_WIDGETS, type InspectorWidgetContext } from './inspectorWidgets'
import { resolveCompareMetadataTargets } from './hooks/metadataRequestGuards'
import { NeighborDetails } from './NeighborDetails'
import { useInspectorCompareExport } from './hooks/useInspectorCompareExport'
import { useInspectorCompareMetadata } from './hooks/useInspectorCompareMetadata'
import { useInspectorSidecarWorkflow } from './hooks/useInspectorSidecarWorkflow'
import { useInspectorPresentation, type InspectorPresentationProps } from './hooks/useInspectorPresentation'
import { useInspectorScroll } from './hooks/useInspectorScroll'
import { useInspectorUiState } from './hooks/useInspectorUiState'

// The grip may travel a full section while the center of a tall card stays put.
// Keyboard sorting aligns the leading edge of the drag with the next section.
const sectionUnderGrip: CollisionDetection = (args) => {
  if (args.pointerCoordinates) return pointerWithin(args)
  const { active, collisionRect, droppableRects } = args
  const origin = droppableRects.get(active.id)
  const down = origin && collisionRect.top > origin.top
  const y = down ? collisionRect.bottom - 1 : collisionRect.top + 1
  return pointerWithin({ ...args, pointerCoordinates: { x: collisionRect.left + 1, y } })
}

export type InspectorRatingTarget = {
  paths: string[]
  items: BrowseItemPayload[]
  sidecar?: Sidecar
  ratingVisible: () => boolean
  reviewVisible: () => boolean
}

interface InspectorProps extends InspectorPresentationProps {
  path: string | null
  imageColumn?: string | null
  columnIssue?: { message: string; onRetry: () => void } | null
  similarityScores?: ReadonlyMap<string, number>
  selectedPaths?: string[]
  gallerySelection: string[] | null
  selectionBlocked?: boolean
  comparePaths?: string[]
  items?: BrowseItemPayload[]
  nextDetails?: BrowseItemPayload
  presentationScopeKey: string
  presentationResetKey?: string
  sourceKey: string
  visible?: boolean
  canWrite?: boolean
  ratingTarget: React.Ref<InspectorRatingTarget | null>
  onRate: InspectorWidgetContext['basicsProps']['onSelectStar']
  reviewPath: string | null
  onReviewed: () => void
  sortSpec?: SortSpec
  projectionStatus?: ScoreProjectionStatus
  metricDisplayNames?: MetricDisplayNames | null
  onFindSimilar?: () => void
  embeddingsAvailable?: boolean
  autoloadImageMetadata?: boolean
  onDraftChange?: (active: boolean) => void
  onActionStart?: () => void
}

const METRICS_PREVIEW_LIMIT = 12
const COMPARE_MATRIX_MAX_DEPTH = 8
const COMPARE_MATRIX_MAX_ARRAY = 80
const INSPECTOR_WIDGET_MAP = new Map(
  INSPECTOR_WIDGETS.map((widget) => [widget.id, widget] as const),
)

export default function Inspector({
  path,
  nextDetails,
  imageColumn,
  columnIssue,
  similarityScores,
  selectedPaths = [],
  gallerySelection,
  selectionBlocked = false,
  repeatFrom,
  waitForGallery,
  comparePaths,
  items = [],
  presentationScopeKey,
  presentationResetKey = 'default',
  sourceKey,
  visible = true,
  presentedViewer,
  onViewerStatus,
  onPendingRefreshChange,
  canWrite = false,
  ratingTarget,
  onRate,
  reviewPath,
  onReviewed,
  sortSpec,
  projectionStatus,
  metricDisplayNames,
  onFindSimilar,
  embeddingsAvailable = false,
  autoloadImageMetadata = true,
  onDraftChange,
  onActionStart,
}: InspectorProps) {
  const {
    presentation: settled,
    requestedIdentity,
    transitioning: presentationPending,
    sidecarRetrying,
    previewRetrying,
    metadataPending,
    showLoadingCopy,
    previewRef,
    previewStage,
    decodeTargetPreview,
    failTargetPreview,
    setTargetShowPilInfo,
    fetchTargetMetadata,
  } = useInspectorPresentation({
    path,
    selectedPaths,
    comparePaths: comparePaths ?? selectedPaths,
    items,
    similarityScore: path ? similarityScores?.get(path) : undefined,
    scopeKey: presentationScopeKey,
    resetKey: presentationResetKey,
    repeatFrom,
    waitForGallery,
    visible,
    autoloadMetadata: autoloadImageMetadata,
    presentedViewer,
    onViewerStatus,
    onPendingRefreshChange,
  })
  // A rejected column invalidates every section at once. Keep the source
  // check reachable while the obsolete image actions are unavailable.
  const presentation = columnIssue ? null : settled
  const transitioning = !columnIssue && (presentationPending || selectionBlocked)
  const presentedPath = presentation?.path ?? null
  const presentedSelectedPaths = presentation?.selectedPaths ?? []
  const presentedComparePaths = presentation?.comparePaths ?? presentedSelectedPaths
  const presentedItems = presentation?.items ?? []
  const data = presentation?.sidecar ?? undefined
  const enabled = !!presentedPath
  const selectedCount = presentedSelectedPaths.length
  const multi = selectedCount > 1
  const comparisonPathsKey = JSON.stringify(presentedComparePaths)

  // Get star from item list (optimistic local value) or sidecar
  const presentedRow = useMemo(
    () => presentedItems.find((i) => i.path === presentedPath),
    [presentedItems, presentedPath],
  )
  const itemStarFromList = presentedRow?.star


  const compareTargets = useMemo(
    () => resolveCompareMetadataTargets(selectedCount >= 2, presentedComparePaths),
    [selectedCount, comparisonPathsKey],
  )
  const metadataCompareAvailable = compareTargets.paths.length >= 2
  const {
    sectionOrder,
    reorderSectionOrder,
    metadataCompareReady,
    openSections,
    toggleQuickViewSection,
    toggleOverviewSection,
    toggleCompareSection,
    toggleBasicsSection,
    toggleMetadataSection,
    toggleNotesSection,
    quickViewCustomPaths,
    quickViewCustomPathsDraft,
    quickViewCustomPathsError,
    setQuickViewCustomPathsDraft,
    saveQuickViewCustomPaths,
    quickViewCopiedRowId,
    markQuickViewValueCopied,
    metricsExpanded,
    toggleMetricsExpanded,
    copiedField,
    markInfoCopied,
    metaCopied,
    markMetadataCopied,
    metaValueCopiedPath,
    markMetadataValueCopied,
  } = useInspectorUiState({
    path: presentedPath,
    canWrite,
    feedbackContextKey: presentation
      ? `${presentationResetKey}\n${presentation.identity}`
      : null,
    metadataCompareAvailable,
    autoloadMetadataCompare: autoloadImageMetadata,
  })
  const {
    pendingStar, mixedRatings, ratingReview, retry, discard, notesState,
  } = useInspectorSidecarWorkflow({
    path: presentedPath,
    selectedPaths: presentedSelectedPaths,
    items: presentedItems,
    scopeKey: presentationScopeKey,
    resetKey: presentationResetKey,
    sourceKey,
    multi,
    sidecar: data,
    onDraftChange,
    onActionStart,
  })
  const star = pendingStar !== undefined ? pendingStar : itemStarFromList ?? data?.star ?? null
  const [inlineReviewPath, setInlineReviewPath] = useState<string | null>(null)
  const { onEditorRemoved, editNotice } = useEditorInterruption(visible)

  const metaRaw = presentation?.metadata.raw ?? null
  const metaError = presentation?.metadata.error ?? null
  const metaState = presentation?.metadata.state ?? (metadataPending ? 'loading' : 'idle')
  const showPilInfo = presentation?.metadata.showPilInfo ?? false

  const {
    compareMetaState,
    compareMetaPending,
    showCompareLoadingCopy,
    compareMetaError,
    compareMetaByPath,
    presentedCompareTargets,
    compareIncludePilInfo,
    setCompareIncludePilInfo,
    reloadCompareMetadata,
  } = useInspectorCompareMetadata({
    compareReady: metadataCompareReady,
    targets: compareTargets,
    selectedPaths,
    scopeKey: presentationScopeKey,
    requestKey: presentationResetKey,
    waitForGallery,
    enabled: visible,
  })

  const {
    compareExportLabelsText,
    compareExportEmbedMetadata,
    compareExportReverseOrder,
    compareExportHighQualityGif,
    compareExportMode,
    compareExportError,
    compareExportBusy,
    handleCompareExportLabelsTextChange,
    handleCompareExportEmbedMetadataChange,
    handleCompareExportReverseOrderChange,
    handleCompareExportHighQualityGifChange,
    runComparisonExport,
  } = useInspectorCompareExport({
    selectedPaths: presentedComparePaths,
    gallerySelection,
    scopeKey: presentationScopeKey,
    presentationPending,
    onActionStart,
  })

  const selectedItems = useMemo(() => {
    const selectedPathSet = new Set(presentedSelectedPaths)
    return presentedItems.filter((i) => selectedPathSet.has(i.path))
  }, [presentedItems, presentedSelectedPaths])

  const totalSize = useMemo(
    () => selectedItems.reduce((acc, it) => acc + (it.size || 0), 0),
    [selectedItems],
  )

  const filename = presentedPath ? galleryPathLabel(presentedPath) : ''
  const scoreKey = Object.keys(metricDisplayNames ?? {}).find(isDerivedMetricKey)
  const currentItem = useMemo(() => {
    if (!presentation?.item) return presentedRow ?? null
    return withAppliedScore(presentation.item, presentedRow, scoreKey)
  }, [presentation?.item, presentedRow, scoreKey])
  const sourceValue = useMemo(() => {
    if (!presentedPath) return ''
    return currentItem?.source ?? presentedPath
  }, [currentItem, presentedPath])

  const metaRawText = useMemo(() => {
    if (!metaRaw) return ''
    try {
      return JSON.stringify(metaRaw, null, 1)
    } catch {
      return ''
    }
  }, [metaRaw])

  const normalizedMetaRaw = useMemo(() => normalizeMetadataRecord(metaRaw), [metaRaw])

  const metaDisplayValue = useMemo(() => {
    // File-only images have a single disclosure. Keep its content mounted
    // so reopening preserves the reader's scroll position and resized height.
    return buildDisplayMetadataFromNormalized(normalizedMetaRaw, showPilInfo)
      ?? buildDisplayMetadataFromNormalized(normalizedMetaRaw, true)
  }, [normalizedMetaRaw, showPilInfo])
  const quickViewRows = useMemo(
    () => buildQuickViewRows(metaRaw, quickViewCustomPaths, metaState === 'error'),
    [metaRaw, metaState, quickViewCustomPaths],
  )
  const quickViewVisible = useMemo(
    () => shouldShowQuickViewSection({
      multi,
      autoloadMetadata: autoloadImageMetadata,
      meta: metaRaw,
    }),
    [autoloadImageMetadata, metaRaw, multi],
  )
  const quickViewReserved = !multi && autoloadImageMetadata && metaState === 'error'

  const compareColumns = useMemo(
    () => presentedCompareTargets.paths.map((comparePath) => ({
      path: comparePath,
      label: compareImageLabel(comparePath, presentedCompareTargets.paths),
    })),
    [presentedCompareTargets.paths],
  )

  const normalizedCompareMatrixInputs = useMemo(
    () => compareColumns.map((column) => ({
      path: column.path,
      label: column.label,
      normalizedMeta: normalizeMetadataRecord(compareMetaByPath[column.path] ?? null),
    })),
    [compareColumns, compareMetaByPath],
  )

  const copyIdentity = visible && !transitioning && presentation?.identity === requestedIdentity
    ? requestedIdentity : null
  const copyTrigger = useRef<HTMLElement | null>(null)
  const [manualCopy, setManualCopy] = useState<{ text: string; trigger: HTMLElement } | null>(null)
  const pendingCopy = useRef<{ text: string; write: Promise<boolean> } | null>(null)
  // A clipboard write can outlive a round trip to a different selection.
  useLayoutEffect(() => {
    setManualCopy(null)
    return () => {
      pendingCopy.current = null
      copyTrigger.current = null
    }
  }, [copyIdentity, presentationResetKey])
  const copyText = useCallback(async (text: string, onCopied: () => void, isCurrent?: () => boolean) => {
    const trigger = copyTrigger.current
    if (!copyIdentity || !text || !trigger) return
    const focus = document.activeElement
    const previous = pendingCopy.current
    const write = previous?.text === text ? previous.write : copyToClipboard(text)
    const request = { text, write }
    pendingCopy.current = request
    if (write !== previous?.write) onActionStart?.()
    const copied = await write
    if (pendingCopy.current !== request) return
    pendingCopy.current = null
    if (!trigger.isConnected || (isCurrent && !isCurrent())) return
    // Never steal focus back from an editor after a delayed denial.
    if (copied) onCopied()
    else if (focus === document.activeElement && trigger === copyTrigger.current) {
      setManualCopy({ text, trigger })
    }
  }, [copyIdentity, onActionStart])

  const metaDisplayNode = useMemo(
    () => !multi && metaDisplayValue ? buildJsonRenderNode(metaDisplayValue) : null,
    [multi, metaDisplayValue],
  )
  const copyMetadata = () => { void copyText(metaRawText, markMetadataCopied) }
  const copyMetadataValue = useCallback((pathLabel: string, value: string) => {
    void copyText(value, () => markMetadataValueCopied(pathLabel))
  }, [copyText, markMetadataValueCopied])
  const handleCopyQuickViewValue = useCallback((rowId: string, value: string) => {
    void copyText(value, () => markQuickViewValueCopied(rowId))
  }, [copyText, markQuickViewValueCopied])

  const handleMetaPathCopy = useCallback((path: Array<string | number>) => {
    if (!metaDisplayValue) return
    const payload = buildMetadataPathCopyPayload(metaDisplayValue, path)
    copyMetadataValue(payload.pathLabel, payload.copyText)
  }, [metaDisplayValue, copyMetadataValue])

  const hasPilInfo = hasPilInfoMetadata(metaRaw)
  let metaContent = 'Metadata not loaded yet.'
  if (metaState === 'loaded') {
    metaContent = 'No embedded metadata'
  }
  if (metaState === 'loading' || (metaState === 'idle' && metadataPending && !transitioning)) {
    metaContent = ''
  } else if (metaState === 'error' && metaError) {
    metaContent = metaError
  }
  const metadataLoading = metaState === 'loading' || (metadataPending && !transitioning)
  const metaLoaded = metaState === 'loaded' && !!metaRawText
  const metaHeightClass = metaDisplayNode || (autoloadImageMetadata && !metaLoaded) ? 'h-32' : 'h-10'
  let metadataActionLabel = metaState === 'error' ? 'Retry' : 'Load metadata'
  if (metaLoaded) {
    metadataActionLabel = metaCopied ? 'Copied' : 'Copy all'
  }
  const metadataActionAriaLabel = metaLoaded && !metaCopied ? 'Copy all metadata' : metadataActionLabel
  const handleMetadataAction = metaLoaded ? copyMetadata : fetchTargetMetadata

  const compareMatrix = useMemo(() => {
    if (compareMetaState !== 'loaded') return null
    return buildCompareMetadataMatrixFromNormalized(normalizedCompareMatrixInputs, {
      includePilInfo: compareIncludePilInfo,
      maxDepth: COMPARE_MATRIX_MAX_DEPTH,
      maxArray: COMPARE_MATRIX_MAX_ARRAY,
    })
  }, [compareMetaState, normalizedCompareMatrixInputs, compareIncludePilInfo])

  const copyInfo = useCallback((key: string, text: string, isCurrent?: () => boolean) => {
    void copyText(text, () => markInfoCopied(key), isCurrent)
  }, [copyText, markInfoCopied])

  const handleToggleShowPilInfo = useCallback(() => {
    setTargetShowPilInfo((prev) => !prev)
  }, [setTargetShowPilInfo])
  const handleToggleCompareIncludePilInfo = useCallback(() => {
    setCompareIncludePilInfo((prev) => !prev)
  }, [setCompareIncludePilInfo])
  const handleComparisonExport = useCallback((outputFormat: 'png' | 'gif') => {
    void runComparisonExport(outputFormat)
  }, [runComparisonExport])
  const sectionOrderSensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 6 },
    }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const handleSectionDragEnd = useCallback((event: DragEndEvent) => {
    const activeId = event.active.id
    const overId = event.over?.id
    if (typeof activeId !== 'string' || typeof overId !== 'string') return
    if (!isInspectorWidgetId(activeId) || !isInspectorWidgetId(overId)) return
    reorderSectionOrder(activeId, overId)
  }, [reorderSectionOrder])

  const widgetContext: InspectorWidgetContext = {
    multi,
    metadataCompareAvailable,
    quickViewVisible,
    quickViewReserved,
    quickViewProps: {
      open: openSections.quickView,
      onToggle: toggleQuickViewSection,
      sortableId: 'quickView',
      sortableEnabled: true,
      rows: quickViewRows,
      quickViewCopiedRowId,
      onCopyQuickViewValue: handleCopyQuickViewValue,
      quickViewCustomPathsDraft,
      onQuickViewCustomPathsDraftChange: setQuickViewCustomPathsDraft,
      onSaveQuickViewCustomPaths: quickViewCustomPathsDraft !== quickViewCustomPaths.join('\n')
        ? saveQuickViewCustomPaths : undefined,
      quickViewCustomPathsError,
      statusMessage: metaState === 'error' ? (metaError ?? 'Metadata unavailable.') : null,
    },
    overviewProps: {
      open: openSections.overview,
      onToggle: toggleOverviewSection,
      sortableId: 'overview',
      sortableEnabled: true,
      selectedCount,
      totalSize,
      compareExportLabelsText,
      onCompareExportLabelsTextChange: handleCompareExportLabelsTextChange,
      compareExportEmbedMetadata,
      onCompareExportEmbedMetadataChange: handleCompareExportEmbedMetadataChange,
      compareExportReverseOrder,
      onCompareExportReverseOrderChange: handleCompareExportReverseOrderChange,
      compareExportHighQualityGif,
      onCompareExportHighQualityGifChange: handleCompareExportHighQualityGifChange,
      compareExportBusy,
      compareExportMode,
      onComparisonExport: handleComparisonExport,
      compareExportError,
    },
    compareMetadataProps: {
      open: openSections.compare,
      onToggle: toggleCompareSection,
      sortableId: 'compareMetadata',
      sortableEnabled: true,
      compareMetaState,
      compareMetaPending,
      showCompareLoadingCopy,
      compareMetaError,
      compareColumns,
      hasPilInfo: compareColumns.some(({ path }) => hasPilInfoMetadata(compareMetaByPath[path] ?? null)),
      compareIncludePilInfo,
      onToggleCompareIncludePilInfo: handleToggleCompareIncludePilInfo,
      onReload: reloadCompareMetadata,
      compareCopiedPath: metaValueCopiedPath,
      onCopyCompareValue: copyMetadataValue,
      compareMatrix,
      compareSelectionTruncatedCount: presentedCompareTargets.truncatedCount,
    },
    basicsProps: {
      open: openSections.basics,
      onToggle: toggleBasicsSection,
      sortableId: 'basics',
      sortableEnabled: true,
      multi,
      star: mixedRatings ? null : star,
      mixedRatings,
      ratingUnavailable: !multi && !!presentation?.sidecarError && itemStarFromList === undefined,
      onSelectStar: onRate,
      readDecision: () => [star, ...notesState.readDecision()],
      ratingReview,
      onReviewEdits: notesState.showConflictBanner ? () => setInlineReviewPath(presentedPath) : undefined,
      onApplyConflict: retry,
      onKeepTheirs: discard,
      currentItem,
      sourceValue,
      imageColumn,
      similarityScore: presentation?.similarityScore,
      // Only the presented projection can confirm that a score is missing.
      // An unprojected key or a detail response alone cannot.
      activeMetric: sortSpec?.kind === 'metric' ? {
        key: sortSpec.key,
        missing: presentedRow?.metrics?.[sortSpec.key] === null,
      } : undefined,
      scoreProjection: scoreKey && projectionStatus && presentedPath === path
        ? { key: scoreKey, status: projectionStatus }
        : undefined,
      metricDisplayNames,
      copiedField,
      onCopyInfo: copyInfo,
      metricsExpanded,
      onToggleMetricsExpanded: toggleMetricsExpanded,
      metricsPreviewLimit: METRICS_PREVIEW_LIMIT,
      tableFields: data?.table_fields ?? null,
      statusMessage: presentation?.itemError ?? null,
      controlsDisabled: transitioning,
      onFindSimilar,
      canWrite,
      canFindSimilar: embeddingsAvailable && selectedCount === 1,
    },
    metadataProps: {
      open: openSections.metadata,
      onToggle: toggleMetadataSection,
      sortableId: 'metadata',
      sortableEnabled: true,
      metadataLoading,
      metadataActionLabel,
      metadataActionAriaLabel,
      onMetadataAction: handleMetadataAction,
      metadataActionDisabled: !presentedPath || transitioning,
      hasPilInfo,
      showPilInfo,
      onToggleShowPilInfo: handleToggleShowPilInfo,
      metaValueCopiedPath,
      metaHeightClass,
      metaLoaded,
      metaDisplayNode,
      metaContent,
      metaError,
      onMetaPathCopy: handleMetaPathCopy,
    },
    notesProps: {
      ...notesState,
      onEditorRemoved,
      open: openSections.notes,
      onToggle: toggleNotesSection,
      sortableId: 'notes',
      sortableEnabled: true,
      multi,
      onApplyConflict: retry,
      onKeepTheirs: discard,
      readOnly: !canWrite,
      copiedField,
      onCopyInfo: copyInfo,
      disabled: transitioning || !!presentation?.sidecarError,
      retryingLoad: sidecarRetrying,
      statusMessage: presentation?.sidecarError ?? null,
    },
  }
  const orderedVisibleWidgets = useMemo(() => {
    const orderedIds = sanitizeInspectorWidgetOrder(sectionOrder)
    return orderedIds
      .map((widgetId) => INSPECTOR_WIDGET_MAP.get(widgetId))
      .filter((widget): widget is (typeof INSPECTOR_WIDGETS)[number] => !!widget)
      .filter((widget) => widget.isVisible(widgetContext))
  }, [sectionOrder, widgetContext])
  const visibleWidgetIds = useMemo(
    () => orderedVisibleWidgets.map((widget) => widget.id),
    [orderedVisibleWidgets],
  )

  const panelRef = useInspectorScroll(
    visible, path && !columnIssue ? presentationScopeKey : null, presentedPath, presentedViewer !== undefined,
  )
  const retryPreview = presentation?.preview.status === 'error' ? presentation.preview.retry : null
  const previewRetryFocus = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (retryPreview) return
    if (presentedPath && presentedPath === previewRetryFocus.current && document.activeElement === document.body) {
      panelRef.current?.querySelector<HTMLElement>('.inspector-preview-card [tabindex]')?.focus({ preventScroll: true })
    }
    previewRetryFocus.current = null
  }, [retryPreview, presentedPath])

  useLayoutEffect(() => {
    if (!transitioning && visible) return
    const activeElement = document.activeElement
    if (activeElement instanceof HTMLElement && panelRef.current?.contains(activeElement)) activeElement.blur()
  }, [transitioning, visible])

  useImperativeHandle(ratingTarget, () => {
    if (!visible || !canWrite || transitioning || !presentedPath) return null
    function inView(selector: string) {
      const row = panelRef.current?.querySelector(selector)?.getBoundingClientRect()
      const panel = panelRef.current?.getBoundingClientRect()
      return !!(row?.height && panel && row.top >= panel.top && row.bottom <= panel.bottom)
    }
    return {
      paths: multi ? presentedSelectedPaths : [presentedPath],
      items: presentedItems,
      sidecar: data,
      ratingVisible: () => inView('.rating-slot'),
      reviewVisible: () => inView('.notes-conflict, .rating-conflict'),
    }
  })

  const pendingReviewScroll = useRef<number | null>(null)
  useLayoutEffect(() => {
    const target = reviewPath ?? inlineReviewPath
    if (!target || !visible || transitioning) return
    if (presentedSelectedPaths.includes(target)) {
      const notes = notesState.showConflictBanner
      if (notes && !openSections.notes) return toggleNotesSection()
      if (ratingReview && !openSections.basics) return toggleBasicsSection()
      // Focusing just the values can strand both decisions below the fold.
      const controls = panelRef.current?.querySelector(notes ? '.notes-conflict' : '.rating-conflict')
      controls?.scrollIntoView({ block: 'center', inline: 'nearest' })
      controls?.querySelector<HTMLElement>(notes ? '[role="region"]' : 'button')?.focus({ preventScroll: true })
      pendingReviewScroll.current = compareMetaPending ? panelRef.current?.scrollTop ?? null : null
    }
    if (inlineReviewPath) setInlineReviewPath(null)
    if (reviewPath) onReviewed()
  }, [reviewPath, inlineReviewPath, visible, transitioning, presentedSelectedPaths, notesState.showConflictBanner,
    ratingReview, openSections, toggleNotesSection, toggleBasicsSection, onReviewed, compareMetaPending])

  useLayoutEffect(() => {
    if (compareMetaPending) return
    // A newly loaded matrix can push both decisions below the fold.
    // Respect a user who has since scrolled or moved focus elsewhere.
    const top = pendingReviewScroll.current
    pendingReviewScroll.current = null
    const panel = panelRef.current
    if (panel && panel.scrollTop === top) {
      panel.querySelector('.notes-conflict:focus-within, .rating-conflict:focus-within')
        ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }, [compareMetaPending])

  const panelProps = {
    ref: panelRef,
    // A pointer click does not focus buttons in every browser.
    onClickCapture: (event: React.MouseEvent) => {
      copyTrigger.current = event.target instanceof Element
        ? event.target.closest<HTMLElement>('button, [role="button"]') : null
    },
    hidden: !visible,
    // Remove inert before child layout effects restore editor focus. On a
    // first load there are no retained controls, just an accessible status.
    inert: (transitioning && enabled) || !visible ? '' : undefined,
    'aria-hidden': !visible || undefined,
    'aria-busy': transitioning || undefined,
    'data-inspector-panel': true,
    'data-inspector-path': presentedPath ?? '',
    'data-inspector-requested-path': path ?? '',
    'data-inspector-presented-path': presentedPath ?? '',
    'data-inspector-requested-identity': requestedIdentity ?? '',
    'data-inspector-presented-identity': presentation?.identity ?? '',
    'data-inspector-requested-reset-key': presentationResetKey,
    'data-inspector-presented-reset-key': presentation?.resetKey ?? '',
    'data-inspector-item-notes': presentation?.item?.notes ?? '',
    'data-inspector-transitioning': transitioning ? 'true' : 'false',
    'data-inspector-metadata-state': metaState,
    'data-inspector-item-state': presentation?.itemError ? 'error' : 'ready',
    'data-inspector-sidecar-state': presentation?.sidecarError ? 'error' : 'ready',
    'data-inspector-section-order': JSON.stringify(sectionOrder),
    'data-inspector-quick-view-paths': JSON.stringify(quickViewCustomPaths),
    'data-inspector-export-reverse': compareExportReverseOrder ? 'true' : 'false',
    'data-inspector-export-high-quality': compareExportHighQualityGif ? 'true' : 'false',
  } as const

  const panel = (
    <div className="app-right-panel inspector-panel col-start-3 row-start-2 border-l border-border bg-panel overflow-auto scrollbar-thin relative" {...panelProps}>
      {manualCopy && <InspectorCopyFallback {...manualCopy} onDismiss={() => setManualCopy(null)} />}
      {!path && !enabled && <EmptyInspector />}
      {path && columnIssue && (
        <div className="p-3 text-sm space-y-2">
          <div role="alert">{columnIssue.message}</div>
          <button type="button" className="btn btn-sm" onClick={columnIssue.onRetry}>Retry</button>
        </div>
      )}
      <div className="inspector-preview-shell" hidden={!enabled || multi}>
        <div className="inspector-preview-title">
          <InspectorFilename
            filename={filename}
            path={presentedPath}
            copied={copiedField === 'imagePath'}
            onCopy={(path) => copyInfo('imagePath', path)}
          />
        </div>
        <div
          className="inspector-preview-card relative overflow-hidden select-none"
          data-preview-state={presentation?.preview.status ?? 'idle'}
        >
          {presentation?.preview.status === 'ready' && (
            <img
              ref={previewRef}
              key={presentation.preview.url}
              src={presentation.preview.url}
              alt={filename}
              tabIndex={-1}
              className="inspector-preview-image block"
              data-preview-path={presentedPath ?? ''}
            />
          )}
          {previewStage && previewStage.url !== (
            presentation?.preview.status === 'ready' ? presentation.preview.url : null
          ) && (
            <img
              key={previewStage.url}
              src={previewStage.url}
              alt=""
              aria-hidden="true"
              className="absolute inset-0 invisible h-full w-full"
              data-preview-candidate-path={previewStage.path}
              onLoad={(event) => decodeTargetPreview(event.currentTarget, previewStage)}
              onError={() => failTargetPreview(previewStage)}
            />
          )}
          {presentation?.preview.status === 'error' && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-3 text-center text-[11px] text-danger">
              <MediaErrorMessage className="inspector-preview-error" role="status">
                {presentation.preview.message}
              </MediaErrorMessage>
              {retryPreview && (
                <button
                  type="button"
                  className="btn btn-sm shrink-0"
                  aria-disabled={previewRetrying || undefined}
                  aria-busy={previewRetrying || undefined}
                  onFocus={() => { previewRetryFocus.current = presentedPath }}
                  onBlur={() => { previewRetryFocus.current = null }}
                  onKeyDown={(event) => {
                    if (event.repeat && event.key === 'Enter') event.preventDefault()
                  }}
                  onClick={(event) => {
                    if (!previewRetrying && event.detail <= 1) retryPreview()
                  }}
                >
                  Retry preview
                </button>
              )}
            </div>
          )}
        </div>
      </div>
      {enabled && (
        <DndContext
          sensors={sectionOrderSensors}
          collisionDetection={sectionUnderGrip}
          onDragEnd={handleSectionDragEnd}
        >
          <SortableContext items={visibleWidgetIds} strategy={verticalListSortingStrategy}>
            {orderedVisibleWidgets.map((widget) => (
              <Fragment key={widget.id}>{widget.render(widgetContext)}</Fragment>
            ))}
          </SortableContext>
        </DndContext>
      )}
    </div>
  )
  // Keep progress outside both the inert snapshot and its scrolling area.
  return (
    <>
      {panel}
      {visible && presentedViewer && !columnIssue && (
        <NeighborDetails
          key={presentationResetKey}
          scope={presentationResetKey}
          path={path}
          next={nextDetails}
          metadata={autoloadImageMetadata}
        />
      )}
      <div role="status" className="inspector-progress" hidden={!visible}>
        {path && !columnIssue && showLoadingCopy && (metadataPending ? 'Loading metadata…' : 'Loading details…')}
      </div>
      {editNotice}
    </>
  )
}
