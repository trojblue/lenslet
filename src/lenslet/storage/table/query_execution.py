from __future__ import annotations

from collections.abc import Callable, Sequence
import hashlib
from typing import TYPE_CHECKING, TypeVar

from ...browse.query import (
    BrowseFacetFields,
    BrowseQueryFolderEntry,
    BrowseQueryResult,
    BrowseQuerySpec,
    BrowseWindowProjection,
    MetricSortSpec,
    adjusted_order_segments,
    browse_query_request_token,
)
from ...browse.windows import resolve_browse_window_offset
from ...diagnostics import request_phase
from ..source.paths import normalize_item_path
from .facets import build_table_query_facet_summary, metric_keys_for_query_spec
from .query_columns import TableDependencyStamp
from .query_engine import (
    CancellationProbe,
    TableFilterAnalysis,
    TableOrderAnalysis,
    table_order_token,
)
from .row_store import TableRowViewItem

if TYPE_CHECKING:
    from .storage import TableStorage

_Item = TypeVar("_Item")


def query_context(
    storage: TableStorage,
    spec: BrowseQuerySpec,
) -> tuple[str, tuple[int, ...], tuple[BrowseQueryFolderEntry, ...]]:
    norm = normalize_item_path(spec.path)
    row_store = storage._require_row_store()
    rows = row_store.rows_in_scope(norm) if spec.recursive else row_store.direct_rows(norm)
    folders = row_store.folder_entries(norm)
    if not rows and not folders and norm:
        raise FileNotFoundError(spec.path)
    return norm, rows, folders


def _query_fields(
    storage: TableStorage,
    spec: BrowseQuerySpec,
    analysis: TableFilterAnalysis,
    requested: BrowseWindowProjection | BrowseFacetFields | None,
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    metrics = metric_keys_for_query_spec(spec, analysis.metric_keys)
    categories = storage.categorical_keys()
    if requested is None:
        return tuple(metrics), tuple(categories)
    metric_keys, category_keys = set(metrics), set(categories)
    return (
        tuple(key for key in requested.metric_keys if key in metric_keys),
        tuple(key for key in requested.categorical_keys if key in category_keys),
    )


def query_scope_from_analysis(
    storage: TableStorage,
    spec: BrowseQuerySpec,
    analysis: TableFilterAnalysis,
    ordered: TableOrderAnalysis,
    *,
    convert: Callable[[TableRowViewItem], _Item] | None = None,
) -> BrowseQueryResult[TableRowViewItem | _Item]:
    norm, rows, folders = query_context(storage, spec)
    if ordered.key != storage.table_order_key(spec, analysis):
        raise ValueError("order analysis does not match query")
    result_metric_keys, categorical_keys = _query_fields(storage, spec, analysis, spec.projection)
    row_store = storage._require_row_store()
    anchor_row_id = (
        row_store.row_index_for_path(spec.anchor_path)
        if spec.anchor_path is not None
        else None
    )
    anchor_index = None
    if anchor_row_id is not None:
        anchor_index = ordered.position(anchor_row_id)
    elif spec.anchor_value is not None and isinstance(spec.sort, MetricSortSpec):
        anchor_index = storage.query_engine.metric_anchor_index(analysis, ordered, spec.sort, spec.anchor_value)
    start = resolve_browse_window_offset(spec, len(ordered.ordered_row_ids), anchor_index)
    with request_phase("projection"):
        adjusted_token = None
        if spec.order_check:
            parts = adjusted_order_segments(ordered.ordered_row_ids, spec.order_check, row_store.row_index_for_path)
            if parts:
                adjusted_token = table_order_token(ordered.key, parts)
        positions: tuple[int, ...] = ()
        window: Sequence[int]
        if spec.window_paths:
            wanted = {
                row for path in spec.window_paths
                if (row := row_store.row_index_for_path(path)) is not None
            }
            positions = ordered.positions(wanted, spec.limit)
            window = tuple(ordered.ordered_row_ids[index] for index in positions)
        else:
            window = ordered.ordered_row_ids[start:start + max(0, spec.limit)]
        # Convert one row at a time so a web response only retains its
        # validated items. Storage callers still receive the raw snapshots.
        project = storage.query_engine.project_row
        snapshots = (project(row_store, analysis, row, spec.projection) for row in window)
        items = tuple(snapshots if convert is None else map(convert, snapshots))
    return BrowseQueryResult(
        path=_canonical_path(norm),
        generated_at=storage._generated_at,
        generation_token=_generation_token(storage.browse_generation(), analysis.dependency_stamp),
        order_token=ordered.order_token,
        adjusted_order_token=adjusted_token,
        request_token=browse_query_request_token(spec),
        scope_total=len(rows),
        filtered_total=len(analysis.row_ids),
        offset=start,
        limit=spec.limit,
        items=items,
        window_positions=positions,
        folders=folders,
        metric_keys=result_metric_keys,
        categorical_keys=categorical_keys,
        derived_metric_status=analysis.derived_metric_status,
    )


def facets_from_analysis(
    storage: TableStorage,
    spec: BrowseQuerySpec,
    analysis: TableFilterAnalysis,
    *,
    bins: int,
    cancel: CancellationProbe | None = None,
) -> dict[str, object]:
    norm, rows, _folders = query_context(storage, spec)
    metric_keys, categorical_keys = _query_fields(storage, spec, analysis, spec.facet_fields)
    return build_table_query_facet_summary(
        spec=spec,
        engine=storage.query_engine,
        analysis=analysis,
        scope_total=len(rows),
        generated_at=storage._generated_at,
        canonical_path=_canonical_path(norm),
        metric_keys=metric_keys,
        categorical_keys=categorical_keys,
        bins=bins,
        cancel=cancel,
    )


def _canonical_path(path: str) -> str:
    normalized = normalize_item_path(path)
    return f"/{normalized}" if normalized else "/"


def _generation_token(generation: int, stamp: TableDependencyStamp) -> str:
    # Off-page positions belong to the same source and dependency revisions
    # as the rows. A note filter, dimension filter or score edit can move them.
    raw = repr((generation, stamp)).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:24]
