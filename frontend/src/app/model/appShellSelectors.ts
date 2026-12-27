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
import { finiteMetricValue } from '../../lib/metrics'
import { getMetricRangeFilter } from '../../features/browse/model/filters'
import {
  derivedMetricKey,
  isDerivedMetricKey,
  type DerivedMetricEvaluation,
  type DerivedMetricStatus,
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
  if (key && (view.selectedMetric === key || getMetricRangeFilter(view.filters, key))) {
    return [...score.metricKeys, key]
  }
  return score.metricKeys
}

export function resolveSelectedMetricKey(
  selectedMetric: string | undefined,
  metricKeys: readonly string[],
  derivedMetricKey: string | null = null,
): string | undefined {
  if (selectedMetric && (metricKeys.includes(selectedMetric) || selectedMetric === derivedMetricKey)) {
    return selectedMetric
  }
  return metricKeys[0]
}

export function shouldResetUnavailableMetricSort(
  sort: SortSpec,
  metricKeys: readonly string[],
  similarityActive: boolean,
  derivedMetricKey: string | null = null,
  _derivedMetricStatus: DerivedMetricStatus = 'none',
): boolean {
  if (similarityActive) return false
  if (sort.kind !== 'metric') return false
  if (metricKeys.includes(sort.key)) return false
  if (isDerivedMetricKey(sort.key)) {
    return derivedMetricKey !== sort.key
  }
  return true
}

function derivedMetricKeyIsUsable(
  key: string,
  derivedMetric: DerivedMetricEvaluation,
): boolean {
  return derivedMetric.key === key
    && derivedMetric.status === 'valid'
    && derivedMetric.validCount > 0
}

export function getUnavailableDerivedMetricFilterKeys(
  filters: FilterAST,
  derivedMetric: DerivedMetricEvaluation,
): string[] {
  const keys = new Set<string>()
  for (const clause of filters.and) {
    if (!('metricRange' in clause)) continue
    const key = clause.metricRange.key
    if (!isDerivedMetricKey(key)) continue
    if (key === pendingScoreKey(derivedMetric)) continue
    if (!derivedMetricKeyIsUsable(key, derivedMetric)) {
      keys.add(key)
    }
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
  const sortKey = sort.kind === 'metric' && isDerivedMetricKey(sort.key) ? sort.key : null
  const unavailableFilterKeys = getUnavailableDerivedMetricFilterKeys(filters, derivedMetric)
  const referencesDerivedMetric = sortKey !== null || unavailableFilterKeys.length > 0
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

  if (derivedMetric.status === 'valid' && derivedMetric.validCount === 0) {
    return 'Derived score has no valid values in this view.'
  }

  if (sortKey && derivedMetric.partialLoadWarning) {
    const total = derivedMetric.totalItems ?? derivedMetric.loadedCount
    return `Derived score ranks only the ${derivedMetric.loadedCount} loaded items out of ${total}.`
  }

  return null
}

export function getBackendBrowseDerivedMetricUnsupportedReason(
  sort: SortSpec,
  filters: FilterAST,
  similarityActive: boolean,
): string | null {
  void sort
  void filters
  void similarityActive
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
    and: viewState.filters.and.filter((clause) => (
      !('metricRange' in clause && isDerivedMetricKey(clause.metricRange.key))
    )),
  }
  const next: ViewState = { ...viewState, filters, derivedMetric: null }
  if (viewState.sort.kind === 'metric' && isDerivedMetricKey(viewState.sort.key)) {
    next.sort = { kind: 'builtin', key: 'added', dir: viewState.sort.dir }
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
