import type { FilterAST, FilterClause, MetricBounds, MetricDisplayNames } from '../../lib/types'
import { getMetricDisplayName, roundedMetricValue } from '../../lib/metricDisplay'
import { metricFilterKey } from '../../features/browse/model/filters'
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
type UpdateFilters = (change: (filters: FilterAST) => FilterAST) => void

export type FilterChipOptions = {
  unavailableMetricKeys?: readonly string[]
  metricDisplayNames?: MetricDisplayNames | null
}

type ChipContent = Pick<FilterChip, 'label' | 'summary'>
type FilterGroup = { count: number; categories: string[][]; previews?: Map<string[], string[]> }

function textChip(field: string, input: string): ChipContent | null {
  const term = input?.trim()
  return term ? { label: `${field} “${term}”`, summary: { field, term } } : null
}

function filterChip(clause: FilterClause, options: FilterChipOptions, group: FilterGroup): ChipContent | null {
  if ('starsIn' in clause || 'starsNotIn' in clause) {
    const include = 'starsIn' in clause
    const stars = include ? clause.starsIn.values : clause.starsNotIn.values
    if (!stars?.length) return null
    const rating = formatStarValues(stars)
    return { label: include ? rating : `Exclude ${rating.toLowerCase()}` }
  }
  if ('nameContains' in clause) return textChip('Filename contains', clause.nameContains.value)
  if ('nameNotContains' in clause) return textChip('Filename excludes', clause.nameNotContains.value)
  if ('notesContains' in clause) return textChip('Notes contain', clause.notesContains.value)
  if ('notesNotContains' in clause) return textChip('Notes exclude', clause.notesNotContains.value)
  if ('urlContains' in clause) return textChip('URL contains', clause.urlContains.value)
  if ('urlNotContains' in clause) return textChip('URL excludes', clause.urlNotContains.value)
  if ('dateRange' in clause) {
    const { from, to } = clause.dateRange
    if (!from && !to) return null
    return { label: `Date ${formatDateRange(from, to)}` }
  }
  if ('widthCompare' in clause) {
    const { op, value } = clause.widthCompare
    return { label: `Width ${op} ${value}` }
  }
  if ('heightCompare' in clause) {
    const { op, value } = clause.heightCompare
    return { label: `Height ${op} ${value}` }
  }
  if ('metricRange' in clause || 'metricMissing' in clause) {
    const key = 'metricRange' in clause ? clause.metricRange.key : clause.metricMissing.key
    const name = getMetricDisplayName(key, options.metricDisplayNames)
    const unavailable = options.unavailableMetricKeys?.includes(key) ?? false
    const suffix = unavailable ? ' (unavailable)' : ''
    if ('metricMissing' in clause) {
      return { label: `${name} missing${suffix}` }
    }
    const { label, ...summary } = summarizeRange(clause.metricRange, group.count > 1)
    return {
      label: `${name} ${label}${suffix}`,
      summary: { field: name, unavailable, ...summary },
    }
  }
  if ('categoricalIn' in clause) {
    const { key, values } = clause.categoricalIn
    if (!values?.length) return null
    const labels = group.previews?.get(values) ?? categoryLabels(values.slice(0, 2))
    return {
      label: `${key} is ${values.join(', ')}`,
      summary: { field: key, options: labels, more: values.length - labels.length },
    }
  }
  clause satisfies never
  return null
}

// The editor replaces missing values and numeric limits in the same slot.
function fieldKey(clause: FilterClause): string {
  const metric = metricFilterKey(clause)
  if (metric !== undefined) return `metric:${metric}`
  if ('categoricalIn' in clause) return `categorical:${clause.categoricalIn.key}`
  return Object.keys(clause)[0]
}

export function buildFilterChips(
  filters: FilterAST,
  update: UpdateFilters,
  options: FilterChipOptions = {},
): FilterChip[] {
  // Shared views can contain several independent conditions for one field.
  // Keep their buttons distinct and remove only the clicked condition.
  const groups = new Map<string, FilterGroup>()
  const fields = filters.and.map(clause => {
    const key = fieldKey(clause)
    const group: FilterGroup = groups.get(key) ?? { count: 0, categories: [] }
    // A field can commit on blur between pointer down and click. Key
    // buttons by field and occurrence so the click keeps its target.
    const id = group.count ? `${group.count}:${key}` : key
    group.count++
    if ('categoricalIn' in clause && clause.categoricalIn.values?.length) {
      group.categories.push(clause.categoricalIn.values)
    }
    groups.set(key, group)
    return { clause, key, group, id }
  })
  for (const group of groups.values()) {
    if (group.categories.length > 1) group.previews = categoryPreviews(group.categories)
  }
  const chips: FilterChip[] = []
  for (const { clause, key, group, id } of fields) {
    const repeated = group.count > 1
    const chip = filterChip(clause, options, group)
    if (!chip) continue
    const onRemove = () => update(current => {
      const at = repeated ? current.and.indexOf(clause) : current.and.findIndex(c => fieldKey(c) === key)
      if (at < 0) return current
      return { and: current.and.filter((_, i) => i !== at) }
    })
    chips.push({ ...chip, id, onRemove })
  }
  return chips
}

function summarizeRange({ min, max }: MetricBounds, repeated: boolean) {
  if (min === undefined || max === undefined || min === max) {
    const operator: '<=' | '>=' | undefined = min === max ? undefined : min === undefined ? '<=' : '>='
    const value = min ?? max!
    // Separate open bounds can differ beyond the regular display precision.
    const rounded = repeated ? value : roundedMetricValue(value)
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
    if (repeated || exact.length <= compactLength) return exact
    for (let digits = 3; digits <= 16; digits++) {
      const rounded = Number(value.toPrecision(digits))
      if (Math.abs(rounded - value) <= tolerance) return formatInputValue(rounded, compactLength)
    }
    return exact
  })
  const label = `${min}${max < 0 ? ' to ' : '–'}${max}`
  return { label, bounds, approximate: bounds.some((text, index) => Number(text) !== values[index]) }
}

function categoryPreviews(lists: string[][]) {
  // Narrow rails show only the first value. Lead with the least shared
  // option, keeping the original order for ties and the full label.
  const counts = new Map<string, number>()
  for (const values of lists) {
    for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  }
  const rows = lists.map(values => {
    const first = values.reduce((best, value) => counts.get(value)! < counts.get(best)! ? value : best)
    return first === values[0] ? values.slice(0, 2) : [first, values[0]]
  })
  // Compare file suffixes across the visible options only.
  const visible = [...new Set(rows.flat())]
  const labels = categoryLabels(visible)
  const names = new Map(visible.map((value, i) => [value, labels[i]]))
  return new Map(lists.map((values, i) => [values, rows[i].map(value => names.get(value)!)]))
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
