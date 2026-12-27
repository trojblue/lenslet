import type { SavedView, ViewState, ViewsPayload } from '../../lib/types'
import { FetchError } from '../../lib/fetcher'
import { normalizeViewState } from '../../features/metrics/model/derivedMetric'
import { containsCredentials } from '../routing/private'
import { shareableView } from '../routing/viewStateUrl'
import { makeUniqueViewId } from '../utils/appShellHelpers'

export type SavedViewDraft = {
  id: string
  payload: SavedView
  nextViews: SavedView[]
}

export type SmartFolderExport = {
  filename: string
  json: string
  type: 'application/json'
}

function hasCredentials(value: unknown): boolean {
  if (typeof value === 'string') return containsCredentials(value)
  return value !== null && typeof value === 'object'
    && Object.entries(value).some(([key, item]) => containsCredentials(key) || hasCredentials(item))
}

export function smartFolderSharing(current: string, view: ViewState, query: string) {
  if (containsCredentials(current) || containsCredentials(query) || hasCredentials(view)) {
    return { blocked: true, message: 'Remove passwords or tokens before sharing.' }
  }
  if (!shareableView(view, query)) return null
  const notes = view.filters.and.some(clause => 'notesContains' in clause || 'notesNotContains' in clause)
  return {
    blocked: false,
    message: notes
      ? 'Everyone with access can see your search and filters, including note text.'
      : 'Everyone with access can see your search and filters.',
  }
}

export function createSavedViewDraft(
  name: string,
  views: SavedView[],
  current: string,
  viewState: ViewState,
  query = '',
  randomSeed?: number,
): SavedViewDraft {
  const id = makeUniqueViewId(name, views)
  const payload: SavedView = {
    id,
    name,
    pool: { kind: 'folder', path: current },
    query: query.trim() || undefined,
    ...(viewState.sort.kind === 'builtin' && viewState.sort.key === 'random' && { randomSeed }),
    view: normalizeViewState(JSON.parse(JSON.stringify(viewState))),
  }
  return {
    id,
    payload,
    nextViews: [...views.filter((view) => view.id !== id), payload],
  }
}

export function shouldClearActiveSavedView(
  activeViewId: string | null,
  views: SavedView[],
  current: string,
  viewState: ViewState,
  query = '',
  randomSeed?: number,
): boolean {
  if (!activeViewId) return false
  const view = views.find((candidate) => candidate.id === activeViewId)
  if (!view) return true
  return view.pool.path !== current
    || (view.query ?? '') !== query.trim()
    || (view.randomSeed !== undefined && view.randomSeed !== randomSeed)
    || JSON.stringify(normalizeViewState(view.view)) !== JSON.stringify(normalizeViewState(viewState))
}

export function isSmartFolderNoWriteSaveError(error: unknown): boolean {
  return error instanceof FetchError && error.status === 403
}

export function buildSmartFolderNoWriteExport(id: string, views: SavedView[]): SmartFolderExport {
  return {
    filename: `lenslet-smart-folder-${id}.json`,
    json: JSON.stringify({ version: 1, views } satisfies ViewsPayload, null, 2),
    type: 'application/json',
  }
}
