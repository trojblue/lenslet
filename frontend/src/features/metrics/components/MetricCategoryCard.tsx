import { useMemo, type ReactNode } from 'react'
import { FacetOptions, type FacetPositions } from './FacetOptions'
import type { BrowseItemPayload, FilterAST, MetricBounds } from '../../../lib/types'
import { withinMetricBounds } from '../../../lib/metrics'
import { getMetricRangeFilter } from '../../browse/model/filters'
import { withMetricSelection, type FacetScope, type MetricCategoryBucket } from '../model/metricValues'
import type { FacetFieldState, FacetSelectionSize } from '../model/facetPresentation'

interface MetricCategoryCardProps {
  metricKey: string
  positions?: FacetPositions
  selectionSize?: FacetSelectionSize
  selectedItems?: BrowseItemPayload[]
  metricLabel?: string
  categories: MetricCategoryBucket[]
  filters: FilterAST
  onChangeRange: (key: string, range: MetricBounds | null) => void
  title?: ReactNode
  scope?: FacetScope
  state?: FacetFieldState
  embedded?: boolean
}

const optionLabel = (category: MetricCategoryBucket) => category.label

export default function MetricCategoryCard({
  metricKey,
  positions,
  selectionSize,
  selectedItems,
  metricLabel,
  categories,
  filters,
  onChangeRange,
  title,
  scope,
  state = 'ready',
  embedded = false,
}: MetricCategoryCardProps) {
  const options = useMemo(
    () => withMetricSelection(categories, metricKey, selectedItems),
    [categories, metricKey, selectedItems],
  )
  const activeRange = getMetricRangeFilter(filters, metricKey)
  const displayLabel = metricLabel ?? metricKey

  const displayState = categories.length ? 'ready' : state === 'ready' ? 'empty' : state

  return (
    <div
      className={embedded ? 'flex h-full flex-col' : 'ui-card flex h-96 flex-col'}
      data-metric-category-card={metricKey}
      data-facet-state={displayState}
    >
      {title}
      <FacetOptions
        fieldName={displayLabel}
        fieldKey={metricKey}
        positions={positions}
        selectionSize={selectionSize}
        options={options}
        label={optionLabel}
        identifier={(category) => category.code}
        selected={({ code }) => !!activeRange && withinMetricBounds(code, activeRange)}
        toggle={({ code }) => onChangeRange(
          metricKey,
          activeRange && categoryIsExact(code, activeRange) ? null : { min: code, max: code },
        )}
        clear={() => onChangeRange(metricKey, null)}
        active={!!activeRange}
        scope={scope}
        state={displayState}
        subject="metric"
      />
    </div>
  )
}

function categoryIsExact(code: number, range: MetricBounds): boolean {
  return code === range.min && code === range.max
}
