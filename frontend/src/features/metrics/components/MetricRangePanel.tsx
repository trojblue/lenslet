import { useCallback, useId, useMemo } from 'react'
import type {
  FilterAST, BrowseFacetsPayload, BrowseItemPayload, MetricFilter, MetricDisplayNames, ScoreProjectionStatus,
} from '../../../lib/types'
import { isDerivedMetricKey } from '../../../lib/metrics'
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
  type FacetResultKey,
} from '../model/facetPresentation'
import type { MetricsFacetDemand, MetricsFacetDemandAction } from '../model/facetDemand'
import {
  collectMetricCategoriesByKey,
  collectMetricValuesByKey,
  facetScope,
  getMetricCategories,
  getMetricValues,
  metricHistogramFromFacet,
  type FacetScope,
  type MetricValuesByKey,
} from '../model/metricValues'
import Dropdown from '../../../shared/ui/Dropdown'
import FacetHeading, { FacetViewToggle, useFacetTitles, type FacetRetry } from './FacetHeading'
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
  scoreStatus?: ScoreProjectionStatus
  validScoreKey?: string | null
  resultCount?: number | null
  selectedMetric?: string
  demand: MetricsFacetDemand['metric']
  presentationResetKey?: string
  resultKey?: FacetResultKey
  onSelectMetric: (key: string) => void
  filters: FilterAST
  onChangeRange: (key: string, range: MetricFilter) => void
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
  scope?: FacetScope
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
  scoreStatus,
  validScoreKey,
  resultCount,
  selectedMetric,
  demand,
  presentationResetKey = 'default',
  resultKey = { rows: presentationResetKey, score: presentationResetKey },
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
      ? collectMetricCategoriesByKey(facets, filtered, scopedMetricKeys)
      : new Map(),
    [active, facets, filtered, scopedMetricKeys],
  )
  const localCategoriesByKey = useMemo(
    () => active && populationItemsComplete
      ? collectMetricCategoriesByKey(items, filtered, scopedMetricKeys)
      : new Map(),
    [active, filtered, items, populationItemsComplete, scopedMetricKeys],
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
    const scope = facetScope(hasFacet || !populationItemsComplete ? facets : items, filtered, queryState)
    // Empty populations have no bins to request for the matching overlay.
    if (!filtered && queryState === 'settled' && scope.population != null && resultCount != null
      && !categories.length && !populationHistogram && !populationValues.length) {
      scope.filtered = resultCount
    }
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
        // A linked formula can be unavailable. An invalid score is not a
        // measurement missing from every image in the result.
        scope: isDerivedMetricKey(key) && key !== validScoreKey ? undefined : scope,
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
    items,
    localCategoriesByKey,
    metricDisplayNames,
    populationItemsComplete,
    populationValuesByKey,
    validScoreKey,
    resultCount,
  ])
  const requestedField = useMemo(() => ({
    key: activeMetric,
    ...metricFieldValue(activeMetric),
  }), [activeMetric, metricFieldValue])
  const { presentation: presentedField, retained } = useFacetFieldPresentation(
    requestedField,
    resultKey,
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
    resultKey,
    presentationResetKey,
  )

  const titleFor = useFacetTitles(demand.showAll, metricOptions)

  const renderMetricCard = (
    key: string,
    field = metricFieldValue(key),
    fieldRetained = false,
    requestedKey = fieldRetained ? activeMetric : key,
  ) => {
    const scoreIssue = isDerivedMetricKey(key) && scoreStatus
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
            selectionSize={selectionSize}
            selectedItems={selectedItems}
            categories={field.value.categories}
            filters={filters}
            onChangeRange={onChangeRange}
            title={titleFor(field.value.label)}
            scope={field.value.scope}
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
            selectionSize={scoreIssue || selectionSize}
            selectedValues={scoreIssue ? [] : getMetricValues(selectedValues, key)}
            filters={filters}
            onChangeRange={onChangeRange}
            title={titleFor(field.value.label)}
            scope={field.value.scope}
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
            fields={metricKeys}
            selected={presentedField.key}
            demand={demand}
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
          key={`${presentationResetKey}:${demand.schemaRevision}:${demand.startIndex}`}
          keys={metricKeys}
          kind="metric"
          demand={demand}
          active={active && demand.showAll}
          onDemandAction={onDemandAction}
          renderCard={(key) => {
            const cached = cachedMetricPresentations.get(key)
            return renderMetricCard(
              key,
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
        presentedField,
        retained,
      )}
    </>
  )
}
