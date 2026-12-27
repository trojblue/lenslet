import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { CompareOrderMode, BrowseItemPayload, FilterAST } from '../../lib/types'
import { subscribeAnnotationSnapshots } from '../../api/items'
import { isRatingClause, matchesRating } from '../../features/browse/model/filters'
import type { GridRange } from '../../features/browse/model/gridSelection'
import {
  readHash, replaceHash, replaceImageHash, resolveHashTargets, viewerMatchesPreviousGallery, writeImageHash,
} from '../routing/hash'
import { readCompareEntry, writeCompareEntry } from '../routing/compareHistory'
import { createMediaHistory } from '../routing/mediaHistory'
import { browseEntityStore, indexBrowseItems } from '../model/browseEntityStore'
import { overlayLiveBrowseEntity } from './useGridPresentation'
import { useBrowseEntityVersion } from './useBrowseEntities'
import type { FocusGridCell } from './useGalleryFocus'

type ViewerNavigation = {
  paths: string[]
  // Peer edits have their own fixed sequence outside the current result.
  selection?: string[]
  anchor?: string
  revision?: number
  excludedByRating?: ReadonlySet<string>
  // Inspecting a photo while choosing a set still follows the paged gallery.
  preview?: GallerySelection & { origin: string }
}

type GallerySelection = {
  selectedPaths: string[]
  range?: GridRange
}

export function useSelectionState() {
  const [viewer, setViewer] = useState(() => resolveHashTargets(readHash()).imageTarget)
  const [compareIndex, setCompareIndex] = useState(() => readCompareEntry()?.index ?? null)
  const [selection, setSelection] = useState<GallerySelection>(() => ({
    selectedPaths: viewer ? [viewer] : readCompareEntry()?.paths ?? [],
  }))
  // A grid gesture can anchor a range at a photo it just deselected. A
  // replacement from the viewer, history or a menu must retire that anchor.
  const setSelectedPaths = useCallback((update: SetStateAction<string[]>, range?: GridRange) => {
    setSelection(current => {
      const paths = typeof update === 'function' ? update(current.selectedPaths) : update
      return paths === current.selectedPaths ? current : { selectedPaths: paths, range }
    })
  }, [])
  return { viewer, setViewer, compareIndex, setCompareIndex, ...selection, setSelectedPaths }
}

type UseAppSelectionViewerCompareParams = {
  selection: ReturnType<typeof useSelectionState>
  multiSelectMode: boolean
  current: string
  itemPaths: string[]
  windowRevision: number
  filters: FilterAST
  items: BrowseItemPayload[]
  selectionPool: BrowseItemPayload[]
  compareOrderMode: CompareOrderMode
  membershipSettled: boolean
  offPageItems: BrowseItemPayload[]
  offPagePositions: ReadonlyMap<string, number>
  windowOffset: number
  loadMore: (() => void) | undefined
  loadPrevious: (() => void) | undefined
  focusGridCell: FocusGridCell
}

type UseAppSelectionViewerCompareResult = {
  selectedPaths: string[]
  setSelectedPaths: Dispatch<SetStateAction<string[]>>
  viewer: string | null
  compareOpen: boolean
  restoreGridToSelectionToken: number
  bumpRestoreGridToSelectionToken: () => void
  selectedItems: BrowseItemPayload[]
  compareItems: BrowseItemPayload[]
  comparePaths: string[]
  compareIndexClamped: number
  compareA: BrowseItemPayload | null
  compareB: BrowseItemPayload | null
  canComparePrev: boolean
  canCompareNext: boolean
  compareEnabled: boolean
  canPrevImage: boolean
  canNextImage: boolean
  overlayActive: boolean
  rememberFocusedPath: (path: string) => void
  openViewer: (path: string, updates?: string[]) => void
  closeViewer: () => void
  openCompare: () => void
  closeCompare: () => void
  handleCompareNavigate: (delta: number) => void
  handleNavigate: (delta: number) => string | undefined
  resetViewerState: () => void
  resetForScopeBoundary: (explicitViewerPath?: string | null) => void
  syncHistorySelection: (imageTarget: string | null, changedSearch: boolean) => void
}

export function resolveSelectionOrderedItems(
  selectedPaths: readonly string[],
  byPath: ReadonlyMap<string, BrowseItemPayload>,
): BrowseItemPayload[] {
  const ordered: BrowseItemPayload[] = []
  for (const path of selectedPaths) {
    const item = byPath.get(path)
    if (item) ordered.push(item)
  }
  return ordered
}

export function resolveCompareOrderedItems(
  selection: BrowseItemPayload[],
  items: readonly BrowseItemPayload[],
  compareOrderMode: CompareOrderMode,
): BrowseItemPayload[] {
  if (compareOrderMode === 'selection' || !selection.length) return selection
  const selected = new Set(selection.map(item => item.path))
  return items.filter(item => selected.has(item.path))
}

// Both sets are already in gallery order. The loaded page is contiguous,
// so the sparse selection can straddle it but cannot interleave with it.
export function mergeSelectionWindow(
  items: BrowseItemPayload[],
  windowOffset: number,
  offPageItems: BrowseItemPayload[],
  positions: ReadonlyMap<string, number>,
): BrowseItemPayload[] {
  if (!offPageItems.length) return items
  const following = offPageItems.findIndex(item => positions.get(item.path)! >= windowOffset)
  if (following === -1) return [...offPageItems, ...items]
  return [...offPageItems.slice(0, following), ...items, ...offPageItems.slice(following)]
}

export function reconcileSettledSelection(
  selectedPaths: string[],
  membershipPaths: readonly string[],
  membershipSettled: boolean,
): string[] {
  if (!membershipSettled || !selectedPaths.length) return selectedPaths
  const membership = new Set(membershipPaths)
  const next = selectedPaths.filter((path) => membership.has(path))
  return next.length === selectedPaths.length ? selectedPaths : next
}

export function resolveRetainedCompareItems(
  selectedPaths: readonly string[],
  retainedItems: readonly BrowseItemPayload[],
  selectedItems: readonly BrowseItemPayload[],
): BrowseItemPayload[] {
  const selected = new Set(selectedPaths)
  const liveByPath = new Map(selectedItems.map((item) => [item.path, item]))
  return retainedItems
    .filter((item) => selected.has(item.path))
    .map((item) => liveByPath.get(item.path) ?? item)
}

export function resolveAdjacentImagePath(
  itemPaths: readonly string[],
  currentPath: string | null | undefined,
  delta: number,
): string | null {
  if (!itemPaths.length || !currentPath) return null
  const idx = itemPaths.indexOf(currentPath)
  if (idx === -1) return null
  const next = Math.min(itemPaths.length - 1, Math.max(0, idx + delta))
  const nextPath = itemPaths[next]
  if (!nextPath || nextPath === currentPath) return null
  return nextPath
}

// Do not splice changed results into a visit. Only the ends may grow,
// and only around one contiguous run of the original photos. Locally
// rated photos keep their places even after leaving the gallery filter.
export function extendViewerOrder(
  navigation: ViewerNavigation,
  loaded: string[],
  windowRevision: number,
): string[] | null {
  const { paths, selection, excludedByRating } = navigation
  if (selection) return null
  if (!paths.length) return loaded
  if (navigation.revision !== windowRevision || !loaded.length) return null
  if (paths === loaded) return paths

  let remaining = paths
  if (excludedByRating?.size) {
    const present = new Set(loaded)
    remaining = paths.filter(path => !excludedByRating.has(path) || present.has(path))
  }
  if (!remaining.length) return null
  if (loaded.length < remaining.length) {
    // Clearing a rating can push a previously visited boundary photo
    // onto the next page. Keep the visit, and allow the missing page to
    // load, but never add anything until the whole sequence matches.
    const offset = remaining.indexOf(loaded[0])
    return offset >= 0 && loaded.every((path, i) => remaining[offset + i] === path) ? paths : null
  }
  const start = loaded.indexOf(remaining[0])
  if (start < 0 || !remaining.every((path, i) => loaded[start + i] === path)) return null
  if (remaining.length === paths.length) return loaded
  if (remaining.length === loaded.length) return paths
  return [...loaded.slice(0, start), ...paths, ...loaded.slice(start + remaining.length)]
}

export function resolveViewerGridRestorePath(
  selectedPaths: readonly string[],
  viewerPath: string | null | undefined,
  rememberedPath: string | null | undefined,
): string | null {
  return viewerPath ?? selectedPaths[0] ?? rememberedPath ?? null
}

export function resolveScopeBoundaryViewerPath(explicitViewerPath: string | null | undefined): string | null {
  return explicitViewerPath || null
}

export function useAppSelectionViewerCompare({
  selection,
  multiSelectMode,
  current,
  itemPaths,
  windowRevision,
  filters,
  items,
  selectionPool,
  compareOrderMode,
  membershipSettled,
  offPageItems,
  offPagePositions,
  windowOffset,
  loadMore,
  loadPrevious,
  focusGridCell,
}: UseAppSelectionViewerCompareParams): UseAppSelectionViewerCompareResult {
  const { viewer, setViewer, compareIndex, setCompareIndex, selectedPaths, setSelectedPaths } = selection
  const compareOpen = compareIndex !== null
  const [mediaHistory] = useState(createMediaHistory)
  const mediaView = viewer ? 'viewer' : compareOpen ? 'compare' : null
  useLayoutEffect(() => {
    if (!mediaView) return
    window.addEventListener('pagehide', mediaHistory.flush)
    return () => {
      mediaHistory.cancel()
      window.removeEventListener('pagehide', mediaHistory.flush)
    }
  }, [mediaHistory, mediaView])
  const [navigation, setNavigation] = useState<ViewerNavigation>(() => window.history.state?.updates ?? { paths: [] })
  const [restoreGridToSelectionToken, setRestoreGridToSelectionToken] = useState(0)
  const lastFocusedPathRef = useRef<string | null>(null)
  const selectedItemsRef = useRef<BrowseItemPayload[]>([])
  const compareItemsRef = useRef<BrowseItemPayload[]>([])
  const selectedEntityVersion = useBrowseEntityVersion(selectedPaths)

  // Only loaded grid rows participate in scrolling and keyboard navigation.
  const membership = useMemo(
    () => mergeSelectionWindow(items, windowOffset, offPageItems, offPagePositions),
    [items, windowOffset, offPageItems, offPagePositions],
  )
  useLayoutEffect(() => {
    if (viewer || !selectedPaths.length) return
    const paths = offPageItems.length ? [...itemPaths, ...offPageItems.map((item) => item.path)] : itemPaths
    const next = reconcileSettledSelection(selectedPaths, paths, membershipSettled)
    if (next !== selectedPaths) setSelectedPaths(next)
  }, [itemPaths, offPageItems, membershipSettled, selectedPaths, setSelectedPaths, viewer])

  // Reuse one index through keyboard steps. While a new list settles, only
  // previously selected items are eligible to remain in the Inspector.
  const candidatesByPath = useMemo(
    () => membershipSettled
      ? indexBrowseItems(membership, selectionPool)
      : indexBrowseItems(selectedItemsRef.current),
    [membershipSettled, membership, selectionPool],
  )
  const selectedBaseItems = useMemo(
    () => resolveSelectionOrderedItems(selectedPaths, candidatesByPath),
    [selectedPaths, candidatesByPath],
  )
  useLayoutEffect(() => {
    if (membershipSettled) selectedItemsRef.current = selectedBaseItems
  }, [membershipSettled, selectedBaseItems])
  const selectedItems = useMemo(() => selectedBaseItems.flatMap((base) => {
    const item = overlayLiveBrowseEntity(base, browseEntityStore.get(base.path))
    return item ? [item] : []
  }), [selectedBaseItems, selectedEntityVersion])
  const compareItems = useMemo(() => {
    if (membershipSettled) return resolveCompareOrderedItems(selectedItems, membership, compareOrderMode)
    return resolveRetainedCompareItems(selectedPaths, compareItemsRef.current, selectedItems)
  }, [membershipSettled, selectedItems, selectedPaths, membership, compareOrderMode])
  useLayoutEffect(() => {
    if (membershipSettled) compareItemsRef.current = compareItems
  }, [membershipSettled, compareItems])
  const comparePaths = useMemo(() => compareItems.map((it) => it.path), [compareItems])
  const compareMaxIndex = Math.max(0, compareItems.length - 2)
  const compareIndexClamped = Math.min(compareIndex ?? 0, compareMaxIndex)
  const compareA = compareItems[compareIndexClamped] ?? null
  const compareB = compareItems[compareIndexClamped + 1] ?? null
  const canComparePrev = compareIndexClamped > 0
  const canCompareNext = compareIndexClamped < compareItems.length - 2
  const compareEnabled = compareItems.length >= 2 && compareItems.length === selectedPaths.length
  const overlayActive = viewer != null || compareOpen
  const navCurrent = viewer ?? selectedPaths[0] ?? null
  const galleryVisit = !!viewer && !navigation.selection
  useLayoutEffect(() => {
    if (!galleryVisit) return
    const ratings = filters.and.filter(isRatingClause)
    if (!ratings.length) return
    return subscribeAnnotationSnapshots(({ path, sidecar, mutationId, changedFields }) => {
      // A conflict or peer read is not a successful local write.
      if (!mutationId || !changedFields.includes('star')) return
      const excluded = !ratings.every(clause => matchesRating(sidecar.star, clause))
      setNavigation(current => {
        if (current.revision !== windowRevision || !current.paths.includes(path)
          || !!current.excludedByRating?.has(path) === excluded) return current
        const excludedByRating = new Set(current.excludedByRating)
        if (excluded) excludedByRating.add(path)
        else excludedByRating.delete(path)
        return { ...current, excludedByRating }
      })
    })
  }, [filters, galleryVisit, windowRevision])

  const extended = useMemo(() => galleryVisit && membershipSettled
    ? extendViewerOrder(navigation, itemPaths, windowRevision) : null,
  [galleryVisit, membershipSettled, navigation, itemPaths, windowRevision])
  const activeViewerNavPaths = viewer ? extended ?? navigation.paths : itemPaths
  const navIdx = navCurrent ? activeViewerNavPaths.indexOf(navCurrent) : -1
  const canPrevImage = navIdx > 0
  const canNextImage = navIdx >= 0 && navIdx < activeViewerNavPaths.length - 1

  // Follow the viewer at page boundaries, never the hidden grid's old
  // scroll position. Peer reviews and reordered results keep their own sequence.
  useEffect(() => {
    if (!extended || navIdx < 0) return
    if (navIdx <= 2 && loadPrevious) loadPrevious()
    else if (navIdx >= extended.length - 3) loadMore?.()
  }, [extended, loadMore, loadPrevious, navIdx])

  // On reload the pair can already be visible from the sparse window.
  // Restore the grid behind it only as far as the user previously browsed.
  useEffect(() => {
    if (!compareOpen || !membershipSettled || !offPageItems.length || !loadMore) return
    const entry = readCompareEntry()
    if (entry && itemPaths.length < entry.loaded) loadMore()
  }, [compareOpen, itemPaths.length, loadMore, membershipSettled, offPageItems.length])

  const bumpRestoreGridToSelectionToken = useCallback(() => {
    setRestoreGridToSelectionToken((token) => token + 1)
  }, [])

  const restoreGridToPath = useCallback((path: string | null | undefined) => {
    if (!path) return
    lastFocusedPathRef.current = path
    // Back can arrive before the requested file finishes decoding.
    setSelectedPaths((current) => current[0] === path ? current : [path])
    setRestoreGridToSelectionToken((token) => token + 1)
    focusGridCell(path)
  }, [focusGridCell])

  const rememberFocusedPath = useCallback((path: string) => {
    lastFocusedPathRef.current = path
  }, [])

  const resetViewerState = useCallback(() => {
    setViewer(null)
    setNavigation({ paths: [] })
  }, [])

  const resetForScopeBoundary = useCallback((explicitViewerPath?: string | null) => {
    const preservedViewer = resolveScopeBoundaryViewerPath(explicitViewerPath)
    const entry = readCompareEntry()
    setCompareIndex(entry?.index ?? null)
    if (entry) {
      setSelectedPaths(entry.paths)
      return
    }
    if (preservedViewer) {
      setViewer(preservedViewer)
      setNavigation(window.history.state?.updates ?? { paths: [] })
      setSelectedPaths([preservedViewer])
      lastFocusedPathRef.current = preservedViewer
      return
    }

    setSelectedPaths([])
    setViewer(null)
    setNavigation({ paths: [] })
    lastFocusedPathRef.current = null
  }, [])

  const returnFromViewer = useCallback(() => {
    // Peer edits may be outside the filtered result. Reviewing them must
    // leave both the gallery selection and its scroll position intact.
    if (navigation.selection) {
      setSelectedPaths(navigation.selection, navigation.anchor ? { anchor: navigation.anchor } : undefined)
      focusGridCell(null)
    } else if (navigation.preview) {
      const { selectedPaths, range, origin } = navigation.preview
      setSelectedPaths(selectedPaths, range)
      // Space applies to the focused photo, which can be outside the set.
      focusGridCell(origin, { focusVisible: true })
    } else {
      restoreGridToPath(resolveViewerGridRestorePath(selectedPaths, viewer, lastFocusedPathRef.current))
    }
    resetViewerState()
  }, [navigation, focusGridCell, resetViewerState, restoreGridToPath, selectedPaths, viewer])

  // Pick order and the range anchor belong to this visit. On Forward, take
  // the gallery's current picks instead of reviving a stale copy from history.
  const previewFrom = useCallback((origin: string) => {
    if (!multiSelectMode && selectedPaths.length <= 1) return
    return { origin, selectedPaths, range: selection.range }
  }, [multiSelectMode, selectedPaths, selection.range])

  const syncHistorySelection = useCallback((imageTarget: string | null, changedSearch: boolean) => {
    // Back and Forward have already moved to a different entry.
    mediaHistory.cancel()
    const entry = readCompareEntry()
    if (entry) {
      resetViewerState()
      setSelectedPaths(entry.paths)
      setCompareIndex(entry.index)
      return
    }
    if (compareOpen) {
      setCompareIndex(null)
      focusGridCell(null)
    }
    if (imageTarget) {
      setViewer(imageTarget)
      const preview = viewer ? navigation.preview : previewFrom(imageTarget)
      setNavigation(window.history.state?.updates ?? {
        paths: [],
        preview: changedSearch ? undefined : preview,
      })
      setSelectedPaths([imageTarget])
    } else if (viewer && changedSearch) {
      // The destination search owns its selection, even if this photo also
      // occurs in its results. Only restore the viewer in its own gallery.
      resetViewerState()
    } else if (viewer) {
      returnFromViewer()
    }
  }, [compareOpen, focusGridCell, mediaHistory, navigation.preview, previewFrom, resetViewerState, returnFromViewer, viewer])

  const openViewer = useCallback((path: string, updates?: string[]) => {
    mediaHistory.flush()
    const review = updates ? { paths: updates, selection: selectedPaths, anchor: selection.range?.anchor } : undefined
    if (!review) lastFocusedPathRef.current = path
    setViewer(path)
    setSelectedPaths([path])
    setNavigation(review ?? {
      paths: itemPaths.includes(path) ? itemPaths : [],
      revision: windowRevision,
      preview: previewFrom(path),
    })
    writeImageHash(path, current, review)
  }, [current, itemPaths, mediaHistory, previewFrom, selectedPaths, selection.range, windowRevision])

  const closeViewer = useCallback(() => {
    mediaHistory.flush()
    returnFromViewer()
    if (viewerMatchesPreviousGallery()) window.history.back()
    else replaceHash(current)
  }, [current, mediaHistory, returnFromViewer])

  const openCompare = useCallback(() => {
    if (compareOpen || !compareEnabled) return
    const replace = Boolean(viewer && viewerMatchesPreviousGallery())
    if (viewer) {
      resetViewerState()
      replaceHash(current)
    }
    writeCompareEntry({ paths: selectedPaths, index: 0, loaded: itemPaths.length }, replace)
    setCompareIndex(0)
  }, [compareOpen, compareEnabled, current, itemPaths.length, resetViewerState, selectedPaths, viewer])

  const closeCompare = useCallback(() => {
    mediaHistory.flush()
    setCompareIndex(null)
    if (readCompareEntry()) window.history.back()
    focusGridCell(null)
  }, [focusGridCell, mediaHistory])

  const handleCompareNavigate = useCallback((delta: number) => {
    setCompareIndex(prev => prev === null ? null : Math.min(compareMaxIndex, Math.max(0, prev + delta)))
  }, [compareMaxIndex])

  const handleNavigate = useCallback((delta: number) => {
    const currentPath = viewer ?? selectedPaths[0]
    const nextPath = resolveAdjacentImagePath(activeViewerNavPaths, currentPath, delta)
    if (!nextPath) return
    if (viewer) {
      setViewer(nextPath)
      mediaHistory.schedule(() => replaceImageHash(nextPath))
      // The viewer promotes selection together with its decoded pixels.
    } else {
      setSelectedPaths([nextPath])
    }
    lastFocusedPathRef.current = nextPath
    return nextPath
  }, [activeViewerNavPaths, mediaHistory, selectedPaths, viewer])

  useLayoutEffect(() => {
    if (!viewer || !extended || navigation.paths.length === extended.length || !extended.includes(viewer)) return
    setNavigation(current => current === navigation ? { ...navigation, paths: extended, revision: windowRevision } : current)
  }, [extended, viewer, navigation, windowRevision])

  useLayoutEffect(() => {
    if (!compareOpen || !membershipSettled) return
    const entry = readCompareEntry()
    if (!entry) return
    if (!compareEnabled) {
      if (compareItems.length < 2) closeCompare()
      return
    }
    if (compareIndex !== compareIndexClamped) setCompareIndex(compareIndexClamped)
    if (entry.index !== compareIndexClamped
        || entry.paths.length !== selectedPaths.length) {
      mediaHistory.schedule(() => writeCompareEntry({ ...entry, paths: selectedPaths, index: compareIndexClamped }, true))
    } else {
      // Reversing direction can return to the last saved pair before the timer.
      mediaHistory.cancel()
    }
  }, [compareOpen, compareEnabled, compareItems.length, compareIndex, compareIndexClamped,
    mediaHistory, membershipSettled, selectedPaths, closeCompare])

  return {
    selectedPaths,
    setSelectedPaths,
    viewer,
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
    canPrevImage,
    canNextImage,
    overlayActive,
    rememberFocusedPath,
    openViewer,
    closeViewer,
    openCompare,
    closeCompare,
    handleCompareNavigate,
    handleNavigate,
    resetViewerState,
    resetForScopeBoundary,
    syncHistorySelection,
  }
}
