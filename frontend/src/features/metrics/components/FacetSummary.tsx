import type { RefObject } from 'react'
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
  if (size <= available) return `Selected: ${size}`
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
  const count = typeof filtered === 'number' ? filtered : '—'
  const failed = ready && filtered === 'error'
  const counts = failed ? `Filtered count unavailable. Population ${population}.` : `Filtered: ${count} of ${population}.`
  const scope = `Both counts exclude images without a value for ${fieldName}.`

  return (
    <div className="facet-summary">
      <div>
        <span className="facet-counts" title={ready ? `${counts} ${scope}` : undefined}>
          <span>
            <span data-count-role="filtered" hidden={!ready} aria-hidden={failed || undefined}>Filtered: {count}</span>
            {failed && <span className="sr-only" role="status">Filtered count unavailable.</span>}
            {ready && <span aria-hidden="true">{'\u202fof\u202f'}</span>}
            <span data-count-role="population">
              <span className={ready ? 'sr-only' : undefined}>Population: </span>{ready ? population : '—'}
            </span>
            {ready && <span className="sr-only">. {scope}</span>}
          </span>
        </span>
        <button
          type="button"
          className={`btn btn-sm btn-ghost ${active ? '' : 'invisible'}`}
          data-card-action="clear"
          aria-label={`Clear ${fieldName} filter`}
          onClick={() => {
            // The clear action becomes hidden as soon as the filter is gone.
            controlRef.current?.focus()
            onClear()
          }}
          aria-hidden={!active}
          disabled={!active}
        >
          Clear
        </button>
      </div>
      <div>
        <span
          data-count-role="selected"
          title={value ? `Selected value: ${selectionValue}` : selectedLabel}
          data-active={ready && typeof selectionSize === 'number' && selectionSize > 0}
        >
          {value ? (
            <>
              {value.length <= 17 && <span aria-hidden="true">Value: </span>}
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
