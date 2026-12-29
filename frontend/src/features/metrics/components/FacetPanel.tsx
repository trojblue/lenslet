import { useCallback, useId, useMemo, type ReactNode } from 'react'
import { getMetricDisplayName } from '../../../lib/metricDisplay'
import type { BrowseFacetsPayload, BrowseItemPayload, FilterAST, MetricDisplayNames } from '../../../lib/types'
import Dropdown from '../../../shared/ui/Dropdown'
import type { FacetDemandKind, FacetListDemand, MetricsFacetDemandAction } from '../model/facetDemand'
import {
  facetFieldQueryState,
  resolveFacetFieldState,
  useFacetFieldPresentation,
  useFacetFieldPresentations,
  type FacetFieldPresentation,
  type FacetFieldQueryStates,
  type FacetGroup,
  type FacetQueryState,
  type FacetResultKey,
  type FacetSelectionSize,
} from '../model/facetPresentation'
import { facetScope, type FacetSource } from '../model/metricValues'
import FacetHeading, { FacetViewToggle, useFacetTitles, type FacetRetry } from './FacetHeading'
import type { FacetPositions } from './FacetOptions'
import VirtualFieldList from './VirtualFieldList'

export interface FacetInputs {
  active?: boolean
  items: BrowseItemPayload[]
  filteredItems: BrowseItemPayload[]
  facets?: BrowseFacetsPayload | null
  filteredFacets?: BrowseFacetsPayload | null
  facetsState?: FacetQueryState
  facetFieldStates?: FacetFieldQueryStates
  populationItemsComplete?: boolean
  filteredItemsComplete?: boolean
  filters: FilterAST
  presentationResetKey?: string
}

export interface FacetPanelProps extends FacetInputs {
  populationFolder?: string
  retry?: FacetRetry
  selectedItems?: BrowseItemPayload[]
  selectionSize?: FacetSelectionSize
  demand: FacetListDemand
  resultKey?: string | FacetResultKey
  onDemandAction: (action: MetricsFacetDemandAction) => void
}

interface FacetFields<Bucket> {
  group: FacetGroup
  keys: string[]
  selected?: string | null
  collect: (population: FacetSource, filtered: FacetSource | null, keys: string[]) => Map<string, Bucket[]>
  read: (buckets: Map<string, Bucket[]>, key: string) => Bucket[]
}

export function useFacetSource<Bucket>(
  props: FacetPanelProps, { group, keys, selected, collect, read }: FacetFields<Bucket>,
) {
  const {
    active = true, demand, items, filteredItems, facets = null, filteredFacets = null,
    populationItemsComplete = true, filteredItemsComplete = true, facetsState = 'settled', facetFieldStates,
  } = props
  const requested = selected && keys.includes(selected) ? selected : keys[0]
  const scopedKeys = useMemo(() => (
    !active ? [] : demand.showAll ? demand.visibleKeys : requested ? [requested] : []
  ), [active, requested, demand.showAll, demand.visibleKeys])
  const filtered = filteredItemsComplete ? filteredItems : filteredFacets
  const fields = facets?.[group]
  // An empty server field is authoritative. Only scan complete local rows for
  // fields that have no server entry.
  const buckets = useMemo(() => {
    const result = facets && scopedKeys.length ? collect(facets, filtered, scopedKeys) : new Map<string, Bucket[]>()
    if (populationItemsComplete && scopedKeys.length) {
      const local = fields ? scopedKeys.filter(key => !Object.prototype.hasOwnProperty.call(fields, key)) : scopedKeys
      if (local.length) {
        for (const [key, values] of collect(items, filtered, local)) result.set(key, values)
      }
    }
    return result
  }, [collect, facets, fields, filtered, items, populationItemsComplete, scopedKeys])

  const sourceFor = useCallback((key: string, numeric?: { hasHistogram: boolean; hasValues: boolean }) => {
    const options = read(buckets, key)
    if (!active) return { state: 'pending' as const, options }
    const remote = !!fields && Object.prototype.hasOwnProperty.call(fields, key)
    const queryState = facetFieldQueryState(facetFieldStates, group, key, facetsState)
    const state = resolveFacetFieldState({
      facetDataState: !remote ? 'absent' : options.length || numeric?.hasHistogram ? 'ready' : 'empty',
      localDataState: !populationItemsComplete ? 'absent' : options.length || numeric?.hasValues ? 'ready' : 'empty',
      queryState,
    })
    return {
      state, options, remote, queryState,
      scope: facetScope(remote || !populationItemsComplete ? facets : items, filtered, queryState),
    }
  }, [active, buckets, facetFieldStates, facets, facetsState, fields, filtered, group, items, populationItemsComplete, read])
  return { requested, scopedKeys, filtered, sourceFor }
}

interface FieldListProps<T> {
  panel: FacetPanelProps
  kind: FacetDemandKind
  keys: string[]
  names?: MetricDisplayNames | null
  requested: string
  scopedKeys: string[]
  onSelect: (key: string) => void
  resolve: (key: string) => FacetFieldPresentation<T>
  renderCard: (field: FacetFieldPresentation<T>, title: ReactNode, positions: FacetPositions) => ReactNode
}

export default function FacetPanel<T extends { label: string }>({
  panel, kind, keys, names, requested, scopedKeys, onSelect, resolve, renderCard,
}: FieldListProps<T>) {
  const {
    active = true, populationFolder, retry, demand, presentationResetKey = 'default', onDemandAction,
  } = panel
  const { showAll, schemaRevision, startIndex } = demand
  const metric = kind === 'metric'
  const resultKey = panel.resultKey ?? (metric
    ? { rows: presentationResetKey, score: presentationResetKey }
    : presentationResetKey)
  const title = metric ? (showAll ? 'Metrics' : 'Metric') : (showAll ? 'Categories' : 'Category')
  const label = metric ? 'Metric' : 'Categorical'
  const listId = useId()
  const positions = useMemo<FacetPositions>(() => new Map(), [presentationResetKey, schemaRevision])
  const options = useMemo(() => keys.map(key => ({
    value: key, label: getMetricDisplayName(key, names), keywords: [key],
  })), [keys, names])
  const titleFor = useFacetTitles(showAll, options)

  // The selector retains its last complete field. The virtual list retains
  // each field separately, including the selection when it scrolls away.
  const candidate = useMemo(() => resolve(requested), [requested, resolve])
  const { presentation, retained } = useFacetFieldPresentation(candidate, resultKey)
  const candidates = useMemo(() => {
    const fields = scopedKeys.map(key => key === requested ? candidate : resolve(key))
    if (requested && !scopedKeys.includes(requested)) fields.push(candidate)
    return fields
  }, [candidate, requested, resolve, scopedKeys])
  const cached = useFacetFieldPresentations(candidates, keys, resultKey, presentationResetKey)

  function card(field: FacetFieldPresentation<T>, busy: boolean, target: string) {
    return (
      <div
        className={metric ? 'ui-card' : undefined}
        data-metric-card-host={metric ? field.key : undefined}
        data-facet-state={metric ? field.state : undefined}
        data-facet-requested-field={target}
        data-facet-presented-field={field.key}
        aria-busy={busy || undefined}
        aria-disabled={busy || undefined}
        ref={element => element?.toggleAttribute('inert', busy)}
      >
        {renderCard(field, titleFor(field.value.label), positions)}
      </div>
    )
  }

  return (
    <>
      <div className="facet-selector">
        <FacetHeading title={title} folder={populationFolder} retry={retry}>
          <FacetViewToggle
            kind={kind}
            fields={keys}
            selected={presentation.key}
            demand={demand}
            listId={listId}
            onDemandAction={onDemandAction}
          />
        </FacetHeading>
        {!showAll && (
          <div
            data-metric-selector={metric || undefined}
            data-categorical-selector={!metric || undefined}
            data-facet-requested-field={requested}
            data-facet-presented-field={presentation.key}
            aria-busy={candidate.state === 'pending' || undefined}
          >
            <Dropdown
              value={presentation.key}
              onChange={onSelect}
              options={options}
              aria-label={label}
              title={presentation.value.label || label}
              triggerClassName="w-full justify-between"
              width="trigger"
              searchable="auto"
              searchPlaceholder={metric ? 'Search metrics...' : 'Search fields...'}
              emptyMessage={metric ? 'No matching metrics' : 'No matching fields'}
            />
          </div>
        )}
      </div>

      <div
        id={listId}
        hidden={!showAll}
        aria-hidden={!showAll || undefined}
        ref={element => element?.toggleAttribute('inert', !showAll)}
      >
        <VirtualFieldList
          key={`${presentationResetKey}:${schemaRevision}:${startIndex}`}
          keys={keys}
          kind={kind}
          demand={demand}
          active={active && showAll}
          onDemandAction={onDemandAction}
          renderCard={key => {
            const entry = cached.get(key)
            return card(entry?.presentation ?? resolve(key), entry?.retained ?? false, key)
          }}
        />
      </div>
      {!showAll && card(presentation, retained, requested)}
    </>
  )
}
