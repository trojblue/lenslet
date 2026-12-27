import './metrics.css'
import { useMemo, useRef } from 'react'
import type { FilterAST, BrowseFacetsPayload, BrowseItemPayload, MetricBounds, MetricDisplayNames } from '../../lib/types'
import { useDelayedVisibility } from '../../shared/hooks/useDelayedVisibility'
import { LAZY_SURFACE_LOADING_COPY_DELAY_MS } from '../../shared/ui/lazySurface'
import AttributesPanel from './components/AttributesPanel'
import { folderContains } from '../../lib/paths'
import CategoricalPanel from './components/CategoricalPanel'
import { FacetRetryButton } from './components/FacetHeading'
import MetricRangePanel from './components/MetricRangePanel'
import { collectMetricValuesByKey } from './model/metricValues'
import {
  facetFieldQueryState,
  useFacetFieldPresentation,
  usePrepaintEffect,
  type FacetFieldQueryStates,
  type FacetGroup,
  type FacetQueryState,
  type FacetSchemaRequest,
  type FacetSelection,
} from './model/facetPresentation'
import type {
  MetricsFacetDemand,
  MetricsFacetDemandAction,
} from './model/facetDemand'
import { resolveMetricsFacetFields } from './model/facetDemand'
import { revealFocusedField } from './model/fieldNavigation'

interface MetricsPanelProps {
  active?: boolean
  folder?: string
  schemaRequest?: FacetSchemaRequest
  items: BrowseItemPayload[]
  filteredItems: BrowseItemPayload[]
  metricKeys: string[]
  categoricalKeys: string[]
  metricDisplayNames?: MetricDisplayNames | null
  facets?: BrowseFacetsPayload | null
  filteredFacets?: BrowseFacetsPayload | null
  facetsState?: FacetQueryState
  facetFieldStates?: FacetFieldQueryStates
  onRetry?: () => void
  populationItemsComplete?: boolean
  filteredItemsComplete?: boolean
  selectedItems?: FacetSelection
  selectedMetric?: string
  facetDemand: MetricsFacetDemand
  presentationResetKey?: string
  onSelectMetric: (key: string) => void
  filters: FilterAST
  onChangeRange: (key: string, range: MetricBounds | null) => void
  onChangeCategoricalValues: (key: string, values: string[] | null) => void
  onChangeFilters: (filters: FilterAST) => void
  onFacetDemandAction: (action: MetricsFacetDemandAction) => void
}

function usePanelPosition(retrying: boolean) {
  const panel = useRef<HTMLDivElement>(null)
  const attributesTop = useRef<number>()
  usePrepaintEffect(() => {
    const before = attributesTop.current
    const root = panel.current
    if (!root || (!retrying && before == null)) return
    const attributes = root.querySelector<HTMLElement>('[data-attributes-card]')
    attributesTop.current = retrying ? attributes?.offsetTop : undefined
    // A reviewer may start typing in Attributes during the retry. Keep the
    // focused input under the cursor when the charts return above it.
    if (before != null && attributes?.contains(document.activeElement)) {
      root.scrollTop += attributes.offsetTop - before
    }
  }, [retrying])
  return panel
}

export default function MetricsPanel({
  active = true,
  folder,
  schemaRequest,
  items,
  filteredItems,
  metricKeys,
  categoricalKeys,
  metricDisplayNames,
  facets = null,
  filteredFacets = null,
  facetsState = 'settled',
  facetFieldStates,
  onRetry,
  populationItemsComplete = true,
  filteredItemsComplete = true,
  selectedItems: selection,
  selectedMetric,
  facetDemand,
  presentationResetKey = 'default',
  onSelectMetric,
  filters,
  onChangeRange,
  onChangeCategoricalValues,
  onChangeFilters,
  onFacetDemandAction,
}: MetricsPanelProps) {
  const panel = usePanelPosition(schemaRequest?.state === 'error' && schemaRequest.retrying)
  const selectedItems = Array.isArray(selection) ? selection : undefined
  // The marker follows the displayed photo, including a peer update from
  // another run. The histogram still describes the open folder.
  const populationFolder = folder && selectedItems?.length === 1 && !folderContains(folder)(selectedItems[0].path)
    ? folder : undefined
  const selectionSize = Array.isArray(selection) ? selection.length : selection
  const waitingForFields = schemaRequest?.state === 'pending'
  const showLoading = useDelayedVisibility(active && waitingForFields, LAZY_SURFACE_LOADING_COPY_DELAY_MS)
  const selectedValuesByKey = useMemo(() => (
    active && selectedItems?.length ? collectMetricValuesByKey(selectedItems, metricKeys) : null
  ), [active, selectedItems, metricKeys])
  const requestedFacetFields = useMemo(() => resolveMetricsFacetFields(
    facetDemand,
    selectedMetric,
    metricKeys,
    categoricalKeys,
  ), [categoricalKeys, facetDemand, metricKeys, selectedMetric])
  // A single request can serve both sections. Offer one action at the first
  // failed group and retain it alongside its messages until retry settles.
  const failed = (kind: FacetGroup, keys: string[]) => keys.some(
    (key) => facetFieldQueryState(facetFieldStates, kind, key, facetsState) === 'error',
  )
  const { presentation, retained } = useFacetFieldPresentation({
    key: 'retry',
    state: !active || facetsState === 'pending' ? 'pending' : 'ready',
    value: populationItemsComplete && filteredItemsComplete ? null
      : failed('metrics', requestedFacetFields.metric_keys) ? 'metrics'
        : failed('categoricals', requestedFacetFields.categorical_keys) ? 'categoricals' : null,
  }, presentationResetKey)
  const retry = onRetry ? { run: onRetry, retained, retrying: facetFieldStates?.retrying } : undefined
  // With no schema there is no presentation to retain. Mount both field
  // panels only once they can request a real key, even when hidden.
  const categoricalPanel = categoricalKeys.length > 0 && (
    <CategoricalPanel
      active={active}
      populationFolder={metricKeys.length ? undefined : populationFolder}
      items={items}
      filteredItems={filteredItems}
      categoricalKeys={categoricalKeys}
      facets={facets}
      filteredFacets={filteredFacets}
      facetsState={facetsState}
      facetFieldStates={facetFieldStates}
      retry={presentation.value === 'categoricals' ? retry : undefined}
      populationItemsComplete={populationItemsComplete}
      filteredItemsComplete={filteredItemsComplete}
      selectedItems={selectedItems}
      selectionSize={selectionSize}
      filters={filters}
      demand={facetDemand.categorical}
      presentationResetKey={presentationResetKey}
      onChangeValues={onChangeCategoricalValues}
      onDemandAction={onFacetDemandAction}
    />
  )

  return (
    <div
      ref={panel}
      tabIndex={-1}
      onFocusCapture={(event) => revealFocusedField(event.target)}
      aria-busy={waitingForFields || undefined}
      className="h-full flex flex-col gap-2 p-2 overflow-auto scrollbar-thin"
      data-metrics-panel
      data-presentation-reset-key={presentationResetKey}
      data-metric-field-schema={JSON.stringify(metricKeys)}
      data-categorical-field-schema={JSON.stringify(categoricalKeys)}
      data-requested-metric-fields={JSON.stringify(requestedFacetFields.metric_keys)}
      data-requested-categorical-fields={JSON.stringify(requestedFacetFields.categorical_keys)}
    >
      {waitingForFields && showLoading && <p role="status" className="text-muted">Loading fields…</p>}
      {schemaRequest?.state === 'error' && (
        <div className="facet-heading flex items-center gap-1">
          <span role="status" className="mr-auto text-xs">Could not load fields.</span>
          <FacetRetryButton
            retry={{ run: schemaRequest.retry, retrying: schemaRequest.retrying }}
            target={panel}
            label="Retry loading fields"
          />
        </div>
      )}
      {metricKeys.length > 0 && (
        <MetricRangePanel
          active={active}
          populationFolder={populationFolder}
          items={items}
          filteredItems={filteredItems}
          metricKeys={metricKeys}
          metricDisplayNames={metricDisplayNames}
          facets={facets}
          filteredFacets={filteredFacets}
          facetsState={facetsState}
          facetFieldStates={facetFieldStates}
          retry={presentation.value === 'metrics' ? retry : undefined}
          populationItemsComplete={populationItemsComplete}
          filteredItemsComplete={filteredItemsComplete}
          selectedItems={selectedItems}
          selectionSize={selectionSize}
          selectedValuesByKey={selectedValuesByKey}
          selectedMetric={selectedMetric}
          demand={facetDemand.metric}
          presentationResetKey={presentationResetKey}
          onSelectMetric={onSelectMetric}
          filters={filters}
          onChangeRange={onChangeRange}
          onDemandAction={onFacetDemandAction}
        />
      )}
      {categoricalPanel}
      <AttributesPanel hidden={waitingForFields} filters={filters} onChangeFilters={onChangeFilters} />
    </div>
  )
}
