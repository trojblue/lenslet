import { sanitizePath } from '../../lib/paths'
import { buildGalleryHash, resolveHashTargets } from './galleryPath'
import { readSimilarityLocation, readSimilarityRoute } from './similarity'
import { withoutImageColumn, writeHistoryEntry } from './workspaceHistory'

export { buildGalleryHash, resolveHashTargets, type HashTargets } from './galleryPath'

export function readHash(): string {
  return (window.location.hash || '').replace(/^#/, '')
}

export function writeHash(p: string): void {
  const h = buildGalleryHash(p, 'folder')
  if (window.location.hash !== h) {
    // The caller is already updating the scope. Changing location.hash
    // directly also fires popstate, splitting a saved view into two entries.
    writeHistoryEntry({ localView: window.history.state?.localView }, false, h)
  }
}

function galleryViewKey(): string {
  return JSON.stringify([withoutImageColumn(window.location.search), window.history.state?.localView])
}

type ViewerEntry = { folder: string; viewKey: string; fromViewer: boolean }

function readViewerEntry(folder = resolveHashTargets(readHash()).folderTarget): ViewerEntry | null {
  const viewer = window.history.state?.viewer
  if (typeof viewer?.viewKey !== 'string' || typeof viewer.folder !== 'string' || typeof viewer.fromViewer !== 'boolean') {
    return null
  }
  // An unrelated history entry cannot override a shared review scope.
  if (viewer.folder !== folder && !window.history.state.updates && !readSimilarityLocation(window.location.search)) {
    return null
  }
  return sanitizePath(viewer.folder) === viewer.folder ? viewer : null
}

// A pasted image can name an ancestor gallery, but has no previous entry
// to pop. Peer reviews and similarity results may even span other folders.
export function readGalleryRoute() {
  const { folderTarget, imageTarget } = resolveHashTargets(readHash())
  const entry = imageTarget ? readViewerEntry(folderTarget) : null
  const similarity = imageTarget && !entry ? readSimilarityRoute(window.location.search) : null
  return {
    folderTarget: entry?.folder ?? similarity?.folder ?? folderTarget,
    imageTarget,
    directViewer: Boolean(imageTarget && !entry),
  }
}

// Returning through history is safe only while both the shareable and
// tab-local filters still match the gallery that opened this viewer.
export function viewerMatchesPreviousGallery(): boolean {
  return readViewerEntry()?.viewKey === galleryViewKey()
}

// Reviewing peer edits from a viewer can put another image directly behind
// this one. A changed view still returns to the gallery with its new filters.
export function viewerReturnsToImage(): boolean {
  const entry = readViewerEntry()
  return Boolean(entry?.fromViewer && entry.viewKey === galleryViewKey())
}

// Similarity has its own origin. Peer update lists stay in this tab.
export function buildViewerHash(path: string, search: string, folder?: string): string {
  return buildGalleryHash(path, 'image', readSimilarityLocation(search) ? undefined : folder)
}

// Changing tools while inspecting a result can turn the viewer's own
// entry into the gallery. Clear search still needs the row it started on.
function viewerSearchState() {
  const { localView, searchOrigin } = window.history.state ?? {}
  return { localView, searchOrigin }
}

export function writeImageHash(p: string, folder: string, updates?: { paths: string[]; selection: string[] }): void {
  const h = buildViewerHash(p, window.location.search, updates ? undefined : folder)
  if (window.location.hash !== h) {
    const fromViewer = resolveHashTargets(readHash()).imageTarget !== null
    const viewer: ViewerEntry = { folder, viewKey: galleryViewKey(), fromViewer }
    writeHistoryEntry({ ...viewerSearchState(), viewer, updates }, false, h)
  }
}

export function replaceHash(p: string): void {
  const h = buildGalleryHash(p, 'folder')
  if (window.location.hash !== h) {
    const url = `${window.location.pathname}${window.location.search}${h}`
    writeHistoryEntry(viewerSearchState(), true, url)
  }
}

export function replaceImageHash(p: string): void {
  const folder = window.history.state?.updates ? undefined : readGalleryRoute().folderTarget
  const h = buildViewerHash(p, window.location.search, folder)
  if (window.location.hash !== h) {
    const url = `${window.location.pathname}${window.location.search}${h}`
    writeHistoryEntry(window.history.state, true, url)
  }
}

export function getPathName(path: string): string {
  const normalized = sanitizePath(path)
  return normalized.split('/').filter(Boolean).pop() || ''
}

export function isTrashPath(path: string): boolean {
  return path.endsWith('/_trash_')
}
