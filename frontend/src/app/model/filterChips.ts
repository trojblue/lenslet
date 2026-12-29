import type { FilterAST, FilterClause, MetricBounds, MetricDisplayNames } from '../../lib/types'
import { getMetricDisplayName, roundedMetricValue } from '../../lib/metricDisplay'
import {
  setCategoricalInFilter,
  setDateRangeFilter,
  setHeightCompareFilter,
  setMetricRangeFilter,
  setNameContainsFilter,
  setNameNotContainsFilter,
  setNotesContainsFilter,
  setNotesNotContainsFilter,
  setStarsInFilter,
  setStarsNotInFilter,
  setUrlContainsFilter,
  setUrlNotContainsFilter,
  setWidthCompareFilter,
} from '../../features/browse/model/filters'
import { formatInputValue } from '../../features/metrics/model/histogram'
import { formatDateRange, formatStarValues } from '../utils/appShellHelpers'

export type FilterSummary =
  | { field: string; term: string }
  | { field: string; bounds: string[]; operator?: '<=' | '>='; approximate: boolean; unavailable: boolean }
  | { field: string; options: string[]; more: number }

export type FilterChip = {
  id: string
  label: string
  summary?: FilterSummary
  onRemove: () => void
}

// Always remove from the latest view. Two quick removals can happen before
// the replacement chips appear.
export function createFilterChipActions(update: (change: (filters: FilterAST) => FilterAST) => void) {
  return {
    clearStarsIn: () => update(filters => setStarsInFilter(filters, [])),
    clearStarsNotIn: () => update(filters => setStarsNotInFilter(filters, [])),
    clearNameContains: () => update(filters => setNameContainsFilter(filters, '')),
    clearNameNotContains: () => update(filters => setNameNotContainsFilter(filters, '')),
    clearNotesContains: () => update(filters => setNotesContainsFilter(filters, '')),
    clearNotesNotContains: () => update(filters => setNotesNotContainsFilter(filters, '')),
    clearUrlContains: () => update(filters => setUrlContainsFilter(filters, '')),
    clearUrlNotContains: () => update(filters => setUrlNotContainsFilter(filters, '')),
    clearDateRange: () => update(filters => setDateRangeFilter(filters, null)),
    clearWidthCompare: () => update(filters => setWidthCompareFilter(filters, null)),
    clearHeightCompare: () => update(filters => setHeightCompareFilter(filters, null)),
    clearMetricRange: (key: string) => update(filters => setMetricRangeFilter(filters, key, null)),
    clearCategoricalIn: (key: string) => update(filters => setCategoricalInFilter(filters, key, null)),
  }
}

export type FilterChipActions = ReturnType<typeof createFilterChipActions>

export type FilterChipOptions = {
  unavailableMetricKeys?: readonly string[]
  metricDisplayNames?: MetricDisplayNames | null
}

function textChip(id: string, field: string, input: string, onRemove: () => void): FilterChip | null {
  const term = input?.trim()
  return term ? { id, label: `${field} “${term}”`, summary: { field, term }, onRemove } : null
}

function filterChip(clause: FilterClause, actions: FilterChipActions, options: FilterChipOptions): FilterChip | null {
  if ('starsIn' in clause || 'starsNotIn' in clause) {
    const include = 'starsIn' in clause
    const stars = include ? clause.starsIn.values : clause.starsNotIn.values
    if (!stars?.length) return null
    const rating = formatStarValues(stars)
    return include
      ? { id: 'stars-in', label: rating, onRemove: actions.clearStarsIn }
      : { id: 'stars-not-in', label: `Exclude ${rating.toLowerCase()}`, onRemove: actions.clearStarsNotIn }
  }
  if ('nameContains' in clause) {
    return textChip('name-contains', 'Filename contains', clause.nameContains.value, actions.clearNameContains)
  }
  if ('nameNotContains' in clause) {
    return textChip('name-not-contains', 'Filename excludes', clause.nameNotContains.value, actions.clearNameNotContains)
  }
  if ('notesContains' in clause) {
    return textChip('notes-contains', 'Notes contain', clause.notesContains.value, actions.clearNotesContains)
  }
  if ('notesNotContains' in clause) {
    return textChip('notes-not-contains', 'Notes exclude', clause.notesNotContains.value, actions.clearNotesNotContains)
  }
  if ('urlContains' in clause) {
    return textChip('url-contains', 'URL contains', clause.urlContains.value, actions.clearUrlContains)
  }
  if ('urlNotContains' in clause) {
    return textChip('url-not-contains', 'URL excludes', clause.urlNotContains.value, actions.clearUrlNotContains)
  }
  if ('dateRange' in clause) {
    const { from, to } = clause.dateRange
    if (!from && !to) return null
    return { id: 'date-range', label: `Date ${formatDateRange(from, to)}`, onRemove: actions.clearDateRange }
  }
  if ('widthCompare' in clause) {
    const { op, value } = clause.widthCompare
    return { id: 'width-compare', label: `Width ${op} ${value}`, onRemove: actions.clearWidthCompare }
  }
  if ('heightCompare' in clause) {
    const { op, value } = clause.heightCompare
    return { id: 'height-compare', label: `Height ${op} ${value}`, onRemove: actions.clearHeightCompare }
  }
  if ('metricRange' in clause || 'metricMissing' in clause) {
    const key = 'metricRange' in clause ? clause.metricRange.key : clause.metricMissing.key
    const name = getMetricDisplayName(key, options.metricDisplayNames)
    const unavailable = options.unavailableMetricKeys?.includes(key) ?? false
    const suffix = unavailable ? ' (unavailable)' : ''
    const onRemove = () => actions.clearMetricRange(key)
    if ('metricMissing' in clause) {
      return { id: `missing:${key}`, label: `${name} missing${suffix}`, onRemove }
    }
    const { label, ...summary } = summarizeRange(clause.metricRange)
    return {
      id: `metric:${key}`,
      label: `${name} ${label}${suffix}`,
      summary: { field: name, unavailable, ...summary },
      onRemove,
    }
  }
  if ('categoricalIn' in clause) {
    const { key, values } = clause.categoricalIn
    if (!values?.length) return null
    const labels = categoryLabels(values.slice(0, 2))
    return {
      id: `categorical:${key}`,
      label: `${key} is ${values.join(', ')}`,
      summary: { field: key, options: labels, more: values.length - labels.length },
      onRemove: () => actions.clearCategoricalIn(key),
    }
  }
  clause satisfies never
  return null
}

export function buildFilterChips(
  filters: FilterAST,
  actions: FilterChipActions,
  options: FilterChipOptions = {},
): FilterChip[] {
  const chips: FilterChip[] = []
  for (const clause of filters.and) {
    const chip = filterChip(clause, actions, options)
    if (chip) chips.push(chip)
  }
  return chips
}

function summarizeRange({ min, max }: MetricBounds) {
  if (min === undefined || max === undefined || min === max) {
    const operator: '<=' | '>=' | undefined = min === max ? undefined : min === undefined ? '<=' : '>='
    const value = min ?? max!
    const rounded = roundedMetricValue(value)
    const label = operator ? `${operator} ${value}` : String(value)
    return { label, operator, bounds: [String(rounded)], approximate: rounded !== value }
  }
  // Limit rounding relative to the selected span. A fixed precision can
  // collapse nearby thresholds, even when neither is particularly small.
  const tolerance = max / 500 - min / 500
  const compactLength = 7
  const values = [min, max]
  const bounds = values.map(value => {
    const exact = formatInputValue(value, compactLength)
    if (exact.length <= compactLength) return exact
    for (let digits = 3; digits <= 16; digits++) {
      const rounded = Number(value.toPrecision(digits))
      if (Math.abs(rounded - value) <= tolerance) return formatInputValue(rounded, compactLength)
    }
    return exact
  })
  const label = `${min}${max < 0 ? ' to ' : '–'}${max}`
  return { label, bounds, approximate: bounds.some((text, index) => Number(text) !== values[index]) }
}

function categoryLabels(values: string[]) {
  // Keep literal categories like "image/jpeg" intact. For file paths use
  // the shortest suffix that distinguishes the visible files.
  const paths = values.map(value =>
    /^(?:[a-z]:)?[/\\]|[/\\][^/\\]+\.[a-z0-9]{1,12}$/i.test(value) ? value.split(/[/\\]/) : [value],
  )
  return paths.map((path, index) => {
    for (let depth = 1; depth < path.length; depth++) {
      const suffix = path.slice(-depth).join('/')
      if (suffix && !paths.some((other, i) => i !== index && other.slice(-depth).join('/') === suffix)) {
        return suffix
      }
    }
    return values[index]
  })
}
