import type { SavedView, ViewState, ViewsPayload } from '../../lib/types'
import { FetchError } from '../../lib/fetcher'
import { normalizeViewState } from '../../features/metrics/model/derivedMetric'
import { containsCredentials } from '../routing/private'
import { INVALID_SORT_ORDER, shareableView } from '../routing/viewStateUrl'
import { makeUniqueViewId } from '../utils/appShellHelpers'

export type SmartFolderDestination = 'workspace' | 'file'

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

// A workspace can contain independently edited JSON. Reject just the broken
// order instead of opening that folder at the default date sort.
export function normalizeSavedView(view: ViewState): ViewState | null {
  const normalized = normalizeViewState(view)
  return view.sort?.thenBy !== undefined && !normalized.sort.thenBy ? null : normalized
}

export function smartFolderSharing(
  current: string,
  view: ViewState,
  query: string,
  destination: SmartFolderDestination = 'workspace',
) {
  if (!normalizeSavedView(view)) return { blocked: true, message: INVALID_SORT_ORDER }
  if (containsCredentials(current) || containsCredentials(query) || hasCredentials(view)) {
    if (destination === 'file') {
      return { blocked: false, message: 'Check the file for passwords or tokens before sharing.' }
    }
    return { blocked: true, message: 'Remove passwords or tokens before sharing.' }
  }
  const shared = shareableView(view, query)
  if (!shared) return null
  const notes = view.filters.and.some(clause => 'notesContains' in clause || 'notesNotContains' in clause)
  if (destination === 'file') {
    return {
      blocked: false,
      message: notes ? 'The file includes your note filter text.' : 'The file includes details omitted from links.',
    }
  }
  const details = []
  if (shared.query !== query) details.push('search')
  if (shared.viewState.filters.and.length !== view.filters.and.length) details.push('filters')
  if (shared.viewState.sort !== view.sort) details.push('sort fields')
  if (shared.viewState.derivedMetric !== view.derivedMetric) details.push('score formula')
  if (!details.length) details.push('selected fields')
  const list = new Intl.ListFormat('en').format(details)
  const message = `Everyone with access can see your ${list}${notes ? ', including note text' : ''}.`
  return { blocked: false, message }
}

export function createSavedViewDraft(
  name: string,
  views: SavedView[],
  current: string,
  viewState: ViewState,
  query = '',
  randomSeed?: number,
): SavedView {
  const view = normalizeSavedView(JSON.parse(JSON.stringify(viewState)))
  if (!view) throw new Error(INVALID_SORT_ORDER)
  return {
    id: makeUniqueViewId(name, views),
    name,
    pool: { kind: 'folder', path: current },
    query: query.trim() || undefined,
    ...(viewState.sort.kind === 'builtin' && viewState.sort.key === 'random' && { randomSeed }),
    view,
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
    || JSON.stringify(normalizeSavedView(view.view)) !== JSON.stringify(normalizeViewState(viewState))
}

export function isSmartFolderNoWriteSaveError(error: unknown): boolean {
  return error instanceof FetchError && error.status === 403
}

// Keep the workspace file format without including anyone else's searches or note filters.
export function buildSmartFolderExport(view: SavedView): SmartFolderExport {
  return {
    filename: `lenslet-smart-folder-${view.id}.json`,
    json: JSON.stringify({ version: 1, views: [view] } satisfies ViewsPayload, null, 2),
    type: 'application/json',
  }
}
