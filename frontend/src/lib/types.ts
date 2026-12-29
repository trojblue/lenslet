import type { BuiltinSortKey } from './builtinSort'

type Mime = 'image/webp' | 'image/jpeg' | 'image/png'

export type BrowseItemPayload = {
  path: string
  name: string
  mime: Mime
  width: number
  height: number
  size: number
  has_thumbnail: boolean
  has_metadata: boolean
  hash?: string | null
  added_at?: string | null
  version?: number
  star?: StarRating | null
  notes?: string | null
  tags?: string[]
  url?: string | null
  source?: string | null
  metrics?: Record<string, number | null>
  mutable_metric_keys?: string[]
  metric_labels?: Record<string, string> | null
  categoricals?: Record<string, string> | null
  original_media?: OriginalMediaPolicy | null
}

export type OriginalMediaPolicy = {
  mode:
    | 'local_streaming'
    | 'backend_proxy_required'
    | 'browser_direct_allowed'
    | 'browser_direct_preferred_with_proxy_fallback'
    | 'unsupported'
  source_kind: 'local' | 'http' | 's3' | 'unknown'
  proxy_available: boolean
  direct_allowed_reason?: string | null
  redacted_origin?: string | null
  warnings?: string[]
}

type BrowseFolderEntryPayload = {
  name: string
  kind: 'branch' | 'leaf'
}

export type BrowseFolderPayload = {
  version: 1
  path: string
  generated_at: string
  items: BrowseItemPayload[]
  folders: BrowseFolderEntryPayload[]
  metric_keys: string[]
  categorical_keys: string[]
  total_items?: number | null
  offset?: number | null
  limit?: number | null
}

export type BrowseOrderEdit = { index: number; path: string; insert: boolean }

export type BrowseQueryRequest = {
  path: string
  recursive: boolean
  offset: number
  limit: number
  filters: FilterAST
  sort: SortSpec
  text_query?: string | null
  random_seed?: string | number | null
  derived_metric?: DerivedMetricSpec | null
  unsupported_metric_intent?: string | null
  projection: BrowseWindowProjection
  facet_fields?: BrowseFacetFields | null
  anchor_path?: string | null
  anchor_before?: number
  anchor_value?: number
  window_paths?: string[]
  order_check?: BrowseOrderEdit[]
}

export type BrowseWindowProjection = {
  metric_keys: string[]
  categorical_keys: string[]
}

export type BrowseFacetFields = {
  include_ratings?: boolean
  metric_keys: string[]
  categorical_keys: string[]
  histogram_domains?: Record<string, { min: number; max: number }>
}

export type QueryDependencyManifest = {
  fields: string[]
  metric_keys: string[]
  categorical_keys: string[]
  unknown: boolean
}

export type BrowseQueryResponse = {
  version: 1
  path: string
  generated_at: string
  generation_token: string
  order_token: string
  adjusted_order_token?: string
  request_token: string
  analysis_query_key?: string | null
  scope_total: number
  filtered_total: number
  offset: number
  limit: number
  items: BrowseItemPayload[]
  window_positions?: number[]
  folders: BrowseFolderEntryPayload[]
  metric_keys: string[]
  categorical_keys: string[]
  derived_metric_status?: DerivedMetricStatusPayload | null
  field_capabilities?: FieldCapabilitiesPayload | null
  dependency_manifest: QueryDependencyManifest
}

export type BrowseQueryPage = Omit<BrowseQueryResponse, 'items'> & {
  item_paths: string[]
  excludedRatingPath?: string
}

type DerivedMetricZStatPayload = {
  mean: number
  std: number
  count: number
}

// An image can remain open after a sort or filter moves it off the loaded page.
export type ScoreProjectionStatus = 'pending' | 'error' | 'excluded'

export type DerivedMetricStatusPayload = {
  key?: string | null
  display_name?: string | null
  status: 'none' | 'applied' | 'unavailable' | 'invalid'
  score_scope: 'none' | 'query_filtered'
  score_population_count: number
  valid_count: number
  invalid_count: number
  missing_numeric_inputs: string[]
  unavailable_categorical_inputs: string[]
  z_stats: Record<string, DerivedMetricZStatPayload>
}

type FieldCapability = {
  key: string
  raw_key: string
  kind: 'metric' | 'categorical'
  source: 'backend' | 'derived'
  availability: 'available' | 'partial' | 'unavailable'
  label?: string | null
  display: boolean
  sortable: boolean
  filterable: boolean
  numeric_formula_input: boolean
  categorical_input: boolean
}

export type FieldCapabilitiesPayload = {
  version: 1
  metrics: Record<string, FieldCapability>
  categoricals: Record<string, FieldCapability>
  display_metrics: string[]
  sortable_metrics: string[]
  filterable_metrics: string[]
  numeric_formula_inputs: string[]
  categorical_inputs: string[]
}

export type BrowseFieldCapabilitiesPayload = {
  version: 1
  path: string
  generated_at: string
  metric_keys: string[]
  categorical_keys: string[]
  field_capabilities: FieldCapabilitiesPayload
}

export type MetricHistogramFacet = {
  bins: number[]
  min: number
  max: number
  count: number
}

type MetricCategoryFacet = {
  code: number
  label: string
  population_count: number
}

type MetricFacet = {
  histogram?: MetricHistogramFacet | null
  categories: MetricCategoryFacet[]
}

type CategoricalValueFacet = {
  value: string
  population_count: number
}

type CategoricalFacet = {
  values: CategoricalValueFacet[]
}

export type BrowseFacetsPayload = {
  rating_counts?: Record<string, number> | null
  version: 1
  path: string
  generated_at: string
  analysis_query_key?: string | null
  total_items: number
  count_provenance?: {
    scope_total: number
    query_filtered_total: number
    loaded_window_total?: number | null
    source: 'backend_query' | 'scope_population' | 'loaded_window'
  } | null
  metric_keys: string[]
  categorical_keys: string[]
  metrics: Record<string, MetricFacet>
  categoricals: Record<string, CategoricalFacet>
  field_capabilities?: FieldCapabilitiesPayload | null
  dependency_manifest: QueryDependencyManifest
}

export type BrowseFolderPathsPayload = {
  paths: string[]
}

export type TableSourceColumnOption = {
  name: string
  selected: boolean
  sample_total: number
  sample_loadable: number
  sample_usable: number
  warning?: string | null
}

export type TableSourceColumnsPayload = {
  enabled: boolean
  current?: string | null
  source_column_id?: string | null
  source_publication?: string | null
  columns: TableSourceColumnOption[]
  warning?: string | null
}

export type TableSourceRefreshPayload = {
  state: 'current' | 'refreshing' | 'stale' | 'restart-required'
  generation?: string | null
  message?: string | null
}

export type TableLaunchStatusPayload = {
  source_column?: string | null
  source_column_id?: string | null
  source_publication?: string | null
  can_switch_source: boolean
  path_column?: string | null
  path_mode: string
  root_policy: string
  base_dir?: string | null
  workspace_mode?: string | null
  source_table_rows: number
  gallery_rows: number
  skipped_rows: {
    total: number
    local_disabled?: number
    local_outside_root?: number
    local_resolved_outside_root?: number
    local_missing?: number
    other?: number
  }
  media_source_kind: string
  dimension_coverage: {
    known: number
    missing: number
    total: number
  }
  dimension_cache_policy: string
  dimension_write_policy: string
  original_media_policy: OriginalMediaPolicy
  warnings: string[]
  source_refresh?: TableSourceRefreshPayload | null
}

export type LaunchSessionPayload = {
  kind: string
  loaded_from_label: string
  target_label: string
  title_label: string
  detail_label?: string | null
  copy_command?: string | null
}

export type Sidecar = {
  v: 1
  tags: string[]
  notes: string
  exif?: { width?: number; height?: number; createdAt?: string }
  hash?: string | null
  original_position?: string | null
  star?: StarRating | null
  version: number
  updated_at: string
  updated_by: string
  table_fields?: Record<string, unknown> | null
}

export type SidecarPatch = {
  base_version?: number
  set_star?: StarRating | null
  set_notes?: string
  set_tags?: string[]
  add_tags?: string[]
  remove_tags?: string[]
}

export type AcceptedEventIdentity = {
  boot_epoch: string
  event_id: number
}

export type LabelPersistenceState = {
  enabled: boolean
  boot_epoch: string
  state: 'disabled' | 'saved' | 'pending' | 'failed'
  durable_watermark: AcceptedEventIdentity
  restored_watermarks?: AcceptedEventIdentity[]
  pending_count: number
  pending_bytes: number
  max_pending_count: number
  max_pending_bytes: number
  oldest_pending_age_ms?: number | null
  error?: string | null
  failure_total: number
  deadline_breach_total: number
}

export type SidecarMutationResponse = {
  sidecar: Sidecar
  mutation_id: string
  accepted_event?: AcceptedEventIdentity | null
  persistence: 'pending' | 'saved'
  durable_watermark: AcceptedEventIdentity
}

export type ItemUpdatedEvent = {
  path: string
  version: number
  tags: string[]
  notes: string
  star: StarRating | null
  updated_at: string
  updated_by: string
  metrics?: Record<string, number | null>
  metric_labels?: Record<string, string> | null
  mutation_id: string
  changed_fields: string[]
  accepted_event?: AcceptedEventIdentity | null
  persistence?: 'pending' | 'saved'
  durable_watermark?: AcceptedEventIdentity
}

export type MetricsUpdatedEvent = {
  path: string
  version: number
  metrics: Record<string, number | null>
  metric_labels?: Record<string, string> | null
  updated_at: string
  updated_by: string
  mutation_id: string
  changed_fields: string[]
  accepted_event?: AcceptedEventIdentity | null
  persistence?: 'pending' | 'saved'
  durable_watermark?: AcceptedEventIdentity
}

export type PresenceEvent = {
  gallery_id: string
  viewing: number
  editing: number
}

export type HealthMode = 'memory' | 'table' | 'dataset' | 'storage' | 'ranking'

export type HealthResponse = {
  ok: boolean
  mode?: HealthMode
  storage_origin?: string | null
  workspace_id?: string
  can_write?: boolean
  refresh?: {
    enabled?: boolean
    note?: string | null
  }
  labels?: {
    enabled: boolean
    log?: string | null
    snapshot?: string | null
    persistence?: LabelPersistenceState | null
  }
  indexing?: {
    state: 'idle' | 'running' | 'ready' | 'error'
    scope?: string
    done?: number
    total?: number
    generation?: string
    started_at?: string
    finished_at?: string
    error?: string
  }
  presence?: {
    lifecycle_v2_enabled?: boolean
    active_clients?: number
    active_scopes?: number
    stale_pruned_total?: number
    invalid_lease_total?: number
    replay_miss_total?: number
    replay_epoch?: string
    replay_newest_event_id?: number | null
  }
  table_launch_status?: TableLaunchStatusPayload | null
  launch_session?: LaunchSessionPayload | null
}

export type BrowseSearchResultsPayload = { items: BrowseItemPayload[] }

export type EmbeddingSpec = {
  name: string
  dimension: number
  dtype: string
  metric: string
}

export type EmbeddingRejected = {
  name: string
  reason: string
}

export type EmbeddingsResponse = {
  embeddings: EmbeddingSpec[]
  rejected: EmbeddingRejected[]
}

type EmbeddingSearchQuery =
  | { kind: 'path'; path: string }
  | { kind: 'vector'; vector_b64: string }

export type EmbeddingSearchRequest = {
  embedding: string
  query: EmbeddingSearchQuery
  top_k?: number
  min_score?: number | null
}

export type EmbeddingSearchItem = BrowseItemPayload & {
  row_index: number
  score: number
}

export type EmbeddingSearchResponse = {
  embedding: string
  items: EmbeddingSearchItem[]
}

export type RefreshResponse = {
  ok: boolean
  note?: string
}

export type ImageMetadataResponse = {
  path: string
  format: 'png' | 'jpeg' | 'webp'
  meta: Record<string, unknown>
}

export type ExportComparisonOutputFormat = 'png' | 'gif'

export type ExportComparisonRequestV2 = {
  v: 2
  paths: [string, string, ...string[]]
  labels?: string[]
  embed_metadata?: boolean
  reverse_order?: boolean
  output_format?: ExportComparisonOutputFormat
  high_quality_gif?: boolean
}

export type ExportComparisonRequest = ExportComparisonRequestV2

export type ViewMode = 'grid' | 'adaptive'
export type CompareOrderMode = 'gallery' | 'selection'

export type GalleryPreferences = {
  compactCaptions: boolean
  showMagnifier: boolean
  preloadThumbnails: boolean
  viewerQuality?: 'preview' | 'original'
  autoloadImageMetadata: boolean
  compareOrderMode: CompareOrderMode
  proxyHttpOriginals: boolean
}

export type SortTerm =
  | { kind: 'builtin'; key: BuiltinSortKey; dir: 'asc' | 'desc' }
  | { kind: 'metric'; key: string; dir: 'asc' | 'desc' }

export type SortSpec = SortTerm & { thenBy?: SortTerm[] }

export type DerivedMetricNumericMissingPolicy = 'zero' | 'invalid'

export type DerivedMetricNumericTerm = {
  key: string
  weight: number
  missing: DerivedMetricNumericMissingPolicy
  zNormalize: boolean
}

export type DerivedMetricCategoricalTerm = {
  key: string
  value: string
  weight: number
}

export type DerivedMetricSpec = {
  version: 1
  id: string
  name: string
  intercept: number
  numericTerms: DerivedMetricNumericTerm[]
  categoricalTerms: DerivedMetricCategoricalTerm[]
}

export type DerivedMetricViewSpec = DerivedMetricSpec | Record<string, unknown>

export type MetricDisplayNames = Record<string, string>

export type MetricBounds = { min: number; max?: number } | { min?: number; max: number }
export type MetricFilter = MetricBounds | 'missing' | null

export type RatingClause =
  | { starsIn: { values: number[] } }
  | { starsNotIn: { values: number[] } }

export type FilterClause =
  | RatingClause
  | { nameContains: { value: string } }
  | { nameNotContains: { value: string } }
  | { notesContains: { value: string } }
  | { notesNotContains: { value: string } }
  | { urlContains: { value: string } }
  | { urlNotContains: { value: string } }
  | { dateRange: { from?: string; to?: string } }
  | { widthCompare: { op: '<' | '<=' | '>' | '>='; value: number } }
  | { heightCompare: { op: '<' | '<=' | '>' | '>='; value: number } }
  | { metricRange: { key: string } & MetricBounds }
  | { metricMissing: { key: string } }
  | { categoricalIn: { key: string; values: string[] } }

export type FilterAST = {
  and: FilterClause[]
}

export type ViewState = {
  filters: FilterAST
  sort: SortSpec
  selectedMetric?: string
  selectedCategorical?: string
  derivedMetric?: DerivedMetricViewSpec | null
}

type ViewPool = { kind: 'folder'; path: string }

export type SavedView = {
  id: string
  name: string
  pool: ViewPool
  query?: string
  randomSeed?: number
  view: ViewState
}

export type ViewsPayload = {
  version: number
  views: SavedView[]
}

export type ContextMenuAnchor = { x: number; y: number } | { trigger: HTMLButtonElement }
export type OpenFolderActions = (path: string, anchor: ContextMenuAnchor, clippedLabel?: string) => void

export type ContextMenuState =
  | { kind: 'tree'; anchor: ContextMenuAnchor; payload: { path: string; clippedLabel?: string } }
  | { kind: 'grid'; anchor: ContextMenuAnchor; payload: { paths: string[]; triggerPath?: string } }
  | { kind: 'viewer'; anchor: ContextMenuAnchor; payload: { paths: [string] } }

export type ViewerPosition = { current: number; total: number; previousOrder?: boolean } | 'outside' | null
export type StarRating = 0 | 1 | 2 | 3 | 4 | 5 | null
