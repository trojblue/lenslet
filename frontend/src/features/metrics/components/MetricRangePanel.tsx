import { useCallback, useId, useMemo } from 'react'
import type { FilterAST, BrowseFacetsPayload, BrowseItemPayload, MetricBounds, MetricDisplayNames } from '../../../lib/types'
import { getMetricDisplayName } from '../../../lib/metricDisplay'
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
import {
  collectMetricCategoriesByKey,
  collectMetricValuesByKey,
  filteredCountState,
  getMetricCategories,
  getMetricValues,
  metricHistogramFromFacet,
  type FilteredCountState,
  type MetricValuesByKey,
} from '../model/metricValues'
import Dropdown from '../../../shared/ui/Dropdown'
import FacetHeading, { FacetViewToggle, type FacetRetry } from './FacetHeading'
import MetricCategoryCard from './MetricCategoryCard'
import MetricHistogramCard, { useRangeEdits } from './MetricHistogramCard'
import type { FacetPositions } from './FacetOptions'
import VirtualFieldList from './VirtualFieldList'

interface MetricRangePanelProps {
  active?: boolean
  populationFolder?: string
  items: BrowseItemPayload[]
  filteredItems: BrowseItemPayload[]
  metricKeys: string[]
  metricDisplayNames?: MetricDisplayNames | null
  facets?: BrowseFacetsPayload | null
  filteredFacets?: BrowseFacetsPayload | null
  facetsState?: FacetQueryState
  facetFieldStates?: FacetFieldQueryStates
  retry?: FacetRetry
  populationItemsComplete?: boolean
  filteredItemsComplete?: boolean
  selectedItems?: BrowseItemPayload[]
  selectionSize?: FacetSelectionSize
  selectedValuesByKey?: MetricValuesByKey | null
  selectedMetric?: string
  demand: MetricsFacetDemand['metric']
  presentationResetKey?: string
  onSelectMetric: (key: string) => void
  filters: FilterAST
  onChangeRange: (key: string, range: MetricBounds | null) => void
  onDemandAction: (action: MetricsFacetDemandAction) => void
}

const EMPTY_VALUES_BY_KEY: MetricValuesByKey = new Map()

type MetricFieldValue = {
  categories: ReturnType<typeof getMetricCategories>
  filteredHistogram: ReturnType<typeof metricHistogramFromFacet>
  filteredValues: number[]
  label: string
  populationHistogram: ReturnType<typeof metricHistogramFromFacet>
  populationValues: number[]
  selectionSize?: FacetSelectionSize
  selectedValues: number[]
  filteredState: FilteredCountState
}

export default function MetricRangePanel({
  active = true,
  populationFolder,
  items,
  filteredItems,
  metricKeys,
  metricDisplayNames,
  facets = null,
  filteredFacets = null,
  facetsState = 'settled',
  facetFieldStates,
  retry,
  populationItemsComplete = true,
  filteredItemsComplete = true,
  selectedItems,
  selectionSize = selectedItems?.length,
  selectedValuesByKey,
  selectedMetric,
  demand,
  presentationResetKey = 'default',
  onSelectMetric,
  filters,
  onChangeRange,
  onDemandAction,
}: MetricRangePanelProps) {
  const activeMetric = selectedMetric && metricKeys.includes(selectedMetric) ? selectedMetric : metricKeys[0]
  const listId = useId()
  const edits = useRangeEdits(filters, presentationResetKey, demand.schemaRevision)
  const positions = useMemo<FacetPositions>(() => new Map(), [presentationResetKey, demand.schemaRevision])
  const scopedMetricKeys = useMemo(() => (
    !active ? [] : demand.showAll ? demand.visibleKeys : activeMetric ? [activeMetric] : []
  ), [active, activeMetric, demand.showAll, demand.visibleKeys])
  const populationValuesByKey = useMemo(
    () => populationItemsComplete && scopedMetricKeys.length
      ? collectMetricValuesByKey(items, scopedMetricKeys)
      : EMPTY_VALUES_BY_KEY,
    [items, populationItemsComplete, scopedMetricKeys],
  )
  const filtered = filteredItemsComplete ? filteredItems : filteredFacets
  const filteredValuesByKey = useMemo(() => {
    if (!scopedMetricKeys.length || !Array.isArray(filtered)) return EMPTY_VALUES_BY_KEY
    if (populationItemsComplete && filtered === items) return populationValuesByKey
    return collectMetricValuesByKey(filtered, scopedMetricKeys)
  }, [filtered, items, populationItemsComplete, populationValuesByKey, scopedMetricKeys])
  const categoriesByKey = useMemo(
    () => active && facets
      ? collectMetricCategoriesByKey(facets, filtered, selectedItems, scopedMetricKeys)
      : new Map(),
    [active, facets, filtered, selectedItems, scopedMetricKeys],
  )
  const localCategoriesByKey = useMemo(
    () => active && populationItemsComplete
      ? collectMetricCategoriesByKey(items, filtered, selectedItems, scopedMetricKeys)
      : new Map(),
    [active, filtered, items, populationItemsComplete, scopedMetricKeys, selectedItems],
  )
  const selectedValues = selectedValuesByKey ?? EMPTY_VALUES_BY_KEY
  const metricOptions = useMemo(() => (
    metricKeys.map((key) => ({
      value: key,
      label: getMetricDisplayName(key, metricDisplayNames),
      keywords: [key],
    }))
  ), [metricDisplayNames, metricKeys])

  const metricFieldValue = useCallback((key: string): {
    state: FacetFieldState
    value: MetricFieldValue
  } => {
    if (!active) {
      return {
        state: 'pending',
        value: {
          categories: [],
          filteredHistogram: null,
          filteredValues: [],
          label: getMetricDisplayName(key, metricDisplayNames),
          populationHistogram: null,
          populationValues: [],
          selectedValues: [],
          filteredState: 'unknown',
        },
      }
    }
    const metricFacet = facets?.metrics[key] ?? null
    const hasFacet = Object.prototype.hasOwnProperty.call(facets?.metrics ?? {}, key)
    const facetCategories = getMetricCategories(categoriesByKey, key)
    const localCategories = getMetricCategories(localCategoriesByKey, key)
    const categories = hasFacet ? facetCategories : localCategories
    const populationHistogram = metricHistogramFromFacet(metricFacet?.histogram)
    const populationValues = getMetricValues(populationValuesByKey, key)
    const queryState = facetFieldQueryState(facetFieldStates, 'metrics', key, facetsState)
    const filteredHistogram = filtered === facets ? populationHistogram
      : Array.isArray(filtered) ? null : metricHistogramFromFacet(filtered?.metrics[key]?.histogram)
    return {
      state: resolveFacetFieldState({
        facetDataState: !hasFacet
          ? 'absent'
          : facetCategories.length > 0 || populationHistogram !== null
            ? 'ready'
            : 'empty',
        localDataState: !populationItemsComplete
          ? 'absent'
          : localCategories.length > 0 || populationValues.length > 0
            ? 'ready'
            : 'empty',
        queryState,
      }),
      value: {
        categories,
        filteredHistogram,
        filteredValues: getMetricValues(filteredValuesByKey, key),
        label: getMetricDisplayName(key, metricDisplayNames),
        populationHistogram,
        populationValues: hasFacet ? [] : populationValues,
        selectionSize,
        selectedValues: getMetricValues(selectedValues, key),
        filteredState: filteredCountState(filtered, queryState),
      },
    }
  }, [
    active,
    categoriesByKey,
    facetFieldStates,
    facets,
    facetsState,
    filtered,
    filteredValuesByKey,
    localCategoriesByKey,
    metricDisplayNames,
    populationItemsComplete,
    populationValuesByKey,
    selectionSize,
    selectedValues,
  ])
  const requestedField = useMemo(() => ({
    key: activeMetric,
    ...metricFieldValue(activeMetric),
  }), [activeMetric, metricFieldValue])
  const { presentation: presentedField, retained } = useFacetFieldPresentation(
    requestedField,
    presentationResetKey,
  )
  const cachedMetricKeys = useMemo(() => Array.from(new Set([
    ...scopedMetricKeys,
    ...(activeMetric ? [activeMetric] : []),
  ])), [activeMetric, scopedMetricKeys])
  const cachedMetricCandidates = useMemo(() => cachedMetricKeys.map((key) => ({
    key,
    ...metricFieldValue(key),
  })), [cachedMetricKeys, metricFieldValue])
  const cachedMetricPresentations = useFacetFieldPresentations(
    cachedMetricCandidates,
    metricKeys,
    presentationResetKey,
  )

  const handleVisibleKeysChange = useCallback((keys: string[]) => {
    if (!keys.length) return
    onDemandAction({
      type: 'set-visible-keys',
      kind: 'metric',
      schemaKey: facetSchemaKey(metricKeys),
      schemaRevision: demand.schemaRevision,
      keys,
    })
  }, [demand.schemaRevision, metricKeys, onDemandAction])

  const renderMetricCard = (
    key: string,
    showTitle = false,
    field = metricFieldValue(key),
    fieldRetained = false,
    requestedKey = fieldRetained ? activeMetric : key,
  ) => {
    return (
      <div
        className="ui-card"
        data-metric-card-host={key}
        data-facet-state={field.state}
        data-facet-requested-field={requestedKey}
        data-facet-presented-field={key}
        aria-busy={fieldRetained || undefined}
        aria-disabled={fieldRetained || undefined}
        ref={(element) => {
          if (fieldRetained) element?.setAttribute('inert', '')
          else element?.removeAttribute('inert')
        }}
      >
        {field.value.categories.length ? (
          <MetricCategoryCard
            key={key}
            metricKey={key}
            positions={positions}
            metricLabel={field.value.label}
            selectionSize={field.value.selectionSize}
            categories={field.value.categories}
            filters={filters}
            onChangeRange={onChangeRange}
            showTitle={showTitle}
            filteredState={field.value.filteredState}
            state={field.state}
            embedded
          />
        ) : (
          <MetricHistogramCard
            key={key}
            metricKey={key}
            edits={edits}
            metricLabel={field.value.label}
            populationValues={field.value.populationValues}
            filteredValues={field.value.filteredValues}
            filteredHistogram={field.value.filteredHistogram}
            populationHistogram={field.value.populationHistogram}
            selectionSize={field.value.selectionSize}
            selectedValues={field.value.selectedValues}
            filters={filters}
            onChangeRange={onChangeRange}
            showTitle={showTitle}
            filteredState={field.value.filteredState}
            state={field.state}
            embedded
          />
        )}
      </div>
    )
  }

  return (
    <>
      <div className="facet-selector">
        <FacetHeading title={demand.showAll ? 'Metrics' : 'Metric'} folder={populationFolder} retry={retry}>
          <FacetViewToggle
            kind="metric"
            count={metricKeys.length}
            showAll={demand.showAll}
            listId={listId}
            onDemandAction={onDemandAction}
          />
        </FacetHeading>
        {!demand.showAll && (
          <div
            data-metric-selector
            data-facet-requested-field={activeMetric}
            data-facet-presented-field={presentedField.key}
            aria-busy={requestedField.state === 'pending' || undefined}
          >
            <Dropdown
              value={presentedField.key}
              onChange={onSelectMetric}
              options={metricOptions}
              aria-label="Metric"
              title={presentedField.value.label || 'Metric'}
              triggerClassName="w-full justify-between"
              width="trigger"
              searchable="auto"
              searchPlaceholder="Search metrics..."
              emptyMessage="No matching metrics"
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
          keys={metricKeys}
          kind="metric"
          schemaRevision={demand.schemaRevision}
          active={active && demand.showAll}
          onVisibleKeysChange={handleVisibleKeysChange}
          renderCard={(key) => {
            const cached = cachedMetricPresentations.get(key)
            return renderMetricCard(
              key,
              true,
              cached
                ? { state: cached.presentation.state, value: cached.presentation.value }
                : metricFieldValue(key),
              cached?.retained ?? false,
              key,
            )
          }}
        />
      </div>
      {!demand.showAll && renderMetricCard(
        presentedField.key,
        false,
        presentedField,
        retained,
      )}
    </>
  )
}
