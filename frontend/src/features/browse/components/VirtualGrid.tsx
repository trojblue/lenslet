import React, { useRef, useState, useEffect, useLayoutEffect, useMemo, useCallback } from 'react'
import { createPortal, flushSync } from 'react-dom'
import type { BrowseItemPayload, ContextMenuAnchor, ViewMode } from '../../../lib/types'
import VirtualGridRows from './VirtualGridRows'
import { metricCaptionName, type CaptionOrder } from './GalleryCell'
import { galleryScorePrecision } from '../model/metricRail'
import MetricRailSlot, { type MetricRailSettings } from './MetricScrollbar'
import { api } from '../../../api/client'
import { thumbCache } from '../../../lib/blobCache'
import { markFirstGridItemVisible, markFirstThumbnailRendered, waitingForGrid } from '../../../lib/browseHotpath'
import { cssVars } from '../../../lib/cssVars'
import {
  hasActiveShortcutPopup, hasShortcutModifier, isKeyboardControlTarget, platformModifier, ratingShortcutValue,
} from '../../../lib/keyboard'
import { getVisibleViewportBounds } from '../../../lib/menuPosition'
import type { ImageLabel } from '../../../lib/imageLabels'
import { FilenameText } from '../../../shared/ui/FilenameText'
import { useVirtualGrid } from '../hooks/useVirtualGrid'
import { useNearbyThumbnails } from '../hooks/useNearbyThumbnails'
import { useGridReflow } from '../hooks/useGridReflow'
import { gridScrollTop, MAX_GRID_HEIGHT, setGridScrollTop } from '../model/gridScroll'
import { getRevealViewport } from '../model/virtualGridLayout'
import { PreparedThumbnails, usePrepareGridMedia, type GridMedia } from '../hooks/useGridMedia'
import { getGridRestoreTop, type GridOrder } from '../model/gridMediaWindow'
import { useHoverPreviewDismiss } from '../hooks/useHoverPreviewDismiss'
import {
  findVisibleGridCell, gridCell, gridCellPath, gridNeighbors, isGridCellPending, KEYBOARD_FOCUS, restoreGridFocusAfterLayout,
} from '../model/gridFocus'
import { getGridNavigationIndex } from '../model/gridNavigation'
import { gridSelectionChange, type GridRange, type GridGesture } from '../model/gridSelection'
import {
  HOVER_PREVIEW_CAPTION_HEIGHT_PX,
  HoverPreviewRequestController,
  getHoverPreviewPosition,
  getHoverPreviewSurfaceSize,
  type HoverPreviewSurfaceSize,
} from '../model/hoverPreview'
import { getDemandThumbPaths } from '../model/virtualGridPrefetch'
import {
  collectVisiblePaths,
  trackViewportPhotos,
  getRestoreScrollTopForPath,
  type GridScrollAnchor,
} from '../model/virtualGridSession'
import { cancelPendingScrollAnimationFrame } from '../model/virtualGridScrollLifecycle'
import { LongPressController } from '../../../lib/touch'
import { shouldOpenOnTap } from '../../../lib/mobileSelection'
import { directOriginalImageUrl } from '../../media/originalImageResource'
import { discardFailedImage } from '../../media/useDisplayImage'
import type { Size } from '../../../lib/imageTransform'
import { previewSizeFor } from '../../../lib/previewSize'
import { useLatestRef } from '../../../shared/hooks/useLatestRef'
import {
  mediaErrorSummary,
  type MediaResourceError,
} from '../../../lib/mediaResourceState'
import { decodeThumbnailBeforeReveal } from '../model/thumbnailReveal'
import { GRID_ITEM_SIZE_CONTRACT } from '../../../lib/gridItemSize'

const GAP = 10

const DEFAULT_ASPECT = { w: 4, h: 3 }
const PREVIEW_DELAY_MS = 350

// A browser minimum font size can enlarge a line without changing the grid's
// width. Measure once per grid so the decoded window and visible rows agree.
function useCaptionHeight(compact: boolean) {
  const ref = useRef<HTMLSpanElement>(null)
  const [height, setHeight] = useState(compact ? 24 : 37)
  useLayoutEffect(() => {
    const caption = ref.current
    if (!caption) return
    let measured = caption.offsetHeight
    if (measured) setHeight(measured)
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.round(entry.contentRect.height)
      if (!next || next === measured) return
      measured = next
      flushSync(() => setHeight(next))
    })
    observer.observe(caption)
    return () => observer.disconnect()
  }, [compact])
  return { ref, height }
}

type VirtualGridStatus = {
  kind: 'ready' | 'loading' | 'updating' | 'empty' | 'failed' | 'unsupported'
  title: string
  message: string
  showCentered: boolean
}

function arePathSetsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const value of a) {
    if (!b.has(value)) return false
  }
  return true
}

function toLongPressEvent(ev: React.PointerEvent<HTMLDivElement>) {
  return {
    pointerId: ev.pointerId,
    pointerType: ev.pointerType,
    clientX: ev.clientX,
    clientY: ev.clientY,
    isPrimary: ev.isPrimary,
  }
}

// After rating or sorting, resume on the photo beside the docked tool.
// Other controls, including a temporary pane, keep their own keys.
function gridAnchorFromTool(event: KeyboardEvent, grid: HTMLElement, path: string) {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Escape') return
  if (event.shiftKey || hasShortcutModifier(event) || event.keyCode === 229) return
  const button = event.target
  if (!(button instanceof HTMLButtonElement) || button !== document.activeElement || button.disabled
    || !button.closest('[data-temporary="false"]') || button.closest('[inert]')) return
  if (!button.matches('[data-viewer-step][data-sorted]')) {
    const panel = button.closest<HTMLElement>('[data-inspector-panel]')
    if (!button.matches('[data-image-rating] [aria-pressed]') || panel?.dataset.inspectorPresentedPath !== path) return
  }
  const cell = findVisibleGridCell(grid, 'selection')
  if (cell && gridCellPath(cell) === path && !cell.closest('[inert]') && !isGridCellPending(cell)) return cell
}

interface VirtualGridProps {
  order: GridOrder
  media?: GridMedia
  metricRail?: MetricRailSettings
  captionFields?: readonly { label: string }[]
  imageLabel: ImageLabel
  orderKey?: string
  jumpTarget?: string | null
  viewerPath?: string | null
  startAtTop?: boolean
  onGoToStart?: () => void
  items: BrowseItemPayload[]
  previewResetToken?: number
  interactionDisabled?: boolean
  presentationPhase?: 'steady' | 'grace' | 'loading'
  selected: string[]
  range?: GridRange
  comparisonOrder: readonly string[]
  restoreToSelectionToken?: number
  targetSelection: readonly string[]
  restoreToTopAnchorToken?: number
  restoreToTopAnchor?: GridScrollAnchor | null
  multiSelectMode?: boolean
  compactCaptions?: boolean
  ratingOrder?: boolean
  showMagnifier?: boolean
  preloadThumbnails?: boolean
  onSelectionChange: (paths: string[], range: GridRange, repeating?: boolean) => void
  onOpenViewer: (path: string) => void
  onCompare?: () => void
  onGoToPosition?: () => void
  onContextMenuItem?: (e: React.MouseEvent, path: string) => void
  onOpenItemActions?: (path: string, anchor: ContextMenuAnchor) => void
  menuPath?: string
  highlight?: string
  recentlyUpdated?: ReadonlySet<string>
  onVisiblePathsChange?: (paths: Set<string>) => void
  onPositionChange?: (anchor: GridScrollAnchor) => void
  syncScroll?: React.MutableRefObject<(() => void) | null>
  suppressSelectionHighlight?: boolean
  viewMode?: ViewMode
  targetCellSize?: number
  scrollRef?: React.RefObject<HTMLDivElement>
  gridStatus?: VirtualGridStatus
  showUpdate?: boolean
  recovery?: { label: string; run: () => void }
  filteredCount?: number
  onRetry?: () => void
  hasMore?: boolean
  isLoadingMore?: boolean
  onLoadMore?: () => void
  proxyHttpOriginals?: boolean
  previewFrame?: Size
}

export default function VirtualGrid({
  order,
  media,
  metricRail,
  captionFields,
  orderKey,
  jumpTarget,
  viewerPath,
  startAtTop = false,
  onGoToStart,
  items,
  imageLabel,
  previewResetToken = 0,
  interactionDisabled = false,
  presentationPhase = 'steady',
  selected,
  range,
  comparisonOrder,
  restoreToSelectionToken,
  targetSelection,
  restoreToTopAnchorToken,
  restoreToTopAnchor,
  multiSelectMode = false,
  compactCaptions = false,
  ratingOrder = false,
  showMagnifier = true,
  preloadThumbnails = false,
  onSelectionChange,
  onOpenViewer,
  onCompare,
  onGoToPosition,
  onContextMenuItem,
  onOpenItemActions,
  menuPath,
  highlight,
  recentlyUpdated,
  onVisiblePathsChange,
  onPositionChange,
  syncScroll,
  suppressSelectionHighlight = false,
  viewMode = 'grid',
  targetCellSize = GRID_ITEM_SIZE_CONTRACT.default,
  scrollRef,
  gridStatus = { kind: 'ready', title: 'Ready', message: '', showCentered: false },
  showUpdate = false,
  recovery,
  filteredCount = items.length,
  onRetry,
  hasMore = false,
  isLoadingMore = false,
  onLoadMore,
  proxyHttpOriginals = false,
  previewFrame,
}: VirtualGridProps) {
  const compressedPreviews = !!previewFrame
  const [previewFor, setPreviewFor] = useState<string | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [previewFailure, setPreviewFailure] = useState<{ error: MediaResourceError; retrying: boolean } | null>(null)
  const previewError = previewFailure?.error
  const [previewPosition, setPreviewPosition] = useState<{ x: number; y: number } | null>(null)
  const [previewSize, setPreviewSize] = useState<HoverPreviewSurfaceSize | null>(null)
  const [previewDecoded, setPreviewDecoded] = useState(false)
  const [directPreviewFailures, setDirectPreviewFailures] = useState<Set<string>>(() => new Set())
  const [focused, setFocused] = useState<string | null>(null)
  const previewTimerRef = useRef<number | null>(null)
  const previewSession = useRef({ previewResetToken, compressedPreviews })
  const previewControllerRef = useRef<HoverPreviewRequestController | null>(null)
  const previewCandidateRef = useRef<{
    path: string
    url: string
    blob?: Blob
    image: HTMLImageElement | null
  } | null>(null)
  const internalRef = useRef<HTMLDivElement | null>(null)
  const parentRef = scrollRef ?? internalRef
  const pendingKeyboardFocus = useRef<string | null>(null)
  const pendingFirstPhoto = useRef(false)
  const appliedSelectionRestoreTokenRef = useRef(0)
  const appliedTopAnchorRestoreTokenRef = useRef(0)
  const lastVisiblePathsRef = useRef<Set<string>>(new Set())
  const [leadingPath, setLeadingPath] = useState<string | null>(null)
  const longPressControllerRef = useRef<LongPressController | null>(null)
  const longPressPathRef = useRef<string | null>(null)
  const longPressPointRef = useRef<{ x: number; y: number } | null>(null)
  const heldPathRef = useRef<string | null>(null)
  const lastPointerRef = useRef<{ path: string | null; pointerType: string | null }>({
    path: null,
    pointerType: null,
  })

  const TARGET_CELL = targetCellSize
  const { ref: captionMeasure, height: captionHeight } = useCaptionHeight(compactCaptions)

  const hoverRequest = useLatestRef((path: string) => {
    if (!previewFrame) return api.getHoverPreview(path)
    const index = order.pathToIndex.get(path)
    const item = index === undefined ? null : items[index]
    // The magnifier can extend across both sidebars. Size one copy for
    // the larger of the hover image and the viewer it can hand off to.
    const hover = previewSize && { width: previewSize.width, height: previewSize.height - HOVER_PREVIEW_CAPTION_HEIGHT_PX }
    const compact = hover && previewSizeFor(item, hover) === 'compact' && previewSizeFor(item, previewFrame) === 'compact'
    return api.getHoverPreview(path, compact ? 'compact' : 'standard')
  })
  if (previewControllerRef.current === null) {
    previewControllerRef.current = new HoverPreviewRequestController(
      path => hoverRequest.current(path),
      {
        createObjectURL: (blob) => URL.createObjectURL(blob),
        revokeObjectURL: (url) => URL.revokeObjectURL(url),
      },
      {
        onReady: ({ path, url, blob }) => {
          previewCandidateRef.current = { path, url, blob, image: null }
          setPreviewFor(path)
          setPreviewUrl(url)
          setPreviewDecoded(false)
        },
        onError: ({ path, error }) => {
          previewCandidateRef.current = null
          setPreviewFor(path)
          setPreviewUrl(null)
          setPreviewFailure({ error, retrying: false })
          setPreviewDecoded(false)
        },
      },
    )
  }

  const options = useMemo(() => ({
    gap: GAP,
    targetCell: TARGET_CELL,
    aspect: DEFAULT_ASPECT,
    captionH: captionHeight,
    viewMode,
  }), [TARGET_CELL, captionHeight, viewMode])
  const selectedSet = useMemo(() => new Set(selected), [selected])
  const reflow = useGridReflow(parentRef, selectedSet, suppressSelectionHighlight ? null : focused, syncScroll)
  const {
    geometry, rowVirtualizer, virtualRows, restoreOffset, visibleRange, targetTop, origin, height,
  } = useVirtualGrid(parentRef, order, options, reflow.resizeTarget, media?.range)
  const { width, layout, pathToIndex, adaptiveRowMeta } = geometry
  useNearbyThumbnails(
    preloadThumbnails && !interactionDisabled, geometry, visibleRange, rowVirtualizer.isScrolling,
  )

  const statusAction = useRef<HTMLButtonElement | null>(null)
  const parkedAction = useRef(false)
  useLayoutEffect(() => {
    const element = parentRef.current
    if (!element) return
    const shell = element.closest<HTMLElement>('[data-browse-shell]')
    if (interactionDisabled) {
      // Park an active photo on the gallery landmark while its replacement
      // page is inert. The gallery restores it unless the user moves away.
      const active = document.activeElement
      parkedAction.current = active === statusAction.current
      if (active && element.contains(active)) {
        if (active.matches('[role="gridcell"]')) element.dataset.parkedCell = active.id
        shell?.focus({ preventScroll: true })
      }
      element.setAttribute('inert', '')
      return
    }
    delete element.dataset.parkedCell
    element.removeAttribute('inert')
    if (parkedAction.current && document.activeElement === shell) {
      statusAction.current?.focus({ preventScroll: true })
    }
    parkedAction.current = false
  }, [interactionDisabled, parentRef])

  const scrollAnimRef = useRef<number | null>(null)
  const cancelScroll = useCallback(() => {
    cancelPendingScrollAnimationFrame(scrollAnimRef, (frameId) => window.cancelAnimationFrame(frameId))
  }, [])
  const scrollRowIntoView = (el: HTMLElement, top: number, immediate: boolean) => {
    try {
      cancelScroll()
      const start = gridScrollTop(el)
      const delta = top - start
      if (Math.abs(delta) < 1) return
      if (immediate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        // An unloaded row must mount before another shortcut can target it.
        restoreOffset(el, top)
        return
      }
      const D = 140
      const t0 = performance.now()
      const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3)
      const step = (now: number) => {
        const p = Math.min(1, (now - t0) / D)
        const eased = easeOutCubic(p)
        setGridScrollTop(el, start + delta * eased)
        if (p < 1) { scrollAnimRef.current = requestAnimationFrame(step) } else { scrollAnimRef.current = null }
      }
      scrollAnimRef.current = requestAnimationFrame(step)
    } catch { setGridScrollTop(el, top) }
  }

  useEffect(() => cancelScroll, [cancelScroll])

  function restorePosition(element: HTMLElement, top: number) {
    // A rating can change the destination before an arrow-key scroll ends.
    cancelScroll()
    restoreOffset(element, top)
  }

  useEffect(() => {
    const el = parentRef.current
    if (!el) return
    const onScroll = () => {
      longPressControllerRef.current?.cancelFromScroll()
      clearPreview()
    }
    // The release still belongs to the photo, but the browser can send its
    // resulting click to a menu command now under the finger.
    const onTouchEnd = (event: TouchEvent) => {
      const path = heldPathRef.current
      if (!path || !event.cancelable || !(event.target instanceof Node)) return
      if (!gridCell(path)?.contains(event.target)) return
      event.preventDefault()
      heldPathRef.current = null
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    el.addEventListener('touchend', onTouchEnd, { passive: false })
    return () => {
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('touchend', onTouchEnd)
    }
  }, [])

  useEffect(() => {
    const controller = new LongPressController({
      onLongPress: (event) => {
        if (interactionDisabled) return
        const path = longPressPathRef.current
        if (!path || !onOpenItemActions) return
        const point = longPressPointRef.current ?? { x: event.clientX, y: event.clientY }
        onOpenItemActions(path, point)
        heldPathRef.current = path
      },
    })
    longPressControllerRef.current = controller
    return () => {
      controller.destroy()
      if (longPressControllerRef.current === controller) {
        longPressControllerRef.current = null
      }
    }
  }, [interactionDisabled, onOpenItemActions])

  function cancelPreviewTimer(): void {
    if (previewTimerRef.current != null) {
      window.clearTimeout(previewTimerRef.current)
      previewTimerRef.current = null
    }
  }

  const clearPreview = useCallback(() => {
    cancelPreviewTimer()
    previewControllerRef.current?.clear()
    setPreviewFor(null)
    setPreviewUrl(null)
    setPreviewFailure(null)
    setPreviewDecoded(false)
    previewCandidateRef.current = null
    setPreviewPosition(null)
    setPreviewSize(null)
  }, [])

  const hasPreview = !!(previewFor && (previewDecoded || previewError))

  const previewRetryButton = useHoverPreviewDismiss({
    path: previewFor,
    visible: hasPreview,
    failed: !!previewError,
    selection: selected,
    dismiss: clearPreview,
  })

  useLayoutEffect(() => {
    // The hover portal can outlive its card. Even the same logical path
    // may resolve to a different original after an image column change.
    const last = previewSession.current
    if (last.previewResetToken !== previewResetToken || last.compressedPreviews !== compressedPreviews) {
      previewSession.current = { previewResetToken, compressedPreviews }
      setDirectPreviewFailures((failed) => failed.size ? new Set() : failed)
    } else if (!interactionDisabled && !suppressSelectionHighlight && showMagnifier) return
    longPressControllerRef.current?.cancelFromScroll()
    clearPreview()
  }, [clearPreview, compressedPreviews, interactionDisabled, previewResetToken, showMagnifier, suppressSelectionHighlight])

  const schedulePreview = (path: string) => {
    // Each scroll cancels pending previews. A real pointer move immediately
    // after the last scroll can start its dwell without waiting for idle.
    if (interactionDisabled || suppressSelectionHighlight || !showMagnifier || previewFor === path) return
    clearPreview()
    const itemIndex = pathToIndex.get(path)
    const item = itemIndex === undefined ? null : items[itemIndex]
    const directUrl = compressedPreviews ? null : directOriginalImageUrl(item, proxyHttpOriginals, directPreviewFailures)
    const viewport = getVisibleViewportBounds()
    const surfaceSize = getHoverPreviewSurfaceSize(viewport)
    const position = getHoverPreviewPosition({
      surfaceSize,
      viewport,
    })
    setPreviewFor(path)
    setPreviewPosition(position)
    setPreviewSize(surfaceSize)
    previewTimerRef.current = window.setTimeout(() => {
      previewTimerRef.current = null
      if (hasActiveShortcutPopup()) {
        clearPreview()
        return
      }
      if (directUrl) {
        previewCandidateRef.current = { path, url: directUrl, image: null }
        setPreviewUrl(directUrl)
        return
      }
      previewControllerRef.current?.begin(path)
    }, PREVIEW_DELAY_MS)
  }

  const handlePreviewImageError = (image: HTMLImageElement) => {
    const candidate = previewCandidateRef.current
    if (
      !candidate
      || candidate.path !== previewFor
      || candidate.url !== previewUrl
      || (candidate.image !== null && candidate.image !== image)
      || !image.isConnected
      || (image.currentSrc || image.src) !== candidate.url
    ) return
    previewCandidateRef.current = null
    setPreviewDecoded(false)
    setPreviewUrl(null)
    if (candidate.blob) {
      const error = discardFailedImage(candidate.path, candidate.blob, compressedPreviews)
      previewControllerRef.current?.clear()
      setPreviewFailure({ error, retrying: false })
      return
    }
    const failedPath = candidate.path
    setDirectPreviewFailures((prev) => {
      if (prev.has(failedPath)) return prev
      const next = new Set(prev)
      next.add(failedPath)
      return next
    })
    previewControllerRef.current?.begin(failedPath)
  }

  const decodePreviewImage = (image: HTMLImageElement) => {
    const candidate = previewCandidateRef.current
    if (!candidate || (image.currentSrc || image.src) !== candidate.url) return
    previewCandidateRef.current = { ...candidate, image }
    void decodeThumbnailBeforeReveal(image).then(() => {
      if (
        previewCandidateRef.current?.path !== candidate.path
        || previewCandidateRef.current.url !== candidate.url
        || previewCandidateRef.current.image !== image
        || !image.isConnected
        || (image.currentSrc || image.src) !== candidate.url
      ) return
      setPreviewFailure(null)
      setPreviewDecoded(true)
    }).catch(() => handlePreviewImageError(image))
  }

  const retryHoverPreview = () => {
    if (!previewFor || !previewError?.retryable || previewFailure?.retrying) return
    // Keep the same action and focus until decoded pixels can replace it.
    setPreviewFailure({ error: previewError, retrying: true })
    previewControllerRef.current?.begin(previewFor)
  }

  useEffect(() => () => {
    if (previewTimerRef.current != null) {
      window.clearTimeout(previewTimerRef.current)
      previewTimerRef.current = null
    }
    previewControllerRef.current?.clear()
  }, [])

  const effectiveColumns = layout.mode === 'grid' ? layout.columns : Math.max(1, Math.floor(width / (TARGET_CELL + GAP)))

  useEffect(() => {
    if (interactionDisabled || !onLoadMore || !hasMore || isLoadingMore || !items.length || !virtualRows.length) return
    const lastVirtualRow = virtualRows[virtualRows.length - 1]
    const lastVisibleIndex = layout.mode === 'grid'
      ? Math.min(items.length - 1, ((lastVirtualRow.index + 1) * Math.max(1, layout.columns)) - 1)
      : Math.max(
        -1,
        ...(layout.rows[lastVirtualRow.index]?.items ?? []).map((entry) => entry.originalIndex),
      )
    const threshold = Math.max(30, effectiveColumns * 8)
    if (lastVisibleIndex < items.length - threshold) return
    // Closing the viewer can restore the top before the old bottom rows
    // unmount. Only prefetch for a range that still reaches the viewport.
    const bottom = (rowVirtualizer.scrollOffset ?? 0) + (rowVirtualizer.scrollRect?.height ?? 0)
    if (virtualRows[0].start < bottom) onLoadMore()
  }, [effectiveColumns, hasMore, interactionDisabled, isLoadingMore, items.length, layout,
    onLoadMore, rowVirtualizer, virtualRows])

  const openActionsForPath = useCallback((path: string, anchor: ContextMenuAnchor) => {
    if (interactionDisabled) return
    onOpenItemActions?.(path, anchor)
  }, [interactionDisabled, onOpenItemActions])

  const clearLongPressTracking = () => {
    longPressPathRef.current = null
    longPressPointRef.current = null
  }

  const handleItemPointerDown = (path: string, ev: React.PointerEvent<HTMLDivElement>) => {
    if (interactionDisabled) return
    if ((ev.target as Element).closest('button')) return
    heldPathRef.current = null
    lastPointerRef.current = { path, pointerType: ev.pointerType }
    if (multiSelectMode) return
    longPressPathRef.current = path
    longPressPointRef.current = { x: ev.clientX, y: ev.clientY }
    longPressControllerRef.current?.pointerDown(toLongPressEvent(ev))
  }

  const handleItemPointerMove = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (interactionDisabled) return
    if (multiSelectMode) return
    longPressPointRef.current = { x: ev.clientX, y: ev.clientY }
    longPressControllerRef.current?.pointerMove(toLongPressEvent(ev))
  }

  const handleItemPointerUp = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (interactionDisabled) return
    if (multiSelectMode) return
    longPressControllerRef.current?.pointerUp(ev.pointerId)
    clearLongPressTracking()
  }

  const handleItemPointerCancel = (ev: React.PointerEvent<HTMLDivElement>) => {
    heldPathRef.current = null
    if (interactionDisabled) return
    if (multiSelectMode) return
    longPressControllerRef.current?.pointerCancel(ev.pointerId)
    clearLongPressTracking()
  }

  const changeSelection = useCallback((to: string, from: string, gesture: GridGesture, repeating = false) => {
    const next = gridSelectionChange({ items, pathToIndex, selected, range, from, to, multiSelectMode, ...gesture })
    if (next) onSelectionChange(next.paths, next.range, repeating && !gesture.shift && to !== from)
  }, [items, pathToIndex, selected, range, multiSelectMode, onSelectionChange])

  const handleItemClick = (path: string, ev: React.MouseEvent) => {
    if (interactionDisabled) return
    // Pen input can produce a click without a touchend event.
    if (heldPathRef.current === path && ev.detail) {
      heldPathRef.current = null
      return
    }
    setFocused(path)
    const isShift = !!ev.shiftKey
    const isToggle = !!(ev.ctrlKey || ev.metaKey)
    changeSelection(path, selected[0] ?? path, { source: 'click', shift: isShift, additive: isToggle })
    if (shouldOpenOnTap({
      pointerType: lastPointerRef.current.path === path ? lastPointerRef.current.pointerType : null,
      multiSelectMode,
      isShift,
      isToggle,
      selectedPaths: selected,
      path,
    })) {
      onOpenViewer(path)
    }
    gridCell(path)?.focus({ preventScroll: true })
  }

  const openFromCell = useCallback((path: string) => {
    if (interactionDisabled) return
    if (path === previewFor) previewControllerRef.current?.claimForViewer()
    onOpenViewer(path)
  }, [interactionDisabled, onOpenViewer, previewFor])

  useEffect(() => {
    const el = parentRef.current
    if (!el) return
    const onKey = (e: KeyboardEvent) => {
      if (interactionDisabled || suppressSelectionHighlight || e.defaultPrevented || e.isComposing) return
      let toolCell: HTMLElement | undefined
      if (e.target !== document.body && (!(e.target instanceof Node) || !el.contains(e.target))) {
        if (multiSelectMode || selected.length !== 1 || targetSelection.length !== 1
          || selected[0] !== targetSelection[0]) return
        if (presentationPhase !== 'steady' || jumpTarget || pendingFirstPhoto.current || pendingKeyboardFocus.current) return
        toolCell = gridAnchorFromTool(e, el, selected[0])
        if (!toolCell) return
      } else if (isKeyboardControlTarget(e.target)) return
      const boundary = !e.altKey && (e.ctrlKey || e.metaKey) && (e.key === 'Home' || e.key === 'End')
      const modifiedArrow = !e.altKey && (e.ctrlKey || e.metaKey) && e.key.startsWith('Arrow')
      if (hasShortcutModifier(e) && !boundary && !modifiedArrow) return
      if (el.closest('[inert]') || hasActiveShortcutPopup()) return
      if (toolCell && e.key === 'Escape') {
        e.preventDefault()
        toolCell.focus(KEYBOARD_FOCUS)
        return
      }
      const menu = e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')
      // Only a focused gallery owns C. In particular, leave Ctrl/Cmd+C
      // and typing in any of the panels alone.
      const compare = e.target !== document.body && !e.shiftKey && e.key.toLowerCase() === 'c'
      if (onGoToPosition && !e.shiftKey && e.key.toLowerCase() === 'g') {
        e.preventDefault()
        if (!e.repeat) onGoToPosition()
        return
      }
      const activate = e.key === ' ' || e.key === 'Enter' || menu || compare
      // A second command can arrive before a virtual jump commits. The old
      // selection still owns the DOM and must not receive the next rating.
      if (pendingKeyboardFocus.current && (activate || ratingShortcutValue(e) !== undefined)) {
        e.preventDefault()
        return
      }
      if (compare && onCompare) {
        e.preventDefault()
        if (!e.repeat) onCompare()
        return
      }
      // Wheel scrolling can leave focus on the body or on an overscan row.
      // Use the same visible photo as Tab. A second arrow during an animated
      // scroll continues from the destination we just focused.
      const anchor = toolCell ?? (scrollAnimRef.current !== null && e.target instanceof HTMLElement
        && e.target.matches('[role="gridcell"][id]')
        ? e.target
        : findVisibleGridCell(el, 'tab'))
      if (!anchor) return
      const current = gridCellPath(anchor)
      const index = pathToIndex.get(current)
      if (index === undefined) return
      if (activate && isGridCellPending(anchor)) {
        e.preventDefault()
        anchor.focus(KEYBOARD_FOCUS)
        return
      }
      if (e.key === ' ') {
        e.preventDefault()
        if (!e.repeat) {
          changeSelection(current, current, { source: 'space' })
          anchor.focus(KEYBOARD_FOCUS)
        }
        return
      }
      if (menu) {
        e.preventDefault()
        anchor.focus(KEYBOARD_FOCUS)
        const rect = anchor.getBoundingClientRect()
        openActionsForPath(current, { x: rect.left + 8, y: rect.top + 8 })
        return
      }
      if (e.key === 'Enter') {
        e.preventDefault()
        if (!e.repeat) openFromCell(current)
        return
      }
      // A shared link may have opened in the middle of the dataset.
      if (boundary && e.key === 'Home' && !e.shiftKey && onGoToStart) {
        e.preventDefault()
        if (!e.repeat) {
          pendingFirstPhoto.current = !multiSelectMode
          el.closest<HTMLElement>('[data-browse-shell]')?.focus(KEYBOARD_FOCUS)
          setFocused(null)
          onGoToStart()
        }
        return
      }

      const nextIndex = getGridNavigationIndex({
        layout, count: items.length, index,
        key: e.key, boundary, viewportHeight: el.clientHeight, gap: GAP,
      })
      if (nextIndex === null) return
      const nextPath = items[nextIndex].path
      e.preventDefault()
      const cell = gridCell(nextPath)
      pendingKeyboardFocus.current = nextPath === current ? null : nextPath
      setFocused(nextPath)
      changeSelection(nextPath, current, { source: 'move', shift: e.shiftKey, additive: modifiedArrow }, e.repeat)
      const target = getRestoreScrollTopForPath({
        path: nextPath, pathToIndex, layout, adaptiveRowMeta, revealWithin: getRevealViewport(el),
      })
      // Focus leaving the tool must land in view on the first frame.
      if (target !== null) scrollRowIntoView(el, target, !!toolCell || e.repeat || !cell)
      cell?.focus(KEYBOARD_FOCUS)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [items, changeSelection, multiSelectMode, interactionDisabled, suppressSelectionHighlight,
    selected, targetSelection, jumpTarget, presentationPhase,
    openFromCell, onCompare, onGoToPosition, openActionsForPath, onGoToStart, layout, adaptiveRowMeta, pathToIndex])

  // Retain the field with its photos. Its label must still adapt when
  // a resize moves the sort control into the drawer during a request.
  const caption = {
    rating: ratingOrder,
    metricKey: metricRail?.metricKey,
    metricLabel: metricRail?.metricLabel,
    digits: galleryScorePrecision(metricRail?.histogram),
  }
  const presentedOrder = useRef({ orderKey, previewResetToken, highlight, caption })
  const { rating, metricKey, metricLabel, digits } = interactionDisabled ? presentedOrder.current.caption : caption
  const captionOrder = useMemo<CaptionOrder>(() => {
    if (rating) return 'rating'
    if (!metricKey) return
    const label = metricLabel ?? metricKey
    return { key: metricKey, label, name: metricCaptionName(label, captionFields), digits }
  }, [rating, metricKey, metricLabel, captionFields, digits])

  // A new order normally reveals its first match. Keep a visible comparison
  // together if it fits, without loading distant pages to find every pick.
  const wasCovered = useRef(suppressSelectionHighlight)
  const orderChanged = presentedOrder.current.previewResetToken === previewResetToken
    && presentedOrder.current.orderKey !== orderKey
  // A history visit owns the viewport, even when its picks are off screen.
  // An explicit selection request in the same frame still takes precedence.
  const resumeOnly = (restoreToTopAnchorToken ?? 0) !== appliedTopAnchorRestoreTokenRef.current
    && (restoreToSelectionToken ?? 0) === appliedSelectionRestoreTokenRef.current
  const visibleSelection = orderChanged && !startAtTop && !resumeOnly && targetSelection.length > 1
    ? { paths: [...lastVisiblePathsRef.current].filter(path => selectedSet.has(path)), active: focused }
    : undefined
  const restore = {
    orderChanged,
    jumpTarget,
    selectionToken: restoreToSelectionToken,
    appliedSelectionToken: appliedSelectionRestoreTokenRef.current,
    // The visible selection can still belong to the folder we are leaving.
    selectedPath: resumeOnly || (orderChanged && startAtTop) ? null : targetSelection[0] ?? null,
    visibleSelection,
    topAnchorToken: restoreToTopAnchorToken,
    appliedTopAnchorToken: appliedTopAnchorRestoreTokenRef.current,
    anchor: restoreToTopAnchor ?? null,
    caption: options.captionH + options.gap,
  }
  function takeRequestedTop(el: HTMLElement, reflow: boolean): number | null {
    const returning = wasCovered.current && !suppressSelectionHighlight
    wasCovered.current = suppressSelectionHighlight
    if (interactionDisabled || presentationPhase !== 'steady') {
      // Escape can expose the retained page while an earlier page decodes.
      // Reveal the return row here too, without consuming its destination
      // in the incoming layout or changing the viewport during a search.
      const path = restore.selectedPath
      if (!returning || !path || selected[0] !== path || restore.selectionToken === restore.appliedSelectionToken) return null
      return getRestoreScrollTopForPath({
        path, pathToIndex, layout, adaptiveRowMeta, revealWithin: getRevealViewport(el),
      })
    }
    // An error without rows has no order to restore. A successful retry
    // still needs the requested destination, including its decoded media.
    if (gridStatus.kind === 'failed' && !items.length) return null
    presentedOrder.current = { orderKey, previewResetToken, highlight, caption }
    if (pendingFirstPhoto.current && (orderChanged || !startAtTop)) {
      pendingFirstPhoto.current = false
      // Only normal browsing selects the destination. Select mode and the
      // Go to start button both preserve an export selection.
      const path = items[0]?.path
      if (startAtTop && path && document.activeElement === el.closest('[data-browse-shell]')) {
        onSelectionChange([path], { anchor: path })
      }
    }
    // A request with no selection must never scroll to the next item the user clicks.
    if (!targetSelection.length) appliedSelectionRestoreTokenRef.current = restoreToSelectionToken ?? 0
    const targetTop = getGridRestoreTop(el, restore, pathToIndex, layout, adaptiveRowMeta)
    if (targetTop == null) {
      // Replacing a partial Select all hides its status line. The resulting
      // resize can precede the scroll event for this keyboard destination.
      const path = pendingKeyboardFocus.current
      if (!reflow || !path || path !== focused) return null
      return getRestoreScrollTopForPath({
        path, pathToIndex, layout, adaptiveRowMeta, revealWithin: getRevealViewport(el),
      })
    }

    // Selection and top anchor are alternative targets for a single restoration.
    appliedSelectionRestoreTokenRef.current = restoreToSelectionToken ?? 0
    appliedTopAnchorRestoreTokenRef.current = restoreToTopAnchorToken ?? 0
    return targetTop
  }

  const rememberPosition = useCallback((anchor: GridScrollAnchor) => {
    setLeadingPath(anchor.path)
    onPositionChange?.(anchor)
  }, [onPositionChange])
  const tracking = !interactionDisabled && presentationPhase === 'steady'
  const onViewportChange = useMemo(() => {
    if (interactionDisabled) return
    return trackViewportPhotos(items, layout, virtualRows, captionHeight + GAP, (paths) => {
      if (arePathSetsEqual(lastVisiblePathsRef.current, paths)) return
      // A small scroll can expose a photo without changing the virtual rows.
      // Promote its pending transfer even if the row never rerenders.
      for (const path of paths) {
        if (!lastVisiblePathsRef.current.has(path)) thumbCache.prioritize(path, 'visible')
      }
      lastVisiblePathsRef.current = paths
      onVisiblePathsChange?.(paths)
    })
  }, [captionHeight, interactionDisabled, items, layout, onVisiblePathsChange, virtualRows])
  useLayoutEffect(() => {
    reflow.commit({ ...geometry, virtualRows, onViewportChange },
      takeRequestedTop, restorePosition, tracking ? rememberPosition : undefined)
  })
  usePrepareGridMedia(media?.candidate ?? null, parentRef, width, options, restore, reflow.reorderTop)

  const selectionOrderByPath = useMemo(() => new Map(
    comparisonOrder.map((path, index) => [path, index + 1]),
  ), [comparisonOrder])
  const visiblePaths = useMemo(
    () => collectVisiblePaths(items, layout, virtualRows),
    [items, layout, virtualRows],
  )
  // A viewer can navigate beyond overscan. Prepare its single return row
  // without changing the grid's visible paths, scroll anchor or prefetch range.
  const renderedRows = useMemo(() => {
    const restoring = (restoreToSelectionToken ?? 0) !== appliedSelectionRestoreTokenRef.current
    if (!suppressSelectionHighlight && !restoring) return virtualRows
    if (selected.length !== 1 || visiblePaths.has(selected[0])) return virtualRows
    const top = getRestoreScrollTopForPath({ path: selected[0], pathToIndex, layout, adaptiveRowMeta })
    const row = top == null ? null : rowVirtualizer.getVirtualItemForOffset(top)
    if (!row || virtualRows.some((item) => item.index === row.index)) return virtualRows
    return row.index < virtualRows[0]?.index ? [row, ...virtualRows] : [...virtualRows, row]
  }, [
    adaptiveRowMeta, layout, pathToIndex, restoreToSelectionToken, rowVirtualizer,
    selected, suppressSelectionHighlight, virtualRows, visiblePaths,
  ])
  useLayoutEffect(() => {
    // A keyboard destination outside the overscan window mounts after scrolling.
    const path = pendingKeyboardFocus.current
    if (!path) return
    const movedAway = document.activeElement !== document.body && !parentRef.current?.contains(document.activeElement)
    if (interactionDisabled || suppressSelectionHighlight || movedAway || focused !== path || !pathToIndex.has(path)) {
      pendingKeyboardFocus.current = null
    } else if (visiblePaths.has(path)) {
      pendingKeyboardFocus.current = null
      const cell = gridCell(path)
      if (cell !== document.activeElement) cell?.focus(KEYBOARD_FOCUS)
    }
  }, [focused, interactionDisabled, parentRef, pathToIndex, suppressSelectionHighlight, visiblePaths])

  // A live edit can remove the focused photo. Keep a neighboring tab stop
  // without selecting it or pulling an offscreen photo into the viewport.
  const neighbors = useRef<string[]>([])
  useLayoutEffect(() => {
    const index = focused ? pathToIndex.get(focused) : undefined
    if (index !== undefined) neighbors.current = gridNeighbors(items, index)
  }, [focused, items, pathToIndex])

  // A click can scroll a mounted overscan row into view before the scroll
  // event. Resolve the tab stop against that viewport as soon as focus moves.
  const tabStop = useMemo(() => {
    const grid = parentRef.current
    const top = targetTop ?? (grid ? gridScrollTop(grid) : 0)
    const paths = getDemandThumbPaths(virtualRows, layout, items, top, grid?.clientHeight ?? 0)
    if (focused && paths.includes(focused)) return focused
    if (selected.length === 1 && paths.includes(selected[0])) return selected[0]
    if (focused && !pathToIndex.has(focused)) {
      const adjacent = neighbors.current.find(path => paths.includes(path))
      if (adjacent) return adjacent
    }
    return leadingPath && visiblePaths.has(leadingPath) ? leadingPath : paths[0] ?? null
  }, [focused, items, layout, leadingPath, parentRef, pathToIndex, selected, targetTop, virtualRows, visiblePaths])
  // A wheel scroll moves the fallback Tab stop along the outgoing edge.
  // Reserve the next thumbnail slot for an explicit destination.
  const singlePick = selected.length === 1 ? selected[0] : null
  const tabTarget = tabStop === focused || tabStop === singlePick ? tabStop : null
  const demandPath = jumpTarget ?? viewerPath ?? (suppressSelectionHighlight ? singlePick : tabTarget)
  // The virtualizer starts at the outgoing scroll offset. Wait for it to
  // center a covered jump before spending transfers on the surrounding rows.
  const landing = !!viewerPath && !!jumpTarget
  // A pasted viewer can close before the gallery arrives. A paged reorder
  // can also restore focus before the virtualizer updates the tab stop.
  // Prefer the selected photo while the grid or its landmark owns focus.
  useLayoutEffect(() => {
    const grid = parentRef.current
    if (!grid || pendingKeyboardFocus.current || jumpTarget) return
    if (interactionDisabled || suppressSelectionHighlight || presentationPhase !== 'steady') return
    // Select mode keeps picks across position and score jumps. Even a
    // single pick there is independent of the navigation destination.
    const restoreSingle = !multiSelectMode && selected.length === 1
    const parked = restoreSingle && focused === selected[0]
      && document.activeElement === grid.closest('[data-browse-shell]')
    if (document.activeElement !== grid && !parked) return
    restoreGridFocusAfterLayout(grid, restoreSingle)
  }, [focused, interactionDisabled, jumpTarget, multiSelectMode, parentRef, presentationPhase, selected,
    suppressSelectionHighlight, visiblePaths])

  const gridBusy = presentationPhase !== 'steady' || gridStatus.kind === 'loading'
    || gridStatus.kind === 'updating' || isLoadingMore
  const failed = gridStatus.kind === 'failed'
  const action = failed && onRetry ? { label: 'Retry', run: onRetry } : recovery
  // Retry and empty-state actions can disappear before their photos load.
  // Restore through the grid only if the action still owns focus.
  const setStatusAction = useCallback((button: HTMLButtonElement | null) => {
    if (!button && statusAction.current === document.activeElement) {
      parentRef.current?.focus({ preventScroll: true })
    }
    statusAction.current = button
  }, [parentRef])
  const statusTitle = isLoadingMore || (interactionDisabled && !gridStatus.showCentered) ? '' : gridStatus.title
  const loadingSummary = isLoadingMore
    ? 'Loading more images…'
    : hasMore ? `Showing ${items.length} of ${filteredCount} images` : ''
  const statusHeading = failed ? statusTitle : statusTitle || loadingSummary
  const hasStatus = Boolean(statusHeading || gridStatus.message)
  const rowCount = layout.mode === 'adaptive' ? layout.rows.length : layout.rowCount
  useEffect(() => {
    if (!tracking || !waitingForGrid()) return
    // The retained grid and its overscan cannot satisfy the next load.
    // A prepared photo may already be decoded on the first settled render.
    for (const path of visiblePaths) {
      if (!lastVisiblePathsRef.current.has(path)) continue
      const cell = gridCell(path)
      if (!cell) continue
      markFirstGridItemVisible(path)
      if (cell.querySelector('img[data-thumbnail-reveal="decoded"]')) {
        markFirstThumbnailRendered(path)
        break
      }
    }
  }, [tracking, visiblePaths, orderKey])

  // In WebKit a percentage height here can expand to the virtual spacer and mount every row.
  const grid = (
    <div
      role="grid"
      aria-label="Gallery"
      aria-description={multiSelectMode
        ? 'Use arrows to move and Space to select images.'
        : `Use ${platformModifier()} and arrows to move without changing the selection. Space toggles an image.`}
      className={`gallery-grid absolute inset-0 overflow-auto scrollbar-thin ${hasPreview ? 'cursor-zoom-in' : ''}`}
      ref={parentRef}
      tabIndex={tabStop ? -1 : 0}
      aria-multiselectable="true"
      aria-rowcount={hasMore ? -1 : rowCount + Number(hasStatus)}
      aria-busy={gridBusy || undefined}
      aria-disabled={interactionDisabled || undefined}
      data-grid-presentation-phase={presentationPhase}
      data-grid-interaction-disabled={interactionDisabled ? 'true' : 'false'}
      data-grid-loaded-count={items.length}
      data-compact-captions={compactCaptions || undefined}
      style={cssVars({ '--gap': `${GAP}px` })}
    >
      <span ref={captionMeasure} className="gallery-caption-measure" aria-hidden />
      <div className="relative w-full" style={height > MAX_GRID_HEIGHT
        ? { height: MAX_GRID_HEIGHT, overflowY: 'clip' } : { height }}>
        <PreparedThumbnails.Provider value={media?.thumbnails ?? null}>
          <VirtualGridRows
            virtualRows={renderedRows}
            origin={origin}
            imageLabel={imageLabel}
            layout={layout}
            items={items}
            gap={GAP}
            visibleRange={landing ? null : visibleRange}
            suppressSelectionHighlight={suppressSelectionHighlight}
            tabStopPath={tabStop}
            demandPath={demandPath}
            selectedSet={selectedSet}
            selectionOrderByPath={selectionOrderByPath}
            recentlyUpdated={recentlyUpdated}
            highlight={interactionDisabled ? presentedOrder.current.highlight : highlight}
            captionOrder={captionOrder}
            pauseThumbnails={interactionDisabled}
            multiSelectMode={multiSelectMode}
            showMagnifier={showMagnifier}
            onCellFocus={(path) => { if (!interactionDisabled) setFocused(path) }}
            onPointerDown={handleItemPointerDown}
            onPointerMove={handleItemPointerMove}
            onPointerUp={handleItemPointerUp}
            onPointerCancel={handleItemPointerCancel}
            onContextMenuItem={interactionDisabled ? undefined : onContextMenuItem}
            onOpenItemActions={openActionsForPath}
            menuPath={menuPath}
            onOpenViewer={openFromCell}
            onClearPreview={() => { if (!previewError) clearPreview() }}
            onSchedulePreview={schedulePreview}
            onItemClick={handleItemClick}
          />
        </PreparedThumbnails.Provider>
        {previewFor && previewPosition && previewSize && (previewUrl || previewError) && createPortal(
          <div
            className={`grid-hover-preview fixed z-[999] overflow-hidden rounded-lg border border-border bg-surface-inset shadow-lg ${previewError ? 'pointer-events-auto' : 'pointer-events-none'}`}
            data-preview-path={previewFor}
            data-media-state={previewFailure?.retrying ? 'retrying' : previewError ? 'error' : previewDecoded ? 'ready' : 'decoding'}
            aria-hidden={previewError ? undefined : true}
            style={{
              ...cssVars({ '--preview-caption-h': `${HOVER_PREVIEW_CAPTION_HEIGHT_PX}px` }),
              left: previewPosition.x,
              top: previewPosition.y,
              width: previewSize.width,
              height: previewSize.height,
              visibility: previewError || previewDecoded ? 'visible' : 'hidden',
            }}
          >
            {previewUrl && (
              <img
                src={previewUrl}
                alt=""
                style={{ visibility: previewDecoded ? 'visible' : 'hidden' }}
                className="block h-full w-full object-contain"
                onLoad={(event) => decodePreviewImage(event.currentTarget)}
                onError={(event) => handlePreviewImageError(event.currentTarget)}
              />
            )}
            {previewError && (
              <div className="media-error-overlay media-error-overlay-preview">
                <div className="media-error-title" role="status">
                  {previewFailure?.retrying ? 'Retrying preview…' : 'Preview failed'}
                </div>
                <div className="media-error-message">{mediaErrorSummary(previewError, compressedPreviews)}</div>
                {previewError.retryable && (
                  <button
                    ref={previewRetryButton}
                    type="button"
                    className="btn btn-xs"
                    aria-disabled={previewFailure?.retrying}
                    aria-busy={previewFailure?.retrying}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={retryHoverPreview}
                  >
                    Retry
                  </button>
                )}
              </div>
            )}
            <div className="grid-hover-caption truncate">
              <FilenameText name={imageLabel(previewFor)} keepQualifier />
            </div>
          </div>,
          document.body
        )}
      </div>
      <div
        role={hasStatus ? 'row' : undefined}
        aria-rowindex={hasStatus ? rowCount + 1 : undefined}
        className={gridStatus.showCentered ? 'h-full' : undefined}
        data-grid-state={gridStatus.kind}
        data-has-more={hasMore ? 'true' : 'false'}
      >
        {hasStatus && (
          <div
            role="gridcell"
            className={gridStatus.showCentered ? 'gallery-status is-centered' : 'gallery-status'}
            aria-live={failed ? 'assertive' : 'polite'}
            aria-atomic="true"
          >
            {statusHeading && <span className="gallery-status-title">{statusHeading}</span>}
            {gridStatus.message && <span>{gridStatus.message}</span>}
            {action && (failed || gridStatus.kind === 'empty' || gridStatus.kind === 'unsupported') && (
              <button ref={setStatusAction} type="button" className="btn" onClick={interactionDisabled ? undefined : action.run}>
                {action.label}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )

  // The top photo drives both the tab stop and the marker on the metric rail.
  // Moving it should not rerender the folder tree or the rest of the app.
  return (
    <div className="grid-body flex-1 min-h-0" data-grid-body>
      <div className="grid-body-main relative min-h-0 min-w-0" data-grid-body-main>
        <div className="gallery-update" role="status">
          {showUpdate && 'Updating results…'}
        </div>
        {grid}
      </div>
      <MetricRailSlot
        settings={metricRail}
        disabled={interactionDisabled}
        items={items}
        currentIndex={leadingPath ? pathToIndex.get(leadingPath) : undefined}
      />
    </div>
  )
}
