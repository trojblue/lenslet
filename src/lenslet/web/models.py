from __future__ import annotations

import math
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, JsonValue, field_validator, model_validator

from ..browse.query import (
    DERIVED_METRIC_ID_RE,
    DERIVED_METRIC_PREFIX,
    BrowseFolderKind,
    BuiltinSortKey,
    derived_metric_key,
    parse_query_date_bound,
)
from ..media_policy import MediaSourceKind, OriginalMediaPolicyMode
from ..storage.image_media import ImageMime

JsonObject = dict[str, Any]
ExportComparisonOutputFormat = Literal["png", "gif"]
StarRating = Annotated[int, Field(ge=0, le=5, strict=True)]
BrowseQuerySortDirection = Literal["asc", "desc"]
BrowseQueryCompareOp = Literal["<", "<=", ">", ">="]
DerivedMetricNumericMissingPolicy = Literal["zero", "invalid"]
BROWSE_QUERY_DEFAULT_LIMIT = 1000
BROWSE_QUERY_MAX_LIMIT = BROWSE_QUERY_DEFAULT_LIMIT
BROWSE_PROJECTION_MAX_METRICS = 64
BROWSE_PROJECTION_MAX_CATEGORICALS = 32
BROWSE_FACET_MAX_FIELDS = 24


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class BrowseItemPayload(BaseModel):
    path: str
    name: str
    mime: ImageMime
    width: int
    height: int
    size: int
    has_thumbnail: bool = True  # Always true in memory mode
    has_metadata: bool = True   # Always true in memory mode
    hash: str | None = None
    added_at: str | None = None
    version: int = 1
    star: StarRating | None = None
    notes: str | None = None
    tags: list[str] = Field(default_factory=list)
    url: str | None = None
    source: str | None = None
    metrics: dict[str, float] | None = None
    mutable_metric_keys: list[str] = Field(default_factory=list)
    metric_labels: dict[str, str] | None = None
    categoricals: dict[str, str] | None = None
    original_media: "OriginalMediaPolicyPayload | None" = None


class OriginalMediaPolicyPayload(BaseModel):
    mode: OriginalMediaPolicyMode
    source_kind: MediaSourceKind
    proxy_available: bool
    direct_allowed_reason: str | None = None
    redacted_origin: str | None = None
    warnings: list[str] = Field(default_factory=list)


class BrowseFolderEntryPayload(BaseModel):
    name: str
    kind: BrowseFolderKind = "branch"


class BrowseFolderPayload(BaseModel):
    version: int = 1
    path: str
    generated_at: str
    items: list[BrowseItemPayload] = Field(default_factory=list)
    folders: list[BrowseFolderEntryPayload] = Field(default_factory=list)
    metric_keys: list[str] = Field(default_factory=list)
    categorical_keys: list[str] = Field(default_factory=list)
    total_items: int | None = None
    offset: int | None = None
    limit: int | None = None


class BrowseQueryStarsValuesPayload(StrictModel):
    values: list[StarRating] = Field(default_factory=list)


class BrowseQueryTextPayload(StrictModel):
    value: str


class BrowseQueryDateRangePayload(StrictModel):
    from_: str | None = Field(default=None, alias="from")
    to: str | None = None

    @field_validator("from_", "to")
    @classmethod
    def validate_parseable_date_bound(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return value
        try:
            parse_query_date_bound(value, as_end=False)
        except (TypeError, ValueError) as exc:
            raise ValueError("date range bounds must be parseable dates") from exc
        return value


class BrowseQueryNumberComparePayload(StrictModel):
    op: BrowseQueryCompareOp
    value: float

    @field_validator("value")
    @classmethod
    def validate_finite_value(cls, value: float) -> float:
        if not math.isfinite(value):
            raise ValueError("value must be finite")
        return value


class BrowseQueryMetricRangePayload(StrictModel):
    model_config = ConfigDict(
        strict=True,
        allow_inf_nan=False,
        json_schema_extra={"anyOf": [{"required": ["min"]}, {"required": ["max"]}]},
    )

    key: str
    min: float | None = Field(default_factory=lambda: None, exclude_if=lambda value: value is None)
    max: float | None = Field(default_factory=lambda: None, exclude_if=lambda value: value is None)

    @field_validator("min", "max", mode="before", json_schema_input_type=float)
    @classmethod
    def reject_null_bound(cls, value: object) -> object:
        if value is None:
            raise ValueError("omit an unused metric bound")
        return value

    @model_validator(mode="after")
    def validate_bounds(self) -> "BrowseQueryMetricRangePayload":
        if self.min is None and self.max is None:
            raise ValueError("metric range requires a minimum or maximum")
        if self.min is not None and self.max is not None and self.min > self.max:
            raise ValueError("metric range min must be less than or equal to max")
        if not self.key.strip():
            raise ValueError("metric range key must be non-empty")
        return self


class BrowseQueryMetricMissingPayload(StrictModel):
    key: str = Field(strict=True, pattern=r"\S")


class BrowseQueryCategoricalInPayload(StrictModel):
    key: str
    values: list[str] = Field(default_factory=list)

    @field_validator("key")
    @classmethod
    def validate_key(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("categorical filter key must be non-empty")
        return value


class BrowseQueryStarsInClausePayload(StrictModel):
    starsIn: BrowseQueryStarsValuesPayload


class BrowseQueryStarsNotInClausePayload(StrictModel):
    starsNotIn: BrowseQueryStarsValuesPayload


class BrowseQueryNameContainsClausePayload(StrictModel):
    nameContains: BrowseQueryTextPayload


class BrowseQueryNameNotContainsClausePayload(StrictModel):
    nameNotContains: BrowseQueryTextPayload


class BrowseQueryNotesContainsClausePayload(StrictModel):
    notesContains: BrowseQueryTextPayload


class BrowseQueryNotesNotContainsClausePayload(StrictModel):
    notesNotContains: BrowseQueryTextPayload


class BrowseQueryUrlContainsClausePayload(StrictModel):
    urlContains: BrowseQueryTextPayload


class BrowseQueryUrlNotContainsClausePayload(StrictModel):
    urlNotContains: BrowseQueryTextPayload


class BrowseQueryDateRangeClausePayload(StrictModel):
    dateRange: BrowseQueryDateRangePayload


class BrowseQueryWidthCompareClausePayload(StrictModel):
    widthCompare: BrowseQueryNumberComparePayload


class BrowseQueryHeightCompareClausePayload(StrictModel):
    heightCompare: BrowseQueryNumberComparePayload


class BrowseQueryMetricRangeClausePayload(StrictModel):
    metricRange: BrowseQueryMetricRangePayload


class BrowseQueryMetricMissingClausePayload(StrictModel):
    metricMissing: BrowseQueryMetricMissingPayload


class BrowseQueryCategoricalInClausePayload(StrictModel):
    categoricalIn: BrowseQueryCategoricalInPayload


BrowseQueryFilterClausePayload = (
    BrowseQueryStarsInClausePayload
    | BrowseQueryStarsNotInClausePayload
    | BrowseQueryNameContainsClausePayload
    | BrowseQueryNameNotContainsClausePayload
    | BrowseQueryNotesContainsClausePayload
    | BrowseQueryNotesNotContainsClausePayload
    | BrowseQueryUrlContainsClausePayload
    | BrowseQueryUrlNotContainsClausePayload
    | BrowseQueryDateRangeClausePayload
    | BrowseQueryWidthCompareClausePayload
    | BrowseQueryHeightCompareClausePayload
    | BrowseQueryMetricRangeClausePayload
    | BrowseQueryMetricMissingClausePayload
    | BrowseQueryCategoricalInClausePayload
)


class BrowseQueryFilterAstPayload(StrictModel):
    and_: list[BrowseQueryFilterClausePayload] = Field(default_factory=list, alias="and")


class BrowseQuerySortTermPayload(StrictModel):
    kind: Literal["builtin", "metric"]
    key: str
    dir: BrowseQuerySortDirection


class _BrowseQuerySortPayload(BrowseQuerySortTermPayload):
    then_by: list[BrowseQuerySortTermPayload] = Field(
        default_factory=list, alias="thenBy", min_length=1, max_length=3,
        strict=True, exclude_if=lambda terms: not terms,
    )

    @model_validator(mode="after")
    def validate_terms(self) -> "_BrowseQuerySortPayload":
        if not self.then_by:
            return self
        if "dir" not in self.model_fields_set:
            raise ValueError("specify a direction for every sort field")
        seen: set[tuple[str, str]] = set()
        for term in (self, *self.then_by):
            if term.kind == "builtin" and term.key != "rating":
                raise ValueError("only star rating and metrics can be sorted together")
            if not term.key or term.key != term.key.strip():
                raise ValueError("sort keys must be non-empty and trimmed")
            identity = (term.kind, term.key)
            if identity in seen:
                raise ValueError("sort fields must be unique")
            seen.add(identity)
        return self


class BrowseQueryBuiltinSortPayload(_BrowseQuerySortPayload):
    kind: Literal["builtin"]
    key: BuiltinSortKey
    dir: BrowseQuerySortDirection = "desc"


class BrowseQueryMetricSortPayload(_BrowseQuerySortPayload):
    kind: Literal["metric"]
    dir: BrowseQuerySortDirection = "asc"

    @field_validator("key")
    @classmethod
    def validate_key(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("metric sort key must be non-empty")
        return value


BrowseQuerySortPayload = BrowseQueryBuiltinSortPayload | BrowseQueryMetricSortPayload


class BrowseQueryDerivedMetricNumericTermPayload(StrictModel):
    key: str
    weight: float
    missing: DerivedMetricNumericMissingPolicy
    z_normalize: bool = Field(default=False, alias="zNormalize")

    @field_validator("key")
    @classmethod
    def validate_key(cls, value: str) -> str:
        key = value.strip()
        if not key:
            raise ValueError("derived metric numeric term key must be non-empty")
        if key.startswith(DERIVED_METRIC_PREFIX):
            raise ValueError("derived metric numeric term key cannot be another derived metric")
        return value

    @field_validator("weight")
    @classmethod
    def validate_weight(cls, value: float) -> float:
        if not math.isfinite(value):
            raise ValueError("derived metric numeric term weight must be finite")
        return value


class BrowseQueryDerivedMetricCategoricalTermPayload(StrictModel):
    key: str
    value: str
    weight: float

    @field_validator("key")
    @classmethod
    def validate_key(cls, value: str) -> str:
        key = value.strip()
        if not key:
            raise ValueError("derived metric categorical term key must be non-empty")
        if key.startswith(DERIVED_METRIC_PREFIX):
            raise ValueError("derived metric categorical term key cannot be another derived metric")
        return value

    @field_validator("value")
    @classmethod
    def validate_value(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("derived metric categorical term value must be non-empty")
        return value

    @field_validator("weight")
    @classmethod
    def validate_weight(cls, value: float) -> float:
        if not math.isfinite(value):
            raise ValueError("derived metric categorical term weight must be finite")
        return value


class BrowseQueryDerivedMetricPayload(StrictModel):
    version: Literal[1]
    id: str
    name: str
    intercept: float
    numeric_terms: list[BrowseQueryDerivedMetricNumericTermPayload] = Field(default_factory=list, alias="numericTerms")
    categorical_terms: list[BrowseQueryDerivedMetricCategoricalTermPayload] = Field(
        default_factory=list,
        alias="categoricalTerms",
    )

    @field_validator("id")
    @classmethod
    def validate_id(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("derived metric id must be non-empty")
        return value

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("derived metric name must be non-empty")
        return value

    @field_validator("intercept")
    @classmethod
    def validate_intercept(cls, value: float) -> float:
        if not math.isfinite(value):
            raise ValueError("derived metric intercept must be finite")
        return value


class BrowseQueryProjectionPayload(StrictModel):
    metric_keys: list[str] = Field(default_factory=list, max_length=BROWSE_PROJECTION_MAX_METRICS)
    categorical_keys: list[str] = Field(
        default_factory=list,
        max_length=BROWSE_PROJECTION_MAX_CATEGORICALS,
    )

    @field_validator("metric_keys", "categorical_keys")
    @classmethod
    def validate_keys(cls, values: list[str]) -> list[str]:
        normalized = [value.strip() for value in values]
        if any(not value for value in normalized):
            raise ValueError("projection keys must be non-empty")
        if len(set(normalized)) != len(normalized):
            raise ValueError("projection keys must be unique")
        return sorted(normalized)


class HistogramDomainPayload(StrictModel):
    model_config = ConfigDict(strict=True, allow_inf_nan=False)

    min: float
    max: float

    @model_validator(mode="after")
    def validate_bounds(self) -> "HistogramDomainPayload":
        if self.min > self.max:
            raise ValueError("histogram minimum must be less than or equal to maximum")
        return self


class BrowseFacetFieldsPayload(StrictModel):
    include_ratings: bool = False
    metric_keys: list[str] = Field(default_factory=list)
    categorical_keys: list[str] = Field(default_factory=list)
    histogram_domains: dict[str, HistogramDomainPayload] = Field(
        default_factory=dict, max_length=BROWSE_FACET_MAX_FIELDS,
    )

    @field_validator("metric_keys", "categorical_keys")
    @classmethod
    def validate_keys(cls, values: list[str]) -> list[str]:
        normalized = [value.strip() for value in values]
        if any(not value for value in normalized):
            raise ValueError("facet field keys must be non-empty")
        if len(set(normalized)) != len(normalized):
            raise ValueError("facet field keys must be unique")
        return sorted(normalized)

    @model_validator(mode="after")
    def validate_field_count(self) -> "BrowseFacetFieldsPayload":
        if len(self.metric_keys) + len(self.categorical_keys) > BROWSE_FACET_MAX_FIELDS:
            raise ValueError(f"facet field batches may contain at most {BROWSE_FACET_MAX_FIELDS} fields")
        if self.histogram_domains.keys() - set(self.metric_keys):
            raise ValueError("histogram domains must refer to requested metric fields")
        return self


class BrowseOrderEdit(StrictModel):
    index: int = Field(strict=True, ge=0)
    path: str = Field(min_length=1)
    insert: bool = Field(strict=True)


class BrowseQueryRequest(StrictModel):
    path: str = "/"
    recursive: bool = False
    offset: int = Field(0, ge=0)
    limit: int = Field(BROWSE_QUERY_DEFAULT_LIMIT, gt=0, le=BROWSE_QUERY_MAX_LIMIT)
    filters: BrowseQueryFilterAstPayload = Field(default_factory=BrowseQueryFilterAstPayload)
    sort: BrowseQuerySortPayload = Field(
        default_factory=lambda: BrowseQueryBuiltinSortPayload(kind="builtin", key="added", dir="desc")
    )
    text_query: str | None = None
    random_seed: str | int | None = None
    derived_metric: BrowseQueryDerivedMetricPayload | None = None
    unsupported_metric_intent: str | None = None
    projection: BrowseQueryProjectionPayload = Field(default_factory=BrowseQueryProjectionPayload)
    facet_fields: BrowseFacetFieldsPayload | None = None
    anchor_path: str | None = None
    anchor_before: int | None = Field(None, strict=True, ge=0)
    anchor_value: float | None = Field(None, strict=True, allow_inf_nan=False)
    window_paths: list[str] | None = Field(None, min_length=1, max_length=BROWSE_QUERY_MAX_LIMIT)
    order_check: list[BrowseOrderEdit] | None = Field(None, min_length=1, max_length=BROWSE_QUERY_MAX_LIMIT)

    @model_validator(mode="after")
    def validate_derived_sort(self) -> "BrowseQueryRequest":
        for term in (self.sort, *self.sort.then_by):
            if not term.key.startswith(DERIVED_METRIC_PREFIX):
                continue
            metric_id = self.derived_metric.id.strip() if self.derived_metric else ""
            if not DERIVED_METRIC_ID_RE.fullmatch(metric_id) or term.key != derived_metric_key(metric_id):
                raise ValueError("the derived sort field must match the applied score")
        return self

    @model_validator(mode="after")
    def validate_window(self) -> "BrowseQueryRequest":
        if self.anchor_before is not None and (self.anchor_path is None or self.anchor_before >= self.limit):
            raise ValueError("anchor_before requires an anchor path and must be smaller than the page limit")
        if self.anchor_value is not None:
            if not isinstance(self.sort, BrowseQueryMetricSortPayload):
                raise ValueError("anchor value requires a metric sort")
            if self.anchor_path is not None or self.offset:
                raise ValueError("anchor value cannot be combined with an anchor path or offset")
        if self.window_paths is not None:
            if self.anchor_path is not None or self.anchor_value is not None or self.offset:
                raise ValueError("window paths cannot be combined with an anchor or offset")
            if len(self.window_paths) > self.limit or any(not path.strip() for path in self.window_paths):
                raise ValueError("window paths must be non-empty and fit in one page")
        return self

    @field_validator("anchor_path")
    @classmethod
    def validate_anchor_path(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if not value.strip():
            raise ValueError("anchor path must be non-empty")
        return value


DerivedMetricStatusKindPayload = Literal["none", "applied", "unavailable", "invalid"]
DerivedMetricScoreScopePayload = Literal["none", "query_filtered"]


class DerivedMetricZStatPayload(BaseModel):
    mean: float
    std: float
    count: int


class DerivedMetricStatusPayload(BaseModel):
    key: str | None = None
    display_name: str | None = None
    status: DerivedMetricStatusKindPayload = "none"
    score_scope: DerivedMetricScoreScopePayload = "none"
    score_population_count: int = 0
    valid_count: int = 0
    invalid_count: int = 0
    missing_numeric_inputs: list[str] = Field(default_factory=list)
    unavailable_categorical_inputs: list[str] = Field(default_factory=list)
    z_stats: dict[str, DerivedMetricZStatPayload] = Field(default_factory=dict)


class QueryDependencyManifestPayload(BaseModel):
    fields: list[str] = Field(default_factory=list)
    metric_keys: list[str] = Field(default_factory=list)
    categorical_keys: list[str] = Field(default_factory=list)
    unknown: bool = True


class BrowseQueryResponse(BaseModel):
    version: int = 1
    path: str
    generated_at: str
    generation_token: str
    order_token: str
    adjusted_order_token: str | None = Field(None, exclude_if=lambda token: token is None)
    request_token: str
    analysis_query_key: str | None = None
    scope_total: int
    filtered_total: int
    offset: int
    limit: int
    items: list[BrowseItemPayload] = Field(default_factory=list)
    window_positions: list[int] = Field(default_factory=list)
    folders: list[BrowseFolderEntryPayload] = Field(default_factory=list)
    metric_keys: list[str] = Field(default_factory=list)
    categorical_keys: list[str] = Field(default_factory=list)
    derived_metric_status: DerivedMetricStatusPayload = Field(
        default_factory=DerivedMetricStatusPayload
    )
    field_capabilities: "FieldCapabilitiesPayload" = Field(
        default_factory=lambda: FieldCapabilitiesPayload()
    )
    dependency_manifest: QueryDependencyManifestPayload = Field(
        default_factory=QueryDependencyManifestPayload
    )


FieldCapabilityKind = Literal["metric", "categorical"]
FieldCapabilitySource = Literal["backend", "derived"]
FieldCapabilityAvailability = Literal["available", "partial", "unavailable"]


class FieldCapabilityPayload(BaseModel):
    key: str
    raw_key: str
    kind: FieldCapabilityKind
    source: FieldCapabilitySource = "backend"
    availability: FieldCapabilityAvailability = "available"
    label: str | None = None
    display: bool = True
    sortable: bool = False
    filterable: bool = False
    numeric_formula_input: bool = False
    categorical_input: bool = False


class FieldCapabilitiesPayload(BaseModel):
    version: int = 1
    metrics: dict[str, FieldCapabilityPayload] = Field(default_factory=dict)
    categoricals: dict[str, FieldCapabilityPayload] = Field(default_factory=dict)
    display_metrics: list[str] = Field(default_factory=list)
    sortable_metrics: list[str] = Field(default_factory=list)
    filterable_metrics: list[str] = Field(default_factory=list)
    numeric_formula_inputs: list[str] = Field(default_factory=list)
    categorical_inputs: list[str] = Field(default_factory=list)


class BrowseFieldCapabilitiesPayload(BaseModel):
    version: int = 1
    path: str
    generated_at: str
    metric_keys: list[str] = Field(default_factory=list)
    categorical_keys: list[str] = Field(default_factory=list)
    field_capabilities: FieldCapabilitiesPayload = Field(default_factory=FieldCapabilitiesPayload)


class MetricHistogramFacetPayload(BaseModel):
    bins: list[int] = Field(default_factory=list)
    min: float
    max: float
    count: int


class MetricCategoryFacetPayload(BaseModel):
    code: float
    label: str
    population_count: int


class MetricFacetPayload(BaseModel):
    histogram: MetricHistogramFacetPayload | None = None
    categories: list[MetricCategoryFacetPayload] = Field(default_factory=list)


class CategoricalValueFacetPayload(BaseModel):
    value: str
    population_count: int


class CategoricalFacetPayload(BaseModel):
    values: list[CategoricalValueFacetPayload] = Field(default_factory=list)


class BrowseFacetCountProvenancePayload(BaseModel):
    scope_total: int
    query_filtered_total: int
    loaded_window_total: int | None = None
    source: Literal["backend_query", "scope_population", "loaded_window"] = "backend_query"


class BrowseFacetsPayload(BaseModel):
    rating_counts: dict[str, int] | None = None
    version: int = 1
    path: str
    generated_at: str
    analysis_query_key: str | None = None
    total_items: int
    count_provenance: BrowseFacetCountProvenancePayload | None = None
    metric_keys: list[str] = Field(default_factory=list)
    categorical_keys: list[str] = Field(default_factory=list)
    metrics: dict[str, MetricFacetPayload] = Field(default_factory=dict)
    categoricals: dict[str, CategoricalFacetPayload] = Field(default_factory=dict)
    field_capabilities: FieldCapabilitiesPayload = Field(default_factory=FieldCapabilitiesPayload)
    dependency_manifest: QueryDependencyManifestPayload = Field(
        default_factory=QueryDependencyManifestPayload
    )


class BrowseFolderPathsPayload(BaseModel):
    paths: list[str] = Field(default_factory=list)


class TableSourceColumnOptionPayload(BaseModel):
    name: str
    selected: bool = False
    sample_total: int = 0
    sample_loadable: int = 0
    sample_usable: int = 0
    warning: str | None = None


class TableSourceColumnsPayload(BaseModel):
    enabled: bool
    current: str | None = None
    source_column_id: str | None = None
    source_publication: str | None = None
    columns: list[TableSourceColumnOptionPayload] = Field(default_factory=list)
    warning: str | None = None


class TableSourceColumnSwitchRequest(BaseModel):
    source_column: str


class Sidecar(BaseModel):
    v: int = 1
    tags: list[str] = Field(default_factory=list)
    notes: str = ""
    exif: JsonObject | None = None
    hash: str | None = None
    original_position: str | None = None
    star: StarRating | None = None
    version: int = 1
    updated_at: str = ""
    updated_by: str = "server"
    table_fields: JsonObject | None = None


class AcceptedEventPayload(BaseModel):
    boot_epoch: str
    event_id: int


class LabelPersistenceStatePayload(BaseModel):
    enabled: bool
    boot_epoch: str
    state: Literal["disabled", "saved", "pending", "failed"]
    durable_watermark: AcceptedEventPayload
    pending_count: int
    pending_bytes: int
    max_pending_count: int
    max_pending_bytes: int
    oldest_pending_age_ms: float | None = None
    error: str | None = None
    failure_total: int = 0
    deadline_breach_total: int = 0


class SyncStatePayload(LabelPersistenceStatePayload):
    restored_watermarks: list[AcceptedEventPayload]


class SidecarMutationResponse(BaseModel):
    sidecar: Sidecar
    mutation_id: str
    accepted_event: AcceptedEventPayload | None = None
    persistence: Literal["pending", "saved"]
    durable_watermark: AcceptedEventPayload


class SidecarBaseline(StrictModel):
    notes: str = ""
    tags: list[str] = Field(default_factory=list)
    star: StarRating | None = None


class SidecarPatch(BaseModel):
    base_version: int | None = None
    before: SidecarBaseline | None = None
    set_star: StarRating | None = None
    set_notes: str | None = None
    set_tags: list[str] | None = None
    add_tags: list[str] = Field(default_factory=list)
    remove_tags: list[str] = Field(default_factory=list)


class PresencePayload(BaseModel):
    gallery_id: str
    lease_id: str | None = None


class PresenceMovePayload(BaseModel):
    from_gallery_id: str
    to_gallery_id: str
    lease_id: str


class PresenceLeavePayload(BaseModel):
    gallery_id: str
    lease_id: str
    pending_gallery_id: str | None = None


class PresenceCountPayload(BaseModel):
    gallery_id: str
    viewing: int
    editing: int


class PresenceSessionResponse(PresenceCountPayload):
    client_id: str
    lease_id: str


class PresenceMoveResponse(BaseModel):
    client_id: str
    lease_id: str
    from_scope: PresenceCountPayload
    to_scope: PresenceCountPayload


class PresenceLeaveResponse(PresenceSessionResponse):
    removed: bool


class PresenceInvalidLeaseResponse(BaseModel):
    error: Literal["invalid_lease"]
    gallery_id: str
    client_id: str


class PresenceScopeMismatchResponse(BaseModel):
    error: Literal["scope_mismatch"]
    requested_gallery_id: str
    actual_gallery_id: str
    client_id: str


class BrowseSearchResultsPayload(BaseModel):
    items: list[BrowseItemPayload]


class ImageMetadataResponse(BaseModel):
    path: str
    format: Literal["png", "jpeg", "webp"]
    meta: JsonObject


class ErrorResponse(BaseModel):
    error: str
    message: str


class SidecarConflictResponse(BaseModel):
    error: Literal["version_conflict"]
    current: Sidecar


class RefreshStatusPayload(BaseModel):
    enabled: bool | None = None
    note: str | None = None


class LabelsHealthPayload(BaseModel):
    enabled: bool
    log: str | None = None
    snapshot: str | None = None
    persistence: LabelPersistenceStatePayload | None = None


class BrowseCacheHealthPayload(BaseModel):
    enabled: bool
    persisted: bool
    path: str | None = None
    max_bytes: int
    pending_warms: int


class CompareExportHealthPayload(BaseModel):
    supported_versions: list[int]
    max_paths_v2: int
    max_paths_v2_gif: int


class IndexingHealthPayload(BaseModel):
    state: Literal["idle", "running", "ready", "error"]
    scope: str | None = None
    done: int | None = None
    total: int | None = None
    generation: str | None = None
    started_at: str | None = None
    finished_at: str | None = None
    error: str | None = None


class PresenceHealthPayload(BaseModel):
    view_ttl_seconds: float | None = None
    edit_ttl_seconds: float | None = None
    prune_interval_seconds: float | None = None
    active_clients: int | None = None
    active_scopes: int | None = None
    stale_pruned_total: int | None = None
    invalid_lease_total: int | None = None
    replay_miss_total: int | None = None
    replay_epoch: str | None = None
    replay_buffer_size: int | None = None
    replay_buffer_capacity: int | None = None
    replay_oldest_event_id: int | None = None
    replay_newest_event_id: int | None = None
    connected_sse_clients: int | None = None


class HotpathTimerPayload(BaseModel):
    count: int
    total_ms: float
    avg_ms: float


class HotpathHealthPayload(BaseModel):
    counters: dict[str, int] = Field(default_factory=dict)
    timers_ms: dict[str, HotpathTimerPayload] = Field(default_factory=dict)


class TableSkippedRowsPayload(BaseModel):
    total: int
    local_disabled: int = 0
    local_outside_root: int = 0
    local_resolved_outside_root: int = 0
    local_missing: int = 0
    other: int = 0


class TableDimensionCoveragePayload(BaseModel):
    known: int
    missing: int
    total: int


class TableSourceRefreshPayload(BaseModel):
    state: Literal["current", "refreshing", "stale", "restart-required"]
    generation: str | None = None
    message: str | None = None


class TableLaunchStatusPayload(BaseModel):
    source_column: str | None = None
    source_column_id: str | None = None
    source_publication: str | None = None
    can_switch_source: bool
    path_column: str | None = None
    path_mode: str
    root_policy: str
    base_dir: str | None = None
    workspace_mode: str | None = None
    source_table_rows: int
    gallery_rows: int
    skipped_rows: TableSkippedRowsPayload
    media_source_kind: str
    dimension_coverage: TableDimensionCoveragePayload
    dimension_cache_policy: str
    dimension_write_policy: str
    original_media_policy: OriginalMediaPolicyPayload
    warnings: list[str] = Field(default_factory=list)
    source_refresh: TableSourceRefreshPayload | None = None


class LaunchSessionPayload(BaseModel):
    kind: str
    loaded_from_label: str
    target_label: str
    title_label: str
    detail_label: str | None = None
    copy_command: str | None = None


class HealthResponse(BaseModel):
    model_config = ConfigDict(extra="allow")

    ok: bool
    mode: str | None = None
    can_write: bool | None = None
    workspace_id: str
    storage_origin: str | None = None
    root: str | None = None
    datasets: list[str] | None = None
    total_images: int | None = None
    refresh: RefreshStatusPayload | None = None
    browse_cache: BrowseCacheHealthPayload | None = None
    compare_export: CompareExportHealthPayload | None = None
    labels: LabelsHealthPayload | None = None
    indexing: IndexingHealthPayload | None = None
    presence: PresenceHealthPayload | None = None
    hotpath: HotpathHealthPayload | None = None
    table_launch_status: TableLaunchStatusPayload | None = None
    launch_session: LaunchSessionPayload | None = None


class RefreshResponse(BaseModel):
    ok: bool
    note: str | None = None


MAX_EXPORT_COMPARISON_PATHS_V2 = 12
MAX_EXPORT_COMPARISON_PATHS_V2_GIF = 24


def export_comparison_max_paths_v2_for_format(output_format: ExportComparisonOutputFormat) -> int:
    if output_format == "gif":
        return MAX_EXPORT_COMPARISON_PATHS_V2_GIF
    return MAX_EXPORT_COMPARISON_PATHS_V2


class _ExportComparisonRequestBase(BaseModel):
    model_config = ConfigDict(extra="forbid")

    paths: list[str]
    labels: list[str] | None = None
    embed_metadata: bool = True
    reverse_order: bool = False
    output_format: ExportComparisonOutputFormat = "png"
    high_quality_gif: bool = False


class ExportComparisonRequest(_ExportComparisonRequestBase):
    v: Literal[2]
    paths: list[str]

    @field_validator("paths")
    @classmethod
    def validate_path_count(cls, value: list[str]) -> list[str]:
        if len(value) < 2:
            raise ValueError(
                "comparison export v2 requires between 2 and the configured max paths",
            )
        return value

    @model_validator(mode="after")
    def validate_labels(self) -> "ExportComparisonRequest":
        max_paths = export_comparison_max_paths_v2_for_format(self.output_format)
        if len(self.paths) > max_paths:
            raise ValueError(
                f"comparison export v2 requires between 2 and {max_paths} paths for {self.output_format} output",
            )
        if self.labels is None:
            return self
        if len(self.labels) > len(self.paths):
            raise ValueError("comparison export v2 accepts at most one label per path")
        return self


class SavedViewPool(StrictModel):
    kind: Literal["folder"]
    path: str = Field(pattern=r"^/")


class SavedViewPayload(StrictModel):
    model_config = ConfigDict(strict=True, allow_inf_nan=False)

    id: str = Field(pattern=r"\S")
    name: str = Field(pattern=r"\S")
    pool: SavedViewPool
    view: dict[str, JsonValue]
    query: str | None = None
    randomSeed: int | float | None = None


class ViewsPayload(StrictModel):
    version: int = Field(default=1, strict=True)
    views: list[SavedViewPayload] = Field(default_factory=list)

    @field_validator("views")
    @classmethod
    def validate_ids(cls, views: list[SavedViewPayload]) -> list[SavedViewPayload]:
        if len({view.id for view in views}) != len(views):
            raise ValueError("smart folder IDs must be unique")
        return views


class EmbeddingSpecPayload(BaseModel):
    name: str
    dimension: int
    dtype: str
    metric: str


class EmbeddingRejectedPayload(BaseModel):
    name: str
    reason: str


class EmbeddingsResponse(BaseModel):
    embeddings: list[EmbeddingSpecPayload] = Field(default_factory=list)
    rejected: list[EmbeddingRejectedPayload] = Field(default_factory=list)


class EmbeddingPathQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["path"]
    path: str


class EmbeddingVectorQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["vector"]
    vector_b64: str


EmbeddingSearchQuery = Annotated[
    EmbeddingPathQuery | EmbeddingVectorQuery,
    Field(discriminator="kind"),
]


class EmbeddingSearchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    embedding: str
    query: EmbeddingSearchQuery
    top_k: int = 50
    min_score: float | None = None


class EmbeddingSearchItem(BrowseItemPayload):
    row_index: int
    score: float


class EmbeddingSearchResponse(BaseModel):
    embedding: str
    items: list[EmbeddingSearchItem] = Field(default_factory=list)
