import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import { skipToken, useQuery } from '@tanstack/react-query'
import type { CompareOrderMode, BrowseItemPayload, BrowseOrderEdit, ViewerPosition, ViewState } from '../../lib/types'
import { api } from '../../api/client'
import { analysisQueryKey, buildBrowseQueryRequest, semanticQueryRevision, type BrowseQueryOptions } from '../../api/folders'
import { subscribeAnnotationSnapshots } from '../../api/items'
import { BACKEND_BROWSE_PAGE_SIZE } from '../../lib/constants'
import { retryImageRead } from '../../lib/fetcher'
import { isRatingClause, matchesRating } from '../../features/browse/model/filters'
import { getViewerFilePrefetchPaths } from '../../features/browse/model/prefetchPolicy'
import type { GridOrder } from '../../features/browse/model/gridMediaWindow'
import type { GridRange } from '../../features/browse/model/gridSelection'
import {
  readHash, replaceHash, replaceImageHash, resolveHashTargets, viewerMatchesPreviousGallery, writeImageHash,
} from '../routing/hash'
import { readCompareEntry, writeCompareEntry } from '../routing/compareHistory'
import { createMediaHistory } from '../routing/mediaHistory'
import { browseEntityStore, indexBrowseItems } from '../model/browseEntityStore'
import { overlayLiveBrowseEntity, usePresentedValue } from './useGridPresentation'
import { useBrowseEntityVersion } from './useBrowseEntities'
import type { PageFailure } from './useAppDataScope'
import type { FocusGridCell } from './useGalleryFocus'
import type { ViewerJump } from './useGalleryJump'

type ViewerRange = {
  offset: number
  total: number
  generation?: string
  // Local removals already accounted for by this server order.
  confirmedExclusions?: ReadonlySet<string>
}

type ViewerNavigation = {
  paths: string[]
  range?: ViewerRange
  // Peer edits have their own fixed sequence outside the current result.
  selection?: string[]
  anchor?: string
  revision?: number
  excludedByRating?: ReadonlySet<string>
  requestedOrder?: { view: ViewState; path: string }
  // Inspecting a photo while choosing a set still follows the paged gallery.
  preview?: GallerySelection & { origin: string; changedPage: boolean; restorePage: () => void }
}

type GallerySelection = {
  selectedPaths: string[]
  range?: GridRange
}

export function useSelectionState() {
  const [{ viewer, viewerRepeatFrom }, setVisit] = useState<{ viewer: string | null; viewerRepeatFrom?: string }>(() => ({
    viewer: resolveHashTargets(readHash()).imageTarget,
  }))
  const setViewer = useCallback((path: string | null, repeatFrom?: string) => {
    setVisit({ viewer: path, viewerRepeatFrom: repeatFrom })
  }, [])
  const [compareIndex, setCompareIndex] = useState(() => readCompareEntry()?.index ?? null)
  const [selection, setSelection] = useState<GallerySelection & { repeatFrom?: string }>(() => ({
    selectedPaths: viewer ? [viewer] : readCompareEntry()?.paths ?? [],
  }))
  const repeating = !!(selection.repeatFrom || viewerRepeatFrom)
  // At the end of the list the key can still be down, but the target
  // stops moving. A missed release must not strand the last request.
  useLayoutEffect(() => {
    if (!viewerRepeatFrom) return
    const id = window.setTimeout(() => {
      setVisit(current => current.viewerRepeatFrom === viewerRepeatFrom ? { viewer: current.viewer } : current)
    }, 160)
    return () => window.clearTimeout(id)
  }, [viewerRepeatFrom])
  // An arrow key may be released outside the grid or after switching windows.
  useLayoutEffect(() => {
    if (!repeating) return
    const finish = () => {
      setSelection(current => current.repeatFrom ? { ...current, repeatFrom: undefined } : current)
      setVisit(current => current.viewerRepeatFrom ? { viewer: current.viewer } : current)
    }
    const controller = new AbortController()
    const { signal } = controller
    window.addEventListener('keyup', finish, { capture: true, signal })
    window.addEventListener('pointerdown', finish, { capture: true, signal })
    window.addEventListener('blur', finish, { signal })
    document.addEventListener('visibilitychange', finish, { signal })
    return () => controller.abort()
  }, [repeating])
  // A grid gesture can anchor a range at a photo it just deselected. A
  // replacement from the viewer, history or a menu must retire that anchor.
  const setSelectedPaths = useCallback((update: SetStateAction<string[]>, range?: GridRange, repeat = false) => {
    setSelection(current => {
      const paths = typeof update === 'function' ? update(current.selectedPaths) : update
      if (paths === current.selectedPaths) return current
      const repeatFrom = repeat && current.selectedPaths.length === 1 ? current.selectedPaths[0] : undefined
      return { selectedPaths: paths, range, repeatFrom }
    })
  }, [])
  return { viewer, viewerRepeatFrom, setViewer, compareIndex, setCompareIndex, ...selection, setSelectedPaths }
}

type UseAppSelectionViewerCompareParams = {
  selection: ReturnType<typeof useSelectionState>
  retainGallery: boolean
  multiSelectMode: boolean
  current: string
  order: GridOrder
  windowRevision: number
  orderToken?: string | null
  browseQueryOptions: BrowseQueryOptions
  viewState: ViewState
  items: BrowseItemPayload[]
  selectionPool: BrowseItemPayload[]
  compareOrderMode: CompareOrderMode
  membershipSettled: boolean
  offPageItems: BrowseItemPayload[]
  offPagePositions: ReadonlyMap<string, number>
  windowOffset: number
  filteredCount: number | null
  hasMore: boolean
  pageFailure: PageFailure | null
  pagingBlocked: boolean
  loadMore: (() => void) | undefined
  loadPrevious: (() => void) | undefined
  focusGridCell: FocusGridCell
  captureGalleryReturn: () => () => void
}

type UseAppSelectionViewerCompareResult = {
  selectedPaths: string[]
  range?: GridRange
  setSelectedPaths: Dispatch<SetStateAction<string[]>>
  viewer: string | null
  viewerPosition: ViewerPosition
  viewerJump: ViewerJump | null
  viewerOrderFrozen: boolean
  requestViewerOrder: (view: ViewState) => void
  overlayItems: ReadonlyMap<string, BrowseItemPayload> | null
  viewerNeighbors: string[]
  nextViewerPath?: string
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
  viewerPaging: 'pending' | 'earlierError' | 'laterError' | 'changed' | null
  canPrevImage: boolean
  canNextImage: boolean
  overlayActive: boolean
  rememberFocusedPath: (path: string) => void
  openViewer: (path: string, updates?: string[]) => void
  closeViewer: () => void
  openCompare: () => void
  closeCompare: () => void
  handleCompareNavigate: (delta: number) => void
  handleNavigate: (delta: number, deferRead?: boolean) => string | undefined
  returnFromViewer: () => void
  resetViewerState: () => void
  resetForScopeBoundary: (explicitViewerPath?: string | null, resume?: boolean) => void
  syncHistorySelection: (imageTarget: string | null, changedSearch: boolean) => void
}

export function resolveSelectionOrderedItems(
  selectedPaths: readonly string[],
  byPath: Pick<ReadonlyMap<string, BrowseItemPayload>, 'get'>,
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
  inResult: (path: string) => boolean,
  membershipSettled: boolean,
): string[] {
  if (!membershipSettled || !selectedPaths.length) return selectedPaths
  const next = selectedPaths.filter(inResult)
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
  index: number,
  delta: number,
): string | null {
  if (index < 0 || index >= itemPaths.length) return null
  const next = Math.min(itemPaths.length - 1, Math.max(0, index + delta))
  return next === index ? null : itemPaths[next]
}

function pendingRatingChange(range: ViewerRange, page: ViewerRange, excluded?: ReadonlySet<string>): boolean {
  const count = excluded?.size ?? 0
  if (page.total + count !== range.total) return false
  const confirmed = range.confirmedExclusions
  if (confirmed === excluded) return false
  if (count !== (confirmed?.size ?? 0)) return true
  // A removal and an undo can settle together without changing the count.
  for (const path of excluded ?? []) if (!confirmed?.has(path)) return true
  return false
}

// Do not splice changed results into a visit. Only the ends may grow,
// and only around one contiguous run of the original photos. Locally
// rated photos keep their places even after leaving the gallery filter.
export function extendViewerOrder(
  navigation: ViewerNavigation,
  loaded: string[],
  windowRevision: number,
  page?: ViewerRange,
): string[] | null {
  const { paths, selection, excludedByRating, range } = navigation
  if (selection) return null
  if (!paths.length) return loaded
  if (navigation.revision !== windowRevision || !loaded.length) return null

  // A jump replaces the loaded window. Matching every row in this page
  // no longer proves that positions on an earlier page are unchanged.
  if (range?.generation && page && range.generation !== page.generation
    && paths.length < range.total && !pendingRatingChange(range, page, excludedByRating)) return null

  // A peer can change an unseen page without touching any loaded path.
  // Only an actual prepend can move the start. Only our confirmed
  // exclusions can account for a smaller result.
  const aligned = (prepend: number, exclusions: number) => !range || (
    page && range.offset === page.offset + prepend && range.total === page.total + exclusions
  )
  if (paths === loaded) return aligned(0, 0) ? paths : null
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
    return offset >= 0 && aligned(-offset, paths.length - remaining.length)
      && loaded.every((path, i) => remaining[offset + i] === path) ? paths : null
  }
  const start = loaded.indexOf(remaining[0])
  if (start < 0 || !aligned(start, paths.length - remaining.length)
    || !remaining.every((path, i) => loaded[start + i] === path)) return null
  if (remaining.length === paths.length) return loaded
  if (remaining.length === loaded.length) return paths
  return [...loaded.slice(0, start), ...paths, ...loaded.slice(start + remaining.length)]
}

export function resolveViewerRange(
  navigation: ViewerNavigation, extended: string[] | null, page?: ViewerRange,
): ViewerRange | undefined {
  const { range, paths, excludedByRating } = navigation
  if (navigation.selection) return { offset: 0, total: paths.length }
  if (!extended || !page) return range
  const offset = range && extended === paths ? range.offset : page.offset
  // The gallery can project an acknowledged removal before the server
  // supplies its new order. Only that new token consumes the local change.
  const sameOrder = range?.generation === page.generation
  if (sameOrder && range?.offset === offset) return range
  return {
    offset, total: range?.total ?? page.total, generation: page.generation,
    confirmedExclusions: sameOrder ? range?.confirmedExclusions : excludedByRating,
  }
}

// An unseen peer reorder can arrive in the same refresh as a local rating.
// Reverse just the local changes, indexing the new order before any edits.
export function viewerOrderEdits(visit: ViewerNavigation): BrowseOrderEdit[] {
  const { paths, range, excludedByRating } = visit
  const changes: BrowseOrderEdit[] = []
  let index = range?.offset ?? 0
  for (const path of paths) {
    const excluded = !!excludedByRating?.has(path)
    if (excluded !== !!range?.confirmedExclusions?.has(path)) {
      changes.push({ index, path, insert: excluded })
    }
    if (!excluded) index++
  }
  return changes
}

function useViewerOrderCheck(
  options: BrowseQueryOptions, visit: ViewerNavigation, candidate: string[] | null, page?: ViewerRange,
) {
  const { range } = visit
  const previous = range?.generation
  const current = page?.generation
  const verify = !!candidate && !!previous && !!current && previous !== current && visit.paths.length < range.total
  const edits = useMemo(() => verify ? viewerOrderEdits(visit) : null, [verify, visit])
  const queryRevision = edits ? semanticQueryRevision(analysisQueryKey(options)) : 0
  const check = useQuery({
    queryKey: edits ? ['viewer-order', queryRevision, previous, current, edits] : ['viewer-order'],
    queryFn: edits ? async ({ signal }) => {
      if (!edits.length || edits.length > BACKEND_BROWSE_PAGE_SIZE) return false
      const request = buildBrowseQueryRequest({ ...options, limit: 1, projection: undefined })
      const result = await api.queryFolder({ ...request, order_check: edits }, { signal, queryRevision })
      return result.order_token === current && result.adjusted_order_token === previous
    } : skipToken,
    staleTime: Infinity, gcTime: 0, retry: retryImageRead(1), refetchOnWindowFocus: false,
  })
  return {
    extended: !edits || check.data ? candidate : null,
    pending: !!edits && !check.isSuccess,
    failure: edits && check.isError ? { at: check.errorUpdatedAt, retry: check.refetch } : null,
  }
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
  retainGallery,
  multiSelectMode,
  current,
  order: { paths: itemPaths, pathToIndex },
  windowRevision,
  orderToken,
  browseQueryOptions,
  viewState,
  items,
  selectionPool,
  compareOrderMode,
  membershipSettled,
  offPageItems,
  offPagePositions,
  windowOffset,
  filteredCount,
  hasMore,
  pageFailure,
  pagingBlocked,
  loadMore,
  loadPrevious,
  focusGridCell,
  captureGalleryReturn,
}: UseAppSelectionViewerCompareParams): UseAppSelectionViewerCompareResult {
  const { viewer, setViewer, compareIndex, setCompareIndex, setSelectedPaths } = selection
  const compareOpen = compareIndex !== null
  const [navigation, setNavigation] = useState<ViewerNavigation>(() => window.history.state?.updates ?? { paths: [] })
  const [direction, setDirection] = useState(1)
  const { filters } = viewState
  // Only an explicit Sort action starts a new visit at the current photo.
  // Keep the existing order through failed requests, filters and peer edits.
  const requestViewerOrder = useCallback((view: ViewState) => {
    if (!viewer) return
    setNavigation(current => current.selection ? current
      : { ...current, requestedOrder: { view, path: viewer } })
  }, [viewer])
  const request = navigation.requestedOrder
  const ranking = request && request.view === viewState && request.path === viewer
  if (request && (!ranking || membershipSettled)) {
    // Start like a linked photo. Adopt the new order once it contains
    // this image. An excluded photo has no sequence to freeze if a later
    // change brings it back into the results.
    setNavigation(ranking
      ? { paths: [], preview: navigation.preview }
      : { ...navigation, requestedOrder: undefined })
  }
  // Peer reviews and previews inspect one photo without replacing the
  // gallery picks. Escape and canceling a folder change resume the same set.
  const returnSelection = useMemo<GallerySelection | undefined>(() => navigation.selection
    ? { selectedPaths: navigation.selection, range: navigation.anchor ? { anchor: navigation.anchor } : undefined }
    : navigation.preview, [navigation])
  const gallery = usePresentedValue({
    selectedPaths: selection.selectedPaths, range: selection.range, preview: navigation.preview, returnSelection,
  }, retainGallery)
  const { selectedPaths, range } = viewer || compareOpen ? selection : gallery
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
  const [restoreGridToSelectionToken, setRestoreGridToSelectionToken] = useState(0)
  const lastFocusedPathRef = useRef<string | null>(null)
  const selectedItemsRef = useRef<BrowseItemPayload[]>([])
  const compareItemsRef = useRef<BrowseItemPayload[]>([])
  const selectedEntityVersion = useBrowseEntityVersion(selectedPaths)

  useLayoutEffect(() => {
    if (viewer || !selectedPaths.length) return
    const inResult = (path: string) => pathToIndex.has(path) || offPagePositions.has(path)
    const next = reconcileSettledSelection(selectedPaths, inResult, membershipSettled)
    if (next !== selectedPaths) setSelectedPaths(next)
  }, [pathToIndex, offPagePositions, membershipSettled, selectedPaths, setSelectedPaths, viewer])

  // Share the grid's index. Only off-page selections and the wider
  // similarity pool need separate entries.
  const overlayActive = viewer != null || compareOpen
  const needRows = overlayActive || (membershipSettled && selectedPaths.length > 0)
  const rowsByPath = useMemo(() => {
    if (!needRows) return null
    const extra = indexBrowseItems(offPageItems, items === selectionPool ? [] : selectionPool)
    return {
      get(path: string) {
        const index = pathToIndex.get(path)
        return extra.get(path) ?? (index === undefined ? undefined : items[index])
      },
    }
  }, [items, offPageItems, needRows, pathToIndex, selectionPool])
  // An open viewer can step while a new list settles. The Inspector stays
  // limited to the previous selection until its membership is confirmed.
  const candidatesByPath = useMemo(
    () => membershipSettled ? rowsByPath : indexBrowseItems(selectedItemsRef.current),
    [membershipSettled, rowsByPath],
  )
  const selectedBaseItems = useMemo(
    () => candidatesByPath ? resolveSelectionOrderedItems(selectedPaths, candidatesByPath) : [],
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
    if (selectedPaths.length < 2) return []
    if (!membershipSettled) return resolveRetainedCompareItems(selectedPaths, compareItemsRef.current, selectedItems)
    if (compareOrderMode === 'selection') return selectedItems
    const membership = mergeSelectionWindow(items, windowOffset, offPageItems, offPagePositions)
    return resolveCompareOrderedItems(selectedItems, membership, compareOrderMode)
  }, [membershipSettled, selectedItems, selectedPaths, compareOrderMode, items, offPageItems, offPagePositions, windowOffset])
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

  const received = membershipSettled && orderToken !== null
  const page = useMemo(() => filteredCount == null ? undefined
    : { offset: windowOffset, total: filteredCount, generation: orderToken ?? undefined },
  [filteredCount, windowOffset, orderToken])
  const candidate = useMemo(() => galleryVisit && received
    ? extendViewerOrder(navigation, itemPaths, windowRevision, page) : null,
  [galleryVisit, received, navigation, itemPaths, windowRevision, page])
  const { extended, pending, failure } = useViewerOrderCheck(browseQueryOptions, navigation, candidate, page)
  const orderSettled = received && !pending
  const activeViewerNavPaths = viewer ? extended ?? navigation.paths : itemPaths
  const navIdx = useMemo(() => {
    if (!navCurrent) return -1
    if (activeViewerNavPaths === itemPaths) return pathToIndex.get(navCurrent) ?? -1
    return activeViewerNavPaths.indexOf(navCurrent)
  }, [activeViewerNavPaths, itemPaths, navCurrent, pathToIndex])
  // A frozen visit keeps its original positions, even if the gallery
  // changes behind it. A prepended page changes the offset and index together.
  const visitRange = useMemo(() => viewer ? resolveViewerRange(navigation, extended, page) : undefined,
    [extended, navigation, viewer, page])
  const ordinal = visitRange && navIdx >= 0 ? visitRange.offset + navIdx + 1 : null
  // A jump can replace the entire page before its new photo decodes.
  // Losing overlap during that handoff does not mean the order changed.
  const membership = usePresentedValue(
    { frozen: galleryVisit && navIdx >= 0 && !extended, outside: !!extended && navIdx < 0 },
    galleryVisit && (retainGallery || !orderSettled),
  )

  // A viewer visit may be following a selection or the order before a
  // peer edit. Warm the images that its arrow keys will actually visit.
  const viewerNeighbors = useMemo(
    () => viewer ? getViewerFilePrefetchPaths(activeViewerNavPaths, navIdx) : [],
    [activeViewerNavPaths, navIdx, viewer],
  )
  // Keep the live projection of the selected photo. A step changes at
  // most five media targets, even after the whole gallery has loaded.
  const overlayItems = useMemo(() => {
    if (!rowsByPath || !overlayActive) return null
    if (!viewer) return indexBrowseItems(compareItems)
    const targets = resolveSelectionOrderedItems([viewer, ...viewerNeighbors], rowsByPath)
    return indexBrowseItems(targets, selectedItems)
  }, [compareItems, overlayActive, rowsByPath, selectedItems, viewer, viewerNeighbors])
  // Rating the boundary photo can replace the query while its next page
  // is still in flight. Accept one step against the known visit, but wait
  // for the replacement to prove it has the same neighbors before moving.
  const checking = galleryVisit && !membership.frozen && !orderSettled && !pagingBlocked && !pageFailure
    && navigation.revision === windowRevision && !!visitRange
  const atStart = navIdx === 0 && (extended ? windowOffset > 0 : checking && visitRange.offset > 0)
  const atEnd = navIdx >= 0 && navIdx === activeViewerNavPaths.length - 1
    && (extended ? hasMore : checking && ordinal != null && ordinal < visitRange.total)
  // The first image can become the last (and vice versa). The old
  // endpoints can't tell us whether to accept a step into a new sort.
  const awaitingOrder = !!ranking && !pagingBlocked && !membershipSettled
  const canPrevImage = awaitingOrder || navIdx > 0 || atStart
  const canNextImage = awaitingOrder || (navIdx >= 0 && navIdx < activeViewerNavPaths.length - 1) || atEnd
  const changedAtBoundary = galleryVisit && membership.frozen && visitRange && (
    (navIdx === 0 && visitRange.offset > 0)
    || (navIdx === activeViewerNavPaths.length - 1 && ordinal != null && ordinal < visitRange.total)
  )
  const [step, setStep] = useState<{
    from: string; direction: number; revision: number; retrying?: number
  } | null>(null)
  const pageError = failure && (atStart || atEnd) ? { ...failure, direction: atEnd ? 1 : -1 }
    : (atStart && pageFailure?.direction === -1) || (atEnd && pageFailure?.direction === 1) ? pageFailure : null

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
    // Save the final step even when the folder tree closes the viewer.
    mediaHistory.flush()
    setViewer(null)
    setNavigation({ paths: [] })
  }, [mediaHistory])

  const { selectedPaths: resumePaths, range: resumeRange } = gallery.returnSelection ?? gallery
  const resetForScopeBoundary = useCallback((explicitViewerPath?: string | null, resume = false) => {
    const preservedViewer = resolveScopeBoundaryViewerPath(explicitViewerPath)
    const entry = readCompareEntry()
    setCompareIndex(entry?.index ?? null)
    if (entry) {
      setSelectedPaths(entry.paths)
      return
    }
    if (preservedViewer) {
      setViewer(preservedViewer)
      // History already restored this gallery's preview on a canceled switch.
      if (!resume) setNavigation(window.history.state?.updates ?? { paths: [] })
      setSelectedPaths([preservedViewer])
      lastFocusedPathRef.current = preservedViewer
      return
    }

    setSelectedPaths(resume ? resumePaths : [], resume ? resumeRange : undefined)
    setViewer(null)
    setNavigation({ paths: [] })
    lastFocusedPathRef.current = null
  }, [resumePaths, resumeRange])

  const returnFromViewer = useCallback(() => {
    // Peer edits may be outside the filtered result. Reviewing them must
    // leave both the gallery selection and its scroll position intact.
    if (returnSelection) {
      setSelectedPaths(returnSelection.selectedPaths, returnSelection.range)
      if (navigation.preview?.changedPage) navigation.preview.restorePage()
      // Space applies to the focused photo, which can be outside the set.
      if (navigation.preview) focusGridCell(navigation.preview.origin, { focusVisible: true })
      else focusGridCell(null)
    } else {
      restoreGridToPath(resolveViewerGridRestorePath(selectedPaths, viewer, lastFocusedPathRef.current))
    }
    resetViewerState()
  }, [navigation.preview, returnSelection, focusGridCell, resetViewerState, restoreGridToPath, selectedPaths, viewer])

  // Pick order and the range anchor belong to this visit. On Forward, take
  // the gallery's current picks instead of reviving a stale copy from history.
  const previewFrom = useCallback((origin: string, changedPage = false) => {
    if (!multiSelectMode && (!selectedPaths.length || (selectedPaths.length === 1 && selectedPaths[0] === origin))) return
    // A later position jump may replace every loaded row. Capture while
    // the original gallery is visible, and restore only if it was displaced.
    return { origin, selectedPaths, range, changedPage, restorePage: captureGalleryReturn() }
  }, [multiSelectMode, selectedPaths, range, captureGalleryReturn])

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
      // Forward can borrow a different page to inspect a photo without
      // moving the gallery's current picks to that page on return.
      const preview = viewer ? navigation.preview : gallery.preview ?? previewFrom(imageTarget, !pathToIndex.has(imageTarget))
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
  }, [compareOpen, focusGridCell, gallery.preview, mediaHistory, navigation.preview, previewFrom, resetViewerState,
    returnFromViewer, viewer, pathToIndex])

  const openViewer = useCallback((path: string, updates?: string[]) => {
    setDirection(1)
    mediaHistory.flush()
    const review = updates ? { paths: updates, selection: selectedPaths, anchor: range?.anchor } : undefined
    if (!review) lastFocusedPathRef.current = path
    setViewer(path)
    setSelectedPaths([path])
    setNavigation(review ?? {
      paths: pathToIndex.has(path) ? itemPaths : [],
      revision: windowRevision,
      preview: previewFrom(path),
    })
    writeImageHash(path, current, review)
  }, [current, itemPaths, pathToIndex, mediaHistory, previewFrom, selectedPaths, range, windowRevision])

  const closeViewer = useCallback(() => {
    // Let the same traversal as browser Back restore the grid. Restoring
    // before popstate would save the last row on the departing viewer URL.
    if (viewerMatchesPreviousGallery() && window.history.length > 1) {
      mediaHistory.back()
      return
    }
    returnFromViewer()
    replaceHash(current)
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

  const navigateTo = useCallback((nextPath: string, delta: number, deferRead = false) => {
    if (viewer) {
      if (mediaHistory.returning()) return
      setDirection(Math.sign(delta))
      setViewer(nextPath, deferRead && Math.sign(delta) === direction ? viewer : undefined)
      mediaHistory.schedule(() => replaceImageHash(nextPath))
      // The viewer promotes selection together with its decoded pixels.
    } else {
      setSelectedPaths([nextPath])
    }
    lastFocusedPathRef.current = nextPath
    return nextPath
  }, [direction, mediaHistory, setSelectedPaths, setViewer, viewer])

  // A frozen visit can still address every known position. Avoid mixing in
  // rows from the new order even if the gallery has the same total.
  const viewerJump: ViewerJump | null = viewer && visitRange && ordinal && visitRange.total > 1 ? {
    path: viewer,
    index: ordinal - 1,
    count: visitRange.total,
    available: !pagingBlocked && !step && !request && (membershipSettled || activeViewerNavPaths.length === visitRange.total),
    limited: activeViewerNavPaths.length < visitRange.total && (!extended || visitRange.total !== filteredCount)
      ? { first: visitRange.offset + 1, last: visitRange.offset + activeViewerNavPaths.length }
      : undefined,
    move(index, destination) {
      const path = destination ?? activeViewerNavPaths[index - visitRange.offset]
      if (!path) return false
      if (path === viewer) return true
      if (!navigateTo(path, index - (ordinal - 1))) return false
      if (destination) {
        setNavigation({
          paths: itemPaths, revision: windowRevision,
          preview: navigation.preview && { ...navigation.preview, changedPage: true },
          range: { offset: windowOffset, total: visitRange.total, generation: orderToken ?? undefined },
        })
      }
      return true
    },
  } : null

  const handleNavigate = useCallback((delta: number, deferRead = false) => {
    if (awaitingOrder) {
      if (!step) setStep({ from: request.path, direction: delta, revision: windowRevision })
      return
    }
    const nextPath = resolveAdjacentImagePath(activeViewerNavPaths, navIdx, delta)
    if (nextPath) {
      setStep(null)
      return navigateTo(nextPath, delta, deferRead)
    }
    if (!viewer || pagingBlocked || step || !(delta > 0 ? atEnd : atStart)) return
    setStep({ from: viewer, direction: delta, revision: windowRevision, retrying: pageError?.at })
    pageError?.retry()
  }, [activeViewerNavPaths, atEnd, atStart, navIdx, navigateTo, pageError, pagingBlocked, awaitingOrder, request,
    step, viewer, windowRevision])

  // A slow page can outlast the two-photo head start. Remember a single
  // step, never keyboard repeats, and only apply it to this visit and order.
  useLayoutEffect(() => {
    if (!step) return
    if (viewer === step.from && windowRevision === step.revision && !pagingBlocked) {
      if (ranking) return
      const next = extended?.[navIdx + step.direction]
      if (next && navIdx >= 0) navigateTo(next, step.direction)
      // Retrying leaves the previous failure in the query until a response arrives.
      else if ((!pageError || pageError.at === step.retrying) && (step.direction > 0 ? atEnd : atStart)) return
    }
    setStep(null)
  }, [step, viewer, windowRevision, extended, pagingBlocked, navIdx, navigateTo, pageError, atEnd, atStart, ranking])

  useLayoutEffect(() => {
    if (!viewer || !extended || navIdx < 0) return
    if (navigation.paths.length === extended.length && navigation.range === visitRange) return
    setNavigation(current => current === navigation
      ? { ...navigation, paths: extended, revision: windowRevision, range: visitRange }
      : current)
  }, [extended, navIdx, viewer, navigation, visitRange, windowRevision])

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
    range,
    setSelectedPaths,
    viewer,
    viewerJump,
    viewerOrderFrozen: membership.frozen,
    requestViewerOrder,
    viewerPosition: ordinal && visitRange && ordinal <= visitRange.total && visitRange.total > 1
      ? { current: ordinal, total: visitRange.total, previousOrder: membership.frozen }
      : membership.outside ? 'outside' : null,
    overlayItems,
    viewerNeighbors,
    nextViewerPath: viewer && navIdx >= 0 ? activeViewerNavPaths[navIdx + direction] : undefined,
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
    viewerPaging: step ? 'pending' : changedAtBoundary ? 'changed'
      : !pageError ? null : pageError.direction === 1 ? 'laterError' : 'earlierError',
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
    returnFromViewer,
    resetViewerState,
    resetForScopeBoundary,
    syncHistorySelection,
  }
}
