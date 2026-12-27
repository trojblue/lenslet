import { FacetOptions, type FacetPositions } from './FacetOptions'
import type { FilterAST } from '../../../lib/types'
import { getCategoricalInFilter } from '../../browse/model/filters'
import type { CategoricalBucket } from '../model/categoricalValues'
import type { FilteredCountState } from '../model/metricValues'
import type { FacetFieldState, FacetSelectionSize } from '../model/facetPresentation'

interface CategoricalCardProps {
  categoricalKey: string
  positions?: FacetPositions
  selectionSize?: FacetSelectionSize
  buckets: CategoricalBucket[]
  filters: FilterAST
  onChangeValues: (key: string, values: string[] | null) => void
  showTitle?: boolean
  filteredState?: FilteredCountState
  state?: FacetFieldState
}

export default function CategoricalCard({
  categoricalKey,
  positions,
  selectionSize,
  buckets,
  filters,
  onChangeValues,
  showTitle = false,
  filteredState = 'ready',
  state = 'ready',
}: CategoricalCardProps) {
  const activeValues = getCategoricalInFilter(filters, categoricalKey)
  const activeSet = new Set(activeValues)
  const displayState = buckets.length ? 'ready' : state === 'ready' ? 'empty' : state

  const toggleValue = (value: string) => {
    const next = new Set(activeSet)
    if (next.has(value)) {
      next.delete(value)
    } else {
      next.add(value)
    }
    onChangeValues(categoricalKey, next.size ? Array.from(next) : null)
  }

  return (
    <div
      className="ui-card flex flex-col"
      data-categorical-card={categoricalKey}
      data-facet-state={displayState}
    >
      {showTitle && <div className="ui-section-title mb-2" title={categoricalKey}>{categoricalKey}</div>}
      <FacetOptions
        fieldName={categoricalKey}
        positions={positions}
        selectionSize={selectionSize}
        options={buckets}
        label={(bucket) => bucket.value}
        identifier={(bucket) => bucket.value}
        selected={(bucket) => activeSet.has(bucket.value)}
        toggle={(bucket) => toggleValue(bucket.value)}
        clear={() => onChangeValues(categoricalKey, null)}
        active={activeValues.length > 0}
        filteredState={filteredState}
        state={displayState}
        subject="field"
      />
    </div>
  )
}
