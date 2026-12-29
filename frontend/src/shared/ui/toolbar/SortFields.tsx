import { ArrowDown, ArrowUp, X } from 'lucide-react'
import { useId } from 'react'
import { BUILTIN_SORTS } from '../../../lib/builtinSort'
import { getMetricDisplayName } from '../../../lib/metricDisplay'
import { MAX_SORT_TERMS, sortFieldId, sortFromTerms } from '../../../lib/sort'
import type { MetricDisplayNames, SortSpec, SortTerm } from '../../../lib/types'
import Dropdown, { type DropdownGroup } from '../Dropdown'
import './sortFields.css'

interface SortFieldsProps {
  terms: SortTerm[]
  tableOrderOnClear?: boolean
  metricKeys?: string[]
  names?: MetricDisplayNames | null
  onEdit: (terms: SortTerm[]) => void
  onFinish: (sort?: SortSpec, restoreFocus?: boolean) => void
}

export const MULTIPLE_FIELDS = 'Multiple fields…'
const reservedLabels = new Set<string>([...Object.values(BUILTIN_SORTS), MULTIPLE_FIELDS])

export function sortMetricLabel(key: string, names?: MetricDisplayNames | null) {
  const label = getMetricDisplayName(key, names)
  return reservedLabels.has(label) ? `Metric ${label}` : label
}

export function fieldLabel(term: SortTerm, names?: MetricDisplayNames | null) {
  return term.kind === 'builtin' ? BUILTIN_SORTS[term.key] : sortMetricLabel(term.key, names)
}

// Swapping fields moves their directions too.
export function updateSortField(terms: SortTerm[], index: number, field: SortTerm) {
  const updated = [...terms]
  const id = sortFieldId(field)
  const other = terms.findIndex(term => sortFieldId(term) === id)
  if (other >= 0 && other !== index) {
    if (!terms[index]) return terms
    updated[other] = terms[index]
    updated[index] = terms[other]
  } else {
    updated[index] = field
  }
  return updated
}

export default function SortFields({ terms, tableOrderOnClear, metricKeys = [], names, onEdit, onFinish }: SortFieldsProps) {
  const hint = useId()
  const available: SortTerm[] = [{ kind: 'builtin', key: 'rating', dir: 'desc' }]
  for (const key of metricKeys) available.push({ kind: 'metric', key, dir: 'desc' })
  const fields = new Map(available.map(field => [sortFieldId(field), field]))
  const used = terms.map(sortFieldId)
  const missing = used.findIndex(value => !fields.has(value))
  const restore = tableOrderOnClear && !terms.length
  const next: SortSpec | null = restore
    ? { kind: 'builtin', key: 'row', dir: 'asc' }
    : missing < 0 ? sortFromTerms(terms) : null
  const rows: (SortTerm | undefined)[] = [...terms]
  if (terms.length < MAX_SORT_TERMS && fields.size > terms.length) rows.push(undefined)

  const option = (field: SortTerm) => ({ value: sortFieldId(field), label: fieldLabel(field, names) })
  const unused = available.filter(field => !used.includes(sortFieldId(field))).map(option)
  function choices(index: number) {
    if (!terms[index]) return unused
    if (missing >= 0 || terms.length === 1) {
      return available.filter(field => !used.includes(sortFieldId(field)) || sortFieldId(field) === used[index]).map(option)
    }
    // Put swaps next to the selected row even in a long list of metrics.
    const groups: DropdownGroup[] = [
      { options: [option(terms[index])] },
      { label: 'Swap with', options: terms.filter((_, i) => i !== index).map(option) },
    ]
    if (unused.length) groups.push({ label: 'Replace with', options: unused })
    return groups
  }

  return (
    <>
      <div className="sort-field-list scrollbar-thin">
        {rows.map((term, index) => {
          const label = term && fieldLabel(term, names)
          const direction = term?.dir === 'desc' ? 'Descending' : 'Ascending'
          const Arrow = term?.dir === 'desc' ? ArrowDown : ArrowUp
          const update = (field: SortTerm) => onEdit(updateSortField(terms, index, field))
          return (
            <div key={index} className="sort-field-row">
              <span className="text-muted tabular-nums" aria-hidden>{index + 1}</span>
              <Dropdown
                portal={false}
                value={term && fields.has(used[index]) ? used[index] : ''}
                placeholder={label ?? (index ? 'Then by…' : 'First field…')}
                title={label}
                aria-label={`Sort field ${index + 1}`}
                aria-invalid={missing === index || undefined}
                aria-describedby={!restore && (index === 0 || missing === index) ? hint : undefined}
                options={choices(index)}
                searchable="auto"
                onChange={value => {
                  const field = fields.get(value)
                  if (field) update({ ...field, dir: term?.dir ?? 'desc' })
                }}
              />
              {term && (
                <>
                  <button type="button" className="btn" aria-label={`${label} ${direction}`}
                    title={term.dir === 'desc' ? 'Sort ascending' : 'Sort descending'}
                    onClick={() => update({ ...term, dir: term.dir === 'desc' ? 'asc' : 'desc' })}>
                    <Arrow size={14} aria-hidden /> <span>{direction}</span>
                  </button>
                  <button type="button" className="btn btn-ghost" aria-label={`Remove ${label}`} title="Remove field"
                    onClick={event => {
                      event.currentTarget.parentElement?.querySelector('button')?.focus({ preventScroll: true })
                      onEdit(terms.filter((_, i) => index !== i))
                    }}>
                    <X size={16} aria-hidden />
                  </button>
                </>
              )}
            </div>
          )
        })}
      </div>
      <div className="sort-field-actions justify-end">
        {!restore && (
          <p id={hint} role={missing < 0 ? undefined : 'alert'} className="text-muted text-xs">
            {missing < 0 ? 'Later fields break exact ties.' : `Field ${missing + 1} is unavailable. Choose another.`}
          </p>
        )}
        <button type="button" className="btn btn-ghost" data-dismiss-overlay
          onClick={event => onFinish(undefined, event.detail === 0)}>Cancel</button>
        <button type="button" className="btn btn-primary" data-dismiss-overlay disabled={!next}
          onClick={event => next && onFinish(next, event.detail === 0)}>
          {restore ? 'Use table order' : 'Apply sort'}
        </button>
      </div>
    </>
  )
}
