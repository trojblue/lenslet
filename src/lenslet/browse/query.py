from __future__ import annotations

from dataclasses import dataclass, field, replace
from datetime import date, datetime, time, timezone
import hashlib
import json
import math
from operator import attrgetter
import re
from typing import Callable, Collection, Generic, Iterable, Literal, Mapping, NamedTuple, Sequence, TypeVar

from ..diagnostics import request_phase
from ..metrics import DerivedMetricZStat, HistogramDomain, z_score_stats
from .names import filename_contains, sort_by_filename
from .ratings import normalize_rating, rating_bucket, sort_by_rating
from .windows import nearest_metric_index, resolve_browse_window_offset, selected_window_positions


CompareOp = Literal["<", "<=", ">", ">="]
SortDirection = Literal["asc", "desc"]
BuiltinSortKey = Literal["added", "name", "rating", "row", "random"]
BrowseFolderKind = Literal["branch", "leaf"]

DATE_ONLY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
DERIVED_METRIC_PREFIX = "@derived/"
DERIVED_METRIC_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$")
DerivedMetricNumericMissingPolicy = Literal["zero", "invalid"]
DerivedMetricStatusKind = Literal["none", "applied", "unavailable", "invalid"]
DerivedMetricScoreScope = Literal["none", "query_filtered"]
T = TypeVar("T")


@dataclass(frozen=True, slots=True)
class DescendingTextSortKey:
    """Preserve descending text order without constructing complemented strings."""

    value: str

    def __lt__(self, other: DescendingTextSortKey) -> bool:
        for left, right in zip(self.value, other.value):
            if left != right:
                return left > right
        return len(self.value) < len(other.value)


@dataclass(frozen=True, slots=True)
class StarsInFilter:
    values: tuple[int, ...]


@dataclass(frozen=True, slots=True)
class StarsNotInFilter:
    values: tuple[int, ...]


@dataclass(frozen=True, slots=True)
class NameContainsFilter:
    value: str


@dataclass(frozen=True, slots=True)
class NameNotContainsFilter:
    value: str


@dataclass(frozen=True, slots=True)
class NotesContainsFilter:
    value: str


@dataclass(frozen=True, slots=True)
class NotesNotContainsFilter:
    value: str


@dataclass(frozen=True, slots=True)
class UrlContainsFilter:
    value: str


@dataclass(frozen=True, slots=True)
class UrlNotContainsFilter:
    value: str


@dataclass(frozen=True, slots=True)
class DateRangeFilter:
    from_value: str | None = None
    to_value: str | None = None


@dataclass(frozen=True, slots=True)
class WidthCompareFilter:
    op: CompareOp
    value: float


@dataclass(frozen=True, slots=True)
class HeightCompareFilter:
    op: CompareOp
    value: float


@dataclass(frozen=True, slots=True)
class MetricRangeFilter:
    key: str
    min_value: float | None = None
    max_value: float | None = None

    def matches(self, value: float | None) -> bool:
        return (
            value is not None
            and (self.min_value is None or self.min_value <= value)
            and (self.max_value is None or value <= self.max_value)
        )


@dataclass(frozen=True, slots=True)
class MetricMissingFilter:
    key: str

    def matches(self, value: float | None) -> bool:
        return value is None


MetricFilter = MetricRangeFilter | MetricMissingFilter


@dataclass(frozen=True, slots=True)
class CategoricalInFilter:
    key: str
    values: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class DerivedMetricNumericTerm:
    key: str
    weight: float
    missing: DerivedMetricNumericMissingPolicy
    z_normalize: bool = False


@dataclass(frozen=True, slots=True)
class DerivedMetricCategoricalTerm:
    key: str
    value: str
    weight: float


@dataclass(frozen=True, slots=True)
class DerivedMetricSpec:
    id: str
    name: str
    intercept: float
    numeric_terms: tuple[DerivedMetricNumericTerm, ...] = ()
    categorical_terms: tuple[DerivedMetricCategoricalTerm, ...] = ()


@dataclass(frozen=True, slots=True)
class DerivedMetricStatus:
    key: str | None = None
    display_name: str | None = None
    status: DerivedMetricStatusKind = "none"
    score_scope: DerivedMetricScoreScope = "none"
    score_population_count: int = 0
    valid_count: int = 0
    invalid_count: int = 0
    missing_numeric_inputs: tuple[str, ...] = ()
    unavailable_categorical_inputs: tuple[str, ...] = ()
    z_stats: Mapping[str, DerivedMetricZStat] = field(default_factory=dict)


BrowseFilterClause = (
    StarsInFilter
    | StarsNotInFilter
    | NameContainsFilter
    | NameNotContainsFilter
    | NotesContainsFilter
    | NotesNotContainsFilter
    | UrlContainsFilter
    | UrlNotContainsFilter
    | DateRangeFilter
    | WidthCompareFilter
    | HeightCompareFilter
    | MetricFilter
    | CategoricalInFilter
)


@dataclass(frozen=True, slots=True)
class BrowseFilterAst:
    and_clauses: tuple[BrowseFilterClause, ...] = ()


@dataclass(frozen=True, slots=True)
class SortTerm:
    kind: Literal["metric", "builtin"]
    key: str
    direction: SortDirection


@dataclass(frozen=True, slots=True)
class BuiltinSortSpec:
    key: BuiltinSortKey = "added"
    direction: SortDirection = "desc"
    then_by: tuple[SortTerm, ...] = ()


@dataclass(frozen=True, slots=True)
class MetricSortSpec:
    key: str
    direction: SortDirection = "asc"
    then_by: tuple[SortTerm, ...] = ()


BrowseSortSpec = BuiltinSortSpec | MetricSortSpec


def sort_terms(sort: BrowseSortSpec) -> tuple[SortTerm, ...]:
    """Return the primary field and its tie breakers in priority order."""
    primary = SortTerm("metric" if isinstance(sort, MetricSortSpec) else "builtin", sort.key, sort.direction)
    return (primary, *sort.then_by)


class UnavailableSortMetric(ValueError):
    """An order needs a field absent from the source schema."""


def validate_sort_metrics(sort: BrowseSortSpec, metric_keys: Collection[str]) -> None:
    """Check source fields, never just the values in a page or filtered result."""
    if isinstance(sort, BuiltinSortSpec) and not sort.then_by:
        return
    for term in sort_terms(sort):
        if term.kind == "metric" and not is_derived_metric_key(term.key) and term.key not in metric_keys:
            raise UnavailableSortMetric(f"Sort field '{term.key}' is unavailable in this view.")


def numeric_order_key(value: float | None, direction: SortDirection) -> float:
    """Keep missing values together at the end in either direction."""
    if value is None or not math.isfinite(value):
        return math.inf
    return -value if direction == "desc" else value


@dataclass(frozen=True, slots=True)
class BrowseWindowProjection:
    metric_keys: tuple[str, ...] = ()
    categorical_keys: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class BrowseFacetFields:
    metric_keys: tuple[str, ...] = ()
    categorical_keys: tuple[str, ...] = ()
    include_ratings: bool = False
    histogram_domains: tuple[tuple[str, HistogramDomain], ...] = ()


class OrderEdit(NamedTuple):
    # Index in the current gallery, before any of these edits are applied.
    index: int
    path: str
    insert: bool


def adjusted_order_segments(
    rows: Sequence[T], edits: tuple[OrderEdit, ...], resolve: Callable[[str], T | None],
) -> list[Sequence[T]] | None:
    """Reconstruct a viewer's earlier order without copying packed table columns."""
    segments: list[Sequence[T]] = []
    cursor = 0
    for index, path, insert in edits:
        row = resolve(path)
        if row is None or index < cursor or index > len(rows):
            return None
        segments.append(rows[cursor:index])
        if insert:
            segments.append((row,))
            cursor = index
        elif index < len(rows) and rows[index] == row:
            cursor = index + 1
        else:
            return None
    segments.append(rows[cursor:])
    return segments


@dataclass(frozen=True, slots=True)
class BrowseQuerySpec:
    path: str
    recursive: bool
    offset: int
    limit: int
    filters: BrowseFilterAst = field(default_factory=BrowseFilterAst)
    sort: BrowseSortSpec = field(default_factory=BuiltinSortSpec)
    text_query: str | None = None
    random_seed: str | None = None
    derived_metric: DerivedMetricSpec | None = None
    unsupported_metric_intent: str | None = None
    projection: BrowseWindowProjection = field(default_factory=BrowseWindowProjection)
    facet_fields: BrowseFacetFields | None = None
    anchor_path: str | None = None
    anchor_before: int | None = None
    anchor_value: float | None = None
    window_paths: tuple[str, ...] = ()
    order_check: tuple[OrderEdit, ...] = ()


@dataclass(frozen=True, slots=True)
class QueryDependencyManifest:
    fields: frozenset[str] = frozenset()
    metric_keys: frozenset[str] = frozenset()
    categorical_keys: frozenset[str] = frozenset()
    unknown: bool = False


@dataclass(frozen=True, slots=True)
class BrowseQueryFolderEntry:
    name: str
    kind: BrowseFolderKind = "branch"


@dataclass(frozen=True, slots=True)
class BrowseQueryRecord(Generic[T]):
    payload: T
    stable_identity: str
    path: str
    name: str
    added_at: str | None = None
    width: int | float | None = None
    height: int | float | None = None
    source: str | None = None
    url: str | None = None
    metrics: Mapping[str, object] | None = None
    categoricals: Mapping[str, str] | None = None
    star: int | None = None
    notes: str | None = None
    search_text: str = ""


@dataclass(frozen=True, slots=True)
class DerivedMetricApplyResult(Generic[T]):
    records: list[BrowseQueryRecord[T]]
    status: DerivedMetricStatus


@dataclass(frozen=True, slots=True)
class BrowseQueryEvaluation(Generic[T]):
    filtered_total: int
    window: tuple[BrowseQueryRecord[T], ...]
    offset: int = 0
    derived_metric_status: DerivedMetricStatus = field(default_factory=DerivedMetricStatus)
    window_positions: tuple[int, ...] = ()
    order_token: str = ""
    adjusted_order_token: str | None = None


@dataclass(frozen=True, slots=True)
class BrowseQueryResult(Generic[T]):
    path: str
    generated_at: str
    generation_token: str
    order_token: str
    request_token: str
    scope_total: int
    filtered_total: int
    offset: int
    limit: int
    items: tuple[T, ...]
    folders: tuple[BrowseQueryFolderEntry, ...] = ()
    metric_keys: tuple[str, ...] = ()
    categorical_keys: tuple[str, ...] = ()
    derived_metric_status: DerivedMetricStatus = field(default_factory=DerivedMetricStatus)
    window_positions: tuple[int, ...] = ()
    adjusted_order_token: str | None = None


def normalize_filter_ast(ast: BrowseFilterAst) -> BrowseFilterAst:
    clauses = tuple(
        clause
        for clause in (_normalize_clause(clause) for clause in ast.and_clauses)
        if clause is not None
    )
    return BrowseFilterAst(and_clauses=clauses)


def evaluate_browse_records(
    records: tuple[BrowseQueryRecord[T], ...] | list[BrowseQueryRecord[T]],
    spec: BrowseQuerySpec,
    *,
    metric_keys: Iterable[str] | None = None,
    categorical_keys: Iterable[str] | None = None,
) -> BrowseQueryEvaluation[T]:
    with request_phase("analysis"):
        source_keys = set(metric_keys) if metric_keys is not None else None
        if (
            spec.sort.then_by or isinstance(spec.sort, MetricSortSpec)
            or any(isinstance(c, MetricMissingFilter) for c in spec.filters.and_clauses)
        ):
            if source_keys is None:
                source_keys = _available_metric_keys(records)
            validate_sort_metrics(spec.sort, source_keys)
        normalized = replace(
            spec,
            filters=normalize_filter_ast(spec.filters),
            text_query=_normalize_text(spec.text_query),
            derived_metric=normalize_derived_metric_spec(spec.derived_metric),
            unsupported_metric_intent=_normalize_text(spec.unsupported_metric_intent),
        )
        date_bounds = _prepare_date_bounds(normalized.filters)
        base_filters, derived_filters = split_derived_metric_filters(normalized.filters)
        base_filtered = []
        if missing_fields_available(base_filters, source_keys or ()):
            base_filtered = [
                record for record in records
                if _matches_text_query(record, normalized.text_query)
                and _matches_filter_ast(record, base_filters, date_bounds)
            ]
        derived_metric_status = DerivedMetricStatus()
        if normalized.derived_metric is not None or query_references_derived_metric(normalized):
            derived_result = evaluate_derived_metric_for_records(
                base_filtered,
                normalized.derived_metric,
                metric_keys=source_keys,
                categorical_keys=categorical_keys,
            )
            query_records = derived_result.records
            derived_metric_status = derived_result.status
        else:
            query_records = base_filtered
        filtered = query_records
        if not missing_fields_available(derived_filters, (), derived_metric_status):
            filtered = []
        elif derived_filters.and_clauses:
            filtered = [
                record for record in query_records
                if _matches_filter_ast(record, derived_filters, date_bounds)
            ]
    with request_phase("ordering"):
        ordered = sort_browse_records(filtered, normalized.sort, random_seed=normalized.random_seed)
    with request_phase("projection"):
        # Generic backends lack per-field revisions. When an edit can affect
        # membership or order, identify the actual positions before slicing.
        paths: Iterable[str] = map(attrgetter("path"), ordered)
        order_token = ""
        adjusted_token = None
        if (
            normalized.text_query or normalized.filters.and_clauses
            or normalized.sort.then_by or isinstance(normalized.sort, MetricSortSpec) or normalized.sort.key == "rating"
        ):
            paths = list(paths)
            order_token = _query_payload_token("rows", {"paths": paths})
            if normalized.order_check:
                parts = adjusted_order_segments(paths, normalized.order_check, lambda path: path)
                if parts:
                    adjusted_token = _query_payload_token("rows", {"paths": [p for part in parts for p in part]})
        if normalized.window_paths:
            positions = selected_window_positions(
                paths, set(normalized.window_paths), normalized.limit,
            )
            return BrowseQueryEvaluation(
                filtered_total=len(ordered),
                window=tuple(ordered[index] for index in positions),
                window_positions=positions,
                derived_metric_status=derived_metric_status,
                order_token=order_token,
                adjusted_order_token=adjusted_token,
            )
        anchor_index = None
        if normalized.anchor_path is not None:
            anchor_index = next(
                (
                    index
                    for index, record in enumerate(ordered)
                    if record.path == normalized.anchor_path
                ),
                None,
            )
        elif normalized.anchor_value is not None and isinstance(normalized.sort, MetricSortSpec):
            anchor_index = nearest_metric_index(
                ordered,
                normalized.anchor_value,
                descending=normalized.sort.direction == "desc",
                score=lambda record: _finite_number((record.metrics or {}).get(normalized.sort.key)),
            )
        start = resolve_browse_window_offset(normalized, len(ordered), anchor_index)
        end = start + max(0, normalized.limit)
        window = tuple(ordered[start:end])
    return BrowseQueryEvaluation(
        filtered_total=len(ordered),
        window=window,
        offset=start,
        derived_metric_status=derived_metric_status,
        order_token=order_token,
        adjusted_order_token=adjusted_token,
    )


def evaluate_derived_metric_for_records(
    records: tuple[BrowseQueryRecord[T], ...] | list[BrowseQueryRecord[T]],
    spec: DerivedMetricSpec | None,
    *,
    metric_keys: Iterable[str] | None = None,
    categorical_keys: Iterable[str] | None = None,
) -> DerivedMetricApplyResult[T]:
    stripped = [_record_without_derived_metrics(record) for record in records]
    score_population_count = len(stripped)
    raw_spec = spec
    spec = normalize_derived_metric_spec(raw_spec)
    if raw_spec is None:
        return DerivedMetricApplyResult(records=stripped, status=DerivedMetricStatus())
    if spec is None:
        raw_id = _normalize_text(raw_spec.id)
        raw_name = _normalize_text(raw_spec.name)
        return DerivedMetricApplyResult(
            records=stripped,
            status=DerivedMetricStatus(
                key=(
                    derived_metric_key(raw_id)
                    if raw_id and DERIVED_METRIC_ID_RE.fullmatch(raw_id)
                    else None
                ),
                display_name=raw_name,
                status="invalid",
                score_population_count=score_population_count,
                invalid_count=score_population_count,
            ),
        )

    key = derived_metric_key(spec)
    missing_numeric, missing_categorical = _missing_derived_metric_inputs(
        stripped,
        spec,
        metric_keys=metric_keys,
        categorical_keys=categorical_keys,
    )
    if missing_numeric or missing_categorical:
        return DerivedMetricApplyResult(
            records=stripped,
            status=DerivedMetricStatus(
                key=key,
                display_name=spec.name,
                status="unavailable",
                score_scope="query_filtered",
                score_population_count=score_population_count,
                valid_count=0,
                invalid_count=score_population_count,
                missing_numeric_inputs=missing_numeric,
                unavailable_categorical_inputs=missing_categorical,
            ),
        )

    z_stats = _derived_metric_z_stats(stripped, spec)
    out: list[BrowseQueryRecord[T]] = []
    valid_count = 0
    invalid_count = 0
    for record in stripped:
        score = _derived_metric_score(record, spec, z_stats)
        if score is None:
            invalid_count += 1
            out.append(record)
            continue
        valid_count += 1
        metrics = dict(record.metrics or {})
        metrics[key] = score
        out.append(_record_with_metrics(record, metrics))
    return DerivedMetricApplyResult(
        records=out,
        status=DerivedMetricStatus(
            key=key,
            display_name=spec.name,
            status="applied",
            score_scope="query_filtered",
            score_population_count=score_population_count,
            valid_count=valid_count,
            invalid_count=invalid_count,
            z_stats=z_stats,
        ),
    )


def apply_derived_metric_to_records(
    records: tuple[BrowseQueryRecord[T], ...] | list[BrowseQueryRecord[T]],
    spec: DerivedMetricSpec | None,
    *,
    metric_keys: Iterable[str] | None = None,
    categorical_keys: Iterable[str] | None = None,
) -> list[BrowseQueryRecord[T]]:
    return evaluate_derived_metric_for_records(
        records,
        spec,
        metric_keys=metric_keys,
        categorical_keys=categorical_keys,
    ).records


def derived_metric_key(spec: DerivedMetricSpec | str) -> str:
    metric_id = spec if isinstance(spec, str) else spec.id
    return f"{DERIVED_METRIC_PREFIX}{metric_id}"


def is_derived_metric_key(key: str | None) -> bool:
    return (
        isinstance(key, str)
        and key.startswith(DERIVED_METRIC_PREFIX)
        and len(key) > len(DERIVED_METRIC_PREFIX)
    )


def normalize_derived_metric_spec(spec: DerivedMetricSpec | None) -> DerivedMetricSpec | None:
    if spec is None:
        return None
    metric_id = spec.id.strip()
    if not DERIVED_METRIC_ID_RE.fullmatch(metric_id):
        return None
    if not math.isfinite(spec.intercept):
        return None
    numeric_terms: list[DerivedMetricNumericTerm] = []
    for term in spec.numeric_terms:
        key = _normalize_text(term.key)
        if key is None or is_derived_metric_key(key):
            return None
        if not math.isfinite(term.weight) or term.missing not in {"zero", "invalid"}:
            return None
        numeric_terms.append(
            DerivedMetricNumericTerm(
                key=key,
                weight=term.weight,
                missing=term.missing,
                z_normalize=term.z_normalize,
            )
        )
    categorical_terms: list[DerivedMetricCategoricalTerm] = []
    for term in spec.categorical_terms:
        key = _normalize_text(term.key)
        value = _normalize_text(term.value)
        if key is None or value is None or is_derived_metric_key(key):
            return None
        if not math.isfinite(term.weight):
            return None
        categorical_terms.append(
            DerivedMetricCategoricalTerm(key=key, value=value, weight=term.weight)
        )
    name = spec.name.strip() or "Derived score"
    return DerivedMetricSpec(
        id=metric_id,
        name=name,
        intercept=spec.intercept,
        numeric_terms=tuple(numeric_terms),
        categorical_terms=tuple(categorical_terms),
    )


def query_dependency_manifest(
    spec: BrowseQuerySpec,
    *,
    facet_metric_keys: Iterable[str] = (),
    facet_categorical_keys: Iterable[str] = (),
) -> QueryDependencyManifest:
    """Return mutation dependencies for one normalized browse analysis."""
    fields: set[str] = set()
    if spec.facet_fields and spec.facet_fields.include_ratings:
        fields.add("star")
    metric_keys = {key for key in facet_metric_keys if key}
    categorical_keys = {key for key in facet_categorical_keys if key}
    unknown = bool(_normalize_text(spec.unsupported_metric_intent))

    for clause in normalize_filter_ast(spec.filters).and_clauses:
        if isinstance(clause, (StarsInFilter, StarsNotInFilter)):
            fields.add("star")
        elif isinstance(clause, (NameContainsFilter, NameNotContainsFilter)):
            fields.add("path")
        elif isinstance(clause, (NotesContainsFilter, NotesNotContainsFilter)):
            fields.add("notes")
        elif isinstance(clause, (UrlContainsFilter, UrlNotContainsFilter)):
            fields.update(("source", "url"))
        elif isinstance(clause, DateRangeFilter):
            fields.add("added_at")
        elif isinstance(clause, WidthCompareFilter):
            fields.add("width")
        elif isinstance(clause, HeightCompareFilter):
            fields.add("height")
        elif isinstance(clause, MetricFilter):
            metric_keys.add(clause.key)
        elif isinstance(clause, CategoricalInFilter):
            categorical_keys.add(clause.key)
        else:
            unknown = True

    if _normalize_text(spec.text_query):
        fields.update(("name", "path", "tags", "notes", "source", "url"))

    for term in sort_terms(spec.sort):
        if term.kind == "metric":
            metric_keys.add(term.key)
        elif term.key == "added":
            fields.add("added_at")
        elif term.key == "name":
            fields.add("path")
        elif term.key == "rating":
            fields.update(("star", "path"))
        elif term.key not in ("row", "random"):
            unknown = True

    derived = normalize_derived_metric_spec(spec.derived_metric)
    if spec.derived_metric is not None and derived is None:
        unknown = True
    if derived is not None:
        metric_keys.update(term.key for term in derived.numeric_terms)
        categorical_keys.update(term.key for term in derived.categorical_terms)

    return QueryDependencyManifest(
        fields=frozenset(fields),
        metric_keys=frozenset(metric_keys),
        categorical_keys=frozenset(categorical_keys),
        unknown=unknown,
    )


def _record_with_metrics(
    record: BrowseQueryRecord[T],
    metrics: Mapping[str, object] | None,
) -> BrowseQueryRecord[T]:
    return BrowseQueryRecord(
        payload=record.payload,
        stable_identity=record.stable_identity,
        path=record.path,
        name=record.name,
        added_at=record.added_at,
        width=record.width,
        height=record.height,
        source=record.source,
        url=record.url,
        metrics=metrics,
        categoricals=record.categoricals,
        star=record.star,
        notes=record.notes,
        search_text=record.search_text,
    )


def _record_without_derived_metrics(record: BrowseQueryRecord[T]) -> BrowseQueryRecord[T]:
    metrics = record.metrics
    if not metrics:
        return record
    if not any(is_derived_metric_key(key) for key in metrics):
        return record
    filtered = {key: value for key, value in metrics.items() if not is_derived_metric_key(key)}
    return _record_with_metrics(record, filtered or None)


def _missing_derived_metric_inputs(
    records: list[BrowseQueryRecord[T]],
    spec: DerivedMetricSpec,
    *,
    metric_keys: Iterable[str] | None,
    categorical_keys: Iterable[str] | None,
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    available_metrics = (
        _available_metric_keys(records) if metric_keys is None else _normalized_key_set(metric_keys)
    )
    available_categoricals = (
        _available_categorical_keys(records)
        if categorical_keys is None
        else _normalized_key_set(categorical_keys)
    )
    missing_metrics: set[str] = set()
    missing_categoricals: set[str] = set()
    for term in spec.numeric_terms:
        if term.key not in available_metrics:
            missing_metrics.add(term.key)
    for term in spec.categorical_terms:
        if term.key not in available_categoricals:
            missing_categoricals.add(term.key)
    return tuple(sorted(missing_metrics)), tuple(sorted(missing_categoricals))


def _normalized_key_set(values: Iterable[str]) -> set[str]:
    keys: set[str] = set()
    for value in values:
        key = _normalize_text(value)
        if key is not None and not is_derived_metric_key(key):
            keys.add(key)
    return keys


def _available_metric_keys(records: Iterable[BrowseQueryRecord[T]]) -> set[str]:
    keys: set[str] = set()
    for record in records:
        for key in record.metrics or {}:
            normalized = _normalize_text(key)
            if normalized is not None and not is_derived_metric_key(normalized):
                keys.add(normalized)
    return keys


def _available_categorical_keys(records: list[BrowseQueryRecord[T]]) -> set[str]:
    keys: set[str] = set()
    for record in records:
        for key in record.categoricals or {}:
            normalized = _normalize_text(key)
            if normalized is not None:
                keys.add(normalized)
    return keys


def _derived_metric_z_stats(
    records: list[BrowseQueryRecord[T]],
    spec: DerivedMetricSpec,
) -> dict[str, DerivedMetricZStat]:
    z_keys = {term.key for term in spec.numeric_terms if term.z_normalize}
    result = {}
    for key in z_keys:
        values = (_finite_number((record.metrics or {}).get(key)) for record in records)
        if (stats := z_score_stats(values)) is not None:
            result[key] = stats
    return result


def _derived_metric_score(
    record: BrowseQueryRecord[object],
    spec: DerivedMetricSpec,
    z_stats: Mapping[str, DerivedMetricZStat],
) -> float | None:
    score = spec.intercept
    metrics = record.metrics or {}
    for term in spec.numeric_terms:
        value = _finite_number(metrics.get(term.key))
        if value is None:
            if term.missing == "invalid":
                return None
            continue
        if term.z_normalize:
            stats = z_stats.get(term.key)
            value = stats.normalize(value) if stats else 0.0
        score += value * term.weight
    categoricals = record.categoricals or {}
    for term in spec.categorical_terms:
        if categoricals.get(term.key) == term.value:
            score += term.weight
    return _finite_number(score)


def query_references_derived_metric(spec: BrowseQuerySpec) -> bool:
    if any(term.kind == "metric" and is_derived_metric_key(term.key) for term in sort_terms(spec.sort)):
        return True
    for clause in spec.filters.and_clauses:
        if isinstance(clause, MetricFilter) and is_derived_metric_key(clause.key):
            return True
    return False


def split_derived_metric_filters(
    filters: BrowseFilterAst,
) -> tuple[BrowseFilterAst, BrowseFilterAst]:
    base: list[BrowseFilterClause] = []
    derived: list[BrowseFilterClause] = []
    for clause in filters.and_clauses:
        if isinstance(clause, MetricFilter) and is_derived_metric_key(clause.key):
            derived.append(clause)
        else:
            base.append(clause)
    return BrowseFilterAst(tuple(base)), BrowseFilterAst(tuple(derived))


def missing_fields_available(
    filters: BrowseFilterAst, metric_keys: Collection[str], score: DerivedMetricStatus | None = None,
) -> bool:
    """A missing value belongs to a known column or a successfully applied score."""
    for clause in filters.and_clauses:
        if not isinstance(clause, MetricMissingFilter):
            continue
        if is_derived_metric_key(clause.key):
            if score is None or score.status != "applied" or score.key != clause.key:
                return False
        elif clause.key not in metric_keys:
            return False
    return True


def sort_by_terms(
    items: Iterable[T],
    sort: BrowseSortSpec,
    *,
    value: Callable[[T, SortTerm], float | None],
    path: Callable[[T], str],
    tie: Callable[[T], tuple[str, str]],
) -> list[T]:
    """Use stable passes from the final tie rule up to the primary field."""
    ordered = (
        sort_by_filename(items, path, descending=False)
        if isinstance(sort, BuiltinSortSpec) else sorted(items, key=tie)
    )
    for term in reversed(sort_terms(sort)):
        ordered.sort(key=lambda item: numeric_order_key(value(item, term), term.direction))
    return ordered


def _record_sort_value(record: BrowseQueryRecord[object], term: SortTerm) -> float | None:
    if term.kind == "builtin":
        return rating_bucket(record.star) or None
    return _finite_number((record.metrics or {}).get(term.key))


def sort_browse_records(
    records: list[BrowseQueryRecord[T]] | tuple[BrowseQueryRecord[T], ...],
    sort: BrowseSortSpec,
    *,
    random_seed: str | None = None,
) -> list[BrowseQueryRecord[T]]:
    if sort.then_by:
        return sort_by_terms(
            records, sort, value=_record_sort_value,
            path=attrgetter("path"), tie=attrgetter("name", "stable_identity"),
        )
    if isinstance(sort, MetricSortSpec):
        return sorted(records, key=lambda record: _metric_sort_key(record, sort))
    if sort.key == "random":
        seed = str(random_seed if random_seed is not None else "")
        return sorted(
            records,
            key=lambda record: (_random_key(seed, record.stable_identity), record.stable_identity),
        )
    if sort.key == "name":
        return sort_by_filename(records, lambda record: record.path, descending=sort.direction == "desc")
    if sort.key == "row":
        return list(reversed(records)) if sort.direction == "desc" else list(records)
    if sort.key == "rating":
        return sort_by_rating(
            records, lambda record: record.path, lambda record: record.star, descending=sort.direction == "desc",
        )
    key = _descending_added_sort_key if sort.direction == "desc" else _added_sort_key
    return sorted(records, key=key)


def browse_analysis_query_key(
    spec: BrowseQuerySpec,
    *,
    unsupported_metric_intent: str | None = None,
) -> str:
    return _query_payload_token(
        "aq",
        _analysis_query_payload(spec, unsupported_metric_intent=unsupported_metric_intent),
    )


def browse_filter_query_key(spec: BrowseQuerySpec) -> str:
    """Return the semantic identity of filtering and derived-score work."""

    return _query_payload_token("fq", _filter_query_payload(spec))


def browse_order_query_key(spec: BrowseQuerySpec) -> str:
    """Return the semantic identity of filtering plus ordering work."""
    return browse_order_key(browse_filter_query_key(spec), spec.sort, spec.random_seed)


def browse_order_key(filter_key: str, sort: BrowseSortSpec, random_seed: str | None) -> str:
    return _query_payload_token(
        "oq",
        {
            "filter_query_key": filter_key,
            "sort": _sort_token(sort),
            "random_seed": _active_random_seed_token(sort, random_seed),
        },
    )


def browse_window_request_token(
    spec: BrowseQuerySpec,
    *,
    generation_token: str | None = None,
    unsupported_metric_intent: str | None = None,
) -> str:
    payload: dict[str, object] = {
        "analysis_query_key": browse_analysis_query_key(
            spec,
            unsupported_metric_intent=unsupported_metric_intent,
        ),
        "offset": spec.offset,
        "limit": spec.limit,
        "projection": {
            "metric_keys": sorted(dict.fromkeys(spec.projection.metric_keys)),
            "categorical_keys": sorted(dict.fromkeys(spec.projection.categorical_keys)),
        },
        "anchor_path": spec.anchor_path,
    }
    if spec.anchor_before is not None:
        payload["anchor_before"] = spec.anchor_before
    if spec.anchor_value is not None:
        payload["anchor_value"] = spec.anchor_value
    if spec.window_paths:
        payload["window_paths"] = sorted(set(spec.window_paths))
    if spec.order_check:
        payload["order_check"] = spec.order_check
    if generation_token is not None:
        payload["generation_token"] = generation_token
    return _query_payload_token("bq", payload)


def browse_query_request_token(spec: BrowseQuerySpec) -> str:
    return browse_window_request_token(spec)


def browse_facet_request_token(spec: BrowseQuerySpec) -> str:
    fields = spec.facet_fields
    return _query_payload_token(
        "bf",
        {
            "analysis_query_key": browse_analysis_query_key(spec),
            "facet_fields": None if fields is None else {
                "metric_keys": sorted(dict.fromkeys(fields.metric_keys)),
                "categorical_keys": sorted(dict.fromkeys(fields.categorical_keys)),
                "include_ratings": fields.include_ratings,
                "histogram_domains": dict(fields.histogram_domains),
            },
        },
    )


def _query_payload_token(prefix: str, payload: Mapping[str, object]) -> str:
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]
    return f"{prefix}_{digest}"


def _analysis_query_payload(
    spec: BrowseQuerySpec,
    *,
    unsupported_metric_intent: str | None = None,
) -> dict[str, object]:
    unsupported_intent = _normalize_text(
        unsupported_metric_intent
        if unsupported_metric_intent is not None
        else spec.unsupported_metric_intent
    )
    payload = {
        "path": spec.path,
        "recursive": spec.recursive,
        **_filter_query_payload(spec),
        "sort": _sort_token(spec.sort),
        "random_seed": _active_random_seed_token(spec.sort, spec.random_seed),
        "unsupported_metric_intent": unsupported_intent,
    }
    return payload


def _filter_query_payload(spec: BrowseQuerySpec) -> dict[str, object]:
    return {
        "path": spec.path,
        "recursive": spec.recursive,
        "filters": [
            _clause_token(clause) for clause in normalize_filter_ast(spec.filters).and_clauses
        ],
        "text_query": _normalize_text(spec.text_query),
        "derived_metric": _derived_metric_token(spec.derived_metric),
        "unsupported_metric_intent": _normalize_text(spec.unsupported_metric_intent),
    }


def _active_random_seed_token(sort: BrowseSortSpec, random_seed: str | None) -> str | None:
    if not isinstance(sort, BuiltinSortSpec) or sort.key != "random":
        return None
    return None if random_seed is None else str(random_seed)


def parse_query_date_bound(value: str | None, *, as_end: bool) -> float | None:
    normalized = _normalize_text(value)
    if normalized is None:
        return None
    if DATE_ONLY_RE.match(normalized):
        parsed_date = date.fromisoformat(normalized)
        parsed_dt = datetime.combine(parsed_date, time.min, tzinfo=timezone.utc)
        timestamp_ms = parsed_dt.timestamp() * 1000.0
        if as_end:
            return timestamp_ms + 24 * 60 * 60 * 1000 - 1
        return timestamp_ms
    normalized = normalized.replace("Z", "+00:00")
    parsed = datetime.fromisoformat(normalized)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.timestamp() * 1000.0


def _normalize_clause(clause: BrowseFilterClause) -> BrowseFilterClause | None:
    if isinstance(clause, (StarsInFilter, StarsNotInFilter)):
        values = _normalize_star_values(clause.values)
        if not values:
            return None
        return type(clause)(values=values)
    if isinstance(
        clause,
        (
            NameContainsFilter,
            NameNotContainsFilter,
            NotesContainsFilter,
            NotesNotContainsFilter,
            UrlContainsFilter,
            UrlNotContainsFilter,
        ),
    ):
        value = _normalize_text(clause.value)
        if value is None:
            return None
        return type(clause)(value=value)
    if isinstance(clause, DateRangeFilter):
        from_value = _normalize_text(clause.from_value)
        to_value = _normalize_text(clause.to_value)
        if from_value is None and to_value is None:
            return None
        return DateRangeFilter(from_value=from_value, to_value=to_value)
    if isinstance(clause, (WidthCompareFilter, HeightCompareFilter)):
        if not math.isfinite(clause.value):
            return None
        return clause
    if isinstance(clause, MetricMissingFilter):
        return MetricMissingFilter(_normalize_text(clause.key) or "")
    if isinstance(clause, MetricRangeFilter):
        key = _normalize_text(clause.key)
        low, high = clause.min_value, clause.max_value
        if (
            key is None
            or (low is None and high is None)
            or (low is not None and not math.isfinite(low))
            or (high is not None and not math.isfinite(high))
            or (low is not None and high is not None and low > high)
        ):
            return None
        return MetricRangeFilter(key=key, min_value=low, max_value=high)
    if isinstance(clause, CategoricalInFilter):
        key = _normalize_text(clause.key)
        values = _normalize_categorical_values(clause.values)
        if key is None or not values:
            return None
        return CategoricalInFilter(key=key, values=values)
    return clause


def _matches_filter_ast(
    record: BrowseQueryRecord[object],
    filters: BrowseFilterAst,
    date_bounds: Mapping[
        DateRangeFilter,
        tuple[float | None, float | None] | None,
    ],
) -> bool:
    for clause in filters.and_clauses:
        if not _matches_clause(record, clause, date_bounds):
            return False
    return True


def _matches_clause(
    record: BrowseQueryRecord[object],
    clause: BrowseFilterClause,
    date_bounds: Mapping[
        DateRangeFilter,
        tuple[float | None, float | None] | None,
    ],
) -> bool:
    if isinstance(clause, StarsInFilter):
        return rating_bucket(record.star) in clause.values
    if isinstance(clause, StarsNotInFilter):
        return rating_bucket(record.star) not in clause.values
    if isinstance(clause, NameContainsFilter):
        return filename_contains(record.path, clause.value)
    if isinstance(clause, NameNotContainsFilter):
        return not filename_contains(record.path, clause.value)
    if isinstance(clause, NotesContainsFilter):
        return _matches_notes_contains(record, clause.value)
    if isinstance(clause, NotesNotContainsFilter):
        return _matches_notes_not_contains(record, clause.value)
    if isinstance(clause, UrlContainsFilter):
        return _matches_url_contains(record, clause.value)
    if isinstance(clause, UrlNotContainsFilter):
        return _matches_url_not_contains(record, clause.value)
    if isinstance(clause, DateRangeFilter):
        return _matches_date_range(record.added_at, date_bounds[clause])
    if isinstance(clause, WidthCompareFilter):
        return _matches_dimension_compare(record.width, clause)
    if isinstance(clause, HeightCompareFilter):
        return _matches_dimension_compare(record.height, clause)
    if isinstance(clause, MetricFilter):
        value = _finite_number((record.metrics or {}).get(clause.key))
        return clause.matches(value)
    if isinstance(clause, CategoricalInFilter):
        raw = (record.categoricals or {}).get(clause.key)
        if not raw:
            return False
        return raw in clause.values
    return True


def _matches_notes_contains(record: BrowseQueryRecord[object], needle: str) -> bool:
    notes = record.notes or ""
    if not notes:
        return False
    return needle.lower() in notes.lower()


def _matches_notes_not_contains(record: BrowseQueryRecord[object], needle: str) -> bool:
    notes = record.notes or ""
    if not notes:
        return False
    return needle.lower() not in notes.lower()


def _matches_url_contains(record: BrowseQueryRecord[object], needle: str) -> bool:
    url = record.source if record.source is not None else record.url
    if not url:
        return False
    return needle.lower() in url.lower()


def _matches_url_not_contains(record: BrowseQueryRecord[object], needle: str) -> bool:
    url = record.source if record.source is not None else record.url
    if not url:
        return False
    return needle.lower() not in url.lower()


def _matches_text_query(record: BrowseQueryRecord[object], text_query: str | None) -> bool:
    if text_query is None:
        return True
    return text_query.lower() in record.search_text.lower()


def _matches_text_value(value: str | None, needle: str) -> bool:
    return needle.lower() in (value or "").lower()


def _prepare_date_bounds(
    filters: BrowseFilterAst,
) -> dict[DateRangeFilter, tuple[float | None, float | None] | None]:
    bounds: dict[DateRangeFilter, tuple[float | None, float | None] | None] = {}
    for clause in filters.and_clauses:
        if not isinstance(clause, DateRangeFilter) or clause in bounds:
            continue
        try:
            bounds[clause] = (
                parse_query_date_bound(clause.from_value, as_end=False),
                parse_query_date_bound(clause.to_value, as_end=True),
            )
        except (TypeError, ValueError):
            bounds[clause] = None
    return bounds


def _matches_date_range(
    value: str | None,
    bounds: tuple[float | None, float | None] | None,
) -> bool:
    if bounds is None:
        return False
    from_ms, to_ms = bounds
    if from_ms is None and to_ms is None:
        return True
    if not value:
        return False
    try:
        item_ms = parse_query_date_bound(value, as_end=False)
    except (TypeError, ValueError):
        return False
    if item_ms is None:
        return False
    if from_ms is not None and item_ms < from_ms:
        return False
    if to_ms is not None and item_ms > to_ms:
        return False
    return True


def _matches_dimension_compare(
    value: int | float | None, clause: WidthCompareFilter | HeightCompareFilter
) -> bool:
    number = _finite_number(value)
    if number is None or number <= 0:
        return False
    if clause.op == "<":
        return number < clause.value
    if clause.op == "<=":
        return number <= clause.value
    if clause.op == ">":
        return number > clause.value
    if clause.op == ">=":
        return number >= clause.value
    return True


def _added_sort_key(record: BrowseQueryRecord[object]) -> tuple[float, str, str]:
    added_ms = _added_ms(record.added_at)
    return (added_ms, record.name, record.stable_identity)


def _descending_added_sort_key(
    record: BrowseQueryRecord[object],
) -> tuple[float, DescendingTextSortKey, DescendingTextSortKey]:
    return (
        -_added_ms(record.added_at),
        DescendingTextSortKey(record.name),
        DescendingTextSortKey(record.stable_identity),
    )


def _metric_sort_key(
    record: BrowseQueryRecord[object], sort: MetricSortSpec
) -> tuple[float, str, str]:
    value = _finite_number((record.metrics or {}).get(sort.key))
    return numeric_order_key(value, sort.direction), record.name, record.stable_identity


def _random_key(seed: str, stable_identity: str) -> int:
    digest = hashlib.sha256(f"{seed}\0{stable_identity}".encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "big", signed=False)


def _added_ms(value: str | None) -> float:
    if not value:
        return 0.0
    try:
        return parse_query_date_bound(value, as_end=False) or 0.0
    except (TypeError, ValueError):
        return 0.0


def _finite_number(value: object) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return number if math.isfinite(number) else None


def _normalize_text(value: str | None) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    return text or None


def _normalize_star_values(values: tuple[int, ...]) -> tuple[int, ...]:
    out: list[int] = []
    seen: set[int] = set()
    for raw in values:
        value = normalize_rating(raw)
        if value is not None and value not in seen:
            seen.add(value)
            out.append(value)
    return tuple(out)


def _normalize_categorical_values(values: tuple[str, ...]) -> tuple[str, ...]:
    out: list[str] = []
    seen: set[str] = set()
    for raw in values:
        value = raw.strip()
        if not value or value in seen:
            continue
        seen.add(value)
        out.append(value)
    return tuple(out)


def _clause_token(clause: BrowseFilterClause) -> dict[str, object]:
    if isinstance(clause, StarsInFilter):
        return {"starsIn": {"values": list(clause.values)}}
    if isinstance(clause, StarsNotInFilter):
        return {"starsNotIn": {"values": list(clause.values)}}
    if isinstance(clause, NameContainsFilter):
        return {"nameContains": {"value": clause.value}}
    if isinstance(clause, NameNotContainsFilter):
        return {"nameNotContains": {"value": clause.value}}
    if isinstance(clause, NotesContainsFilter):
        return {"notesContains": {"value": clause.value}}
    if isinstance(clause, NotesNotContainsFilter):
        return {"notesNotContains": {"value": clause.value}}
    if isinstance(clause, UrlContainsFilter):
        return {"urlContains": {"value": clause.value}}
    if isinstance(clause, UrlNotContainsFilter):
        return {"urlNotContains": {"value": clause.value}}
    if isinstance(clause, DateRangeFilter):
        return {"dateRange": {"from": clause.from_value, "to": clause.to_value}}
    if isinstance(clause, WidthCompareFilter):
        return {"widthCompare": {"op": clause.op, "value": clause.value}}
    if isinstance(clause, HeightCompareFilter):
        return {"heightCompare": {"op": clause.op, "value": clause.value}}
    if isinstance(clause, MetricMissingFilter):
        return {"metricMissing": {"key": clause.key}}
    if isinstance(clause, MetricRangeFilter):
        bounds: dict[str, object] = {"key": clause.key}
        if clause.min_value is not None:
            bounds["min"] = clause.min_value
        if clause.max_value is not None:
            bounds["max"] = clause.max_value
        return {"metricRange": bounds}
    if isinstance(clause, CategoricalInFilter):
        return {"categoricalIn": {"key": clause.key, "values": list(clause.values)}}
    raise TypeError(f"unsupported filter clause: {clause!r}")


def _sort_token(sort: BrowseSortSpec) -> dict[str, object]:
    primary, *rest = sort_terms(sort)
    payload: dict[str, object] = {"kind": primary.kind, "key": primary.key, "dir": primary.direction}
    if rest:
        payload["thenBy"] = [{"kind": term.kind, "key": term.key, "dir": term.direction} for term in rest]
    return payload


def _derived_metric_token(spec: DerivedMetricSpec | None) -> dict[str, object] | None:
    normalized = normalize_derived_metric_spec(spec)
    if normalized is None:
        return None
    return {
        "version": 1,
        "id": normalized.id,
        "name": normalized.name,
        "intercept": normalized.intercept,
        "numericTerms": [
            {
                "key": term.key,
                "weight": term.weight,
                "missing": term.missing,
                "zNormalize": term.z_normalize,
            }
            for term in normalized.numeric_terms
        ],
        "categoricalTerms": [
            {"key": term.key, "value": term.value, "weight": term.weight}
            for term in normalized.categorical_terms
        ],
    }
