"""Browse/search/item helpers shared by Lenslet server modules."""

from __future__ import annotations

import io
import time
from collections.abc import Iterator
from contextlib import contextmanager, nullcontext
from datetime import datetime, timezone
from dataclasses import replace
from functools import lru_cache
from typing import Any, Callable, Iterable, Mapping, cast

from fastapi import HTTPException, Request

from ..browse.names import natural_name_key
from ..browse.query import (
    BrowseQueryFolderEntry,
    BrowseQueryRecord,
    BrowseQueryResult,
    BrowseQuerySpec,
    DerivedMetricStatus,
    browse_analysis_query_key,
    browse_query_request_token,
    evaluate_browse_records,
    is_derived_metric_key,
    query_dependency_manifest,
)
from ..browse.ratings import normalize_rating, rating_counts
from ..diagnostics import request_phase
from ..metrics import HistogramDomain, histogram_summary, normalize_metric_mapping
from ..media_errors import MediaDecodeError, MediaError, MediaReadError
from ..media_policy import build_original_media_policy
from .cache.browse import (
    CACHE_PERSIST_QUEUED,
    CACHE_PERSIST_SKIPPED,
    CACHE_PERSIST_WRITTEN,
    RecursiveBrowseCache,
    RecursiveCachePersistStatus,
    RecursiveCachedItemSnapshot,
)
from .metadata import ImageMetadataInput, read_jpeg_info, read_png_info, read_webp_info
from .context import get_request_context
from .generation import build_browse_generation_token
from .hotpath import HotpathTelemetry
from .media import media_failure_to_http_error, resolve_local_file_path
from .models import (
    BROWSE_QUERY_DEFAULT_LIMIT,
    BrowseFolderEntryPayload,
    BrowseFolderPayload,
    BrowseItemPayload,
    BrowseQueryResponse,
    BrowseSearchResultsPayload,
    BrowseFacetCountProvenancePayload,
    BrowseFacetsPayload,
    CategoricalFacetPayload,
    CategoricalValueFacetPayload,
    DerivedMetricStatusPayload,
    DerivedMetricZStatPayload,
    BrowseFieldCapabilitiesPayload,
    FieldCapabilitiesPayload,
    FieldCapabilityPayload,
    ImageMetadataResponse,
    MetricFacetPayload,
    MetricHistogramFacetPayload,
    MetricCategoryFacetPayload,
    QueryDependencyManifestPayload,
    Sidecar,
)
from .paths import canonical_item_path, canonical_path
from .sidecars import sidecar_from_state
from ..storage.base import (
    BrowseAppStorage,
    BrowseItem,
    BrowseQueryStorage,
    BrowseStorage,
    BrowseWindowStorage,
    MediaStorage,
    RecursiveLimitStorage,
    SearchStorage,
    SidecarState,
    SidecarStorage,
)
from ..storage.image_header import HeaderCapture
from ..storage.search_text import build_search_haystack, sidecar_source_fields
from ..storage.sidecar_state import sidecar_version
from ..storage.table.row_store import TableRowViewItem
from ..storage.table.storage import TableBrowseIndex, TableStorage


BrowseItemRecord = BrowseItem | RecursiveCachedItemSnapshot
ToItemFn = Callable[[BrowseStorage, BrowseItemRecord], BrowseItemPayload]


def storage_from_request(request: Request) -> BrowseAppStorage:
    return get_request_context(request).storage


def check_image_column(storage: TableStorage, request: Request) -> None:
    expected = request.headers.get("x-lenslet-image-column")
    if expected is not None and expected != storage.source_column_id:
        raise HTTPException(409, "image_column_changed")


def check_image_publication(storage: BrowseAppStorage, request: Request) -> None:
    # The same column can be active again by the time a delayed edit
    # reaches us. Compare while resolve_image_edit still pins that source.
    expected = request.headers.get("x-lenslet-image-publication")
    if expected is not None and (not isinstance(storage, TableStorage) or expected != storage.source_generation.hex):
        raise HTTPException(409, "image_column_changed")


def table_snapshot_for_read(storage: TableStorage, request: Request) -> TableStorage:
    snapshot = storage.query_snapshot()
    # A peer can change the column while this request is in transit. Check
    # against the snapshot used for the read, before resolving even one path.
    check_image_column(snapshot, request)
    return snapshot


def read_storage_from_request(request: Request) -> BrowseAppStorage:
    """Use one image column for validation, metadata and media reads throughout a request."""
    storage = storage_from_request(request)
    return table_snapshot_for_read(storage, request) if isinstance(storage, TableStorage) else storage


def ensure_image(storage: BrowseStorage, path: str) -> None:
    try:
        storage.validate_image_path(path)
    except FileNotFoundError as exc:
        raise HTTPException(404, "file not found") from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


def _resolved_image_path(storage: BrowseAppStorage, path: str) -> str:
    resolved_path = canonical_path(path)
    ensure_image(storage, resolved_path)
    return resolved_path


def resolve_image_request(path: str, request: Request) -> tuple[BrowseAppStorage, str]:
    storage = read_storage_from_request(request)
    return storage, _resolved_image_path(storage, path)


@contextmanager
def resolve_image_edit(path: str, request: Request) -> Iterator[tuple[BrowseAppStorage, str, str | None]]:
    storage = storage_from_request(request)
    table = storage if isinstance(storage, TableStorage) else None
    # A switch can reuse this path. Hold the source through the cache
    # lookup and in-memory commit, but release it before any disk flush.
    with table.pin_source_for_edit() if table is not None else nullcontext():
        if table is not None:
            check_image_column(table, request)
        yield storage, _resolved_image_path(storage, path), table.source_column_id if table is not None else None


def build_sidecar(storage: SidecarStorage, path: str) -> Sidecar:
    sidecar_state = storage.get_sidecar_readonly(path)
    return build_sidecar_from_state(storage, path, sidecar_state)


def build_sidecar_from_state(storage: SidecarStorage, path: str, sidecar_state: SidecarState) -> Sidecar:
    sidecar = sidecar_from_state(sidecar_state)
    enrichment = storage.sidecar_enrichment_for_path(path)
    if not enrichment:
        return sidecar
    return sidecar.model_copy(update=enrichment)


def _metadata_source(
    storage: MediaStorage, path: str, fmt: str,
) -> tuple[ImageMetadataInput, HeaderCapture | None]:
    local = resolve_local_file_path(storage, path, require_regular=True)
    if local is not None:
        return local[0], None
    cached = getattr(storage, "cached_image_header", None)
    header = cached(path) if cached else None
    if header and header.format == fmt:
        return header, None
    # A disk thumbnail has no embedded metadata. When the Inspector opens
    # the original first, use the same bounded capture as a fresh render.
    read_remote = getattr(storage, "read_remote_metadata", None)
    remote = read_remote(path, fmt) if read_remote else None
    if remote is not None:
        return io.BytesIO(remote.data), remote.capture
    return io.BytesIO(storage.read_bytes(path)), None


def build_image_metadata(storage: MediaStorage, path: str) -> ImageMetadataResponse:
    mime = storage.guess_mime(path)
    reader = {"image/png": read_png_info, "image/jpeg": read_jpeg_info, "image/webp": read_webp_info}.get(mime)
    if reader is None:
        raise HTTPException(415, "metadata reading supports PNG, JPEG, and WebP images only")

    fmt = mime.removeprefix("image/")
    try:
        source, capture = _metadata_source(storage, path, fmt)
    except HTTPException:
        raise
    except (FileNotFoundError, MediaError) as exc:
        raise media_failure_to_http_error(exc) from exc
    except (OSError, ValueError) as exc:
        raise media_failure_to_http_error(MediaReadError.from_exception(path, exc)) from exc

    try:
        meta = reader(source, capture=capture)
    except HTTPException:
        raise
    except FileNotFoundError as exc:
        raise media_failure_to_http_error(exc) from exc
    except OSError as exc:
        raise media_failure_to_http_error(MediaReadError.from_exception(path, exc)) from exc
    except Exception as exc:  # pragma: no cover - unexpected parse errors
        raise media_failure_to_http_error(MediaDecodeError.from_exception(path, exc)) from exc

    return ImageMetadataResponse(path=path, format=fmt, meta=meta)


# Adjusting an interval often brings back much of the preceding page.
# Reuse only UTC timestamp formatting, independent of identity and access.
@lru_cache(maxsize=2 * BROWSE_QUERY_DEFAULT_LIMIT)
def _added_at(mtime: float) -> str | None:
    return datetime.fromtimestamp(mtime, tz=timezone.utc).isoformat() if mtime > 0 else None


def build_item_payload(
    cached: BrowseItemRecord,
    sidecar_state: SidecarState,
    source: str | None = None,
    categoricals: dict[str, str] | None = None,
    *,
    show_source: bool = True,
) -> BrowseItemPayload:
    query_sidecar = getattr(cached, "sidecar_snapshot", None)
    if query_sidecar is not None:
        sidecar_state = query_sidecar
    if source is None:
        source = getattr(cached, "source", None)
    canonical = canonical_item_path(cached.path)
    metrics = normalize_metric_mapping(getattr(cached, "metrics", None))
    mutable_metrics = normalize_metric_mapping(sidecar_state.get("metrics"))
    if mutable_metrics:
        metrics = metrics or {}
        metrics.update(mutable_metrics)
    metric_labels = getattr(cached, "metric_labels", None)
    if categoricals is None:
        categoricals = getattr(cached, "categoricals", None)
    url = getattr(cached, "url", None)
    policy_source = url or source
    original_media = build_original_media_policy(
        policy_source,
        show_source=show_source,
        proxy_available=policy_source is not None,
        direct_browser_allowed=bool(url),
        direct_browser_preferred=bool(url),
        local_streaming_available=policy_source is not None and not url,
    )
    added_at = _added_at(float(getattr(cached, "mtime", 0) or 0))
    return BrowseItemPayload(
        path=canonical,
        name=cached.name,
        mime=cached.mime,
        width=cached.width,
        height=cached.height,
        size=cached.size,
        has_thumbnail=True,
        has_metadata=True,
        added_at=added_at,
        version=sidecar_version(sidecar_state),
        star=normalize_rating(sidecar_state.get("star")),
        notes=sidecar_state.get("notes", ""),
        tags=sidecar_state.get("tags", []),
        url=url if show_source else None,
        source=source if show_source else None,
        metrics=metrics,
        mutable_metric_keys=sorted(mutable_metrics or {}),
        metric_labels=metric_labels or None,
        categoricals=categoricals or None,
        original_media=original_media.to_payload(),
    )


def build_browse_item(
    storage: BrowseAppStorage, cached: BrowseItemRecord, *, show_source: bool = True,
) -> BrowseItemPayload:
    """Use the captured row for queries and live annotations for ordinary listings."""
    if (
        isinstance(storage, TableStorage)
        and isinstance(cached, TableRowViewItem)
        and cached.sidecar_snapshot is not None
    ):
        return build_table_query_item_payload(cached, show_source=show_source)
    if isinstance(storage, TableStorage) and isinstance(cached, RecursiveCachedItemSnapshot):
        # A recursive listing can outlive a measurement made on inspection.
        # Read the pinned column's live media fields without probing the file.
        width, height = storage.get_dimensions(cached.path)
        size = storage.size(cached.path)
        if (width, height, size) != (cached.width, cached.height, cached.size):
            cached = replace(cached, width=width, height=height, size=size)
    sidecar_state = storage.get_sidecar_readonly(cached.path)
    return build_item_payload(
        cached,
        sidecar_state,
        show_source=show_source,
        categoricals=categoricals_for_cached_item(storage, cached),
    )


def build_table_query_item_payload(
    cached: TableRowViewItem,
    *,
    show_source: bool,
) -> BrowseItemPayload:
    """Build one table window DTO from its already-projected row snapshot."""
    sidecar_state = cast(SidecarState, cached.sidecar_snapshot)
    source = cached.source if show_source else None
    policy_source = cached.url or cached.source
    original_media = build_original_media_policy(
        policy_source,
        show_source=show_source,
        proxy_available=policy_source is not None,
        direct_browser_allowed=bool(cached.url),
        direct_browser_preferred=bool(cached.url),
        local_streaming_available=policy_source is not None and not cached.url,
    )
    mtime = float(cached.mtime or 0)
    return BrowseItemPayload(
        path=canonical_item_path(cached.path),
        name=cached.name,
        mime=cached.mime,
        width=cached.width,
        height=cached.height,
        size=cached.size,
        has_thumbnail=True,
        has_metadata=True,
        added_at=_added_at(mtime),
        version=sidecar_version(sidecar_state),
        star=normalize_rating(sidecar_state.get("star")),
        notes=sidecar_state.get("notes", ""),
        tags=sidecar_state.get("tags", []),
        url=cached.url if show_source else None,
        source=source,
        metrics=cached.metrics or None,
        mutable_metric_keys=list(cached.mutable_metric_keys),
        metric_labels=cached.metric_labels or None,
        categoricals=cached.categoricals or None,
        original_media=original_media.to_payload(),
    )


def categoricals_for_cached_item(storage: BrowseStorage, cached: BrowseItemRecord) -> dict[str, str] | None:
    getter = getattr(storage, "categoricals_for_path", None)
    if callable(getter):
        categoricals = getter(cached.path)
        return categoricals or None
    categoricals = getattr(cached, "categoricals", None)
    return categoricals or None


def _categorical_keys_from_cached_items(cached_items: Iterable[Any]) -> list[str]:
    categorical_keys: set[str] = set()
    for cached in cached_items:
        categoricals = getattr(cached, "categoricals", None)
        if not isinstance(categoricals, dict):
            continue
        for raw_key in categoricals.keys():
            key = str(raw_key).strip()
            if key:
                categorical_keys.add(key)
    return sorted(categorical_keys)


def _categorical_keys_from_storage(storage: BrowseStorage) -> list[str] | None:
    getter = getattr(storage, "categorical_keys", None)
    if not callable(getter):
        return None
    keys: set[str] = set()
    for raw_key in getter():
        key = str(raw_key).strip()
        if key:
            keys.add(key)
    return sorted(keys)


def _metric_keys_from_storage(storage: BrowseStorage) -> list[str] | None:
    getter = getattr(storage, "metric_keys", None)
    if not callable(getter):
        return None
    keys: set[str] = set()
    for raw_key in getter():
        key = str(raw_key).strip()
        if key:
            keys.add(key)
    return sorted(keys)


def _metric_keys_for_folder(
    storage: BrowseStorage,
    canonical_path: str,
    index: Any,
    *,
    recursive: bool,
    snapshots: tuple[RecursiveCachedItemSnapshot, ...] | None = None,
) -> list[str]:
    storage_keys = _metric_keys_from_storage(storage)
    if storage_keys is not None:
        return storage_keys
    if recursive:
        items = snapshots if snapshots is not None else storage.items_in_scope(canonical_path)
    else:
        items = getattr(index, "items", []) or []
    keys: set[str] = set()
    for item in items:
        if metrics := getattr(item, "metrics", None):
            keys.update(normalize_metric_mapping(metrics) or ())
    sidecar_keys = getattr(storage, "sidecar_metric_keys_for_paths", None)
    if callable(sidecar_keys):
        keys.update(sidecar_keys(item.path for item in items))
    return sorted(keys)


def _categorical_keys_for_folder(
    storage: BrowseStorage,
    canonical_path: str,
    index: Any,
    *,
    recursive: bool,
    snapshots: Iterable[RecursiveCachedItemSnapshot] | None = None,
) -> list[str]:
    storage_keys = _categorical_keys_from_storage(storage)
    if storage_keys is not None:
        return storage_keys
    if recursive:
        if snapshots is not None:
            return _categorical_keys_from_cached_items(snapshots)
        return _categorical_keys_from_cached_items(storage.items_in_scope(canonical_path))
    return _categorical_keys_from_cached_items(getattr(index, "items", []) or [])


FACET_HISTOGRAM_BINS = 40


def _histogram_payload(
    values: list[float], domain: HistogramDomain | None,
) -> MetricHistogramFacetPayload | None:
    histogram = histogram_summary(values, FACET_HISTOGRAM_BINS, domain=domain)
    return MetricHistogramFacetPayload(**histogram) if histogram is not None else None


def _metric_labels_from_items(items: Iterable[BrowseItemPayload]) -> dict[str, str]:
    labels: dict[str, str] = {}
    for item in items:
        for key, label in (item.metric_labels or {}).items():
            if key and label:
                labels.setdefault(key, label)
    return labels


def _field_capabilities_payload(
    metric_keys: Iterable[str],
    categorical_keys: Iterable[str],
    *,
    items: Iterable[BrowseItemPayload] = (),
) -> FieldCapabilitiesPayload:
    metric_key_list = sorted(dict.fromkeys(metric_keys))
    categorical_key_list = sorted(dict.fromkeys(categorical_keys))
    labels = _metric_labels_from_items(items)
    metrics: dict[str, FieldCapabilityPayload] = {}
    for key in metric_key_list:
        derived = is_derived_metric_key(key)
        metrics[key] = FieldCapabilityPayload(
            key=key,
            raw_key=key,
            label=labels.get(key),
            kind="metric",
            source="derived" if derived else "backend",
            display=True,
            sortable=True,
            filterable=True,
            numeric_formula_input=not derived,
        )
    categoricals = {
        key: FieldCapabilityPayload(
            key=key,
            raw_key=key,
            kind="categorical",
            source="backend",
            display=True,
            filterable=True,
            categorical_input=True,
        )
        for key in categorical_key_list
    }
    return FieldCapabilitiesPayload(
        metrics=metrics,
        categoricals=categoricals,
        display_metrics=metric_key_list,
        sortable_metrics=metric_key_list,
        filterable_metrics=metric_key_list,
        numeric_formula_inputs=[
            key for key in metric_key_list
            if not is_derived_metric_key(key)
        ],
        categorical_inputs=categorical_key_list,
    )


def _facet_query_spec(spec: BrowseQuerySpec, scope_total: int) -> BrowseQuerySpec:
    # Facets describe all matches, including those outside a sparse selection.
    return replace(
        spec, offset=0, limit=max(1, scope_total), anchor_path=None, anchor_before=None, anchor_value=None, window_paths=(),
    )


def _query_input_keys(
    storage: BrowseStorage,
    records: tuple[BrowseQueryRecord[BrowseItemPayload], ...],
) -> tuple[set[str], set[str]]:
    """Use the full scope's fields for derived inputs, before filtering or projection."""
    metrics = _metric_keys_from_storage(storage)
    categoricals = _categorical_keys_from_storage(storage)
    return (
        set(metrics) if metrics is not None else {key for row in records for key in row.metrics or {}},
        set(categoricals) if categoricals is not None else {
            key for row in records for key in row.categoricals or {}
        },
    )


def _facets_from_records(
    canonical: str,
    generated_at: str,
    records: tuple[BrowseQueryRecord[BrowseItemPayload], ...],
    *,
    spec: BrowseQuerySpec,
    scope_total: int,
    metric_keys: set[str],
    categorical_keys: set[str],
) -> BrowseFacetsPayload:
    facet_spec = _facet_query_spec(spec, scope_total)
    evaluation = evaluate_browse_records(
        records,
        facet_spec,
        metric_keys=metric_keys,
        categorical_keys=categorical_keys,
    )
    filtered_records = evaluation.window
    if evaluation.derived_metric_status.key:
        metric_keys.add(evaluation.derived_metric_status.key)
    if spec.facet_fields is not None:
        metric_keys.intersection_update(spec.facet_fields.metric_keys)
        categorical_keys.intersection_update(spec.facet_fields.categorical_keys)
    metric_key_list = sorted(metric_keys)
    categorical_key_list = sorted(categorical_keys)
    domains = dict(spec.facet_fields.histogram_domains) if spec.facet_fields else {}
    metric_values: dict[str, list[float]] = {key: [] for key in metric_key_list}
    metric_categories: dict[str, dict[tuple[float, str], int]] = {}
    categorical_counts: dict[str, dict[str, int]] = {
        key: {} for key in categorical_key_list
    }

    for record in filtered_records:
        item = record.payload
        metrics = normalize_metric_mapping(record.metrics)
        if isinstance(metrics, dict):
            for key in metric_key_list:
                value = metrics.get(key)
                if value is None:
                    continue
                metric_values[key].append(value)
                label = (item.metric_labels or {}).get(key)
                if label:
                    category_key = (value, str(label))
                    categories = metric_categories.setdefault(key, {})
                    categories[category_key] = categories.get(category_key, 0) + 1
        for key in categorical_key_list:
            raw_value = (record.categoricals or {}).get(key)
            if raw_value is None:
                continue
            value = str(raw_value).strip()
            if not value:
                continue
            counts = categorical_counts[key]
            counts[value] = counts.get(value, 0) + 1

    item_payloads = [record.payload for record in filtered_records]
    return BrowseFacetsPayload(
        path=canonical,
        generated_at=generated_at,
        analysis_query_key=browse_analysis_query_key(spec),
        total_items=evaluation.filtered_total,
        rating_counts=(
            rating_counts(record.star for record in filtered_records)
            if spec.facet_fields and spec.facet_fields.include_ratings
            else None
        ),
        count_provenance=BrowseFacetCountProvenancePayload(
            scope_total=scope_total,
            query_filtered_total=evaluation.filtered_total,
            loaded_window_total=None,
            source="backend_query",
        ),
        metric_keys=metric_key_list,
        categorical_keys=categorical_key_list,
        metrics={
            key: MetricFacetPayload(
                histogram=_histogram_payload(values, domains.get(key)),
                categories=[
                    MetricCategoryFacetPayload(
                        code=code,
                        label=label,
                        population_count=count,
                    )
                    for (code, label), count in sorted(
                        metric_categories.get(key, {}).items(),
                        key=lambda item: (item[0][0], item[0][1]),
                    )
                ],
            )
            for key, values in metric_values.items()
        },
        categoricals={
            key: CategoricalFacetPayload(
                values=[
                    CategoricalValueFacetPayload(value=value, population_count=count)
                    for value, count in sorted(
                        counts.items(),
                        key=lambda item: (-item[1], item[0]),
                    )
                ]
            )
            for key, counts in categorical_counts.items()
        },
        field_capabilities=_field_capabilities_payload(
            metric_key_list,
            categorical_key_list,
            items=item_payloads,
        ),
        dependency_manifest=_dependency_manifest_payload(
            spec,
            facet_metric_keys=metric_key_list,
            facet_categorical_keys=categorical_key_list,
        ),
    )


def _facets_from_items(
    storage: BrowseStorage,
    canonical: str,
    index: Any,
    *,
    spec: BrowseQuerySpec,
    recursive: bool,
    to_item: ToItemFn,
) -> BrowseFacetsPayload:
    raw_items = (
        storage.items_in_scope(canonical)
        if recursive
        else list(getattr(index, "items", []) or [])
    )
    records = _records_from_items(storage, raw_items, to_item)
    metric_keys, categorical_keys = _query_input_keys(storage, records)
    return _facets_from_records(
        canonical,
        index.generated_at,
        records,
        spec=spec,
        scope_total=len(raw_items),
        metric_keys=metric_keys,
        categorical_keys=categorical_keys,
    )


def build_folder_facets(
    storage: BrowseStorage,
    spec: BrowseQuerySpec,
    to_item: ToItemFn,
) -> BrowseFacetsPayload:
    canonical = canonical_path(spec.path)
    index = _load_folder_index(storage, canonical, recursive=spec.recursive)
    facet_provider = getattr(storage, "facet_summary_for_query", None)
    if callable(facet_provider):
        try:
            raw_payload = facet_provider(spec, bins=FACET_HISTOGRAM_BINS)
        except ValueError as exc:
            raise HTTPException(400, "invalid path") from exc
        except FileNotFoundError as exc:
            raise HTTPException(404, "folder not found") from exc
        return build_folder_facets_from_summary(raw_payload, spec)
    return _facets_from_items(
        storage,
        canonical,
        index,
        spec=spec,
        recursive=spec.recursive,
        to_item=to_item,
    )


def build_folder_facets_from_summary(
    raw_payload: Mapping[str, Any],
    spec: BrowseQuerySpec,
) -> BrowseFacetsPayload:
    payload = BrowseFacetsPayload.model_validate(raw_payload)
    return payload.model_copy(update={
        "analysis_query_key": payload.analysis_query_key or browse_analysis_query_key(spec),
        "field_capabilities": _field_capabilities_payload(
            payload.metric_keys,
            payload.categorical_keys,
        ),
        "dependency_manifest": _dependency_manifest_payload(
            spec,
            facet_metric_keys=payload.metric_keys,
            facet_categorical_keys=payload.categorical_keys,
        ),
    })


RECURSIVE_SORT_MODE_SCAN = "scan"
RECURSIVE_CACHE_BUILD_MAX_RETRIES = 2
RECURSIVE_ITEMS_HARD_LIMIT = 10_000
RECURSIVE_WINDOW_MAX_LIMIT = 10_000
BROWSE_QUERY_FALLBACK_MAX_ITEMS = 10_000


def _raise_recursive_items_limit() -> None:
    raise HTTPException(
        413,
        "recursive folder listing exceeds server safety limit; refine the path or use count_only",
    )


def _raise_browse_query_fallback_limit() -> None:
    raise HTTPException(
        413,
        "browse query fallback exceeds server safety limit; backend row-query support is required for larger scopes",
    )


def _recursive_items_hard_limit(storage: RecursiveLimitStorage) -> int | None:
    try:
        limit = storage.recursive_items_hard_limit()
    except Exception:
        return RECURSIVE_ITEMS_HARD_LIMIT
    if limit is None:
        return None
    try:
        parsed_limit = int(limit)
    except (TypeError, ValueError):
        return RECURSIVE_ITEMS_HARD_LIMIT
    if parsed_limit <= 0:
        return None
    return parsed_limit


def _snapshots_from_cached_items(
    cached_items: Iterable[Any],
) -> tuple[RecursiveCachedItemSnapshot, ...]:
    return tuple(
        RecursiveCachedItemSnapshot.from_cached_item(cached)
        for cached in cached_items
    )


def _items_in_scope_window(
    storage: BrowseStorage,
    canonical_path: str,
    *,
    offset: int,
    limit: int,
) -> list[Any]:
    window_loader = getattr(storage, "items_in_scope_window", None)
    if callable(window_loader):
        window_storage = cast(BrowseWindowStorage, storage)
        return list(window_storage.items_in_scope_window(canonical_path, offset, limit))
    return list(storage.items_in_scope(canonical_path))[offset:offset + limit]


def _validate_recursive_window(offset: int, limit: int | None) -> None:
    if offset < 0:
        raise HTTPException(400, "offset must be greater than or equal to 0")
    if limit is None:
        return
    if limit <= 0:
        raise HTTPException(400, "limit must be greater than 0")
    if limit > RECURSIVE_WINDOW_MAX_LIMIT:
        raise HTTPException(400, f"limit must be less than or equal to {RECURSIVE_WINDOW_MAX_LIMIT}")


def _build_recursive_snapshots(
    storage: BrowseStorage,
    canonical_path: str,
    *,
    max_items: int | None = None,
) -> tuple[tuple[RecursiveCachedItemSnapshot, ...], int]:
    if max_items is not None:
        try:
            total_items = int(storage.count_in_scope(canonical_path))
        except AttributeError:
            snapshots = _snapshots_from_cached_items(storage.items_in_scope(canonical_path))
            if len(snapshots) > max_items:
                _raise_recursive_items_limit()
            return snapshots, len(snapshots)
        if total_items > max_items:
            _raise_recursive_items_limit()
        snapshots = _snapshots_from_cached_items(storage.items_in_scope(canonical_path))
        return snapshots, total_items

    snapshots = _snapshots_from_cached_items(storage.items_in_scope(canonical_path))
    return snapshots, len(snapshots)


def _count_recursive_items(
    storage: BrowseStorage,
    canonical_path: str,
) -> int:
    return int(storage.count_in_scope(canonical_path))


def _build_recursive_window_snapshots(
    storage: BrowseStorage,
    canonical_path: str,
    *,
    offset: int,
    limit: int,
) -> tuple[tuple[RecursiveCachedItemSnapshot, ...], int]:
    total_items = _count_recursive_items(storage, canonical_path)
    if offset >= total_items:
        return (), total_items
    cached_items = _items_in_scope_window(
        storage,
        canonical_path,
        offset=offset,
        limit=limit,
    )
    return _snapshots_from_cached_items(cached_items), total_items


def _record_recursive_cache_persist_status(
    hotpath_metrics: HotpathTelemetry,
    status: RecursiveCachePersistStatus,
) -> None:
    if status == CACHE_PERSIST_WRITTEN:
        hotpath_metrics.increment("folders_recursive_cache_persist_write_total")
    elif status == CACHE_PERSIST_QUEUED:
        hotpath_metrics.increment("folders_recursive_cache_persist_queued_total")
    elif status == CACHE_PERSIST_SKIPPED:
        hotpath_metrics.increment("folders_recursive_cache_persist_skipped_total")


def _load_or_build_recursive_snapshots(
    storage: BrowseStorage,
    canonical_path: str,
    *,
    sort_mode: str,
    browse_cache: RecursiveBrowseCache,
    defer_persist: bool = False,
    hotpath_metrics: HotpathTelemetry | None = None,
) -> tuple[tuple[RecursiveCachedItemSnapshot, ...], int]:
    generation_token = build_browse_generation_token(storage)
    max_items = _recursive_items_hard_limit(storage)
    for _attempt in range(RECURSIVE_CACHE_BUILD_MAX_RETRIES):
        cached_window = browse_cache.load(canonical_path, sort_mode, generation_token)
        if cached_window is not None:
            window, source = cached_window
            if hotpath_metrics is not None:
                hotpath_metrics.increment("folders_recursive_cache_hit_total")
                if source == "disk":
                    hotpath_metrics.increment("folders_recursive_cache_hit_disk_total")
                else:
                    hotpath_metrics.increment("folders_recursive_cache_hit_memory_total")
            return window.items, window.total_items

        if hotpath_metrics is not None:
            hotpath_metrics.increment("folders_recursive_cache_miss_total")

        snapshots, total_items = _build_recursive_snapshots(
            storage,
            canonical_path,
            max_items=max_items,
        )

        latest_generation = build_browse_generation_token(storage)
        if latest_generation != generation_token:
            if hotpath_metrics is not None:
                hotpath_metrics.increment("folders_recursive_cache_stale_generation_total")
            generation_token = latest_generation
            try:
                latest_index = storage.load_recursive_index(canonical_path)
            except (FileNotFoundError, ValueError):
                break
            if latest_index is None:
                break
            continue

        _window, persist_status = browse_cache.save(
            canonical_path,
            sort_mode,
            generation_token,
            snapshots,
            defer_persist=defer_persist,
        )
        if hotpath_metrics is not None:
            _record_recursive_cache_persist_status(hotpath_metrics, persist_status)
        return snapshots, total_items

    return _build_recursive_snapshots(
        storage,
        canonical_path,
        max_items=max_items,
    )


def warm_recursive_cache(
    storage: BrowseStorage,
    path: str,
    browse_cache: RecursiveBrowseCache | None,
    *,
    hotpath_metrics: HotpathTelemetry | None = None,
) -> int:
    if browse_cache is None:
        return int(storage.count_in_scope(path))
    try:
        root_index = storage.load_recursive_index(path)
    except (FileNotFoundError, ValueError):
        return 0
    if root_index is None:
        return 0
    canonical = canonical_path(path)
    max_items = _recursive_items_hard_limit(storage)
    if max_items is not None:
        total_items = _count_recursive_items(storage, canonical)
        if total_items > max_items:
            return total_items
    _snapshots, total_items = _load_or_build_recursive_snapshots(
        storage,
        canonical,
        sort_mode=RECURSIVE_SORT_MODE_SCAN,
        browse_cache=browse_cache,
        defer_persist=False,
        hotpath_metrics=hotpath_metrics,
    )
    return total_items


def _load_folder_index(storage: BrowseStorage, canonical: str, *, recursive: bool) -> Any:
    try:
        if recursive:
            index = storage.load_recursive_index(canonical)
        else:
            index = storage.load_index(canonical)
        if index is None:
            raise FileNotFoundError(canonical)
        return index
    except ValueError as exc:
        raise HTTPException(400, "invalid path") from exc
    except FileNotFoundError as exc:
        raise HTTPException(404, "folder not found") from exc


def _folder_payloads(entries: Iterable[BrowseQueryFolderEntry]) -> list[BrowseFolderEntryPayload]:
    return [BrowseFolderEntryPayload(name=entry.name, kind=entry.kind) for entry in entries]


def _folder_entries(storage: BrowseStorage, index: Any) -> list[BrowseFolderEntryPayload]:
    if isinstance(index, TableBrowseIndex):
        return _folder_payloads(index.folder_entries)
    return [
        BrowseFolderEntryPayload(
            name=name,
            kind="leaf" if storage.is_known_leaf_folder(storage.join(index.path, name)) else "branch",
        )
        for name in sorted(index.dirs, key=natural_name_key)
    ]


def _direct_folder_total_items(index: Any) -> int:
    total_items = getattr(index, "total_items", None)
    if isinstance(total_items, int):
        return total_items
    return len(getattr(index, "items", []) or [])


def _build_direct_folder_payload(
    storage: BrowseStorage,
    canonical: str,
    index: Any,
    to_item: ToItemFn,
    *,
    count_only: bool,
) -> BrowseFolderPayload:
    if count_only:
        return BrowseFolderPayload(
            path=canonical,
            generated_at=index.generated_at,
            items=[],
            folders=_folder_entries(storage, index),
            metric_keys=[],
            categorical_keys=[],
            total_items=_direct_folder_total_items(index),
        )

    return BrowseFolderPayload(
        path=canonical,
        generated_at=index.generated_at,
        items=[to_item(storage, it) for it in index.items],
        folders=_folder_entries(storage, index),
        metric_keys=_metric_keys_for_folder(storage, canonical, index, recursive=False),
        categorical_keys=_categorical_keys_for_folder(storage, canonical, index, recursive=False),
        total_items=None,
    )


def _load_recursive_payload_snapshots(
    storage: BrowseStorage,
    canonical: str,
    browse_cache: RecursiveBrowseCache | None,
    hotpath_metrics: HotpathTelemetry | None,
) -> tuple[tuple[RecursiveCachedItemSnapshot, ...], int]:
    if browse_cache is not None:
        return _load_or_build_recursive_snapshots(
            storage,
            canonical,
            sort_mode=RECURSIVE_SORT_MODE_SCAN,
            browse_cache=browse_cache,
            defer_persist=True,
            hotpath_metrics=hotpath_metrics,
        )
    return _build_recursive_snapshots(
        storage,
        canonical,
        max_items=_recursive_items_hard_limit(storage),
    )


def _record_recursive_traversal(
    hotpath_metrics: HotpathTelemetry | None,
    traversal_started: float,
    total_items: int,
) -> None:
    if hotpath_metrics is None:
        return
    hotpath_metrics.observe_ms(
        "folders_recursive_traversal_ms",
        (time.perf_counter() - traversal_started) * 1000.0,
    )
    hotpath_metrics.increment("folders_recursive_items_total", total_items)


def _build_recursive_folder_payload(
    storage: BrowseStorage,
    canonical: str,
    index: Any,
    to_item: ToItemFn,
    *,
    count_only: bool,
    offset: int = 0,
    limit: int | None = None,
    browse_cache: RecursiveBrowseCache | None,
    hotpath_metrics: HotpathTelemetry | None,
) -> BrowseFolderPayload:
    _validate_recursive_window(offset, limit)
    if hotpath_metrics is not None:
        hotpath_metrics.increment("folders_recursive_requests_total")
    traversal_started = time.perf_counter()

    if count_only:
        total_items = _count_recursive_items(storage, canonical)
        _record_recursive_traversal(hotpath_metrics, traversal_started, total_items)
        return BrowseFolderPayload(
            path=canonical,
            generated_at=index.generated_at,
            items=[],
            folders=_folder_entries(storage, index),
            metric_keys=[],
            categorical_keys=[],
            total_items=total_items,
        )

    if limit is not None:
        snapshots, total_items = _build_recursive_window_snapshots(
            storage,
            canonical,
            offset=offset,
            limit=limit,
        )
    else:
        snapshots, total_items = _load_recursive_payload_snapshots(
            storage,
            canonical,
            browse_cache,
            hotpath_metrics,
        )
    _record_recursive_traversal(hotpath_metrics, traversal_started, total_items)
    return BrowseFolderPayload(
        path=canonical,
        generated_at=index.generated_at,
        items=[to_item(storage, snapshot) for snapshot in snapshots],
        folders=_folder_entries(storage, index),
        metric_keys=_metric_keys_for_folder(
            storage,
            canonical,
            index,
            recursive=True,
            snapshots=snapshots,
        ),
        categorical_keys=_categorical_keys_for_folder(
            storage,
            canonical,
            index,
            recursive=True,
            snapshots=snapshots,
        ),
        total_items=total_items if limit is not None else None,
        offset=offset if limit is not None else None,
        limit=limit,
    )


def build_folder_index(
    storage: BrowseStorage,
    path: str,
    to_item: ToItemFn,
    recursive: bool = False,
    count_only: bool = False,
    offset: int = 0,
    limit: int | None = None,
    browse_cache: RecursiveBrowseCache | None = None,
    hotpath_metrics: HotpathTelemetry | None = None,
) -> BrowseFolderPayload:
    canonical = canonical_path(path)
    if recursive:
        return _build_recursive_folder_payload(
            storage,
            canonical,
            _load_folder_index(storage, canonical, recursive=True),
            to_item,
            count_only=count_only,
            offset=offset,
            limit=limit,
            browse_cache=browse_cache,
            hotpath_metrics=hotpath_metrics,
        )

    return _build_direct_folder_payload(
        storage,
        canonical,
        _load_folder_index(storage, canonical, recursive=False),
        to_item,
        count_only=count_only,
    )


def build_folder_field_capabilities(
    storage: BrowseStorage,
    path: str,
    *,
    recursive: bool,
) -> BrowseFieldCapabilitiesPayload:
    canonical = canonical_path(path)
    index = _load_folder_index(storage, canonical, recursive=recursive)
    metric_keys = _metric_keys_for_folder(storage, canonical, index, recursive=recursive)
    categorical_keys = _categorical_keys_for_folder(
        storage,
        canonical,
        index,
        recursive=recursive,
    )
    return BrowseFieldCapabilitiesPayload(
        path=canonical,
        generated_at=index.generated_at,
        metric_keys=metric_keys,
        categorical_keys=categorical_keys,
        field_capabilities=_field_capabilities_payload(metric_keys, categorical_keys),
    )


def _query_result_payload(
    storage: BrowseStorage,
    result: BrowseQueryResult[Any],
    to_item: ToItemFn,
    spec: BrowseQuerySpec,
) -> BrowseQueryResponse:
    with request_phase("projection"):
        items = [
            item if isinstance(item, BrowseItemPayload) else to_item(storage, item)
            for item in result.items
        ]
        return BrowseQueryResponse(
            path=result.path,
            generated_at=result.generated_at,
            generation_token=result.generation_token,
            order_token=result.order_token,
            adjusted_order_token=result.adjusted_order_token,
            request_token=result.request_token,
            analysis_query_key=browse_analysis_query_key(spec),
            scope_total=result.scope_total,
            filtered_total=result.filtered_total,
            offset=result.offset,
            limit=result.limit,
            items=items,
            window_positions=list(result.window_positions),
            folders=_folder_payloads(result.folders),
            metric_keys=list(result.metric_keys),
            categorical_keys=list(result.categorical_keys),
            derived_metric_status=_derived_metric_status_payload(result.derived_metric_status),
            field_capabilities=_field_capabilities_payload(
                result.metric_keys,
                result.categorical_keys,
                items=items,
            ),
            dependency_manifest=_dependency_manifest_payload(spec),
        )


def _dependency_manifest_payload(
    spec: BrowseQuerySpec,
    *,
    facet_metric_keys: Iterable[str] = (),
    facet_categorical_keys: Iterable[str] = (),
) -> QueryDependencyManifestPayload:
    manifest = query_dependency_manifest(
        spec,
        facet_metric_keys=facet_metric_keys,
        facet_categorical_keys=facet_categorical_keys,
    )
    return QueryDependencyManifestPayload(
        fields=sorted(manifest.fields),
        metric_keys=sorted(manifest.metric_keys),
        categorical_keys=sorted(manifest.categorical_keys),
        unknown=manifest.unknown,
    )


def _derived_metric_status_payload(status: DerivedMetricStatus) -> DerivedMetricStatusPayload:
    return DerivedMetricStatusPayload(
        key=status.key,
        display_name=status.display_name,
        status=status.status,
        score_scope=status.score_scope,
        score_population_count=status.score_population_count,
        valid_count=status.valid_count,
        invalid_count=status.invalid_count,
        missing_numeric_inputs=list(status.missing_numeric_inputs),
        unavailable_categorical_inputs=list(status.unavailable_categorical_inputs),
        z_stats={
            key: DerivedMetricZStatPayload(
                mean=stat.mean,
                std=stat.std,
                count=stat.count,
            )
            for key, stat in status.z_stats.items()
        },
    )


def _sidecar_state_for_query(storage: BrowseStorage, path: str) -> SidecarState:
    getter = getattr(storage, "get_sidecar_readonly", None)
    if not callable(getter):
        return {}
    state = cast(SidecarState, getter(path))
    if not getattr(storage, "show_source", True):
        # A prebuilt dataset can have explicit source fields in its sidecars.
        return {"tags": state.get("tags", []), "notes": state.get("notes", "")}
    return state


def _query_record_from_payload(
    payload: BrowseItemPayload,
    sidecar_state: SidecarState,
) -> BrowseQueryRecord[BrowseItemPayload]:
    tags = sidecar_state.get("tags", [])
    if not isinstance(tags, list):
        tags = []
    sidecar_source, sidecar_url = sidecar_source_fields(sidecar_state)
    source = " ".join(
        value for value in (payload.source, sidecar_source)
        if value
    ) or None
    url = " ".join(
        value for value in (payload.url, sidecar_url)
        if value
    ) or None
    search_text = build_search_haystack(
        logical_path=payload.path,
        name=payload.name,
        tags=tags,
        notes=sidecar_state.get("notes", ""),
        source=source,
        url=url,
        include_source_fields=bool(source or url),
    )
    return BrowseQueryRecord(
        payload=payload,
        stable_identity=payload.path,
        path=payload.path,
        name=payload.name,
        added_at=payload.added_at,
        width=payload.width,
        height=payload.height,
        source=payload.source,
        url=payload.url,
        metrics=payload.metrics or {},
        categoricals=payload.categoricals or {},
        star=payload.star,
        notes=payload.notes,
        search_text=search_text,
    )


def _records_from_items(
    storage: BrowseStorage,
    raw_items: Iterable[Any],
    to_item: ToItemFn,
) -> tuple[BrowseQueryRecord[BrowseItemPayload], ...]:
    records: list[BrowseQueryRecord[BrowseItemPayload]] = []
    for raw_item in raw_items:
        payload = to_item(storage, raw_item)
        records.append(_query_record_from_payload(
            payload,
            _sidecar_state_for_query(storage, payload.path),
        ))
    return tuple(records)


def _raw_items_for_query_fallback(
    storage: BrowseStorage,
    canonical: str,
    index: Any,
    *,
    recursive: bool,
) -> tuple[list[Any], int]:
    if not recursive:
        raw_items = list(getattr(index, "items", []) or [])
        return raw_items, _direct_folder_total_items(index)

    max_items = _recursive_items_hard_limit(storage)
    if max_items is None or max_items > BROWSE_QUERY_FALLBACK_MAX_ITEMS:
        max_items = BROWSE_QUERY_FALLBACK_MAX_ITEMS
    scope_total = _count_recursive_items(storage, canonical)
    if max_items is not None and scope_total > max_items:
        _raise_browse_query_fallback_limit()
    return list(storage.items_in_scope(canonical)), scope_total


def _fallback_browse_query_result(
    storage: BrowseStorage,
    spec: BrowseQuerySpec,
    index: Any,
    to_item: ToItemFn,
) -> BrowseQueryResult[BrowseItemPayload]:
    raw_items, scope_total = _raw_items_for_query_fallback(
        storage,
        spec.path,
        index,
        recursive=spec.recursive,
    )
    records = _records_from_items(storage, raw_items, to_item)
    available_metric_keys, available_categorical_keys = _query_input_keys(storage, records)
    evaluation = evaluate_browse_records(
        records, spec, metric_keys=available_metric_keys, categorical_keys=available_categorical_keys,
    )
    generation = build_browse_generation_token(storage)
    if evaluation.order_token:
        generation += f"|{evaluation.order_token}"
    if evaluation.derived_metric_status.key:
        available_metric_keys.add(evaluation.derived_metric_status.key)
    return BrowseQueryResult(
        path=spec.path,
        generated_at=index.generated_at,
        generation_token=generation,
        order_token=evaluation.order_token or generation,
        adjusted_order_token=evaluation.adjusted_order_token,
        request_token=browse_query_request_token(spec),
        scope_total=scope_total,
        filtered_total=evaluation.filtered_total,
        offset=evaluation.offset,
        limit=spec.limit,
        window_positions=evaluation.window_positions,
        items=tuple(
            _project_query_payload(record, spec)
            for record in evaluation.window
        ),
        folders=tuple(
            BrowseQueryFolderEntry(name=folder.name, kind=folder.kind)
            for folder in _folder_entries(storage, index)
        ),
        metric_keys=tuple(
            key for key in spec.projection.metric_keys if key in available_metric_keys
        ),
        categorical_keys=tuple(
            key for key in spec.projection.categorical_keys
            if key in available_categorical_keys
        ),
        derived_metric_status=evaluation.derived_metric_status,
    )


def _project_query_payload(
    record: BrowseQueryRecord[BrowseItemPayload],
    spec: BrowseQuerySpec,
) -> BrowseItemPayload:
    metrics = normalize_metric_mapping(record.metrics) or {}
    projected_metrics = {
        key: metrics[key]
        for key in spec.projection.metric_keys
        if key in metrics
    }
    categoricals = record.categoricals or {}
    projected_categoricals = {
        key: categoricals[key]
        for key in spec.projection.categorical_keys
        if key in categoricals
    }
    return record.payload.model_copy(update={
        "metrics": projected_metrics or None,
        "mutable_metric_keys": [
            key for key in record.payload.mutable_metric_keys
            if key in projected_metrics
        ],
        "metric_labels": {
            key: label
            for key, label in (record.payload.metric_labels or {}).items()
            if key in projected_metrics
        } or None,
        "categoricals": projected_categoricals or None,
    })


def build_folder_query(
    storage: BrowseStorage,
    spec: BrowseQuerySpec,
    to_item: ToItemFn,
) -> BrowseQueryResponse:
    index = _load_folder_index(storage, spec.path, recursive=spec.recursive)
    query_provider = getattr(storage, "query_browse_scope", None)
    if callable(query_provider):
        try:
            result = cast(BrowseQueryStorage, storage).query_browse_scope(spec)
        except ValueError as exc:
            raise HTTPException(400, "invalid path") from exc
        except FileNotFoundError as exc:
            raise HTTPException(404, "folder not found") from exc
        return _query_result_payload(storage, result, to_item, spec)

    return _query_result_payload(
        storage,
        _fallback_browse_query_result(storage, spec, index, to_item),
        to_item,
        spec,
    )


def build_folder_query_from_result(
    storage: BrowseStorage,
    result: BrowseQueryResult[Any],
    spec: BrowseQuerySpec,
    to_item: ToItemFn,
) -> BrowseQueryResponse:
    return _query_result_payload(storage, result, to_item, spec)


def search_results(
    storage: SearchStorage,
    to_item: ToItemFn,
    q: str,
    path: str,
    limit: int,
) -> BrowseSearchResultsPayload:
    hits = storage.search(query=q, path=path, limit=limit)
    return BrowseSearchResultsPayload(items=[to_item(storage, it) for it in hits])
