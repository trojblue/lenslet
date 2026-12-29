import { useCallback, useLayoutEffect, useRef } from 'react'
import type { ViewState } from '../../lib/types'
import type { LeftTool } from '../layout/sidebarLayout'
import type { SearchOrigin } from '../model/folderPositions'
import { readCompareEntry } from '../routing/compareHistory'
import { writeHash } from '../routing/hash'
import { readSimilarityLocation, similarityKey, withSimilarityRoute, type SimilarityLocation } from '../routing/similarity'
import { withoutImageColumn, writeHistoryEntry } from '../routing/workspaceHistory'
import {
  buildSharedViewStateSearch,
  readSharedViewStateFromCurrentUrl,
  readSharedTool,
  shareableView,
  type SharedViewStateSnapshot,
} from '../routing/viewStateUrl'

type ViewHistoryProps = {
  folder: string
  flushPosition: () => void
  generation: number
  similarity: SimilarityLocation
  privateSearchId?: string
  viewState: ViewState
  query: string
  searchOrigin?: SearchOrigin
  randomSeed: number
  tool: LeftTool
  unsupportedMetricIntent: string | null
  restore: (snapshot: SharedViewStateSnapshot, tool: LeftTool, similarity: SimilarityLocation, privateSearchId?: string) => boolean
}

/**
 * Folder and viewer entries already belong to the hash router. Replace the
 * search on those entries, and only push when a browse action changes it.
 */
export function useViewHistory({
  folder, generation, similarity, privateSearchId, viewState, query, searchOrigin,
  randomSeed, tool, unsupportedMetricIntent, restore, flushPosition,
}: ViewHistoryProps) {
  const previousHash = useRef(window.location.hash)
  const previousSearch = useRef(withoutImageColumn(window.location.search))
  const previousLocal = useRef(window.history.state?.localView ?? null)
  const previousFolder = useRef(folder)
  const previousGeneration = useRef(generation)
  const replace = useRef(true)
  const dragging = useRef(false)
  const editing = useRef(false)

  function restoreView() {
    const search = withoutImageColumn(window.location.search)
    editing.current = false
    const local = window.history.state?.localView ?? null
    if (search === previousSearch.current && JSON.stringify(local) === JSON.stringify(previousLocal.current)) {
      return { changedSearch: false, snapshot: null }
    }
    previousLocal.current = local
    previousSearch.current = search
    replace.current = true
    const snapshot = readSharedViewStateFromCurrentUrl()
    const changedSearch = restore(snapshot, readSharedTool(search), readSimilarityLocation(search), local?.privateSearchId)
    return { changedSearch, snapshot }
  }

  useLayoutEffect(() => {
    const reset = () => { editing.current = false }
    const start = () => { dragging.current = true; reset() }
    const stop = () => { dragging.current = false }
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Enter' || event.key === 'Escape') reset()
    }
    window.addEventListener('pointerdown', start, true)
    window.addEventListener('pointerup', stop, true)
    window.addEventListener('pointercancel', stop, true)
    window.addEventListener('focusout', reset)
    window.addEventListener('keydown', key, true)
    return () => {
      window.removeEventListener('pointerdown', start, true)
      window.removeEventListener('pointerup', stop, true)
      window.removeEventListener('pointercancel', stop, true)
      window.removeEventListener('focusout', reset)
      window.removeEventListener('keydown', key, true)
    }
  }, [])

  // A return to the same folder consumes the pending replacement even if
  // only the hash changed. The next separate search still gets its own entry.
  const { hash } = window.location
  useLayoutEffect(() => {
    const { pathname } = window.location
    const search = withoutImageColumn(window.location.search)
    const shared = buildSharedViewStateSearch(search, viewState, { query, randomSeed, tool, unsupportedMetricIntent })
    const next = withSimilarityRoute(shared, similarity)
    const privateSearch = privateSearchId ? { privateSearchId } : null
    const localView = shareableView(viewState, query) ? { search: next, viewState, query, ...privateSearch } : privateSearch
    const active = document.activeElement
    const continuous = dragging.current || (active instanceof HTMLInputElement &&
      ['text', 'number', 'search', 'range'].includes(active.type))
    const changed = search !== next || JSON.stringify(localView) !== JSON.stringify(previousLocal.current)
    const covered = hash.startsWith('#!') || readCompareEntry() !== null
    if (changed) {
      const changedSearch = similarityKey(similarity) !== similarityKey(readSimilarityLocation(search))
        || privateSearchId !== previousLocal.current?.privateSearchId
      const replaceEntry = replace.current || previousFolder.current !== folder || previousGeneration.current !== generation
        || (!changedSearch && editing.current && continuous) || covered
      const url = `${pathname}${next}${hash}`
      const state = {
        ...(replaceEntry ? window.history.state : {}), localView, gridPosition: undefined,
        searchOrigin: similarity || privateSearchId ? undefined : searchOrigin,
      }
      writeHistoryEntry(state, replaceEntry, url)
      editing.current = continuous
    }
    // A tool switch or a return from the viewer can create a gallery entry
    // without moving a single row. Capture the settled grid for that entry.
    if (!covered && (changed || hash !== previousHash.current)) flushPosition()
    previousHash.current = hash
    replace.current = false
    previousSearch.current = next
    previousLocal.current = localView
    previousFolder.current = folder
    previousGeneration.current = generation
  }, [folder, generation, hash, similarity, privateSearchId, viewState, query, searchOrigin, randomSeed, tool,
    unsupportedMetricIntent, flushPosition])

  // A folder choice can also change the active search. Merge both into
  // one gallery entry so Back returns to the photo.
  const openGalleryFromViewer = useCallback(() => {
    writeHash(folder)
    replace.current = true
  }, [folder])
  return { openGalleryFromViewer, restoreView }
}
