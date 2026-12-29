import { useMemo, type ReactNode } from 'react'
import { FacetOptions, type FacetPositions } from './FacetOptions'
import type { BrowseItemPayload, FilterAST } from '../../../lib/types'
import { getCategoricalInFilter } from '../../browse/model/filters'
import { withCategoricalSelection, type CategoricalBucket } from '../model/categoricalValues'
import type { FacetScope } from '../model/metricValues'
import type { FacetFieldState, FacetSelectionSize } from '../model/facetPresentation'

interface CategoricalCardProps {
  categoricalKey: string
  positions?: FacetPositions
  selectionSize?: FacetSelectionSize
  selectedItems?: BrowseItemPayload[]
  buckets: CategoricalBucket[]
  filters: FilterAST
  onChangeValues: (key: string, values: string[] | null) => void
  title?: ReactNode
  scope?: FacetScope
  state?: FacetFieldState
}

const optionLabel = (bucket: CategoricalBucket) => bucket.value

export default function CategoricalCard({
  categoricalKey,
  positions,
  selectionSize,
  selectedItems,
  buckets,
  filters,
  onChangeValues,
  title,
  scope,
  state = 'ready',
}: CategoricalCardProps) {
  const options = useMemo(
    () => withCategoricalSelection(buckets, categoricalKey, selectedItems),
    [buckets, categoricalKey, selectedItems],
  )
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
      {title}
      <FacetOptions
        fieldName={categoricalKey}
        positions={positions}
        selectionSize={selectionSize}
        options={options}
        label={optionLabel}
        identifier={(bucket) => bucket.value}
        selected={(bucket) => activeSet.has(bucket.value)}
        toggle={(bucket) => toggleValue(bucket.value)}
        clear={() => onChangeValues(categoricalKey, null)}
        active={activeValues.length > 0}
        scope={scope}
        state={displayState}
        subject="field"
      />
    </div>
  )
}
