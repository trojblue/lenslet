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

// A blur can commit an edit between pointer down and click on a filter
// chip. Keep the edited field in place. Combine repeated conditions only
// when their editor displays the combined value.
function editFilter(
  filters: FilterAST, matches: (entry: FilterClause) => boolean, next: FilterClause | null, combined = false,
): FilterAST {
  const index = filters.and.findIndex(matches)
  if (index < 0) return next ? { and: [next, ...filters.and] } : filters
  const and = combined ? filters.and.filter(entry => !matches(entry)) : filters.and.slice()
  and.splice(index, combined ? 0 : 1, ...next ? [next] : [])
  return { and }
}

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
    return editFilter(filters, entry => key in entry, clauseFor(value))
  }
  return [read, write] as const
}

function ratingFilter(key: 'starsIn' | 'starsNotIn') {
  function read(filters: FilterAST) {
    let selected: number[] | undefined
    for (const entry of filters.and) {
      if (key === 'starsIn' && 'starsIn' in entry) {
        const { values } = entry.starsIn
        selected = selected ? selected.filter(value => values.includes(value)) : values
      } else if (key === 'starsNotIn' && 'starsNotIn' in entry) {
        selected = [...new Set([...(selected ?? []), ...entry.starsNotIn.values])]
      }
    }
    return selected ?? []
  }
  function write(filters: FilterAST, values: number[]) {
    return editFilter(filters, entry => key in entry, ratingClause(key, values), true)
  }
  return [read, write] as const
}

export const [getStarsInFilter, setStarsInFilter] = ratingFilter('starsIn')
export const [getStarsNotInFilter, setStarsNotInFilter] = ratingFilter('starsNotIn')

export function withoutRatings(filters: FilterAST): FilterAST {
  return { and: filters.and.filter((clause) => !isRatingClause(clause)) }
}

export function toggleRating(filters: FilterAST, mode: 'include' | 'exclude', value: number): FilterAST {
  const include = mode === 'include'
  const active = new Set(include ? getStarsInFilter(filters) : getStarsNotInFilter(filters))
  const opposite = new Set(include ? getStarsNotInFilter(filters) : getStarsInFilter(filters))
  if (!active.delete(value)) active.add(value)
  const next = (include ? setStarsInFilter : setStarsNotInFilter)(filters, [...active])
  if (!opposite.delete(value)) return next
  return (include ? setStarsNotInFilter : setStarsInFilter)(next, [...opposite])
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
  return editFilter(filters, entry => 'dateRange' in entry, dateClause(range))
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
  // Intersect all conditions on this field. Keep disjoint limits visible
  // for correction: an empty intersection is different from no filter.
  let range: MetricBounds | null = null
  for (const clause of filters.and) {
    if (!('metricRange' in clause) || clause.metricRange.key !== key) continue
    if (!range) {
      range = clause.metricRange
      continue
    }
    const { min, max } = clause.metricRange
    if (min !== undefined && (range.min === undefined || min > range.min)) range = { ...range, min }
    if (max !== undefined && (range.max === undefined || max < range.max)) range = { ...range, max }
  }
  return range
}

export function setMetricRangeFilter(
  filters: FilterAST,
  key: string,
  range: MetricFilter,
): FilterAST {
  const matches = (clause: FilterClause) => metricFilterKey(clause) === key
  if (range === 'missing') return editFilter(filters, matches, { metricMissing: { key } }, true)
  const bounds = range && normalizeMetricBounds(range.min, range.max)
  return editFilter(filters, matches, bounds ? { metricRange: { key, ...bounds } } : null, true)
}

export function getCategoricalInFilter(filters: FilterAST, key: string): string[] | null {
  // Each row has one value per categorical column. An empty intersection
  // is still an active filter the user can clear.
  let active: string[] | null = null
  for (const clause of filters.and) {
    if (!('categoricalIn' in clause) || clause.categoricalIn.key !== key) continue
    const { values } = clause.categoricalIn
    if (active === null) active = values
    else {
      const allowed = new Set(values)
      active = active.filter(value => allowed.has(value))
    }
  }
  return active
}

export function setCategoricalInFilter(
  filters: FilterAST,
  key: string,
  values: string[] | null
): FilterAST {
  const normalized = normalizeCategoricalValues(values)
  const next = key && normalized.length ? { categoricalIn: { key, values: normalized } } : null
  return editFilter(filters, c => 'categoricalIn' in c && c.categoricalIn.key === key, next, true)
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
    return dimensionClause(key, raw[key]?.op, numericInput(value))
  }
  if ('metricRange' in clause) {
    const range = raw.metricRange
    if (!range || typeof range !== 'object') return null
    const key = typeof range.key === 'string' ? range.key.trim() : ''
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

function numericInput(value: unknown): number | undefined {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value.trim()) return Number(value)
}

function ratingClause(key: 'starsIn' | 'starsNotIn', input: unknown): RatingClause | null {
  if (!Array.isArray(input)) return null
  const values: number[] = []
  for (const raw of input) {
    const value = numericInput(raw)
    if (value !== undefined && STAR_VALUES.has(value) && !values.includes(value)) values.push(value)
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
