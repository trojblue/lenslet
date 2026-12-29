import type { LeftTool } from '../layout/sidebarLayout'
import { buildGalleryHash, buildViewerHash, resolveHashTargets } from './hash'
import { looksPrivate } from './private'
import { readSimilarityRoute, withSimilarityRoute } from './similarity'
import { urlForCurrentColumn, withoutImageColumn } from './workspaceHistory'
import { metricFilterKey, normalizeFilterAst } from '../../features/browse/model/filters'
import {
  derivedMetricKey,
  normalizeDerivedMetricSpec,
  normalizeViewState,
} from '../../features/metrics/model/derivedMetric'
import { safeJsonParse } from '../../lib/util'
import { MAX_SORT_TERMS, metricSortKeys, normalizeSortSpec, sortFromTerms, sortTerms } from '../../lib/sort'
import { folderContains } from '../../lib/paths'
import type {
  DerivedMetricViewSpec,
  FilterAST,
  SortSpec,
  SortTerm,
  ViewState,
} from '../../lib/types'

const SORT_PARAM = 'sort'
const FILTERS_PARAM = 'filters'
const DERIVED_METRIC_PARAM = 'derived_metric'
const QUERY_PARAM = 'q'
const TOOL_PARAM = 'tool'
const METRIC_PARAM = 'metric'
const CATEGORY_PARAM = 'category'
const RANDOM_SEED_PARAM = 'random_seed'
const UNSUPPORTED_METRIC_INTENT_PARAM = 'unsupported_metric_intent'
export const INVALID_SORT_ORDER = 'This sort order is invalid. Choose another sort.'

const DEFAULT_VIEW_STATE: ViewState = {
  filters: { and: [] },
  sort: { kind: 'builtin', key: 'added', dir: 'desc' },
}

export type SharedViewStateSnapshot = {
  viewState: ViewState
  query: string
  randomSeed: number | null
  unsupportedMetricIntent: string | null
  hasSharedAnalysisState: boolean
  hasSharedViewState: boolean
}

export type SharedViewStateUrlOptions = {
  tool?: LeftTool
  query?: string | null
  randomSeed?: number | string | null
  unsupportedMetricIntent?: string | null
}

export function readSharedViewStateFromCurrentUrl(
  fallback: ViewState = DEFAULT_VIEW_STATE,
): SharedViewStateSnapshot {
  if (typeof window === 'undefined') {
    return emptySharedViewStateSnapshot(fallback)
  }
  const shared = readSharedViewStateFromSearch(window.location.search, fallback)
  const local = window.history.state?.localView
  if (typeof local?.search !== 'string' || withoutImageColumn(local.search) !== withoutImageColumn(window.location.search)) {
    return shared
  }
  const sort = local.viewState?.sort
  if (sort !== undefined && !normalizeSortSpec(sort)) {
    return { ...shared, unsupportedMetricIntent: INVALID_SORT_ORDER }
  }
  return {
    ...shared,
    viewState: normalizeViewState(local.viewState, shared.viewState),
    query: normalizeQueryParam(local.query),
    hasSharedViewState: true,
    hasSharedAnalysisState: true,
  }
}

export function readSharedViewStateFromSearch(
  search: string,
  fallback: ViewState = DEFAULT_VIEW_STATE,
): SharedViewStateSnapshot {
  const params = parseSearchParams(search)
  const hasSharedViewState = params.has(SORT_PARAM)
    || params.has(FILTERS_PARAM)
    || params.has(DERIVED_METRIC_PARAM)
    || params.has(METRIC_PARAM)
    || params.has(CATEGORY_PARAM)
  const hasSharedAnalysisState = hasSharedViewState
    || params.has(QUERY_PARAM)
    || params.has(RANDOM_SEED_PARAM)
    || params.has(UNSUPPORTED_METRIC_INTENT_PARAM)

  if (!hasSharedAnalysisState) {
    return emptySharedViewStateSnapshot(fallback)
  }

  const raw: Partial<ViewState> = {}
  const metric = params.get(METRIC_PARAM)
  if (metric) raw.selectedMetric = metric
  const category = params.get(CATEGORY_PARAM)
  if (category) raw.selectedCategorical = category
  const fields = params.getAll(SORT_PARAM)
  const sort = fields.length <= MAX_SORT_TERMS ? sortFromTerms(fields.map(parseSortParam)) : null
  if (sort) raw.sort = sort
  if (params.has(FILTERS_PARAM)) {
    const filters = parseFiltersParam(params.get(FILTERS_PARAM))
    if (filters) raw.filters = filters
  }
  if (params.has(DERIVED_METRIC_PARAM)) {
    const derivedMetric = parseDerivedMetricParam(params.get(DERIVED_METRIC_PARAM))
    if (derivedMetric) raw.derivedMetric = derivedMetric
  }

  return {
    viewState: normalizeViewState(raw, DEFAULT_VIEW_STATE),
    query: normalizeQueryParam(params.get(QUERY_PARAM)),
    randomSeed: parseRandomSeedParam(params.get(RANDOM_SEED_PARAM)),
    unsupportedMetricIntent: fields.length > 0 && !sort
      ? INVALID_SORT_ORDER : normalizeNullableParam(params.get(UNSUPPORTED_METRIC_INTENT_PARAM)),
    hasSharedAnalysisState: true,
    hasSharedViewState: true,
  }
}

export function readSharedTool(search: string): LeftTool {
  const tool = parseSearchParams(search).get(TOOL_PARAM)
  return tool === 'metrics' || tool === 'derived' ? tool : 'folders'
}

export function shareableView(view: ViewState, query: string) {
  const and = view.filters.and.filter((clause) => {
    if ('notesContains' in clause || 'notesNotContains' in clause) return false
    if ('urlContains' in clause || 'urlNotContains' in clause) return false
    const key = metricFilterKey(clause)
    if (key) return !looksPrivate(key)
    if ('categoricalIn' in clause) {
      return !looksPrivate(clause.categoricalIn.key) && !clause.categoricalIn.values.some(looksPrivate)
    }
    if ('nameContains' in clause) return !looksPrivate(clause.nameContains.value)
    if ('nameNotContains' in clause) return !looksPrivate(clause.nameNotContains.value)
    return true
  })
  const privateQuery = looksPrivate(query)
  const order = metricSortKeys(view.sort)
  const privateSort = order.some(looksPrivate)
  const privateMetric = view.selectedMetric && looksPrivate(view.selectedMetric)
  const privateCategory = view.selectedCategorical && looksPrivate(view.selectedCategorical)
  const score = normalizeDerivedMetricSpec(view.derivedMetric)
  const privateScore = score && (
    looksPrivate(score.name) || looksPrivate(score.id)
    || score.numericTerms.some(term => looksPrivate(term.key))
    || score.categoricalTerms.some(term => looksPrivate(term.key) || looksPrivate(term.value))
  )
  if (!privateQuery && !privateScore && !privateSort && !privateMetric && !privateCategory
    && and.length === view.filters.and.length) return null
  const shared = { ...view, filters: { and } }
  if (privateSort) shared.sort = DEFAULT_VIEW_STATE.sort
  if (privateMetric) delete shared.selectedMetric
  if (privateCategory) delete shared.selectedCategorical
  if (privateScore && score) {
    const key = derivedMetricKey(score)
    delete shared.derivedMetric
    if (shared.selectedMetric === key) delete shared.selectedMetric
    if (order.includes(key)) shared.sort = DEFAULT_VIEW_STATE.sort
    shared.filters.and = and.filter(clause => metricFilterKey(clause) !== key)
  }
  return { viewState: shared, query: privateQuery ? '' : query }
}

export function buildSharedViewStateSearch(
  search: string,
  viewState: ViewState,
  options: SharedViewStateUrlOptions = {},
): string {
  const params = parseSearchParams(search)
  const validated = normalizeViewState(viewState)
  const shared = shareableView(validated, options.query ?? '')
  const normalized = shared?.viewState ?? validated
  if (options.tool && options.tool !== 'folders') params.set(TOOL_PARAM, options.tool)
  else params.delete(TOOL_PARAM)
  if (normalized.selectedMetric) params.set(METRIC_PARAM, normalized.selectedMetric)
  else params.delete(METRIC_PARAM)
  if (normalized.selectedCategorical) params.set(CATEGORY_PARAM, normalized.selectedCategorical)
  else params.delete(CATEGORY_PARAM)
  const query = normalizeQueryParam(shared?.query ?? options.query ?? null)
  if (query) {
    params.set(QUERY_PARAM, query)
  } else {
    params.delete(QUERY_PARAM)
  }

  writeSortParams(params, normalized.sort)

  const filters = normalizeFilterAst(normalized.filters) ?? { and: [] }
  if (filters.and.length) {
    params.set(FILTERS_PARAM, JSON.stringify(filters))
  } else {
    params.delete(FILTERS_PARAM)
  }

  const derivedMetric = normalizeDerivedMetricSpec(normalized.derivedMetric ?? null)
  if (derivedMetric) {
    params.set(DERIVED_METRIC_PARAM, JSON.stringify(derivedMetric))
  } else {
    params.delete(DERIVED_METRIC_PARAM)
  }

  const randomSeed = activeRandomSeedParam(normalized.sort, options.randomSeed)
  if (randomSeed) {
    params.set(RANDOM_SEED_PARAM, randomSeed)
  } else {
    params.delete(RANDOM_SEED_PARAM)
  }

  const unsupportedMetricIntent = viewState.sort !== undefined && !normalizeSortSpec(viewState.sort)
    ? INVALID_SORT_ORDER : normalizeNullableParam(options.unsupportedMetricIntent ?? null)
  if (unsupportedMetricIntent && !looksPrivate(unsupportedMetricIntent)) {
    params.set(UNSUPPORTED_METRIC_INTENT_PARAM, unsupportedMetricIntent)
  } else {
    params.delete(UNSUPPORTED_METRIC_INTENT_PARAM)
  }

  const next = params.toString()
  return next ? `?${next}` : ''
}

function galleryLink(link: URL, hash: string, search: string): string {
  link.username = ''
  link.password = ''
  link.hash = hash
  link.search = search
  return urlForCurrentColumn(link)
}

type GalleryView = {
  viewState: ViewState
  query: string
  randomSeed: number
  similarityActive: boolean
  imagePath?: string
}

// Never describe a partial, redacted query as the active view. Start with an
// empty search string to exclude unrelated parameters, tool state and drafts.
export function buildViewLink(address: string, path: string, view: GalleryView): string | null {
  const { viewState, query, randomSeed, similarityActive, imagePath } = view
  const { filters, sort } = viewState
  if (!normalizeSortSpec(sort)) return null
  // A plain image link already includes the order. Offer a second link only
  // when the recipient would step through a different set of results.
  if (!similarityActive && !query.trim() && !filters.and.length && (imagePath || isDefaultSort(sort))) return null
  if (imagePath && !similarityActive && !folderContains(path)(imagePath)) return null
  const link = new URL(address)
  const similarity = similarityActive ? readSimilarityRoute(link.search) : null
  if (similarityActive && similarity?.folder !== path) return null
  const result: ViewState = { filters, sort }
  const keys = [
    ...metricSortKeys(sort),
    ...filters.and.map(metricFilterKey).filter(key => key !== undefined),
  ]
  const scores = keys.filter(key => key.startsWith('@derived/'))
  if (scores.length) {
    const score = normalizeDerivedMetricSpec(viewState.derivedMetric)
    if (!score || scores.some(key => key !== derivedMetricKey(score))) return null
    result.derivedMetric = score
  }
  if (shareableView(result, query)) return null
  const search = withSimilarityRoute(buildSharedViewStateSearch('', result, { query, randomSeed }), similarity)
  const hash = imagePath ? buildViewerHash(imagePath, search, path) : buildGalleryHash(path, 'folder')
  return galleryLink(link, hash, search)
}

// A folder or image link should work even when the sender's current filters
// would exclude it. Start with the order alone, ignoring private history,
// unrelated query parameters and any credentials from the current address.
export function buildGalleryLink(address: string, path: string, target: 'folder' | 'image'): string {
  const link = new URL(address)
  const { viewState, randomSeed } = readSharedViewStateFromSearch(link.search)
  const { sort, derivedMetric } = viewState
  const order: ViewState = { sort, filters: { and: [] } }
  const score = normalizeDerivedMetricSpec(derivedMetric)
  if (score && metricSortKeys(sort).includes(derivedMetricKey(score))) order.derivedMetric = score
  const search = shareableView(order, '') ? '' : buildSharedViewStateSearch('', order, { randomSeed })
  if (target === 'folder') return galleryLink(link, buildGalleryHash(path, target), search)
  const scope = resolveHashTargets(link.hash.slice(1)).folderTarget
  return galleryLink(link, buildViewerHash(path, link.search, scope), search)
}

function parseSearchParams(search: string): URLSearchParams {
  const raw = search.startsWith('?') ? search.slice(1) : search
  return new URLSearchParams(raw)
}

function emptySharedViewStateSnapshot(fallback: ViewState): SharedViewStateSnapshot {
  return {
    viewState: normalizeViewState(fallback),
    query: '',
    randomSeed: null,
    unsupportedMetricIntent: null,
    hasSharedAnalysisState: false,
    hasSharedViewState: false,
  }
}

function normalizeNullableParam(raw: string | null): string | null {
  const value = raw?.trim().replace(/\s+/g, ' ') ?? ''
  return value || null
}

function normalizeQueryParam(raw: string | null): string {
  return normalizeNullableParam(raw) ?? ''
}

function parseRandomSeedParam(raw: string | null): number | null {
  const value = normalizeNullableParam(raw)
  if (value === null) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function activeRandomSeedParam(
  sort: SortSpec,
  randomSeed: number | string | null | undefined,
): string | null {
  if (sort.kind !== 'builtin' || sort.key !== 'random') return null
  if (randomSeed === null || randomSeed === undefined || randomSeed === '') return null
  const value = String(randomSeed).trim()
  return value || null
}

function serializeSortParam(sort: SortTerm): string {
  if (sort.kind === 'metric') {
    return `metric:${sort.dir}:${sort.key}`
  }
  return `builtin:${sort.key}:${sort.dir}`
}

function writeSortParams(params: URLSearchParams, sort: SortSpec) {
  if (isDefaultSort(sort)) {
    params.delete(SORT_PARAM)
  } else if (!sort.thenBy) {
    params.set(SORT_PARAM, serializeSortParam(sort))
  } else {
    // Moving an unchanged sort behind filters would create another history entry.
    const current = params.getAll(SORT_PARAM)
    const next = sortTerms(sort).map(serializeSortParam)
    if (current.length === next.length && next.every((value, i) => value === current[i])) return
    params.delete(SORT_PARAM)
    for (const field of next) params.append(SORT_PARAM, field)
  }
}

function parseSortParam(raw: string) {
  const parts = raw.split(':')
  if (parts[0] === 'metric' && parts.length >= 3) {
    return { kind: 'metric', dir: parts[1], key: parts.slice(2).join(':') }
  }
  if (parts[0] === 'builtin' && parts.length === 3) {
    return { kind: 'builtin', key: parts[1], dir: parts[2] }
  }
  return null
}

function parseFiltersParam(raw: string | null): FilterAST | undefined {
  const parsed = safeJsonParse<unknown>(raw)
  return normalizeFilterAst(parsed) ?? undefined
}

function parseDerivedMetricParam(raw: string | null): DerivedMetricViewSpec | undefined {
  const parsed = safeJsonParse<unknown>(raw)
  const normalized = normalizeDerivedMetricSpec(parsed)
  return normalized ?? undefined
}

function isDefaultSort(sort: SortSpec): boolean {
  return sort.kind === 'builtin' && sort.key === 'added' && sort.dir === 'desc'
}

export function hasSharedViewStateSearchParams(search: string): boolean {
  const params = parseSearchParams(search)
  return params.has(SORT_PARAM)
    || params.has(FILTERS_PARAM)
    || params.has(DERIVED_METRIC_PARAM)
    || params.has(METRIC_PARAM)
    || params.has(QUERY_PARAM)
    || params.has(RANDOM_SEED_PARAM)
    || params.has(UNSUPPORTED_METRIC_INTENT_PARAM)
}
