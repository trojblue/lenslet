import type { RefObject } from 'react'
import { X } from 'lucide-react'
import type { FacetFieldState, FacetSelectionSize } from '../model/facetPresentation'
import { formatInputValue } from '../model/histogram'

interface FacetSummaryProps {
  fieldName: string
  controlRef: RefObject<HTMLElement>
  state: FacetFieldState
  population: number
  filtered: number | 'unknown' | 'error'
  selected: number
  selectionSize?: FacetSelectionSize
  selectionValue?: number | null
  values?: number
  classes?: boolean
  active: boolean
  onClear: () => void
}

function describeSelection(size: FacetSelectionSize, available: number): string {
  if (size === 'pending') return 'Selected: —'
  if (size === 'error') return 'Value unavailable'
  if (size === 0) return 'No selection'
  if (size <= available) return `${size.toLocaleString()} selected`
  if (size === 1) return 'Value: Missing'
  return `${size} selected, ${size - available} missing`
}

export function FacetSummary({
  fieldName, controlRef, state, population, filtered, selected, selectionSize = selected,
  selectionValue, values, classes, active, onClear,
}: FacetSummaryProps): JSX.Element {
  const ready = state === 'ready'
  const unit = classes ? (values === 1 ? 'class' : 'classes') : (values === 1 ? 'value' : 'values')
  const selectedLabel = ready ? describeSelection(selectionSize, selected) : 'Selected: —'
  // Unlike the chart scale, a selected value can be reused as a filter bound.
  const value = ready && selectionValue != null ? formatInputValue(selectionValue) : ''
  const count = typeof filtered === 'number' ? filtered.toLocaleString() : '—'
  const total = population.toLocaleString()
  const all = ready && filtered === population
  const failed = ready && filtered === 'error'
  const counts = failed ? `Filtered count unavailable. Population ${total}.` : `Filtered: ${count} of ${total}.`
  const scope = `Only images with a value for ${fieldName} are counted.`
  const clearLabel = `Clear ${fieldName} filter`

  return (
    <div className="facet-summary">
      <div>
        <span className="facet-counts" title={ready ? `${counts} ${scope}` : undefined}>
          <span data-count-role="filtered" hidden={!ready || all} aria-hidden={failed || undefined}>
            <span className="sr-only">Filtered: </span>{count}
          </span>
          {failed && <span className="sr-only" role="status">Filtered count unavailable.</span>}
          {ready && !all && <span aria-hidden="true"> of </span>}
          <span data-count-role="population">
            <span className={ready ? 'sr-only' : undefined}>Population: </span>{ready ? total : '—'}
          </span>
          {all && (population === 1 ? ' image' : ' images')}
          {ready && <span className="sr-only">. {scope}</span>}
        </span>
        <button
          type="button"
          className={`btn btn-sm btn-ghost ${active ? '' : 'invisible'}`}
          data-card-action="clear"
          aria-label={clearLabel}
          title={clearLabel}
          onClick={() => {
            // The clear action becomes hidden as soon as the filter is gone.
            controlRef.current?.focus()
            onClear()
          }}
          aria-hidden={!active}
          disabled={!active}
        >
          <span>Clear</span>
          <X size={15} aria-hidden />
        </button>
      </div>
      <div>
        <span
          data-count-role="selected"
          className={value ? 'facet-value' : undefined}
          title={value ? `Selected value: ${selectionValue}` : selectedLabel}
          data-active={ready && typeof selectionSize === 'number' && selectionSize > 0}
        >
          {value ? (
            <>
              <span aria-hidden="true">Value:</span>
              <span className="sr-only">Selected value: </span>
              <bdi dir="ltr">{value}</bdi>
            </>
          ) : selectedLabel}
        </span>
        {values != null && <span className="ml-auto" data-count-role={classes ? 'classes' : 'values'}>{ready ? values : '—'} {unit}</span>}
      </div>
    </div>
  )
}
