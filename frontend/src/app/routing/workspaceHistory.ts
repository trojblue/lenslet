import { confirmImageColumn, workspaceId } from '../../lib/workspace'
import { buildGalleryHash, resolveHashTargets } from './galleryPath'
import { readSimilarityRoute } from './similarity'

// Browser history belongs to the active column. Never take this identity
// from a popped entry or a pasted URL, which may point at different pixels.
let imageColumnId: string | null = null
let columnMismatch = false
let flushGridPosition: (() => void) | undefined

// The browser only allows replacing the current entry. Save a pending
// scroll before a folder, viewer, comparison or filter pushes it out of reach.
export function bindGridPositionWriter(flush: () => void) {
  flushGridPosition = flush
  return () => {
    if (flushGridPosition === flush) flushGridPosition = undefined
  }
}

export function currentImageColumnId(): string | null {
  return imageColumnId
}

export function hasColumnMismatch(): boolean {
  return columnMismatch
}

export function withoutImageColumn(search: string): string {
  const params = new URLSearchParams(search)
  if (!params.has('column')) return search
  params.delete('column')
  const rest = params.toString()
  return rest ? `?${rest}` : ''
}

function identity(id: string | undefined) {
  return imageColumnId ? { workspaceId: id, imageColumnId } : { workspaceId: id }
}

function dependsOnColumn(target: URL): boolean {
  const params = target.searchParams
  return target.hash.startsWith('#!') || !!params.get('q') || !!params.get('filters') || params.getAll('sort').some(Boolean)
    || (params.has('similar') && !!readSimilarityRoute(target.search))
}

// Copied links follow the same rule as history. Dropping filters can leave
// an explicit order, which still describes the sender's image column.
export function urlForCurrentColumn(target: URL): string {
  if (imageColumnId && dependsOnColumn(target)) target.searchParams.set('column', imageColumnId)
  else target.search = withoutImageColumn(target.search)
  return target.href
}

export function writeHistoryEntry(state: object, replace: boolean, url?: string): void {
  const entry = { ...state, ...identity(workspaceId()) }
  const destination = imageColumnId && url ? urlForCurrentColumn(new URL(url, window.location.href)) : url
  if (replace) {
    window.history.replaceState(entry, '', destination)
  } else {
    flushGridPosition?.()
    window.history.pushState(entry, '', destination)
  }
}

export function resetHistoryForImageColumn(columnId?: string | null): void {
  imageColumnId = columnId ?? null
  confirmImageColumn(imageColumnId)
  writeHistoryEntry({ localView: window.history.state?.localView }, true, '#/')
}

function reconcile(id: string): boolean {
  const { history, location } = window
  const state = history.state
  const managed = state?.workspaceId === id
  // Never carry private filters or paths over from another workspace.
  if (!managed && (state?.workspaceId || state?.localView || state?.compare || state?.viewer
    || state?.updates || state?.gridPosition || state?.searchOrigin)) {
    history.replaceState(identity(id), '', location.pathname)
    return false
  }

  const target = new URL(location.href)
  const columns = target.searchParams.getAll('column')
  const staleEntry = managed && (state.imageColumnId ?? null) !== imageColumnId
  const staleLink = columns.length && (columns.length !== 1 || columns[0] !== imageColumnId)
  if (staleEntry || (staleLink && dependsOnColumn(target))) {
    // Keep the folder but drop the image, comparison and all filters before
    // the router can request unrelated results. A link cannot switch columns.
    const { folderTarget } = resolveHashTargets(location.hash.slice(1))
    const parent = buildGalleryHash(folderTarget, 'folder')
    history.replaceState(identity(id), '', location.pathname + parent)
    return true
  }
  if (!managed) history.replaceState({ ...state, ...identity(id) }, '', urlForCurrentColumn(target))
  return false
}

export function bindWorkspaceHistory(id: string, columnId?: string | null) {
  imageColumnId = columnId ?? null
  const onPop = () => { columnMismatch = reconcile(id) }
  onPop()
  window.addEventListener('popstate', onPop, true)
  return () => {
    window.removeEventListener('popstate', onPop, true)
    imageColumnId = null
    columnMismatch = false
  }
}
