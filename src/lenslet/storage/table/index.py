from __future__ import annotations

from collections.abc import Iterable, Mapping
import math
import numbers
from typing import Any, TypeAlias

from .display import (
    is_internal_metric_key,
    needs_exact_text,
    normalize_display_value,
    normalize_metrics_display_value,
)
from .row_scan import IndexColumns
from .index_types import (
    ProgressCallback,
    TableIndexData,
    TableIndexInput,
    TableIndexPolicy,
    TableSourceResolver,
)
from ...metrics import coerce_finite_metric_value
from .schema import coerce_float, query_column_names
from .source_detection import normalized_source_text

__all__ = [
    "IndexColumns",
    "ProgressCallback",
    "TableIndexData",
    "TableIndexInput",
    "TableIndexPolicy",
    "TableSourceResolver",
    "build_index_columns",
    "extract_row_display_fields",
    "extract_row_metrics",
    "extract_row_metrics_map",
    "metric_map_values",
]


def build_index_columns(
    context: TableIndexInput, *, metadata_source_column: str | None = None,
) -> IndexColumns:
    table = context.table
    row_count = table.row_count
    none_values: list[Any] = [None] * row_count

    def values_for(column: str | None) -> list[Any]:
        if not column:
            return none_values
        return table.column_values.get(column, none_values)

    # File metadata belongs to the launch image. If a different source is
    # selected, let normal probing fill only the rows whose image changed.
    sources = values_for(table.source_column)
    file_columns = (
        table.mime_column, table.width_column, table.height_column, table.size_column, table.mtime_column,
    )
    same_file: bytes | None = None
    if metadata_source_column and metadata_source_column != table.source_column and any(file_columns):
        original = values_for(metadata_source_column)
        same_file = bytes(
            normalized_source_text(source) == normalized_source_text(initial)
            for source, initial in zip(sources, original, strict=True)
        )
        if all(same_file):
            same_file = None
    keep_any = same_file is None or any(same_file)

    def file_values_for(column: str | None) -> list[Any]:
        if not column or not keep_any:
            return none_values
        values = values_for(column)
        if same_file is None:
            return values
        return [value if keep else None for keep, value in zip(same_file, values, strict=True)]

    numeric, exact = _split_numeric_columns(context)
    names = query_column_names(numeric)
    sources_for_metrics = frozenset(names.values())
    metrics = values_for(table.metrics_column)
    nested, exact_nested = _metric_map_schema(metrics if table.metrics_column else ())
    return IndexColumns(
        source_values=sources,
        path_values=values_for(table.path_column),
        name_values=values_for(table.name_column),
        mime_values=file_values_for(table.mime_column),
        width_values=file_values_for(table.width_column),
        height_values=file_values_for(table.height_column),
        size_values=file_values_for(table.size_column),
        mtime_values=file_values_for(table.mtime_column),
        metrics_values=metrics,
        metric_columns=tuple((key, numeric[column]) for key, column in names.items()),
        metric_sources=sources_for_metrics,
        other_numeric_columns=tuple(column for column in numeric if column not in sources_for_metrics),
        nested_metric_keys=nested,
        exact_columns=exact,
        exact_metric_keys=exact_nested,
    )


def _metric_candidate_columns(context: TableIndexInput) -> list[str]:
    table = context.table
    used_columns = {
        table.source_column,
        table.path_column,
        table.name_column,
        table.mime_column,
        table.width_column,
        table.height_column,
        table.size_column,
        table.mtime_column,
    }

    candidates: list[str] = []
    for column in table.columns:
        if column in used_columns:
            continue
        if is_internal_metric_key(column):
            continue
        values = table.column_values.get(column)
        if not _column_values_are_numeric_metric(values):
            continue
        candidates.append(column)
    return candidates


def _coerce_scalar(value: object) -> object:
    if hasattr(value, "as_py"):
        try:
            return value.as_py()
        except Exception:
            return value
    if hasattr(value, "item"):
        try:
            return value.item()
        except Exception:
            return value
    return value


def _column_values_are_numeric_metric(values: Any, *, sample_size: int = 256) -> bool:
    if values is None:
        return False
    typed = _typed_values_are_numeric_metric(values)
    if typed is not None:
        return typed

    saw_numeric = False
    checked = 0
    try:
        iterator = iter(values)
    except TypeError:
        return False
    for raw_value in iterator:
        value = _coerce_scalar(raw_value)
        if value is None:
            continue
        if isinstance(value, float) and math.isnan(value):
            saw_numeric = True
            checked += 1
        elif isinstance(value, bool) or not isinstance(value, numbers.Real):
            return False
        else:
            saw_numeric = True
            checked += 1
        if checked >= sample_size:
            break
    return saw_numeric


def _typed_values_are_numeric_metric(values: Any) -> bool | None:
    dtype = getattr(values, "dtype", None)
    dtype_kind = getattr(dtype, "kind", None)
    if isinstance(dtype_kind, str):
        if dtype_kind == "b":
            return False
        if dtype_kind in {"i", "u", "f"}:
            return True

    type_text = str(getattr(values, "type", "")).lower()
    if not type_text:
        return None
    if type_text.startswith("bool"):
        return False
    if type_text.startswith(("int", "uint", "float", "double", "halffloat", "decimal")):
        return True
    return None


def _needs_exact_column(values: Any) -> bool:
    # A sample cannot rule out a large identifier in a later row. Reduce
    # fixed-width integer buffers directly instead of materializing them.
    dtype = getattr(values, "dtype", None)
    if getattr(dtype, "kind", "") in {"i", "u", "f"}:
        if dtype.kind == "f" or dtype.itemsize < 8:
            return False
        return needs_exact_text(int(values.min())) or needs_exact_text(int(values.max()))
    arrow_type = str(getattr(values, "type", ""))
    if arrow_type.startswith(("int", "uint", "float", "double", "halffloat")):
        if arrow_type not in {"int64", "uint64"}:
            return False
        import pyarrow.compute as compute

        limits = compute.min_max(values).as_py()
        return any(needs_exact_text(value) for value in limits.values())
    return any(
        needs_exact_text(_coerce_scalar(value))
        for value in values
        if value is not None and not isinstance(value, float)
    )


def _split_numeric_columns(
    context: TableIndexInput,
) -> tuple[dict[str, list[Any]], tuple[str, ...]]:
    numeric: dict[str, list[Any]] = {}
    exact: list[str] = []
    for column in _metric_candidate_columns(context):
        values = context.table.column_values[column]
        if _needs_exact_column(values):
            exact.append(column)
        else:
            numeric[column] = values
    return numeric, tuple(exact)


def _metric_map_schema(values: Iterable[object]) -> tuple[dict[object, str], frozenset[str]]:
    # Pick one source per metric for the entire table, even when a dictionary
    # omits that field on some rows. Shadowed spellings stay inspectable.
    keys: dict[object, None] = {}
    exact: set[str] = set()
    for entry in values:
        metrics = _coerce_scalar(entry)
        if not isinstance(metrics, dict):
            continue
        for key, value in metrics.items():
            keys[key] = None
            if needs_exact_text(_coerce_scalar(value)):
                exact.add(str(key))
    names = query_column_names(
        key for key in keys if not is_internal_metric_key(key) and str(key) not in exact
    )
    return {source: key for key, source in names.items()}, frozenset(exact)


def _duplicate_display_columns(context: TableIndexInput) -> set[str]:
    table = context.table
    return {
        column
        for column in (
            table.source_column,
            table.path_column,
            table.name_column,
            table.mime_column,
            table.width_column,
            table.height_column,
            table.size_column,
            table.mtime_column,
        )
        if column
    }


def extract_row_metrics(context: TableIndexInput, row_idx: int) -> dict[str, float]:
    numeric, _ = _split_numeric_columns(context)

    metrics: dict[str, float] = {}
    for key, column in query_column_names(numeric).items():
        num = coerce_finite_metric_value(numeric[column][row_idx])
        if num is None:
            continue
        metrics[key] = num
    return metrics


def extract_row_metrics_map(context: TableIndexInput, row_idx: int) -> dict[str, float]:
    table = context.table
    if not table.metrics_column:
        return {}

    values = table.column_values[table.metrics_column]
    names, _ = _metric_map_schema(values)
    return metric_map_values(values[row_idx], names)


def metric_map_values(value: object, keys: Mapping[object, str]) -> dict[str, float]:
    raw = _coerce_scalar(value)
    if not isinstance(raw, dict):
        return {}
    result: dict[str, float] = {}
    for source, item in raw.items():
        key = keys.get(source)
        if key is not None and (number := coerce_finite_metric_value(item)) is not None:
            result[key] = number
    return result


def extract_row_display_fields(
    context: TableIndexInput,
    row_idx: int,
    *,
    columns: IndexColumns | None = None,
    projected: dict[str, Any] | None = None,
) -> dict[str, Any]:
    table = context.table
    columns = columns or build_index_columns(context)
    duplicate_columns = _duplicate_display_columns(context)
    # The lazy Parquet field provider omits numeric columns. Exact identifiers
    # are already resident in the index, so don't issue another Parquet read.
    if projected is None:
        fields = table.columns
    else:
        fields = [*projected, *columns.exact_columns, *columns.other_numeric_columns]
        if columns.exact_metric_keys and table.metrics_column and table.metrics_column not in projected:
            fields.append(table.metrics_column)
    display_fields: dict[str, Any] = {}
    for column in fields:
        if is_internal_metric_key(column):
            continue
        if column in duplicate_columns:
            continue

        if projected is not None and column in projected:
            raw_value = projected[column]
        else:
            raw_value = table.column_values[column][row_idx]
        if column == table.metrics_column:
            display_value = normalize_metrics_display_value(
                raw_value, exact_keys=columns.exact_metric_keys, metric_sources=columns.nested_metric_keys,
            )
        else:
            if column in columns.metric_sources and coerce_float(raw_value) is not None:
                continue
            display_value = normalize_display_value(raw_value)
        if display_value is None:
            continue
        display_fields[column] = str(display_value) if column in columns.exact_columns else display_value

    return display_fields
