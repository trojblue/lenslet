import type { MetricDisplayNames, SortSpec } from '../../../lib/types'
import { BUILTIN_SORTS, isBuiltinSortKey } from '../../../lib/builtinSort'
import { getMetricDisplayName } from '../../../lib/metricDisplay'
import Dropdown from '../Dropdown'
import SortDirectionIcon from './SortDirectionIcon'

export type ChangeSort = (sort: SortSpec, intent?: 'choose' | 'restore') => void

export type SortControlsProps = {
  sortSpec?: SortSpec
  pendingSort?: SortSpec
  tableOrder?: boolean
  metricKeys?: string[]
  metricDisplayNames?: MetricDisplayNames | null
  onSortChange?: ChangeSort
  similarityActive?: boolean
  disabled?: boolean
  drawer?: boolean
}

export default function SortControls({
  sortSpec: sort = { kind: 'builtin', key: 'added', dir: 'desc' },
  pendingSort,
  tableOrder, metricKeys = [], metricDisplayNames, onSortChange, similarityActive, disabled, drawer,
}: SortControlsProps) {
  if (similarityActive) {
    return <span className="toolbar-fixed-sort">Sorted by similarity</span>
  }

  // Keep the label and arrow with the visible photos. Rapid changes act on
  // the latest request, and reselecting the visible order cancels a switch.
  const target = pendingSort ?? sort
  const random = sort.kind === 'builtin' && sort.key === 'random'
  const targetRandom = target.kind === 'builtin' && target.key === 'random'
  // A link can supply the active sort before its field list arrives. The
  // trigger still names the field, even if fetching the schema fails.
  const metricLabel = sort.kind === 'metric' ? getMetricDisplayName(sort.key, metricDisplayNames) : undefined
  const waitingForMetric = sort.kind === 'metric' && !metricKeys.includes(sort.key)
  const sortBy = {
    label: 'Sort by',
    options: Object.entries(BUILTIN_SORTS)
      .filter(([key]) => key !== 'row' || tableOrder || (sort.kind === 'builtin' && sort.key === 'row'))
      .map(([key, label]) => ({ value: `builtin:${key}`, label })),
  }
  const metrics = {
    label: 'Metrics',
    options: metricKeys.map(key => ({
      value: `metric:${key}`,
      label: getMetricDisplayName(key, metricDisplayNames),
      keywords: [key],
    })),
  }
  const sortValue = `${sort.kind}:${sort.key}`
  function select(value: string) {
    if (pendingSort && value === sortValue) {
      onSortChange?.(sort, 'restore')
      return
    }
    if (value === `${target.kind}:${target.key}` && !targetRandom) return
    const key = value.slice(value.indexOf(':') + 1)
    if (value.startsWith('metric:') && key) {
      onSortChange?.({ kind: 'metric', key, dir: target.dir })
    } else if (isBuiltinSortKey(key)) {
      const dir = key === 'row' ? 'asc' : key === 'rating' ? 'desc' : target.dir
      onSortChange?.({ kind: 'builtin', key, dir })
    }
  }

  const sortLabel = sort.kind === 'builtin' ? BUILTIN_SORTS[sort.key] : metricLabel
  // Above the drawer breakpoint this is the only label for the scores on
  // the photos. Keep as much of a long field name as the window allows.
  const compactLabel = sort.kind === 'metric' && !drawer ? undefined : 'Sort'
  const dropdown = (
    <Dropdown
      value={waitingForMetric ? '' : sortValue}
      placeholder={metricLabel}
      compactLabel={compactLabel}
      onChange={select}
      options={metrics.options.length ? [sortBy, metrics] : [sortBy]}
      title={sortLabel ? `Sort by ${sortLabel}` : 'Sort by'}
      aria-label="Sort by"
      aria-busy={pendingSort ? true : undefined}
      triggerClassName={drawer ? 'mobile-pill mobile-pill-dropdown' : 'toolbar-sort-trigger'}
      panelClassName={drawer ? 'mobile-drawer-panel' : undefined}
      disabled={disabled}
      searchable="auto"
      emptyMessage="No matching sort options"
    />
  )

  return (
    <>
      {drawer
        ? <div className="mobile-drawer-sort-control" data-toolbar-control="drawer-sort">{dropdown}</div>
        : <div data-toolbar-control="sort">{dropdown}</div>}
      <button
        type="button"
        data-toolbar-control={drawer ? 'drawer-sort-dir' : 'sort-dir'}
        className={drawer ? 'mobile-pill mobile-pill-icon' : 'toolbar-sort-dir btn btn-icon'}
        onClick={() => onSortChange?.(targetRandom ? target : { ...target, dir: target.dir === 'desc' ? 'asc' : 'desc' })}
        title={random ? 'Shuffle' : `Sort ${sort.dir === 'desc' ? 'ascending' : 'descending'}`}
        aria-description={random ? undefined : sort.dir === 'desc' ? 'Descending' : 'Ascending'}
        data-sort-direction={random ? undefined : sort.dir}
        aria-label={random ? 'Shuffle' : 'Toggle sort direction'}
        aria-busy={pendingSort ? true : undefined}
        disabled={disabled || random !== targetRandom}
      >
        <SortDirectionIcon isRandom={random} dir={sort.dir} />
      </button>
    </>
  )
}
