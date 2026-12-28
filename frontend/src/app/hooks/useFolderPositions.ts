import { useCallback, useLayoutEffect, useMemo, useReducer, useRef, useState, type RefObject } from 'react'
import type { GridScrollAnchor } from '../../features/browse/model/virtualGridSession'
import type { ViewState } from '../../lib/types'
import { BACKEND_BROWSE_PAGE_SIZE } from '../../lib/constants'
import { folderContains, sanitizePath } from '../../lib/paths'
import { createDeferredWriteScheduler } from '../model/appShellStateSync'
import { createFolderPositions, type FolderRestoreReason, type SearchOrigin } from '../model/folderPositions'
import { readGalleryRoute } from '../routing/hash'
import { readSimilarityLocation } from '../routing/similarity'
import { bindGridPositionWriter, hasColumnMismatch, writeHistoryEntry } from '../routing/workspaceHistory'

function galleryEntryFolder() {
  const { folderTarget, imageTarget } = readGalleryRoute()
  return imageTarget || window.history.state?.compare || hasColumnMismatch()
    || readSimilarityLocation(window.location.search) ? null : folderTarget
}

function readPosition(folder: string, anchor?: GridScrollAnchor): GridScrollAnchor | null {
  if (!anchor) return null
  const { path, index, windowStart, imageHeight, offset } = anchor
  if (path === '/' || path !== sanitizePath(path) || !folderContains(folder)(path)
    || !Number.isSafeInteger(index) || index < 0
    || !Number.isSafeInteger(windowStart) || windowStart < 0 || windowStart > index
    || (windowStart > 0 && index - windowStart >= BACKEND_BROWSE_PAGE_SIZE)
    || !Number.isFinite(imageHeight) || imageHeight < 1 || !Number.isFinite(offset)
    || offset > imageHeight || offset < -imageHeight) return null
  return { path, index, windowStart, imageHeight, offset }
}

function readSearchOrigin(folder: string): SearchOrigin | undefined {
  const origin = window.history.state?.searchOrigin
  if (origin?.folder !== folder || typeof origin.order !== 'string') return
  return { folder, order: origin.order, position: readPosition(folder, origin.position) }
}

function positionWriter(positions: ReturnType<typeof createFolderPositions>) {
  const interval = 400
  let nextWrite = 0
  const writer = createDeferredWriteScheduler<{ folder: string; href: string }>(({ folder, href }) => {
    if (window.location.href !== href || galleryEntryFolder() !== folder) return
    const gridPosition = positions.read(folder, 'filter')
    const state = window.history.state
    if (!gridPosition && !state?.gridPosition) return
    try {
      // Leave the address and history length unchanged. A fresh link starts
      // at the first result, a reload in this tab resumes the visible row.
      writeHistoryEntry({ ...state, gridPosition }, true)
      nextWrite = performance.now() + interval
    } catch {
      // Browsers can deny history writes. In-memory folder returns still work.
    }
  }, interval)
  // Back can arrive before the deferred write. Scrollend also fires for
  // individual steps of a programmatic scroll, so bound the write rate.
  function settled() {
    if (performance.now() >= nextWrite) writer.flush()
  }
  return { ...writer, settled }
}

type GalleryView = { viewState: ViewState; randomSeed: number | null; query: string }

// Changing a visible field or switching tools leaves the current rows alone.
function orderOf({ viewState: { filters, sort, derivedMetric }, randomSeed }: GalleryView) {
  const seed = sort.kind === 'builtin' && sort.key === 'random' ? randomSeed : null
  return JSON.stringify([sort.kind, sort.key, sort.dir, seed, filters, derivedMetric ?? null])
}

type Destination = FolderRestoreReason | { folder: string; position: GridScrollAnchor | null }

export function useFolderPositions(current: string, view: GalleryView, grid: RefObject<HTMLElement>) {
  const [positions] = useState(() => {
    const slots = createFolderPositions()
    if (galleryEntryFolder() === current) slots.enter(current, readPosition(current, window.history.state?.gridPosition))
    return slots
  })
  const [searchOrigin, setSearchOrigin] = useState(() => (
    view.query && galleryEntryFolder() === current ? readSearchOrigin(current) : undefined
  ))
  // A saved view or tree click can replace the search outside the text field.
  if (searchOrigin && (!view.query || searchOrigin.folder !== current)) setSearchOrigin(undefined)
  const [writer] = useState(() => positionWriter(positions))
  const syncScroll = useRef<(() => void) | null>(null)
  const [restore, requestGridRestore] = useReducer(
    (previous: { token: number }, destination: Destination) => ({ token: previous.token + 1, destination }),
    { token: 1, destination: 'resume' },
  )
  // Take the snapshot once per visit. A second filter change can have the
  // same reason but needs the row the user has scrolled to in the meantime.
  const { positionToken, restoreGridAnchor } = useMemo(() => {
    const { destination, token } = restore
    if (typeof destination !== 'string' && destination.folder === current) {
      return { positionToken: token, restoreGridAnchor: destination.position }
    }
    const reason = typeof destination === 'string' ? destination : 'resume'
    return { restoreGridAnchor: positions.read(current, reason) }
  }, [current, positions, restore])

  function restoreVisit(next: GalleryView | null) {
    const folderTarget = galleryEntryFolder()
    if (!folderTarget) return
    setSearchOrigin(readSearchOrigin(folderTarget))
    const position = readPosition(folderTarget, window.history.state?.gridPosition)
    if (folderTarget !== current) {
      positions.enter(folderTarget, position)
    } else if (next && (view.query !== next.query || orderOf(view) !== orderOf(next))) {
      requestGridRestore({ folder: current, position })
    }
  }
  function searchChanged(query: string, hasSelection: boolean) {
    if (!view.query && query) {
      // A wheel or scrollbar jump can precede its scroll event.
      syncScroll.current?.()
      setSearchOrigin({ folder: current, order: orderOf(view), position: positions.read(current) })
    } else if (!query && view.query) {
      setSearchOrigin(undefined)
      if (!hasSelection && searchOrigin?.folder === current && searchOrigin.order === orderOf(view)) {
        requestGridRestore({ folder: current, position: searchOrigin.position })
      }
    }
  }

  const savePosition = useCallback((folder: string, anchor: GridScrollAnchor, offset: number) => {
    positions.save(folder, anchor, offset)
    writer.schedule({ folder, href: window.location.href })
  }, [positions, writer])

  const resetPositions = useCallback(() => {
    writer.cancel()
    positions.invalidateSubtree('/')
    setSearchOrigin(undefined)
    requestGridRestore('resume')
  }, [positions, writer])

  useLayoutEffect(() => {
    const flush = () => {
      syncScroll.current?.()
      writer.flush()
    }
    const unbind = bindGridPositionWriter(flush)
    const settled = (event: Event) => { if (event.target === grid.current) writer.settled() }
    document.addEventListener('scrollend', settled, true)
    window.addEventListener('beforeunload', flush)
    window.addEventListener('pagehide', flush)
    return () => {
      document.removeEventListener('scrollend', settled, true)
      window.removeEventListener('beforeunload', flush)
      window.removeEventListener('pagehide', flush)
      unbind()
      writer.cancel()
    }
  }, [writer, grid])

  return {
    savePosition, syncScroll, requestGridRestore, restoreGridAnchor, restoreToken: restore.token,
    restoreVisit, searchChanged, searchOrigin, positionToken, resetPositions,
    invalidateFolderSessionSubtree: positions.invalidateSubtree,
  }
}
