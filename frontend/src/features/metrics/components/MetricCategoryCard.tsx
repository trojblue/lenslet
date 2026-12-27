import { FacetOptions, type FacetPositions } from './FacetOptions'
import type { FilterAST, MetricBounds } from '../../../lib/types'
import { withinMetricBounds } from '../../../lib/metrics'
import { getMetricRangeFilter } from '../../browse/model/filters'
import type { FilteredCountState, MetricCategoryBucket } from '../model/metricValues'
import type { FacetFieldState, FacetSelectionSize } from '../model/facetPresentation'

interface MetricCategoryCardProps {
  metricKey: string
  positions?: FacetPositions
  selectionSize?: FacetSelectionSize
  metricLabel?: string
  categories: MetricCategoryBucket[]
  filters: FilterAST
  onChangeRange: (key: string, range: MetricBounds | null) => void
  showTitle?: boolean
  filteredState?: FilteredCountState
  state?: FacetFieldState
  embedded?: boolean
}

export default function MetricCategoryCard({
  metricKey,
  positions,
  selectionSize,
  metricLabel,
  categories,
  filters,
  onChangeRange,
  showTitle = false,
  filteredState = 'ready',
  state = 'ready',
  embedded = false,
}: MetricCategoryCardProps) {
  const activeRange = getMetricRangeFilter(filters, metricKey)
  const displayLabel = metricLabel ?? metricKey

  const displayState = categories.length ? 'ready' : state === 'ready' ? 'empty' : state

  return (
    <div
      className={embedded ? 'flex h-full flex-col' : 'ui-card flex h-96 flex-col'}
      data-metric-category-card={metricKey}
      data-facet-state={displayState}
    >
      {showTitle && <div className="ui-section-title mb-2" title={displayLabel}>{displayLabel}</div>}
      <FacetOptions
        fieldName={displayLabel}
        fieldKey={metricKey}
        positions={positions}
        selectionSize={selectionSize}
        options={categories}
        label={(category) => category.label}
        identifier={(category) => category.code}
        selected={({ code }) => !!activeRange && withinMetricBounds(code, activeRange)}
        toggle={({ code }) => onChangeRange(
          metricKey,
          activeRange && categoryIsExact(code, activeRange) ? null : { min: code, max: code },
        )}
        clear={() => onChangeRange(metricKey, null)}
        active={!!activeRange}
        filteredState={filteredState}
        state={displayState}
        subject="metric"
      />
    </div>
  )
}

function categoryIsExact(code: number, range: MetricBounds): boolean {
  return code === range.min && code === range.max
}
