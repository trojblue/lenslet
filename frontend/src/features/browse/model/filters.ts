import type { FilterAST, FilterClause, BrowseItemPayload, MetricBounds, MetricFilter, RatingClause } from '../../../lib/types'
import { finiteMetricValue, isDerivedMetricKey, normalizeMetricBounds, withinMetricBounds } from '../../../lib/metrics'
import { getImageLabel } from '../../../lib/paths'

type CompareOp = '<' | '<=' | '>' | '>='

const STAR_VALUES = new Set([0, 1, 2, 3, 4, 5])
const COMPARE_OPS = new Set<CompareOp>(['<', '<=', '>', '>='])
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/

export function applyFilterAst(
  items: BrowseItemPayload[], filters: FilterAST | null, metricKeys?: readonly string[],
): BrowseItemPayload[] {
  if (!filters || !filters.and.length) return items
  // A missing value is meaningful only for a known field. A valid score
  // can be absent on every row, so use the evaluator's schema when supplied.
  for (const clause of filters.and) {
    if (!('metricMissing' in clause)) continue
    const { key } = clause.metricMissing
    const known = metricKeys ? metricKeys.includes(key)
      : !isDerivedMetricKey(key) && items.some(item => item.metrics && Object.prototype.hasOwnProperty.call(item.metrics, key))
    if (!known) return []
  }
  return items.filter((it) => matchesAll(it, filters.and))
}

export function matchesAll(item: BrowseItemPayload, clauses: readonly FilterClause[]): boolean {
  for (const clause of clauses) {
    if (!matchesClause(item, clause)) return false
  }
  return true
}

export function isRatingClause(clause: FilterClause): clause is RatingClause {
  return 'starsIn' in clause || 'starsNotIn' in clause
}

export function matchesRating(star: BrowseItemPayload['star'], clause: RatingClause): boolean {
  const include = 'starsIn' in clause
  const active = include ? clause.starsIn.values : clause.starsNotIn.values
  return !active?.length || active.includes(star ?? 0) === include
}

function matchesClause(item: BrowseItemPayload, clause: FilterClause): boolean {
  if (isRatingClause(clause)) return matchesRating(item.star, clause)
  if ('nameContains' in clause) {
    const value = clause.nameContains.value?.trim()
    if (!value) return true
    const name = getImageLabel(item.path)
    return name.toLowerCase().includes(value.toLowerCase())
  }
  if ('nameNotContains' in clause) {
    const value = clause.nameNotContains.value?.trim()
    if (!value) return true
    const name = getImageLabel(item.path)
    return !name.toLowerCase().includes(value.toLowerCase())
  }
  if ('notesContains' in clause) {
    const value = clause.notesContains.value?.trim()
    if (!value) return true
    const notes = item.notes ?? ''
    if (!notes) return false
    return notes.toLowerCase().includes(value.toLowerCase())
  }
  if ('notesNotContains' in clause) {
    const value = clause.notesNotContains.value?.trim()
    if (!value) return true
    const notes = item.notes ?? ''
    if (!notes) return false
    return !notes.toLowerCase().includes(value.toLowerCase())
  }
  if ('urlContains' in clause) {
    const value = clause.urlContains.value?.trim()
    if (!value) return true
    const url = item.source ?? item.url ?? ''
    if (!url) return false
    return url.toLowerCase().includes(value.toLowerCase())
  }
  if ('urlNotContains' in clause) {
    const value = clause.urlNotContains.value?.trim()
    if (!value) return true
    const url = item.source ?? item.url ?? ''
    if (!url) return false
    return !url.toLowerCase().includes(value.toLowerCase())
  }
  if ('dateRange' in clause) {
    const { from, to } = clause.dateRange
    if (!from && !to) return true
    if (!item.added_at) return false
    const itemMs = Date.parse(item.added_at)
    if (Number.isNaN(itemMs)) return false
    const fromMs = parseDateBound(from, false)
    const toMs = parseDateBound(to, true)
    if (fromMs != null && itemMs < fromMs) return false
    if (toMs != null && itemMs > toMs) return false
    return true
  }
  if ('widthCompare' in clause) {
    const { op, value } = clause.widthCompare
    if (!Number.isFinite(value)) return true
    const w = item.width
    if (!Number.isFinite(w) || w <= 0) return false
    return compareNumber(w, op, value)
  }
  if ('heightCompare' in clause) {
    const { op, value } = clause.heightCompare
    if (!Number.isFinite(value)) return true
    const h = item.height
    if (!Number.isFinite(h) || h <= 0) return false
    return compareNumber(h, op, value)
  }
  if ('metricRange' in clause) {
    const value = finiteMetricValue(item.metrics?.[clause.metricRange.key])
    return value != null && withinMetricBounds(value, clause.metricRange)
  }
  if ('metricMissing' in clause) {
    return finiteMetricValue(item.metrics?.[clause.metricMissing.key]) === null
  }
  if ('categoricalIn' in clause) {
    const { key, values } = clause.categoricalIn
    if (!key || !values.length) return true
    const raw = item.categoricals?.[key]
    if (!raw) return false
    return values.includes(raw)
  }
  return true
}

export function normalizeFilterAst(raw: unknown): FilterAST | null {
  if (!raw || typeof raw !== 'object') return null
  const and = (raw as FilterAST).and
  if (!Array.isArray(and)) return null
  const normalized: FilterClause[] = []
  for (const clause of and) {
    const next = normalizeClause(clause)
    if (next) normalized.push(next)
  }
  return { and: normalized }
}

export function getStarsInFilter(filters: FilterAST): number[] {
  const clause = filters.and.find((c) => 'starsIn' in c) as { starsIn: { values: number[] } } | undefined
  return clause?.starsIn?.values ?? []
}

export function setStarsInFilter(filters: FilterAST, values: number[]): FilterAST {
  const normalized = normalizeStarValues(values)
  const rest = filters.and.filter((c) => !('starsIn' in c))
  if (!normalized.length) return { and: rest }
  return { and: [{ starsIn: { values: normalized } }, ...rest] }
}

export function getStarsNotInFilter(filters: FilterAST): number[] {
  const clause = filters.and.find((c) => 'starsNotIn' in c) as { starsNotIn: { values: number[] } } | undefined
  return clause?.starsNotIn?.values ?? []
}

export function setStarsNotInFilter(filters: FilterAST, values: number[]): FilterAST {
  const normalized = normalizeStarValues(values)
  const rest = filters.and.filter((c) => !('starsNotIn' in c))
  if (!normalized.length) return { and: rest }
  return { and: [{ starsNotIn: { values: normalized } }, ...rest] }
}

export function withoutRatings(filters: FilterAST): FilterAST {
  return { and: filters.and.filter((clause) => !isRatingClause(clause)) }
}

export function toggleRating(filters: FilterAST, mode: 'include' | 'exclude', value: number): FilterAST {
  const included = new Set(getStarsInFilter(filters))
  const excluded = new Set(getStarsNotInFilter(filters))
  const active = mode === 'include' ? included : excluded
  const opposite = mode === 'include' ? excluded : included
  if (!active.delete(value)) active.add(value)
  opposite.delete(value)
  return setStarsNotInFilter(setStarsInFilter(filters, [...included]), [...excluded])
}

export function getNameContainsFilter(filters: FilterAST): string | null {
  const clause = filters.and.find((c) => 'nameContains' in c) as { nameContains: { value: string } } | undefined
  return clause?.nameContains?.value ?? null
}

export function setNameContainsFilter(filters: FilterAST, value: string | null): FilterAST {
  const normalized = normalizeTextValue(value)
  const rest = filters.and.filter((c) => !('nameContains' in c))
  if (!normalized) return { and: rest }
  return { and: [{ nameContains: { value: normalized } }, ...rest] }
}

export function getNameNotContainsFilter(filters: FilterAST): string | null {
  const clause = filters.and.find((c) => 'nameNotContains' in c) as { nameNotContains: { value: string } } | undefined
  return clause?.nameNotContains?.value ?? null
}

export function setNameNotContainsFilter(filters: FilterAST, value: string | null): FilterAST {
  const normalized = normalizeTextValue(value)
  const rest = filters.and.filter((c) => !('nameNotContains' in c))
  if (!normalized) return { and: rest }
  return { and: [{ nameNotContains: { value: normalized } }, ...rest] }
}

export function getNotesContainsFilter(filters: FilterAST): string | null {
  const clause = filters.and.find((c) => 'notesContains' in c) as { notesContains: { value: string } } | undefined
  return clause?.notesContains?.value ?? null
}

export function setNotesContainsFilter(filters: FilterAST, value: string | null): FilterAST {
  const normalized = normalizeTextValue(value)
  const rest = filters.and.filter((c) => !('notesContains' in c))
  if (!normalized) return { and: rest }
  return { and: [{ notesContains: { value: normalized } }, ...rest] }
}

export function getNotesNotContainsFilter(filters: FilterAST): string | null {
  const clause = filters.and.find((c) => 'notesNotContains' in c) as { notesNotContains: { value: string } } | undefined
  return clause?.notesNotContains?.value ?? null
}

export function setNotesNotContainsFilter(filters: FilterAST, value: string | null): FilterAST {
  const normalized = normalizeTextValue(value)
  const rest = filters.and.filter((c) => !('notesNotContains' in c))
  if (!normalized) return { and: rest }
  return { and: [{ notesNotContains: { value: normalized } }, ...rest] }
}

export function getUrlContainsFilter(filters: FilterAST): string | null {
  const clause = filters.and.find((c) => 'urlContains' in c) as { urlContains: { value: string } } | undefined
  return clause?.urlContains?.value ?? null
}

export function setUrlContainsFilter(filters: FilterAST, value: string | null): FilterAST {
  const normalized = normalizeTextValue(value)
  const rest = filters.and.filter((c) => !('urlContains' in c))
  if (!normalized) return { and: rest }
  return { and: [{ urlContains: { value: normalized } }, ...rest] }
}

export function getUrlNotContainsFilter(filters: FilterAST): string | null {
  const clause = filters.and.find((c) => 'urlNotContains' in c) as { urlNotContains: { value: string } } | undefined
  return clause?.urlNotContains?.value ?? null
}

export function setUrlNotContainsFilter(filters: FilterAST, value: string | null): FilterAST {
  const normalized = normalizeTextValue(value)
  const rest = filters.and.filter((c) => !('urlNotContains' in c))
  if (!normalized) return { and: rest }
  return { and: [{ urlNotContains: { value: normalized } }, ...rest] }
}

export function getDateRangeFilter(filters: FilterAST): { from?: string; to?: string } | null {
  const clause = filters.and.find((c) => 'dateRange' in c) as { dateRange: { from?: string; to?: string } } | undefined
  return clause?.dateRange ?? null
}

export function setDateRangeFilter(
  filters: FilterAST,
  range: { from?: string | null; to?: string | null } | null
): FilterAST {
  const from = normalizeDateValue(range?.from ?? null)
  const to = normalizeDateValue(range?.to ?? null)
  const rest = filters.and.filter((c) => !('dateRange' in c))
  if (!from && !to) return { and: rest }
  return { and: [{ dateRange: { ...(from ? { from } : {}), ...(to ? { to } : {}) } }, ...rest] }
}

export function getWidthCompareFilter(filters: FilterAST): { op: CompareOp; value: number } | null {
  const clause = filters.and.find((c) => 'widthCompare' in c) as
    | { widthCompare: { op: CompareOp; value: number } }
    | undefined
  return clause?.widthCompare ?? null
}

export function setWidthCompareFilter(filters: FilterAST, compare: { op: CompareOp; value: number } | null): FilterAST {
  const rest = filters.and.filter((c) => !('widthCompare' in c))
  if (!compare || !Number.isFinite(compare.value) || !COMPARE_OPS.has(compare.op)) return { and: rest }
  return { and: [{ widthCompare: { op: compare.op, value: compare.value } }, ...rest] }
}

export function getHeightCompareFilter(filters: FilterAST): { op: CompareOp; value: number } | null {
  const clause = filters.and.find((c) => 'heightCompare' in c) as
    | { heightCompare: { op: CompareOp; value: number } }
    | undefined
  return clause?.heightCompare ?? null
}

export function setHeightCompareFilter(
  filters: FilterAST,
  compare: { op: CompareOp; value: number } | null
): FilterAST {
  const rest = filters.and.filter((c) => !('heightCompare' in c))
  if (!compare || !Number.isFinite(compare.value) || !COMPARE_OPS.has(compare.op)) return { and: rest }
  return { and: [{ heightCompare: { op: compare.op, value: compare.value } }, ...rest] }
}

export function metricFilterKey(clause: FilterClause): string | undefined {
  if ('metricRange' in clause) return clause.metricRange.key
  if ('metricMissing' in clause) return clause.metricMissing.key
}

export function isScoreFilter(clause: FilterClause): boolean {
  return isDerivedMetricKey(metricFilterKey(clause))
}

export function getMetricMissingFilter(filters: FilterAST, key: string): boolean {
  return filters.and.some(clause => 'metricMissing' in clause && clause.metricMissing.key === key)
}

export function getMetricRangeFilter(filters: FilterAST, key: string): MetricBounds | null {
  for (const clause of filters.and) {
    if ('metricRange' in clause && clause.metricRange.key === key) return clause.metricRange
  }
  return null
}

export function setMetricRangeFilter(
  filters: FilterAST,
  key: string,
  range: MetricFilter,
): FilterAST {
  const rest = filters.and.filter(clause => metricFilterKey(clause) !== key)
  if (range === 'missing') return { and: [{ metricMissing: { key } }, ...rest] }
  const bounds = range && normalizeMetricBounds(range.min, range.max)
  return { and: bounds ? [{ metricRange: { key, ...bounds } }, ...rest] : rest }
}

export function getCategoricalInFilter(filters: FilterAST, key: string): string[] {
  const clause = filters.and.find((c) => 'categoricalIn' in c && c.categoricalIn.key === key) as
    | { categoricalIn: { key: string; values: string[] } }
    | undefined
  return clause?.categoricalIn?.values ?? []
}

export function setCategoricalInFilter(
  filters: FilterAST,
  key: string,
  values: string[] | null
): FilterAST {
  const rest = filters.and.filter((c) => !('categoricalIn' in c && c.categoricalIn.key === key))
  const normalized = normalizeCategoricalValues(values)
  if (!key || !normalized.length) return { and: rest }
  return { and: [{ categoricalIn: { key, values: normalized } }, ...rest] }
}

export function countActiveFilters(filters: FilterAST): number {
  const normalized = normalizeFilterAst(filters)
  return normalized ? normalized.and.length : 0
}

function normalizeClause(clause: unknown): FilterClause | null {
  if (!clause || typeof clause !== 'object') return null
  if ('metricMissing' in clause) {
    const raw = clause.metricMissing
    if (!raw || typeof raw !== 'object' || !('key' in raw)
      || Object.keys(clause).length !== 1 || Object.keys(raw).length !== 1) return null
    const key = typeof raw.key === 'string' ? raw.key.trim() : ''
    return key ? { metricMissing: { key } } : null
  }
  if ('starsIn' in clause) {
    const values = normalizeStarValues((clause as { starsIn?: { values?: unknown } }).starsIn?.values)
    if (!values.length) return null
    return { starsIn: { values } }
  }
  if ('starsNotIn' in clause) {
    const values = normalizeStarValues((clause as { starsNotIn?: { values?: unknown } }).starsNotIn?.values)
    if (!values.length) return null
    return { starsNotIn: { values } }
  }
  if ('nameContains' in clause) {
    const value = normalizeTextValue((clause as { nameContains?: { value?: unknown } }).nameContains?.value)
    if (!value) return null
    return { nameContains: { value } }
  }
  if ('nameNotContains' in clause) {
    const value = normalizeTextValue((clause as { nameNotContains?: { value?: unknown } }).nameNotContains?.value)
    if (!value) return null
    return { nameNotContains: { value } }
  }
  if ('notesContains' in clause) {
    const value = normalizeTextValue((clause as { notesContains?: { value?: unknown } }).notesContains?.value)
    if (!value) return null
    return { notesContains: { value } }
  }
  if ('notesNotContains' in clause) {
    const value = normalizeTextValue((clause as { notesNotContains?: { value?: unknown } }).notesNotContains?.value)
    if (!value) return null
    return { notesNotContains: { value } }
  }
  if ('urlContains' in clause) {
    const value = normalizeTextValue((clause as { urlContains?: { value?: unknown } }).urlContains?.value)
    if (!value) return null
    return { urlContains: { value } }
  }
  if ('urlNotContains' in clause) {
    const value = normalizeTextValue((clause as { urlNotContains?: { value?: unknown } }).urlNotContains?.value)
    if (!value) return null
    return { urlNotContains: { value } }
  }
  if ('dateRange' in clause) {
    const raw = (clause as { dateRange?: { from?: unknown; to?: unknown } }).dateRange
    const from = normalizeDateValue(raw?.from ?? null)
    const to = normalizeDateValue(raw?.to ?? null)
    if (!from && !to) return null
    return { dateRange: { ...(from ? { from } : {}), ...(to ? { to } : {}) } }
  }
  if ('widthCompare' in clause) {
    const raw = (clause as { widthCompare?: { op?: unknown; value?: unknown } }).widthCompare
    const compare = normalizeCompare(raw?.op, raw?.value)
    if (!compare) return null
    return { widthCompare: compare }
  }
  if ('heightCompare' in clause) {
    const raw = (clause as { heightCompare?: { op?: unknown; value?: unknown } }).heightCompare
    const compare = normalizeCompare(raw?.op, raw?.value)
    if (!compare) return null
    return { heightCompare: compare }
  }
  if ('metricRange' in clause) {
    const raw = (clause as { metricRange?: { key?: unknown; min?: unknown; max?: unknown } }).metricRange
    if (!raw || typeof raw !== 'object') return null
    const key = typeof raw.key === 'string' ? raw.key : ''
    const bounds = normalizeMetricBounds(raw.min, raw.max)
    return key && bounds ? { metricRange: { key, ...bounds } } : null
  }
  if ('categoricalIn' in clause) {
    const raw = (clause as { categoricalIn?: { key?: unknown; values?: unknown } }).categoricalIn
    if (!raw || typeof raw !== 'object') return null
    const key = typeof raw.key === 'string' ? raw.key.trim() : ''
    const values = normalizeCategoricalValues(raw.values)
    if (!key || !values.length) return null
    return { categoricalIn: { key, values } }
  }
  return null
}

function normalizeStarValues(values: unknown): number[] {
  if (!Array.isArray(values)) return []
  const out: number[] = []
  const seen = new Set<number>()
  for (const raw of values) {
    const num = typeof raw === 'number' ? raw : (typeof raw === 'string' ? Number(raw) : NaN)
    if (!Number.isInteger(num) || !STAR_VALUES.has(num)) continue
    if (!seen.has(num)) {
      seen.add(num)
      out.push(num)
    }
  }
  return out
}

function normalizeTextValue(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function normalizeCategoricalValues(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of values) {
    if (typeof raw !== 'string') continue
    const value = raw.trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

function normalizeDateValue(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const ms = Date.parse(trimmed)
  if (Number.isNaN(ms)) return null
  return trimmed
}

function normalizeCompare(op: unknown, value: unknown): { op: CompareOp; value: number } | null {
  if (typeof op !== 'string' || !COMPARE_OPS.has(op as CompareOp)) return null
  const num = toNumber(value)
  if (num == null) return null
  return { op: op as CompareOp, value: num }
}

function parseDateBound(value: string | undefined, asEnd: boolean): number | null {
  if (!value) return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const ms = Date.parse(trimmed)
  if (Number.isNaN(ms)) return null
  if (asEnd && DATE_ONLY_RE.test(trimmed)) {
    return ms + 24 * 60 * 60 * 1000 - 1
  }
  return ms
}

function compareNumber(value: number, op: CompareOp, target: number): boolean {
  switch (op) {
    case '<':
      return value < target
    case '<=':
      return value <= target
    case '>':
      return value > target
    case '>=':
      return value >= target
    default:
      return true
  }
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const num = Number(value)
    if (Number.isFinite(num)) return num
  }
  return null
}
