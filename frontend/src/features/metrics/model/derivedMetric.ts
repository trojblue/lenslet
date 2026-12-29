import { normalizeFilterAst } from '../../browse/model/filters'
import { normalizeSortSpec } from '../../../lib/sort'
import { createFieldRecord, DERIVED_METRIC_PREFIX, finiteMetricValue, isDerivedMetricKey } from '../../../lib/metrics'
import type {
  BrowseItemPayload,
  DerivedMetricStatusPayload,
  DerivedMetricCategoricalTerm,
  DerivedMetricNumericMissingPolicy,
  DerivedMetricNumericTerm,
  DerivedMetricSpec,
  DerivedMetricViewSpec,
  MetricDisplayNames,
  ViewState,
} from '../../../lib/types'

const DEFAULT_DERIVED_METRIC_NAME = 'Derived score'
const DERIVED_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/
const MISSING_POLICIES = new Set<DerivedMetricNumericMissingPolicy>(['zero', 'invalid'])
const DEFAULT_VIEW_STATE: ViewState = {
  filters: { and: [] },
  sort: { kind: 'builtin', key: 'added', dir: 'desc' },
}

type DerivedMetricStatus = 'none' | 'valid' | 'unavailable' | 'invalid'

export type DerivedMetricEvaluation = {
  items: BrowseItemPayload[]
  metricKeys: string[]
  categoricalKeys: string[]
  metricDisplayNames: MetricDisplayNames
  spec: DerivedMetricSpec | null
  definitionIdentity: string | null
  key: string | null
  name: string | null
  status: DerivedMetricStatus
  validCount: number
  invalidCount: number
  invalidReasons: string[]
  missingMetricKeys: string[]
  missingCategoricalKeys: string[]
  loadedCount: number
  totalItems: number | null
  partialLoadWarning: boolean
  scoreScope?: 'none' | 'query_filtered' | 'loaded_window'
  scorePopulationCount?: number | null
  zStats?: DerivedMetricStatusPayload['z_stats']
}

export type EvaluateDerivedMetricParams = {
  items: BrowseItemPayload[]
  metricKeys: readonly string[] | undefined
  categoricalKeys: readonly string[] | undefined
  spec?: unknown
  loadedCount?: number
  totalItems?: number | null
}

export type EvaluateBackendDerivedMetricParams = EvaluateDerivedMetricParams & {
  backendStatus?: DerivedMetricStatusPayload | null
}

type ZStat = { count: number; scale: number; origin: number; offset: number; m2: number; deviation: number }
type ZStatsByKey = Map<string, ZStat>

export function derivedMetricKey(spec: Pick<DerivedMetricSpec, 'id'> | string): string {
  const id = typeof spec === 'string' ? spec : spec.id
  return `${DERIVED_METRIC_PREFIX}${id}`
}

// The detail endpoint owns the raw fields. A normalized score belongs to
// the current result, so never write it into the shared per-photo cache.
export function withAppliedScore(
  detail: BrowseItemPayload,
  row: BrowseItemPayload | undefined,
  key: string | null | undefined,
): BrowseItemPayload {
  if (!key || !row || row === detail || row.path !== detail.path) return detail
  const value = finiteMetricValue(row.metrics?.[key])
  if (value === null && row.metrics?.[key] !== null) return detail
  return { ...detail, metrics: { ...detail.metrics, [key]: value } }
}

export function normalizeDerivedMetricSpec(raw: unknown): DerivedMetricSpec | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Partial<Record<keyof DerivedMetricSpec, unknown>>
  if (value.version !== 1) return null

  const id = normalizeDerivedId(value.id)
  const intercept = toFiniteNumber(value.intercept)
  if (!id || intercept == null) return null

  const numericTerms = normalizeNumericTerms(value.numericTerms)
  const categoricalTerms = normalizeCategoricalTerms(value.categoricalTerms)
  if (!numericTerms || !categoricalTerms) return null

  return {
    version: 1,
    id,
    name: normalizeDisplayName(value.name),
    intercept,
    numericTerms,
    categoricalTerms,
  }
}

export function normalizeViewState(raw: unknown, fallback: ViewState = DEFAULT_VIEW_STATE): ViewState {
  if (!raw || typeof raw !== 'object') return { ...fallback }
  const value = raw as Partial<Record<keyof ViewState, unknown>>
  const filters = normalizeFilterAst(value.filters) ?? fallback.filters
  const sort = normalizeSortSpec(value.sort) ?? fallback.sort
  const selectedCategorical = normalizeMetricKey(value.selectedCategorical) ?? fallback.selectedCategorical
  const selectedMetric = normalizeMetricKey(value.selectedMetric) ?? fallback.selectedMetric
  const derivedMetric = normalizeDerivedMetricViewSpec(value.derivedMetric)

  return {
    filters,
    sort,
    ...(selectedMetric ? { selectedMetric } : {}),
    ...(selectedCategorical ? { selectedCategorical } : {}),
    ...(derivedMetric ? { derivedMetric } : {}),
  }
}

function normalizeDerivedMetricViewSpec(raw: unknown): DerivedMetricViewSpec | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const normalized = normalizeDerivedMetricSpec(raw)
  if (normalized) return normalized
  return { ...(raw as Record<string, unknown>) }
}

function readDefinition(raw: unknown) {
  const spec = normalizeDerivedMetricSpec(raw)
  // Preserve a stable identity even for an invalid saved definition.
  const definitionIdentity = raw == null ? null : JSON.stringify(spec ?? canonicalizeDefinitionValue(raw))
  return { spec, definitionIdentity }
}

export function derivedMetricDefinitionIdentity(raw: unknown): string | null {
  return readDefinition(raw).definitionIdentity
}

export function evaluateDerivedMetric(params: EvaluateDerivedMetricParams): DerivedMetricEvaluation {
  const { items, loadedCount = items.length } = params
  const { spec, definitionIdentity } = readDefinition(params.spec)
  const totalItems = normalizeTotalItems(params.totalItems)
  const metricKeys = filterSourceMetricKeys(params.metricKeys)
  const categoricalKeys = uniqueSortedStrings(params.categoricalKeys)
  const invalid = spec ? null : extractInvalidDerivedMetricMetadata(params.spec)
  const key = spec ? derivedMetricKey(spec) : invalid?.key ?? null
  const name = spec?.name ?? invalid?.name ?? null
  const missingMetricKeys = spec ? findMissingKeys(spec.numericTerms.map(term => term.key), metricKeys) : []
  const missingCategoricalKeys = spec ? findMissingKeys(spec.categoricalTerms.map(term => term.key), categoricalKeys) : []
  const status = !spec
    ? params.spec == null ? 'none' : 'invalid'
    : missingMetricKeys.length || missingCategoricalKeys.length ? 'unavailable' : 'valid'

  // Drop stale scores even when the new definition cannot be evaluated.
  // Preserve both row and array identity when nothing changed.
  const stats = spec && status === 'valid' ? buildZStats(items, spec.numericTerms) : null
  let validCount = 0
  let changed = false
  const rows = items.map(item => {
    let metrics = withoutReservedDerivedMetricKeys(item.metrics)
    if (spec && stats && key) {
      const score = evaluateItemScore(item, spec, stats)
      if (score != null) {
        validCount += 1
        metrics = { ...metrics, [key]: score }
      }
    }
    if (metrics === item.metrics) return item
    changed = true
    return { ...item, metrics }
  })

  return {
    items: changed ? rows : items,
    metricKeys: status === 'valid' && key ? appendMetricKey(metricKeys, key) : metricKeys,
    categoricalKeys,
    metricDisplayNames: key && name ? { [key]: name } : {},
    spec,
    definitionIdentity,
    key,
    name,
    status,
    validCount,
    invalidCount: status === 'none' ? 0 : items.length - validCount,
    invalidReasons: status === 'invalid' ? ['Invalid derived metric definition.'] : [],
    missingMetricKeys,
    missingCategoricalKeys,
    loadedCount,
    totalItems,
    partialLoadWarning: status !== 'none' && totalItems != null && loadedCount < totalItems,
    scoreScope: 'loaded_window',
    scorePopulationCount: totalItems,
    zStats: {},
  }
}

export function evaluateBackendDerivedMetric(params: EvaluateBackendDerivedMetricParams): DerivedMetricEvaluation {
  const { items, backendStatus, loadedCount = items.length } = params
  const { spec, definitionIdentity } = readDefinition(params.spec)
  const status = backendStatus?.status ?? 'none'
  if (status === 'none' && params.spec != null && !spec) return evaluateDerivedMetric(params)

  // An inactive response contributes neither a population nor measured scores.
  // Keep the local definition so its editor and label remain available.
  const backend = status === 'none' ? null : backendStatus
  const metricKeys = filterSourceMetricKeys(params.metricKeys)
  const key = normalizeMetricKey(backend?.key) ?? (spec ? derivedMetricKey(spec) : null)
  const name = key ? normalizeDisplayName(backend?.display_name ?? spec?.name) : null
  return {
    items,
    metricKeys: key && status === 'applied' ? appendMetricKey(metricKeys, key) : metricKeys,
    categoricalKeys: uniqueSortedStrings(params.categoricalKeys),
    metricDisplayNames: key && name ? { [key]: name } : {},
    spec,
    definitionIdentity,
    key,
    name,
    status: status === 'applied' ? 'valid' : status,
    validCount: normalizeCount(backend?.valid_count),
    invalidCount: normalizeCount(backend?.invalid_count),
    invalidReasons: status === 'invalid' ? ['Invalid derived metric definition.'] : [],
    missingMetricKeys: uniqueSortedStrings(backend?.missing_numeric_inputs),
    missingCategoricalKeys: uniqueSortedStrings(backend?.unavailable_categorical_inputs),
    loadedCount,
    totalItems: normalizeTotalItems(params.totalItems),
    partialLoadWarning: false,
    scoreScope: backend?.score_scope ?? 'none',
    scorePopulationCount: backend ? normalizeCount(backend.score_population_count) : null,
    zStats: backend?.z_stats ?? {},
  }
}

function canonicalizeDefinitionValue(value: unknown): unknown {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return { __nonfinite_number__: String(value) }
  }
  if (Array.isArray(value)) return value.map(canonicalizeDefinitionValue)
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(record).sort().map((key) => [key, canonicalizeDefinitionValue(record[key])]),
    )
  }
  if (value === undefined) return { __undefined__: true }
  if (typeof value === 'bigint') return { __bigint__: value.toString() }
  if (typeof value === 'function' || typeof value === 'symbol') return String(value)
  return value
}

function normalizeDerivedId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const id = value.trim()
  return DERIVED_ID_RE.test(id) ? id : null
}

function normalizeDisplayName(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_DERIVED_METRIC_NAME
  const name = value.trim()
  return name || DEFAULT_DERIVED_METRIC_NAME
}

function extractInvalidDerivedMetricMetadata(raw: unknown): { key: string | null; name: string } | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as { id?: unknown; name?: unknown }
  const id = normalizeDerivedId(value.id)
  return {
    key: id ? derivedMetricKey(id) : null,
    name: normalizeDisplayName(value.name),
  }
}

function normalizeMetricKey(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const key = value.trim()
  return key || null
}

function normalizeNumericTerms(value: unknown): DerivedMetricNumericTerm[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value)) return null
  const terms: DerivedMetricNumericTerm[] = []
  for (const rawTerm of value) {
    if (!rawTerm || typeof rawTerm !== 'object') return null
    const term = rawTerm as { key?: unknown; weight?: unknown; missing?: unknown; zNormalize?: unknown }
    const key = normalizeMetricKey(term.key)
    const weight = toFiniteNumber(term.weight)
    if (!key || isDerivedMetricKey(key) || weight == null || !isMissingPolicy(term.missing)) {
      return null
    }
    terms.push({ key, weight, missing: term.missing, zNormalize: term.zNormalize === true })
  }
  return terms
}

function normalizeCategoricalTerms(value: unknown): DerivedMetricCategoricalTerm[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value)) return null
  const terms: DerivedMetricCategoricalTerm[] = []
  for (const rawTerm of value) {
    if (!rawTerm || typeof rawTerm !== 'object') return null
    const term = rawTerm as { key?: unknown; value?: unknown; weight?: unknown }
    const key = normalizeMetricKey(term.key)
    const categoricalValue = typeof term.value === 'string' ? term.value.trim() : ''
    const weight = toFiniteNumber(term.weight)
    if (!key || isDerivedMetricKey(key) || !categoricalValue || weight == null) {
      return null
    }
    terms.push({ key, value: categoricalValue, weight })
  }
  return terms
}

function isMissingPolicy(value: unknown): value is DerivedMetricNumericMissingPolicy {
  return typeof value === 'string' && MISSING_POLICIES.has(value as DerivedMetricNumericMissingPolicy)
}

function toFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function normalizeTotalItems(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return value
}

function normalizeCount(value: number | null | undefined): number {
  return Math.trunc(normalizeTotalItems(value) ?? 0)
}

function uniqueSortedStrings(values: readonly string[] | undefined): string[] {
  if (!values?.length) return []
  const keys = new Set<string>()
  for (const value of values) {
    if (typeof value !== 'string') continue
    const key = value.trim()
    if (key) keys.add(key)
  }
  return Array.from(keys).sort()
}

function filterSourceMetricKeys(values: readonly string[] | undefined): string[] {
  return uniqueSortedStrings(values).filter((key) => !isDerivedMetricKey(key))
}

function findMissingKeys(keys: readonly string[], availableKeys: readonly string[]): string[] {
  const available = new Set(availableKeys)
  const missing = new Set<string>()
  for (const key of keys) {
    if (!available.has(key)) missing.add(key)
  }
  return Array.from(missing).sort()
}

function appendMetricKey(metricKeys: readonly string[], key: string): string[] {
  if (metricKeys.includes(key)) return [...metricKeys]
  return [...metricKeys, key]
}

// Match lenslet.metrics.ZScoreAccumulator. Shifting by the first value keeps
// differences between large timestamps, while power-of-two scaling keeps
// the squared deviations in range for very small and very large inputs.
function addZValue(stats: ZStat, value: number) {
  const magnitude = Math.abs(value)
  if (magnitude && magnitude >= 2 * stats.scale) {
    const scale = 2 ** Math.min(1023, Math.floor(Math.log2(magnitude)))
    const ratio = stats.scale / scale
    stats.origin *= ratio
    stats.offset *= ratio
    stats.m2 *= ratio * ratio
    stats.scale = scale
  }
  const scaled = stats.scale ? value / stats.scale : 0
  if (!stats.count) stats.origin = scaled
  const centered = scaled - stats.origin
  stats.count += 1
  const delta = centered - stats.offset
  stats.offset += delta / stats.count
  stats.m2 += delta * (centered - stats.offset)
}

function buildZStats(items: readonly BrowseItemPayload[], terms: readonly DerivedMetricNumericTerm[]): ZStatsByKey {
  const stats: ZStatsByKey = new Map()
  for (const term of terms) {
    if (term.zNormalize) stats.set(term.key, { count: 0, scale: 0, origin: 0, offset: 0, m2: 0, deviation: 0 })
  }
  if (!stats.size) return stats
  for (const item of items) {
    const metrics = item.metrics
    if (!metrics) continue
    for (const [key, accumulator] of stats) {
      const value = finiteMetricValue(metrics[key])
      if (value != null) addZValue(accumulator, value)
    }
  }
  for (const entry of stats.values()) {
    if (!entry.count) continue
    entry.deviation = Math.sqrt(Math.max(0, entry.m2) / entry.count)
    // Split the mean into a center and rounding remainder before subtracting
    // it from each score. A first-row outlier otherwise creates false ties.
    const center = entry.origin + entry.offset
    const shift = center - entry.origin
    entry.offset = (entry.origin - (center - shift)) + (entry.offset - shift)
    entry.origin = center
  }
  return stats
}

function evaluateItemScore(item: BrowseItemPayload, spec: DerivedMetricSpec, zStats: ZStatsByKey): number | null {
  let score = spec.intercept
  for (const term of spec.numericTerms) {
    let value = finiteMetricValue(item.metrics?.[term.key])
    if (value == null) {
      if (term.missing === 'invalid') return null
      continue
    }
    if (term.zNormalize) {
      const stats = zStats.get(term.key)
      value = stats?.deviation ? (value / stats.scale - stats.origin - stats.offset) / stats.deviation : 0
    }
    score += value * term.weight
  }
  for (const term of spec.categoricalTerms) {
    if (item.categoricals?.[term.key] === term.value) {
      score += term.weight
    }
  }
  return finiteMetricValue(score)
}

function withoutReservedDerivedMetricKeys(metrics: BrowseItemPayload['metrics']): BrowseItemPayload['metrics'] {
  if (!metrics) return metrics
  const keys = Object.keys(metrics)
  if (!keys.some(isDerivedMetricKey)) return metrics
  let source: BrowseItemPayload['metrics']
  for (const key of keys) {
    if (isDerivedMetricKey(key)) continue
    source ??= createFieldRecord<number | null>()
    source[key] = metrics[key]
  }
  return source
}
