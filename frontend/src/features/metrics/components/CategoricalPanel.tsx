import { useCallback, useId, useMemo } from 'react'
import type { FilterAST, BrowseFacetsPayload, BrowseItemPayload } from '../../../lib/types'
import {
  collectCategoricalBucketsByKey,
  getCategoricalBuckets,
} from '../model/categoricalValues'
import { filteredCountState, type FilteredCountState } from '../model/metricValues'
import {
  facetFieldQueryState,
  resolveFacetFieldState,
  useFacetFieldPresentation,
  useFacetFieldPresentations,
  type FacetFieldQueryStates,
  type FacetFieldState,
  type FacetSelectionSize,
  type FacetQueryState,
} from '../model/facetPresentation'
import {
  facetSchemaKey,
  type MetricsFacetDemand,
  type MetricsFacetDemandAction,
} from '../model/facetDemand'
import Dropdown from '../../../shared/ui/Dropdown'
import FacetHeading, { FacetViewToggle, type FacetRetry } from './FacetHeading'
import CategoricalCard from './CategoricalCard'
import type { FacetPositions } from './FacetOptions'
import VirtualFieldList from './VirtualFieldList'

interface CategoricalPanelProps {
  active?: boolean
  populationFolder?: string
  items: BrowseItemPayload[]
  filteredItems: BrowseItemPayload[]
  categoricalKeys: string[]
  facets?: BrowseFacetsPayload | null
  filteredFacets?: BrowseFacetsPayload | null
  facetsState?: FacetQueryState
  facetFieldStates?: FacetFieldQueryStates
  retry?: FacetRetry
  populationItemsComplete?: boolean
  filteredItemsComplete?: boolean
  selectedItems?: BrowseItemPayload[]
  selectionSize?: FacetSelectionSize
  filters: FilterAST
  demand: MetricsFacetDemand['categorical']
  presentationResetKey?: string
  onChangeValues: (key: string, values: string[] | null) => void
  onDemandAction: (action: MetricsFacetDemandAction) => void
}

type CategoricalFieldValue = {
  selectionSize?: FacetSelectionSize
  buckets: ReturnType<typeof getCategoricalBuckets>
  filteredState: FilteredCountState
}

export default function CategoricalPanel({
  active = true,
  populationFolder,
  items,
  filteredItems,
  categoricalKeys,
  facets = null,
  filteredFacets = null,
  facetsState = 'settled',
  facetFieldStates,
  retry,
  populationItemsComplete = true,
  filteredItemsComplete = true,
  selectedItems,
  selectionSize = selectedItems?.length,
  filters,
  demand,
  presentationResetKey = 'default',
  onChangeValues,
  onDemandAction,
}: CategoricalPanelProps) {
  const activeCategorical = demand.selectedKey && categoricalKeys.includes(demand.selectedKey)
    ? demand.selectedKey
    : categoricalKeys[0]
  const listId = useId()
  const positions = useMemo<FacetPositions>(() => new Map(), [presentationResetKey, demand.schemaRevision])
  const scopedCategoricalKeys = useMemo(() => (
    !active ? [] : demand.showAll ? demand.visibleKeys : activeCategorical ? [activeCategorical] : []
  ), [active, activeCategorical, demand.showAll, demand.visibleKeys])
  const filtered = filteredItemsComplete ? filteredItems : filteredFacets
  const bucketsByKey = useMemo(
    () => active && facets
      ? collectCategoricalBucketsByKey(facets, filtered, selectedItems, scopedCategoricalKeys)
      : new Map(),
    [active, facets, filtered, selectedItems, scopedCategoricalKeys],
  )
  const localBucketsByKey = useMemo(
    () => active && populationItemsComplete
      ? collectCategoricalBucketsByKey(items, filtered, selectedItems, scopedCategoricalKeys)
      : new Map(),
    [active, filtered, items, populationItemsComplete, scopedCategoricalKeys, selectedItems],
  )
  const categoricalOptions = useMemo(() => (
    categoricalKeys.map((key) => ({
      value: key,
      label: key,
      keywords: [key],
    }))
  ), [categoricalKeys])

  const categoricalFieldValue = useCallback((key: string): {
    state: FacetFieldState
    value: CategoricalFieldValue
  } => {
    if (!active) {
      return {
        state: 'pending',
        value: { buckets: [], filteredState: 'unknown' },
      }
    }
    const hasFacet = Object.prototype.hasOwnProperty.call(facets?.categoricals ?? {}, key)
    const facetBuckets = getCategoricalBuckets(bucketsByKey, key)
    const localBuckets = getCategoricalBuckets(localBucketsByKey, key)
    const queryState = facetFieldQueryState(facetFieldStates, 'categoricals', key, facetsState)
    return {
      state: resolveFacetFieldState({
        facetDataState: !hasFacet
          ? 'absent'
          : facetBuckets.length > 0
            ? 'ready'
            : 'empty',
        localDataState: !populationItemsComplete
          ? 'absent'
          : localBuckets.length > 0
            ? 'ready'
            : 'empty',
        queryState,
      }),
      value: {
        selectionSize,
        buckets: hasFacet ? facetBuckets : localBuckets,
        filteredState: filteredCountState(filtered, queryState),
      },
    }
  }, [
    active,
    bucketsByKey,
    facetFieldStates,
    facets,
    facetsState,
    filtered,
    localBucketsByKey,
    selectionSize,
    populationItemsComplete,
  ])
  const requestedField = useMemo(() => ({
    key: activeCategorical,
    ...categoricalFieldValue(activeCategorical),
  }), [activeCategorical, categoricalFieldValue])
  const { presentation: presentedField, retained } = useFacetFieldPresentation(
    requestedField,
    presentationResetKey,
  )
  const cachedCategoricalKeys = useMemo(() => Array.from(new Set([
    ...scopedCategoricalKeys,
    ...(activeCategorical ? [activeCategorical] : []),
  ])), [activeCategorical, scopedCategoricalKeys])
  const cachedCategoricalCandidates = useMemo(() => cachedCategoricalKeys.map((key) => ({
    key,
    ...categoricalFieldValue(key),
  })), [cachedCategoricalKeys, categoricalFieldValue])
  const cachedCategoricalPresentations = useFacetFieldPresentations(
    cachedCategoricalCandidates,
    categoricalKeys,
    presentationResetKey,
  )

  const handleVisibleKeysChange = useCallback((keys: string[]) => {
    if (!keys.length) return
    onDemandAction({
      type: 'set-visible-keys',
      kind: 'categorical',
      schemaKey: facetSchemaKey(categoricalKeys),
      schemaRevision: demand.schemaRevision,
      keys,
    })
  }, [categoricalKeys, demand.schemaRevision, onDemandAction])

  const renderCategoricalCard = (
    key: string,
    showTitle = false,
    field = categoricalFieldValue(key),
    fieldRetained = false,
    requestedKey = fieldRetained ? activeCategorical : key,
  ) => {
    return (
      <div
        aria-busy={fieldRetained || undefined}
        aria-disabled={fieldRetained || undefined}
        data-facet-requested-field={requestedKey}
        data-facet-presented-field={key}
        ref={(element) => {
          if (fieldRetained) element?.setAttribute('inert', '')
          else element?.removeAttribute('inert')
        }}
      >
        <CategoricalCard
          categoricalKey={key}
          positions={positions}
          selectionSize={field.value.selectionSize}
          buckets={field.value.buckets}
          filters={filters}
          onChangeValues={onChangeValues}
          showTitle={showTitle}
          filteredState={field.value.filteredState}
          state={field.state}
        />
      </div>
    )
  }

  const handleCategoricalChange = (key: string) => {
    onDemandAction({ type: 'select-categorical', key })
  }

  return (
    <>
      <div className="facet-selector">
        <FacetHeading title={demand.showAll ? 'Categories' : 'Category'} folder={populationFolder} retry={retry}>
          <FacetViewToggle
            kind="categorical"
            count={categoricalKeys.length}
            showAll={demand.showAll}
            listId={listId}
            onDemandAction={onDemandAction}
          />
        </FacetHeading>
        {!demand.showAll && (
          <div
            data-categorical-selector
            data-facet-requested-field={activeCategorical}
            data-facet-presented-field={presentedField.key}
            aria-busy={requestedField.state === 'pending' || undefined}
          >
            <Dropdown
              value={presentedField.key}
              onChange={handleCategoricalChange}
              options={categoricalOptions}
              aria-label="Categorical"
              title={presentedField.key || 'Categorical'}
              triggerClassName="w-full justify-between"
              width="trigger"
              searchable="auto"
              searchPlaceholder="Search fields..."
              emptyMessage="No matching fields"
            />
          </div>
        )}
      </div>

      <div
        id={listId}
        hidden={!demand.showAll}
        aria-hidden={!demand.showAll || undefined}
        ref={(element) => element?.toggleAttribute('inert', !demand.showAll)}
      >
        <VirtualFieldList
          key={presentationResetKey}
          keys={categoricalKeys}
          kind="categorical"
          schemaRevision={demand.schemaRevision}
          active={active && demand.showAll}
          onVisibleKeysChange={handleVisibleKeysChange}
          renderCard={(key) => {
            const cached = cachedCategoricalPresentations.get(key)
            return renderCategoricalCard(
              key,
              true,
              cached
                ? { state: cached.presentation.state, value: cached.presentation.value }
                : categoricalFieldValue(key),
              cached?.retained ?? false,
              key,
            )
          }}
        />
      </div>
      {!demand.showAll && renderCategoricalCard(
        presentedField.key,
        false,
        presentedField,
        retained,
      )}
    </>
  )
}
