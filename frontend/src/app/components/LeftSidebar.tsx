import SmartFolders, { type SmartFolderControls } from './SmartFolders'
import { Calculator, ChartColumn, Folder } from 'lucide-react'
import FolderTree from '../../features/folders/FolderTree'
import DerivedScorePanel from '../../features/metrics/DerivedScorePanel'
import MetricsPanel from '../../features/metrics/MetricsPanel'
import type {
  DerivedMetricSpec,
  FilterAST,
  BrowseFacetsPayload,
  BrowseFacetFields,
  BrowseFolderPayload,
  BrowseItemPayload,
  MetricFilter,
  MetricDisplayNames,
  OpenFolderActions,
} from '../../lib/types'
import type { DerivedMetricEvaluation } from '../../features/metrics/model/derivedMetric'
import type { Histogram } from '../../features/metrics/model/histogram'
import type {
  FacetFieldQueryStates,
  FacetQueryState,
  FacetResultKey,
  FacetSchemaRequest,
  FacetSelection,
} from '../../features/metrics/model/facetPresentation'
import type {
  MetricsFacetDemand,
  MetricsFacetDemandAction,
} from '../../features/metrics/model/facetDemand'
import ThemeSettingsMenu, { type GallerySettings } from '../../shared/ui/ThemeSettingsMenu'
import type { LeftTool } from '../layout/sidebarLayout'

type LeftSidebarProps = {
  visible: boolean
  leftTool: LeftTool
  contentOpen: boolean
  onToolChange: (tool: LeftTool) => void
  smartFolders: SmartFolderControls
  canSaveView: boolean
  hasSelection: boolean
  resultCount: number | null
  current: string
  data?: BrowseFolderPayload
  initialRootCount?: number
  onOpenFolder: (path: string) => void
  onOpenFolderActions: OpenFolderActions
  folderMenuPath?: string
  onPullRefreshFolders?: () => Promise<void>
  items: BrowseItemPayload[]
  filteredItems: BrowseItemPayload[]
  metricKeys: string[]
  categoricalKeys: string[]
  metricDisplayNames?: MetricDisplayNames | null
  metricsFacets?: BrowseFacetsPayload | null
  metricsFilteredFacets?: BrowseFacetsPayload | null
  metricsFacetsState?: FacetQueryState
  metricsSchema?: FacetSchemaRequest
  metricsFacetFieldStates?: FacetFieldQueryStates
  onRetryMetrics?: () => void
  metricsPopulationItemsComplete?: boolean
  metricsFilteredItemsComplete?: boolean
  metricsPresentationResetKey: string
  metricsResultKey: FacetResultKey
  derivedPresentationResetKey: string
  derivedDraftResetKey: string
  derivedMetric: DerivedMetricEvaluation
  appliedScoreHistogram?: Histogram | null
  derivedRankDisabledReason?: string | null
  sortedByScore: boolean
  derivedMetricBackendAuthoritative?: boolean
  metricsSelection?: FacetSelection
  selectedMetric?: string
  metricsFacetDemand: MetricsFacetDemand
  onSelectMetric: (key: string) => void
  onApplyDerivedMetric: (spec: DerivedMetricSpec | null) => void
  onRankByDerivedMetric: (spec: DerivedMetricSpec) => void
  filters: FilterAST
  onChangeRange: (key: string, range: MetricFilter) => void
  onChangeCategoricalValues: (key: string, values: string[] | null) => void
  onChangeFilters: (filters: FilterAST) => void
  onMetricsFacetDemandAction: (action: MetricsFacetDemandAction) => void
  onDerivedFacetFieldsChange?: (fields: BrowseFacetFields) => void
  settings: GallerySettings
}

const ROOTS = [{ label: 'All images', path: '/' }]
function setInert(element: HTMLDivElement | null, inert: boolean): void {
  element?.toggleAttribute('inert', inert)
}

export default function LeftSidebar({
  visible,
  leftTool,
  contentOpen,
  onToolChange,
  smartFolders,
  canSaveView,
  hasSelection,
  resultCount,
  current,
  data,
  initialRootCount,
  onOpenFolder,
  onOpenFolderActions,
  folderMenuPath,
  onPullRefreshFolders,
  items,
  filteredItems,
  metricKeys,
  categoricalKeys,
  metricDisplayNames,
  metricsFacets,
  metricsFilteredFacets,
  metricsFacetsState = 'settled',
  metricsSchema,
  metricsFacetFieldStates,
  onRetryMetrics,
  metricsPopulationItemsComplete,
  metricsFilteredItemsComplete,
  metricsPresentationResetKey,
  metricsResultKey,
  derivedPresentationResetKey,
  derivedDraftResetKey,
  derivedMetric,
  appliedScoreHistogram,
  derivedRankDisabledReason,
  sortedByScore,
  derivedMetricBackendAuthoritative = false,
  metricsSelection,
  selectedMetric,
  metricsFacetDemand,
  onSelectMetric,
  onApplyDerivedMetric,
  onRankByDerivedMetric,
  filters,
  onChangeRange,
  onChangeCategoricalValues,
  onChangeFilters,
  onMetricsFacetDemandAction,
  onDerivedFacetFieldsChange,
  settings,
}: LeftSidebarProps): JSX.Element {
  const metricsActive = visible && contentOpen && leftTool === 'metrics'
  const derivedActive = visible && contentOpen && leftTool === 'derived'
  return (
    <div
      className="app-left-panel col-start-1 row-start-2 relative border-r border-border bg-panel overflow-visible"
      data-left-content-open={contentOpen ? 'true' : 'false'}
      data-left-rail-visible={visible ? 'true' : 'false'}
      hidden={!visible}
      aria-hidden={!visible || undefined}
      ref={(element) => setInert(element, !visible)}
    >
      <div className="tool-rail" role="group" aria-label="Gallery tools">
        <button
          className="rail-button"
          title="Folders"
          aria-label="Folders"
          aria-pressed={contentOpen && leftTool === 'folders'}
          onClick={() => onToolChange('folders')}
        >
          <Folder size={20} strokeWidth={1.8} aria-hidden />
        </button>
        <button
          className="rail-button"
          title="Metrics and filters"
          aria-label="Metrics and Filters"
          aria-pressed={contentOpen && leftTool === 'metrics'}
          onClick={() => onToolChange('metrics')}
        >
          <ChartColumn size={20} strokeWidth={1.8} aria-hidden />
        </button>
        <button
          className="rail-button"
          title="Derived score"
          aria-label="Derived Score"
          aria-pressed={contentOpen && leftTool === 'derived'}
          onClick={() => onToolChange('derived')}
        >
          <Calculator size={20} strokeWidth={1.8} aria-hidden="true" />
        </button>
        <div className="flex-1" />
        <a
          className="rail-button"
          href="https://github.com/trojblue/lenslet"
          title="Lenslet on GitHub"
          aria-label="Lenslet on GitHub"
          target="_blank"
          rel="noreferrer"
        >
          <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M12 .5C5.73.5.5 5.74.5 12.02c0 5.1 3.29 9.42 7.86 10.95.58.11.79-.25.79-.56v-2.17c-3.2.7-3.88-1.55-3.88-1.55-.53-1.35-1.29-1.71-1.29-1.71-1.05-.72.08-.71.08-.71 1.16.08 1.78 1.2 1.78 1.2 1.03 1.77 2.71 1.26 3.37.96.1-.75.4-1.26.73-1.55-2.55-.29-5.23-1.29-5.23-5.74 0-1.27.45-2.31 1.19-3.13-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.19.92-.26 1.91-.39 2.89-.39.98 0 1.97.13 2.89.39 2.2-1.5 3.18-1.19 3.18-1.19.63 1.59.23 2.76.11 3.05.74.82 1.19 1.86 1.19 3.13 0 4.46-2.69 5.45-5.25 5.73.41.36.78 1.07.78 2.16v3.2c0 .31.21.67.8.56 4.56-1.53 7.85-5.85 7.85-10.95C23.5 5.74 18.27.5 12 .5z" />
          </svg>
        </a>
        <ThemeSettingsMenu {...settings} placement="sidebar" />
      </div>
      <div
        className="ml-12 h-full overflow-hidden"
        hidden={!contentOpen}
        aria-hidden={!contentOpen || undefined}
        ref={(element) => setInert(element, !contentOpen)}
      >
        <div
          className="h-full flex flex-col"
          hidden={leftTool !== 'folders'}
          aria-hidden={leftTool !== 'folders' || undefined}
          ref={(element) => setInert(element, leftTool !== 'folders')}
          data-left-tool-panel="folders"
        >
          <SmartFolders
            controls={smartFolders}
            canCreate={canSaveView}
            hasSelection={hasSelection}
            resultCount={resultCount}
          />
          <FolderTree
            active={visible && contentOpen && leftTool === 'folders'}
            current={current}
            roots={ROOTS}
            data={data}
            initialRootCount={initialRootCount}
            onOpen={onOpenFolder}
            onPullRefresh={onPullRefreshFolders}
            onOpenActions={onOpenFolderActions}
            menuPath={folderMenuPath}
            className="flex-1 min-h-0 overflow-auto scrollbar-thin"
          />
        </div>
        <div
          className="h-full"
          hidden={leftTool !== 'metrics'}
          aria-hidden={leftTool !== 'metrics' || undefined}
          ref={(element) => setInert(element, leftTool !== 'metrics')}
          data-left-tool-panel="metrics"
        >
          <MetricsPanel
            active={metricsActive}
            validScoreKey={derivedMetric.status === 'valid' ? derivedMetric.key : null}
            resultCount={resultCount}
            folder={current}
            schemaRequest={metricsSchema}
            items={items}
            filteredItems={filteredItems}
            metricKeys={metricKeys}
            categoricalKeys={categoricalKeys}
            metricDisplayNames={metricDisplayNames}
            facets={metricsFacets}
            facetsState={metricsFacetsState}
            facetFieldStates={metricsFacetFieldStates}
            onRetry={onRetryMetrics}
            populationItemsComplete={metricsPopulationItemsComplete}
            filteredItemsComplete={metricsFilteredItemsComplete}
            selection={metricsSelection}
            selectedMetric={selectedMetric}
            filteredFacets={metricsFilteredFacets}
            facetDemand={metricsFacetDemand}
            presentationResetKey={metricsPresentationResetKey}
            resultKey={metricsResultKey}
            onSelectMetric={onSelectMetric}
            filters={filters}
            onChangeRange={onChangeRange}
            onChangeCategoricalValues={onChangeCategoricalValues}
            onChangeFilters={onChangeFilters}
            onFacetDemandAction={onMetricsFacetDemandAction}
          />
        </div>
        <div
          className="h-full"
          hidden={leftTool !== 'derived'}
          aria-hidden={leftTool !== 'derived' || undefined}
          ref={(element) => setInert(element, leftTool !== 'derived')}
          data-left-tool-panel="derived"
        >
          <DerivedScorePanel
            active={derivedActive}
            items={derivedMetricBackendAuthoritative ? items : derivedMetric.items}
            metricKeys={metricKeys}
            categoricalKeys={categoricalKeys}
            metricDisplayNames={metricDisplayNames}
            facets={metricsFacets}
            facetsState={metricsFacetsState}
            facetFieldStates={metricsFacetFieldStates}
            onRetry={onRetryMetrics}
            populationItemsComplete={metricsPopulationItemsComplete}
            presentationResetKey={derivedPresentationResetKey}
            resultKey={metricsResultKey.score}
            draftResetKey={derivedDraftResetKey}
            derivedMetric={derivedMetric}
            appliedScoreHistogram={appliedScoreHistogram}
            backendAuthoritative={derivedMetricBackendAuthoritative}
            rankDisabledReason={derivedRankDisabledReason}
            sortedByScore={sortedByScore}
            onApplyDerivedMetric={onApplyDerivedMetric}
            onRankByDerivedMetric={onRankByDerivedMetric}
            onFacetFieldsChange={onDerivedFacetFieldsChange}
          />
        </div>
      </div>
    </div>
  )
}
