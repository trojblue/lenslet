import { useCallback, useId, useMemo } from 'react'
import type { FilterAST, BrowseFacetsPayload, BrowseItemPayload } from '../../../lib/types'
import {
  collectCategoricalBucketsByKey,
  getCategoricalBuckets,
} from '../model/categoricalValues'
import { facetScope, type FacetScope } from '../model/metricValues'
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
import type { MetricsFacetDemand, MetricsFacetDemandAction } from '../model/facetDemand'
import Dropdown from '../../../shared/ui/Dropdown'
import FacetHeading, { FacetViewToggle, useFacetTitles, type FacetRetry } from './FacetHeading'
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
  resultKey?: string
  onChangeValues: (key: string, values: string[] | null) => void
  onDemandAction: (action: MetricsFacetDemandAction) => void
}

type CategoricalFieldValue = {
  buckets: ReturnType<typeof getCategoricalBuckets>
  scope?: FacetScope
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
  resultKey = presentationResetKey,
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
      ? collectCategoricalBucketsByKey(facets, filtered, scopedCategoricalKeys)
      : new Map(),
    [active, facets, filtered, scopedCategoricalKeys],
  )
  const localBucketsByKey = useMemo(
    () => active && populationItemsComplete
      ? collectCategoricalBucketsByKey(items, filtered, scopedCategoricalKeys)
      : new Map(),
    [active, filtered, items, populationItemsComplete, scopedCategoricalKeys],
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
        value: { buckets: [] },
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
        buckets: hasFacet ? facetBuckets : localBuckets,
        scope: facetScope(hasFacet || !populationItemsComplete ? facets : items, filtered, queryState),
      },
    }
  }, [
    active,
    bucketsByKey,
    facetFieldStates,
    facets,
    facetsState,
    filtered,
    items,
    localBucketsByKey,
    populationItemsComplete,
  ])
  const requestedField = useMemo(() => ({
    key: activeCategorical,
    ...categoricalFieldValue(activeCategorical),
  }), [activeCategorical, categoricalFieldValue])
  const { presentation: presentedField, retained } = useFacetFieldPresentation(
    requestedField,
    resultKey,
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
    resultKey,
    presentationResetKey,
  )

  const titleFor = useFacetTitles(demand.showAll, categoricalOptions)

  const renderCategoricalCard = (
    key: string,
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
          selectionSize={selectionSize}
          selectedItems={selectedItems}
          buckets={field.value.buckets}
          filters={filters}
          onChangeValues={onChangeValues}
          title={titleFor(key)}
          scope={field.value.scope}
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
            fields={categoricalKeys}
            selected={presentedField.key}
            demand={demand}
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
          key={`${presentationResetKey}:${demand.schemaRevision}:${demand.startIndex}`}
          keys={categoricalKeys}
          kind="categorical"
          demand={demand}
          active={active && demand.showAll}
          onDemandAction={onDemandAction}
          renderCard={(key) => {
            const cached = cachedCategoricalPresentations.get(key)
            return renderCategoricalCard(
              key,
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
        presentedField,
        retained,
      )}
    </>
  )
}
