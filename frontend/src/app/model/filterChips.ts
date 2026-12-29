import type { FilterAST, FilterClause, MetricBounds, MetricDisplayNames } from '../../lib/types'
import { getMetricDisplayName, roundedMetricValue } from '../../lib/metricDisplay'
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

export type FilterChipActions = {
  clearStarsIn: () => void
  clearStarsNotIn: () => void
  clearNameContains: () => void
  clearNameNotContains: () => void
  clearNotesContains: () => void
  clearNotesNotContains: () => void
  clearUrlContains: () => void
  clearUrlNotContains: () => void
  clearDateRange: () => void
  clearWidthCompare: () => void
  clearHeightCompare: () => void
  clearMetricRange: (key: string) => void
  clearCategoricalIn: (key: string) => void
}

export type FilterChipOptions = {
  unavailableMetricKeys?: readonly string[]
  metricDisplayNames?: MetricDisplayNames | null
}

type FilterChipTemplate = Omit<FilterChip, 'onRemove'>

function textChip(id: string, field: string, input: string): FilterChipTemplate | null {
  const term = input?.trim()
  return term ? { id, label: `${field} “${term}”`, summary: { field, term } } : null
}

type FilterClauseKey =
  | 'starsIn'
  | 'starsNotIn'
  | 'nameContains'
  | 'nameNotContains'
  | 'notesContains'
  | 'notesNotContains'
  | 'urlContains'
  | 'urlNotContains'
  | 'dateRange'
  | 'widthCompare'
  | 'heightCompare'
  | 'metricRange'
  | 'metricMissing'
  | 'categoricalIn'

type FilterClauseByKey<K extends FilterClauseKey> = Extract<FilterClause, Record<K, unknown>>

type FilterChipRegistryEntry<K extends FilterClauseKey> = {
  read: (clause: FilterClauseByKey<K>, options: FilterChipOptions) => FilterChipTemplate | null
  clear: (clause: FilterClauseByKey<K>, actions: FilterChipActions) => void
}

const FILTER_CHIP_REGISTRY: { [K in FilterClauseKey]: FilterChipRegistryEntry<K> } = {
  starsIn: {
    read: (clause) => {
      const stars = clause.starsIn.values || []
      if (!stars.length) return null
      return {
        id: 'stars-in',
        label: formatStarValues(stars),
      }
    },
    clear: (_clause, actions) => actions.clearStarsIn(),
  },
  starsNotIn: {
    read: (clause) => {
      const stars = clause.starsNotIn.values || []
      if (!stars.length) return null
      return {
        id: 'stars-not-in',
        label: `Exclude ${formatStarValues(stars).toLowerCase()}`,
      }
    },
    clear: (_clause, actions) => actions.clearStarsNotIn(),
  },
  nameContains: {
    read: (clause) => textChip('name-contains', 'Filename contains', clause.nameContains.value),
    clear: (_clause, actions) => actions.clearNameContains(),
  },
  nameNotContains: {
    read: (clause) => textChip('name-not-contains', 'Filename excludes', clause.nameNotContains.value),
    clear: (_clause, actions) => actions.clearNameNotContains(),
  },
  notesContains: {
    read: (clause) => textChip('notes-contains', 'Notes contain', clause.notesContains.value),
    clear: (_clause, actions) => actions.clearNotesContains(),
  },
  notesNotContains: {
    read: (clause) => textChip('notes-not-contains', 'Notes exclude', clause.notesNotContains.value),
    clear: (_clause, actions) => actions.clearNotesNotContains(),
  },
  urlContains: {
    read: (clause) => textChip('url-contains', 'URL contains', clause.urlContains.value),
    clear: (_clause, actions) => actions.clearUrlContains(),
  },
  urlNotContains: {
    read: (clause) => textChip('url-not-contains', 'URL excludes', clause.urlNotContains.value),
    clear: (_clause, actions) => actions.clearUrlNotContains(),
  },
  dateRange: {
    read: (clause) => {
      const { from, to } = clause.dateRange
      if (!from && !to) return null
      return {
        id: 'date-range',
        label: `Date ${formatDateRange(from, to)}`,
      }
    },
    clear: (_clause, actions) => actions.clearDateRange(),
  },
  widthCompare: {
    read: (clause) => ({
      id: 'width-compare',
      label: `Width ${clause.widthCompare.op} ${clause.widthCompare.value}`,
    }),
    clear: (_clause, actions) => actions.clearWidthCompare(),
  },
  heightCompare: {
    read: (clause) => ({
      id: 'height-compare',
      label: `Height ${clause.heightCompare.op} ${clause.heightCompare.value}`,
    }),
    clear: (_clause, actions) => actions.clearHeightCompare(),
  },
  metricRange: {
    read: ({ metricRange }, options) => {
      const { key } = metricRange
      const name = getMetricDisplayName(key, options.metricDisplayNames)
      const unavailable = options.unavailableMetricKeys?.includes(key) ?? false
      const { label, ...summary } = summarizeRange(metricRange)
      return {
        id: `metric:${key}`,
        label: `${name} ${label}${unavailable ? ' (unavailable)' : ''}`,
        summary: { field: name, unavailable, ...summary },
      }
    },
    clear: (clause, actions) => actions.clearMetricRange(clause.metricRange.key),
  },
  metricMissing: {
    read: ({ metricMissing: { key } }, options) => {
      const name = getMetricDisplayName(key, options.metricDisplayNames)
      const unavailable = options.unavailableMetricKeys?.includes(key)
      return { id: `missing:${key}`, label: `${name} missing${unavailable ? ' (unavailable)' : ''}` }
    },
    clear: (clause, actions) => actions.clearMetricRange(clause.metricMissing.key),
  },
  categoricalIn: {
    read: ({ categoricalIn: { key, values } }) => {
      if (!values?.length) return null
      const options = categoryLabels(values.slice(0, 2))
      return {
        id: `categorical:${key}`,
        label: `${key} is ${values.join(', ')}`,
        summary: { field: key, options, more: values.length - options.length },
      }
    },
    clear: (clause, actions) => actions.clearCategoricalIn(clause.categoricalIn.key),
  },
}

function visitFilterClause(
  clause: FilterClause,
  visit: <K extends FilterClauseKey>(key: K, typedClause: FilterClauseByKey<K>) => void
): void {
  if ('starsIn' in clause) return visit('starsIn', clause)
  if ('starsNotIn' in clause) return visit('starsNotIn', clause)
  if ('nameContains' in clause) return visit('nameContains', clause)
  if ('nameNotContains' in clause) return visit('nameNotContains', clause)
  if ('notesContains' in clause) return visit('notesContains', clause)
  if ('notesNotContains' in clause) return visit('notesNotContains', clause)
  if ('urlContains' in clause) return visit('urlContains', clause)
  if ('urlNotContains' in clause) return visit('urlNotContains', clause)
  if ('dateRange' in clause) return visit('dateRange', clause)
  if ('widthCompare' in clause) return visit('widthCompare', clause)
  if ('heightCompare' in clause) return visit('heightCompare', clause)
  if ('metricRange' in clause) return visit('metricRange', clause)
  if ('metricMissing' in clause) return visit('metricMissing', clause)
  if ('categoricalIn' in clause) return visit('categoricalIn', clause)
}

export function buildFilterChips(
  filters: FilterAST,
  actions: FilterChipActions,
  options: FilterChipOptions = {},
): FilterChip[] {
  const chips: FilterChip[] = []
  for (const clause of filters.and) {
    visitFilterClause(clause, (key, typedClause) => {
      const entry = FILTER_CHIP_REGISTRY[key]
      const template = entry.read(typedClause, options)
      if (!template) return
      chips.push({
        ...template,
        onRemove: () => entry.clear(typedClause, actions),
      })
    })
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
