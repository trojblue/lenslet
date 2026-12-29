import type {
  BrowseItemPayload,
  BrowseWindowProjection,
  DerivedMetricSpec,
  FilterAST,
  MetricDisplayNames,
  SortSpec,
  ViewState,
} from '../../lib/types'
import { BUILTIN_SORTS } from '../../lib/builtinSort'
import { finiteMetricValue, isDerivedMetricKey } from '../../lib/metrics'
import { metricSortKeys, sortFromTerms, sortTerms } from '../../lib/sort'
import { applyFilterAst, getMetricMissingFilter, isScoreFilter, metricFilterKey } from '../../features/browse/model/filters'
import {
  derivedMetricKey,
  evaluateDerivedMetric,
  normalizeDerivedMetricSpec,
  type DerivedMetricEvaluation,
} from '../../features/metrics/model/derivedMetric'

export function hasMetricSortValues(items: readonly BrowseItemPayload[], metricSortKey: string | null): boolean {
  if (!metricSortKey) return false
  return items.some((item) => finiteMetricValue(item.metrics?.[metricSortKey]) != null)
}

function collectSimilarityKeys(
  items: readonly BrowseItemPayload[],
  field: 'metrics' | 'categoricals',
): string[] {
  // Similarity returns a bounded population. Its last result may be the
  // only one with a particular metric or category.
  const keys = new Set<string>()
  for (const item of items) {
    const values = item[field]
    if (!values) continue
    for (const key of Object.keys(values)) keys.add(key)
  }
  return Array.from(keys).sort()
}

export function resolveMetricKeys(
  folderMetricKeys: readonly string[] | undefined,
  similarityActive: boolean,
  similarityItems: readonly BrowseItemPayload[],
): string[] {
  const keys = similarityActive ? collectSimilarityKeys(similarityItems, 'metrics') : folderMetricKeys
  return keys?.filter((key) => !isDerivedMetricKey(key)) ?? []
}

export function resolveMetricDisplayNames(
  score: DerivedMetricEvaluation,
  projection: BrowseWindowProjection,
): MetricDisplayNames {
  const { key, name, spec, metricDisplayNames } = score
  if (!key || !name) return metricDisplayNames

  // A shared link can display its sort and chips before the schema arrives.
  // Include the fields already named by the link and formula on that frame.
  const comparable = (label: string) => label.trim().replace(/\s+/g, ' ').toLowerCase()
  const taken = new Set([
    ...Object.values(BUILTIN_SORTS),
    ...score.metricKeys, ...score.categoricalKeys,
    ...projection.metric_keys, ...projection.categorical_keys,
    ...(spec?.numericTerms.map(term => term.key) ?? []),
    ...(spec?.categoricalTerms.map(term => term.key) ?? []),
  ].filter(field => field !== key).map(comparable))
  if (!taken.has(comparable(name))) return metricDisplayNames

  // Lead with the distinction so it survives a narrow Sort trigger.
  let label = `Derived ${name}`
  for (let n = 2; taken.has(comparable(label)); n++) label = `Derived ${name} (${n})`
  return { ...metricDisplayNames, [key]: label }
}

function pendingScoreKey(score: DerivedMetricEvaluation): string | null {
  return score.status === 'none' && score.spec ? score.key : null
}

export function resolvePanelMetricKeys(score: DerivedMetricEvaluation, view: ViewState): string[] {
  // A linked score can be the requested field before the server has scored
  // any photos. Hold its place so the panel never requests a different field.
  const key = pendingScoreKey(score)
  if (key && (view.selectedMetric === key || view.filters.and.some(clause => metricFilterKey(clause) === key)
    || metricSortKeys(view.sort).includes(key))) {
    return [...score.metricKeys, key]
  }
  return score.metricKeys
}

export function resolveSelectedMetricKey(
  selectedMetric: string | undefined,
  metricKeys: readonly string[],
  derivedMetricKey: string | null = null,
  sort?: SortSpec,
): string | undefined {
  if (selectedMetric && (metricKeys.includes(selectedMetric) || selectedMetric === derivedMetricKey)) {
    return selectedMetric
  }
  // A first visit from the sorted grid should describe its scores. An
  // explicit field or a filter being edited still owns the panel.
  if (sort) {
    const first = metricSortKeys(sort).find(key => metricKeys.includes(key))
    if (first) return first
  }
  return metricKeys[0]
}

function hasOnlyUnscoredImages(score: DerivedMetricEvaluation): boolean {
  // Other filters can leave no images to score. The formula is still usable.
  return score.validCount === 0 && score.invalidCount > 0
}

export function getUnavailableMetricFilterKeys(
  filters: FilterAST,
  derivedMetric: DerivedMetricEvaluation,
  sourceKeys?: readonly string[],
): string[] {
  const availableKey = derivedMetric.status === 'valid'
    ? derivedMetric.key
    : pendingScoreKey(derivedMetric)
  const keys = new Set<string>()
  for (const clause of filters.and) {
    const key = metricFilterKey(clause)
    if (!key) continue
    if (isDerivedMetricKey(key)) {
      if (key !== availableKey || ('metricRange' in clause && hasOnlyUnscoredImages(derivedMetric))) keys.add(key)
    } else if (sourceKeys && !sourceKeys.includes(key)) keys.add(key)
  }
  return Array.from(keys).sort()
}

function formatInputList(keys: readonly string[]): string {
  return keys.length ? keys.join(', ') : 'unknown inputs'
}

export function buildDerivedMetricWarning(
  sort: SortSpec,
  filters: FilterAST,
  derivedMetric: DerivedMetricEvaluation,
): string | null {
  const sortKey = metricSortKeys(sort).find(isDerivedMetricKey)
  const unavailableFilterKeys = getUnavailableMetricFilterKeys(filters, derivedMetric)
  const referencesDerivedMetric = !!sortKey || unavailableFilterKeys.length > 0
  if (!referencesDerivedMetric) return null

  const referencedKeys = new Set(unavailableFilterKeys)
  if (sortKey) referencedKeys.add(sortKey)
  const referencesStaleKey = Array.from(referencedKeys).some((key) => key !== derivedMetric.key)

  if (referencesStaleKey) {
    return 'Saved derived score is unavailable in this view.'
  }

  if (derivedMetric.status === 'invalid') {
    return derivedMetric.invalidReasons[0] ?? 'Saved derived score definition is invalid.'
  }

  if (derivedMetric.status === 'unavailable') {
    const missing = [
      ...derivedMetric.missingMetricKeys,
      ...derivedMetric.missingCategoricalKeys,
    ].sort()
    return `Derived score inputs unavailable in this view: ${formatInputList(missing)}.`
  }

  if (derivedMetric.status === 'valid' && hasOnlyUnscoredImages(derivedMetric)
    && !(derivedMetric.key && getMetricMissingFilter(filters, derivedMetric.key))) {
    return 'Derived score has no valid values in this view.'
  }

  if (sortKey && derivedMetric.partialLoadWarning) {
    const total = derivedMetric.totalItems ?? derivedMetric.loadedCount
    return `Derived score ranks only the ${derivedMetric.loadedCount} loaded items out of ${total}.`
  }

  return null
}

export function sortUnavailableReason(
  sort: SortSpec,
  score: ViewState['derivedMetric'],
  metricKeys: readonly string[] | undefined,
): string | null {
  for (const key of metricSortKeys(sort)) {
    if (isDerivedMetricKey(key)) {
      const formula = normalizeDerivedMetricSpec(score)
      if (!formula || key !== derivedMetricKey(formula)) return 'This order uses a derived score that is no longer available.'
    } else if (metricKeys && !metricKeys.includes(key)) {
      return 'A field in this sort is unavailable in this folder.'
    }
  }
  return null
}

export function resolveCategoricalKeys(
  folderCategoricalKeys: readonly string[] | undefined,
  similarityActive: boolean,
  similarityItems: readonly BrowseItemPayload[],
): string[] {
  if (!similarityActive) return folderCategoricalKeys ? [...folderCategoricalKeys] : []
  return collectSimilarityKeys(similarityItems, 'categoricals')
}

// Similarity is a bounded, already ranked result. Use its full schema but
// normalize the score over the same source-filtered rows as a folder query.
export function evaluateSimilarityView(
  pool: BrowseItemPayload[],
  filters: FilterAST,
  spec: ViewState['derivedMetric'],
  population?: DerivedMetricEvaluation,
) {
  const metricKeys = population?.metricKeys ?? resolveMetricKeys(undefined, true, pool)
  const categoricalKeys = population?.categoricalKeys ?? resolveCategoricalKeys(undefined, true, pool)
  const source = applyFilterAst(pool, { and: filters.and.filter(clause => !isScoreFilter(clause)) }, metricKeys)
  const derivedMetric = source === pool && population ? population : evaluateDerivedMetric({
    items: source, metricKeys, categoricalKeys, spec, totalItems: source.length,
  })
  const scoreFilters = { and: filters.and.filter(isScoreFilter) }
  return {
    derivedMetric,
    items: applyFilterAst(derivedMetric.items, scoreFilters, derivedMetric.metricKeys),
  }
}

export function resolveDerivedMetricTotalItems(
  searching: boolean,
  similarityActive: boolean,
  loadedCount: number,
  folderTotalItems: number | null | undefined,
): number {
  if (similarityActive || searching) return loadedCount
  return folderTotalItems ?? loadedCount
}

export function getDerivedMetricRankDisabledReason(
  similarityActive: boolean,
): string | null {
  if (similarityActive) return 'Ranking disabled in similarity mode.'
  return null
}

export function applyDerivedMetricToViewState(
  viewState: ViewState,
  spec: DerivedMetricSpec | null,
): ViewState {
  if (spec) return { ...viewState, derivedMetric: spec }
  const filters = {
    and: viewState.filters.and.filter(clause => !isScoreFilter(clause)),
  }
  const next: ViewState = { ...viewState, filters, derivedMetric: null }
  if (metricSortKeys(viewState.sort).some(isDerivedMetricKey)) {
    const remaining = sortTerms(viewState.sort).filter(term => term.kind !== 'metric' || !isDerivedMetricKey(term.key))
    next.sort = sortFromTerms(remaining) ?? { kind: 'builtin', key: 'added', dir: viewState.sort.dir }
  }
  if (viewState.selectedMetric && isDerivedMetricKey(viewState.selectedMetric)) {
    delete next.selectedMetric
  }
  return next
}

export function rankByDerivedMetricInViewState(
  viewState: ViewState,
  spec: DerivedMetricSpec,
): ViewState {
  const key = derivedMetricKey(spec)
  return {
    ...viewState,
    derivedMetric: spec,
    selectedMetric: key,
    sort: { kind: 'metric', key, dir: 'desc' },
  }
}

export function buildStarCounts(items: readonly BrowseItemPayload[]): Record<string, number> {
  const counts: Record<string, number> = { '0': 0, '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 }
  for (const item of items) {
    const star = item.star ?? 0
    const key = String(star)
    counts[key] = (counts[key] || 0) + 1
  }
  return counts
}
