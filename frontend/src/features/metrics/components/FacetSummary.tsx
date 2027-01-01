import type { ComponentProps, RefObject } from 'react'
import { X } from 'lucide-react'
import { formatMetricValue } from '../../../lib/metricDisplay'
import { CompactLabel } from '../../../shared/ui/CompactLabel'
import type { FacetFieldState, FacetSelectionSize } from '../model/facetPresentation'
import type { FacetScope } from '../model/metricValues'

type SelectionValue = number | ComponentProps<typeof CompactLabel>

interface FacetSummaryProps {
  fieldName: string
  controlRef: RefObject<HTMLElement>
  state: FacetFieldState
  population: number
  scope?: FacetScope
  filtered: number
  selected: number
  selectionSize?: FacetSelectionSize
  selectionValue?: SelectionValue | null
  values?: number
  classes?: boolean
  active: boolean
  onClear: () => void
}

function describeSelection(size: FacetSelectionSize, available: number): string {
  if (size === 'pending') return 'Selected: —'
  if (size === 'error') return 'Value unavailable'
  if (size === 'excluded') return 'Outside results'
  if (size === 0) return 'No image selected'
  if (size <= available) return `${size.toLocaleString()} selected`
  if (size === 1) return 'Value: Missing'
  return `${size.toLocaleString()} selected, ${(size - available).toLocaleString()} missing`
}

function missingValues(scope: FacetScope | undefined, population: number, filtered: number) {
  const results = scope?.filtered
  const total = scope?.population
  let missing = 0
  const details = []
  if (typeof results === 'number' && results > filtered) {
    missing = results - filtered
    details.push(`Missing in ${missing.toLocaleString()} of ${results.toLocaleString()} ${results === 1 ? 'result' : 'results'}.`)
  }
  if (total != null && total > population && total !== results) {
    details.push(`Missing in ${(total - population).toLocaleString()} of ${total.toLocaleString()} ${total === 1 ? 'image' : 'images'} overall.`)
  }
  return { missing, details }
}

function SelectedValue({ value }: { value: SelectionValue }) {
  if (typeof value !== 'number') return <bdi><CompactLabel {...value} /></bdi>
  const text = formatMetricValue(value)
  return (
    <bdi dir="ltr" aria-hidden="true">
      {text.slice(0, 4)}
      {text.length > 4 && <span dir="rtl"><bdi dir="ltr">{text.slice(4)}</bdi></span>}
    </bdi>
  )
}

export function FacetSummary({
  fieldName, controlRef, state, population, scope, filtered, selected, selectionSize = selected,
  selectionValue, values, classes, active, onClear,
}: FacetSummaryProps): JSX.Element {
  const ready = state === 'ready' || state === 'empty'
  const unit = classes ? (values === 1 ? 'class' : 'classes') : (values === 1 ? 'value' : 'values')
  const selectedLabel = ready ? describeSelection(selectionSize, selected) : 'Selected: —'
  // The presented photo can already have its exact score while the
  // distribution for the rest of the folder is pending or unavailable.
  const value = selectionValue
  const selectedTitle = typeof value === 'number' ? value : value?.text
  const known = ready && typeof scope?.filtered !== 'string'
  const count = known ? filtered.toLocaleString() : '—'
  const total = population.toLocaleString()
  const all = known && filtered === population
  const failed = ready && scope?.filtered === 'error'
  const counts = failed ? `Filtered count unavailable. Population ${total}.` : `Filtered: ${count} of ${total}.`
  const { missing, details } = missingValues(scope, population, filtered)
  const showMissing = ready && missing > 0
  const description = [`Only images with a value for ${fieldName} are counted.`, ...details].join(' ')
  const clearLabel = `Clear ${fieldName} filter`

  return (
    <div className="facet-summary">
      <div>
        <span className="facet-counts" data-has-missing={showMissing || undefined} title={ready ? `${counts} ${description}` : undefined}>
          <span>
            <span data-count-role="filtered" hidden={!ready || all} aria-hidden={failed || undefined}>
              <span className="sr-only">Filtered: </span>{count}
            </span>
            {failed && <span className="sr-only" role="status">Filtered count unavailable.</span>}
            {ready && !all && <span aria-hidden="true"> of </span>}
            <span data-count-role="population">
              <span className={ready ? 'sr-only' : undefined}>Population: </span>{ready ? total : '—'}
            </span>
            {all && (population === 1 ? ' image' : ' images')}
          </span>
          {showMissing && (
            <span data-count-role="missing" aria-hidden="true">{missing.toLocaleString()} missing</span>
          )}
          {ready && <span className="sr-only">. {description}</span>}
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
          className={value != null ? 'facet-value' : undefined}
          title={value != null ? `Selected value: ${selectedTitle}` : selectedLabel}
          data-active={value != null || (ready && typeof selectionSize === 'number' && selectionSize > 0)}
          onCopy={event => {
            // A drag can begin in the gap before the score. Keep just the
            // number pasteable as a bound and leave wider selections alone.
            if (typeof value !== 'number' || window.getSelection()?.toString().trim() !== formatMetricValue(value)) return
            event.clipboardData.setData('text/plain', String(value))
            event.preventDefault()
          }}
        >
          {value != null ? (
            <>
              <span aria-hidden="true">Value:</span>
              <span className="sr-only select-none">Selected value: {typeof value === 'number' && value}</span>
              <SelectedValue value={value} />
            </>
          ) : selectedLabel}
        </span>
        {values != null && <span className="ml-auto shrink-0" data-count-role={classes ? 'classes' : 'values'}>{ready ? values : '—'} {unit}</span>}
      </div>
    </div>
  )
}
