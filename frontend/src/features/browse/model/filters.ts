import type { FilterAST, FilterClause, BrowseItemPayload, MetricBounds, MetricFilter, RatingClause } from '../../../lib/types'
import { finiteMetricValue, isDerivedMetricKey, normalizeMetricBounds, withinMetricBounds } from '../../../lib/metrics'
import { getImageLabel } from '../../../lib/paths'

type ClauseValues = { [C in FilterClause as keyof C]: C[keyof C] }
export type Comparison = ClauseValues['widthCompare']
type CompareOp = Comparison['op']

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
  if ('nameContains' in clause) return matchesText(getImageLabel(item.path), clause.nameContains.value, true)
  if ('nameNotContains' in clause) return matchesText(getImageLabel(item.path), clause.nameNotContains.value, false)
  // A missing note or source satisfies neither inclusion nor exclusion.
  if ('notesContains' in clause) return matchesText(item.notes || null, clause.notesContains.value, true)
  if ('notesNotContains' in clause) return matchesText(item.notes || null, clause.notesNotContains.value, false)
  if ('urlContains' in clause) return matchesText((item.source ?? item.url) || null, clause.urlContains.value, true)
  if ('urlNotContains' in clause) return matchesText((item.source ?? item.url) || null, clause.urlNotContains.value, false)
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
  if ('widthCompare' in clause) return matchesDimension(item.width, clause.widthCompare)
  if ('heightCompare' in clause) return matchesDimension(item.height, clause.heightCompare)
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

function matchesText(text: string | null, raw: string, include: boolean) {
  const value = raw?.trim()
  if (!value) return true
  return text !== null && text.toLowerCase().includes(value.toLowerCase()) === include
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

// These predicates have one editable value per kind. Replacing one leaves
// unrelated clauses in their original order, including repeated metric keys.
function filterAccessors<Key extends keyof ClauseValues, Value>(
  key: Key,
  valueOf: (entry: ClauseValues[Key] | undefined) => Value,
  clauseFor: (value: Value) => FilterClause | null,
) {
  function read(filters: FilterAST) {
    const clause: Partial<ClauseValues> | undefined = filters.and.find(entry => key in entry)
    return valueOf(clause?.[key])
  }
  function write(filters: FilterAST, value: Value): FilterAST {
    const rest = filters.and.filter(entry => !(key in entry))
    const next = clauseFor(value)
    return { and: next ? [next, ...rest] : rest }
  }
  return [read, write] as const
}

function ratingFilter(key: 'starsIn' | 'starsNotIn') {
  return filterAccessors(key, entry => entry?.values ?? [], values => ratingClause(key, values))
}

export const [getStarsInFilter, setStarsInFilter] = ratingFilter('starsIn')
export const [getStarsNotInFilter, setStarsNotInFilter] = ratingFilter('starsNotIn')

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

function textClause(build: (value: string) => FilterClause) {
  return (input: unknown) => {
    const value = typeof input === 'string' ? input.trim() : ''
    return value ? build(value) : null
  }
}

const textClauses = {
  nameContains: textClause(value => ({ nameContains: { value } })),
  nameNotContains: textClause(value => ({ nameNotContains: { value } })),
  notesContains: textClause(value => ({ notesContains: { value } })),
  notesNotContains: textClause(value => ({ notesNotContains: { value } })),
  urlContains: textClause(value => ({ urlContains: { value } })),
  urlNotContains: textClause(value => ({ urlNotContains: { value } })),
}

function textFilter(key: keyof typeof textClauses) {
  return filterAccessors(key, entry => entry?.value ?? null, textClauses[key])
}

export const [getNameContainsFilter, setNameContainsFilter] = textFilter('nameContains')
export const [getNameNotContainsFilter, setNameNotContainsFilter] = textFilter('nameNotContains')
export const [getNotesContainsFilter, setNotesContainsFilter] = textFilter('notesContains')
export const [getNotesNotContainsFilter, setNotesNotContainsFilter] = textFilter('notesNotContains')
export const [getUrlContainsFilter, setUrlContainsFilter] = textFilter('urlContains')
export const [getUrlNotContainsFilter, setUrlNotContainsFilter] = textFilter('urlNotContains')

export function getDateRangeFilter(filters: FilterAST): { from?: string; to?: string } | null {
  return filters.and.find(entry => 'dateRange' in entry)?.dateRange ?? null
}

export function setDateRangeFilter(
  filters: FilterAST,
  range: { from?: string | null; to?: string | null } | null,
): FilterAST {
  const rest = filters.and.filter(entry => !('dateRange' in entry))
  const next = dateClause(range)
  return { and: next ? [next, ...rest] : rest }
}

function dimensionFilter(key: 'widthCompare' | 'heightCompare') {
  return filterAccessors(key, entry => entry ?? null, value => dimensionClause(key, value?.op, value?.value))
}

export const [getWidthCompareFilter, setWidthCompareFilter] = dimensionFilter('widthCompare')
export const [getHeightCompareFilter, setHeightCompareFilter] = dimensionFilter('heightCompare')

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
  for (const clause of filters.and) {
    if ('categoricalIn' in clause && clause.categoricalIn.key === key) return clause.categoricalIn.values ?? []
  }
  return []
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
  return normalizeFilterAst(filters)?.and.length ?? 0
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
  const raw = clause as Record<string, Record<string, unknown> | null>
  if ('starsIn' in clause) return ratingClause('starsIn', raw.starsIn?.values)
  if ('starsNotIn' in clause) return ratingClause('starsNotIn', raw.starsNotIn?.values)
  if ('nameContains' in clause) return textClauses.nameContains(raw.nameContains?.value)
  if ('nameNotContains' in clause) return textClauses.nameNotContains(raw.nameNotContains?.value)
  if ('notesContains' in clause) return textClauses.notesContains(raw.notesContains?.value)
  if ('notesNotContains' in clause) return textClauses.notesNotContains(raw.notesNotContains?.value)
  if ('urlContains' in clause) return textClauses.urlContains(raw.urlContains?.value)
  if ('urlNotContains' in clause) return textClauses.urlNotContains(raw.urlNotContains?.value)
  if ('dateRange' in clause) return dateClause(raw.dateRange)
  if ('widthCompare' in clause || 'heightCompare' in clause) {
    const key = 'widthCompare' in clause ? 'widthCompare' : 'heightCompare'
    const value = raw[key]?.value
    return dimensionClause(key, raw[key]?.op, typeof value === 'string' ? Number(value) : value)
  }
  if ('metricRange' in clause) {
    const range = raw.metricRange
    if (!range || typeof range !== 'object') return null
    const key = typeof range.key === 'string' ? range.key : ''
    const bounds = normalizeMetricBounds(range.min, range.max)
    return key && bounds ? { metricRange: { key, ...bounds } } : null
  }
  if ('categoricalIn' in clause) {
    const category = raw.categoricalIn
    if (!category || typeof category !== 'object') return null
    const key = typeof category.key === 'string' ? category.key.trim() : ''
    const values = normalizeCategoricalValues(category.values)
    if (!key || !values.length) return null
    return { categoricalIn: { key, values } }
  }
  return null
}

function ratingClause(key: 'starsIn' | 'starsNotIn', input: unknown): RatingClause | null {
  if (!Array.isArray(input)) return null
  const values: number[] = []
  for (const raw of input) {
    const value = typeof raw === 'string' ? Number(raw) : raw
    if (STAR_VALUES.has(value) && !values.includes(value)) values.push(value)
  }
  if (!values.length) return null
  return key === 'starsIn' ? { starsIn: { values } } : { starsNotIn: { values } }
}

function dateClause(range?: { from?: unknown; to?: unknown } | null): FilterClause | null {
  const from = normalizeDateValue(range?.from)
  const to = normalizeDateValue(range?.to)
  if (!from && !to) return null
  return { dateRange: { ...(from ? { from } : {}), ...(to ? { to } : {}) } }
}

function dimensionClause(key: 'widthCompare' | 'heightCompare', op: unknown, value: unknown): FilterClause | null {
  if (!COMPARE_OPS.has(op as CompareOp) || typeof value !== 'number' || !Number.isFinite(value)) return null
  const compare = { op: op as CompareOp, value }
  return key === 'widthCompare' ? { widthCompare: compare } : { heightCompare: compare }
}

function normalizeCategoricalValues(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  const seen = new Set<string>()
  for (const raw of values) {
    const value = typeof raw === 'string' ? raw.trim() : ''
    if (value) seen.add(value)
  }
  return [...seen]
}

function normalizeDateValue(value: unknown): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed && !Number.isNaN(Date.parse(trimmed)) ? trimmed : null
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

function matchesDimension(value: number, { op, value: target }: Comparison): boolean {
  if (!Number.isFinite(target)) return true
  if (!Number.isFinite(value) || value <= 0) return false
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
