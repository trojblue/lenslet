import { ArrowDownWideNarrow, ArrowUpNarrowWide, RotateCw } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { MetricDisplayNames, SortSpec, SortTerm } from '../../../lib/types'
import { BUILTIN_SORTS, isBuiltinSortKey } from '../../../lib/builtinSort'
import { canCombineSort, sameSort, sortFieldId, sortFromTerms, sortTerms } from '../../../lib/sort'
import { usePopoverDismiss } from '../../hooks/usePopoverDismiss'
import Dropdown, { type DropdownGroup, type DropdownOption } from '../Dropdown'
import SortFields, { fieldLabel, MULTIPLE_FIELDS, sortMetricLabel } from './SortFields'
import { useToolbarPanel } from './useToolbarPanel'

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
  draft?: [SortTerm[] | undefined, (terms?: SortTerm[]) => void]
}

export function sortOptions(rows: boolean, keys: string[] = [], names?: MetricDisplayNames | null) {
  const pinned: DropdownOption[] = []
  if (rows) {
    pinned.push({
      value: 'builtin:row',
      label: BUILTIN_SORTS.row,
      keywords: ['reset sort', 'clear sorting', 'original order', 'unsorted'],
    })
  }
  if (keys.length) {
    pinned.push({
      value: 'multiple',
      label: MULTIPLE_FIELDS,
      keywords: ['then by', 'ties'],
    })
  }
  const groups: DropdownGroup[] = []
  if (pinned.length) groups.push({ pinned: true, options: pinned })
  const builtins: DropdownOption[] = Object.entries(BUILTIN_SORTS)
    .filter(([key]) => key !== 'row')
    .map(([key, label]) => ({ value: `builtin:${key}`, label }))
  groups.push({ label: pinned.length ? undefined : 'Sort by', options: builtins })
  if (keys.length) {
    groups.push({
      label: 'Metrics',
      options: keys.map(key => ({
        value: `metric:${key}`,
        label: sortMetricLabel(key, names),
        keywords: [key],
      })),
    })
  }
  return groups
}

export default function SortControls({
  sortSpec: sort = { kind: 'builtin', key: 'added', dir: 'desc' },
  pendingSort,
  tableOrder, metricKeys, metricDisplayNames, onSortChange, similarityActive, disabled, drawer, draft,
}: SortControlsProps) {
  const rows = tableOrder || (sort.kind === 'builtin' && sort.key === 'row')
  const options = useMemo(() => sortOptions(rows, metricKeys, metricDisplayNames), [rows, metricKeys, metricDisplayNames])
  const [terms, setTerms] = draft ?? []
  const [editing, setEditing] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const id = useId()
  const open = editing && !disabled && !similarityActive
  const dismiss = () => setEditing(false)
  const { triggerRef, panelProps } = useToolbarPanel({ open, onClose: dismiss, width: 360, focus: 'first-button' })
  usePopoverDismiss(open, root, dismiss)
  useEffect(() => {
    if (disabled || similarityActive) setEditing(false)
  }, [disabled, similarityActive])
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
  const sortLabel = fieldLabel(sort, metricDisplayNames)
  const waitingForMetric = sort.kind === 'metric' && !metricKeys?.includes(sort.key)
  const Direction = random ? RotateCw : sort.dir === 'desc' ? ArrowDownWideNarrow : ArrowUpNarrowWide
  const selection = sort.thenBy?.length ? {
    label: sortLabel,
    suffix: `+${sort.thenBy.length}`,
    description: sortTerms(sort).map(term =>
      `${fieldLabel(term, metricDisplayNames)} ${term.dir === 'desc' ? 'descending' : 'ascending'}`
    ).join(', then '),
  } : undefined
  const sortValue = selection ? 'multiple' : sortFieldId(sort)
  const reverseTitle = selection ? `Reverse ${sortLabel} only` : `Sort ${sort.dir === 'desc' ? 'ascending' : 'descending'}`
  const direction = sort.dir === 'desc' ? 'Descending' : 'Ascending'

  // Opening the editor or undoing an edit must not pin a previous history
  // entry. Only a changed order survives independently of the visible sort.
  function edit(next: SortTerm[]) {
    const order = sortFromTerms(next)
    const unchanged = order ? sameSort(order, sort) : !next.length && !canCombineSort(sort)
    setTerms?.(unchanged ? undefined : next)
  }

  function finish(next?: SortSpec, restoreFocus = true) {
    // After a pointer apply, the searchable trigger would consume the
    // next gallery shortcut as a search (for example, 3 to rate a photo).
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true })
    dismiss()
    setTerms?.()
    if (!next) return
    if (pendingSort && sameSort(next, sort)) onSortChange?.(sort, 'restore')
    else if (!sameSort(next, target)) onSortChange?.(next)
  }
  function select(value: string) {
    if (value === 'multiple') {
      setEditing(true)
      return
    }
    setTerms?.()
    if (pendingSort && value === sortValue) {
      onSortChange?.(sort, 'restore')
      return
    }
    if (!target.thenBy?.length && value === sortFieldId(target) && !targetRandom) return
    const key = value.slice(value.indexOf(':') + 1)
    if (value.startsWith('metric:') && key) {
      onSortChange?.({ kind: 'metric', key, dir: target.dir })
    } else if (isBuiltinSortKey(key)) {
      const dir = key === 'row' ? 'asc' : key === 'rating' ? 'desc' : target.dir
      onSortChange?.({ kind: 'builtin', key, dir })
    }
  }

  // Above the drawer breakpoint this is the only label for the scores on
  // the photos. Keep as much of a long field name as the window allows.
  const compactLabel = selection || (sort.kind === 'metric' && !drawer) ? undefined : 'Sort'
  const dropdown = (
    <Dropdown
      value={waitingForMetric && !selection ? '' : sortValue}
      selection={selection}
      dialog={open ? { id, triggerRef, onClose: dismiss } : undefined}
      placeholder={sortLabel}
      compactLabel={compactLabel}
      onChange={select}
      options={options}
      title={`Sort by ${selection?.description ?? sortLabel}`}
      aria-label="Sort by"
      aria-busy={pendingSort ? true : undefined}
      triggerClassName={drawer ? 'mobile-pill mobile-pill-dropdown' : 'toolbar-sort-trigger'}
      panelClassName={drawer ? 'mobile-drawer-panel' : undefined}
      disabled={disabled}
      searchable="auto"
      restoreFocusOnPointerSelect={false}
      emptyMessage="No matching sort options"
    />
  )

  return (
    <>
      <div ref={root} className={drawer ? 'mobile-drawer-sort-control' : undefined}
        data-toolbar-control={drawer ? 'drawer-sort' : 'sort'}>
        {dropdown}
        {open && setTerms && (
          <div {...panelProps} id={id} role="dialog" aria-label="Sort by multiple fields" className="dropdown-panel scrollbar-thin sort-fields">
            <SortFields terms={terms ?? (canCombineSort(sort) ? sortTerms(sort) : [])} onEdit={edit} onFinish={finish}
              tableOrderOnClear={rows && !!selection} metricKeys={metricKeys} names={metricDisplayNames} />
          </div>
        )}
      </div>
      <button
        type="button"
        data-toolbar-control={drawer ? 'drawer-sort-dir' : 'sort-dir'}
        className={drawer ? 'mobile-pill mobile-pill-icon' : 'toolbar-sort-dir btn btn-icon'}
        onClick={() => {
          setTerms?.()
          onSortChange?.(targetRandom ? target : { ...target, dir: target.dir === 'desc' ? 'asc' : 'desc' })
        }}
        title={random ? 'Shuffle' : reverseTitle}
        aria-description={random ? undefined : selection ? `${direction}. ${reverseTitle}` : direction}
        data-sort-direction={random ? undefined : sort.dir}
        aria-label={random ? 'Shuffle' : 'Toggle sort direction'}
        aria-busy={pendingSort ? true : undefined}
        disabled={disabled || random !== targetRandom}
      >
        <Direction size={16} aria-hidden />
      </button>
    </>
  )
}
