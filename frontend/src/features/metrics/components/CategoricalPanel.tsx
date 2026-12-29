import { useCallback } from 'react'
import type { MetricsFacetDemand } from '../model/facetDemand'
import { collectCategoricalBucketsByKey, getCategoricalBuckets } from '../model/categoricalValues'
import CategoricalCard from './CategoricalCard'
import FacetPanel, { useFacetSource, type FacetPanelProps } from './FacetPanel'

interface CategoricalPanelProps extends FacetPanelProps {
  categoricalKeys: string[]
  demand: MetricsFacetDemand['categorical']
  resultKey?: string
  onChangeValues: (key: string, values: string[] | null) => void
}

export default function CategoricalPanel(props: CategoricalPanelProps) {
  const { categoricalKeys, demand, selectedItems, selectionSize = selectedItems?.length } = props
  const { requested, scopedKeys, sourceFor } = useFacetSource(props, {
    group: 'categoricals', keys: categoricalKeys, selected: demand.selectedKey,
    collect: collectCategoricalBucketsByKey, read: getCategoricalBuckets,
  })
  const resolve = useCallback((key: string) => {
    const { state, options, scope } = sourceFor(key)
    return { key, state, value: { label: key, buckets: options, scope } }
  }, [sourceFor])

  return (
    <FacetPanel
      panel={props}
      kind="categorical"
      keys={categoricalKeys}
      requested={requested}
      scopedKeys={scopedKeys}
      onSelect={key => props.onDemandAction({ type: 'select-categorical', key })}
      resolve={resolve}
      renderCard={({ key, state, value }, title, positions) => (
        <CategoricalCard
          categoricalKey={key}
          positions={positions}
          selectionSize={selectionSize}
          selectedItems={selectedItems}
          buckets={value.buckets}
          filters={props.filters}
          onChangeValues={props.onChangeValues}
          title={title}
          scope={value.scope}
          state={state}
        />
      )}
    />
  )
}
