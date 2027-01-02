from __future__ import annotations

from datetime import datetime
from typing import Any, Callable, Iterable, NamedTuple, TypeVar

from .source_detection import best_source_column_name, normalized_source_text

_Column = TypeVar("_Column")


def query_column_names(columns: Iterable[_Column]) -> dict[str, _Column]:
    """Map trimmed query keys to source names without renaming the underlying table.

    An exact spelling wins over padded aliases. Otherwise keep schema order.
    """
    names: dict[str, _Column] = {}
    for column in columns:
        key = str(column).strip()
        if key and (key not in names or column == key):
            names[key] = column
    return names


def resolve_named_column(columns: list[str], candidates: tuple[str, ...]) -> str | None:
    candidates_lower = {candidate.lower() for candidate in candidates}
    for column in columns:
        if column.lower() in candidates_lower:
            return column
    return None


class DisplayColumns(NamedTuple):
    name: str | None
    mime: str | None
    width: str | None
    height: str | None
    size: str | None
    mtime: str | None


def resolve_display_columns(columns: list[str]) -> DisplayColumns:
    """Resolve projection and row metadata with the same alias priority."""
    return DisplayColumns(
        name=resolve_named_column(columns, ("name", "filename", "file_name")),
        mime=resolve_named_column(columns, ("mime", "mime_type")),
        width=resolve_named_column(columns, ("width", "w")),
        height=resolve_named_column(columns, ("height", "h")),
        size=resolve_named_column(columns, ("size", "bytes")),
        mtime=resolve_named_column(columns, ("mtime", "modified", "modified_at")),
    )


def resolve_metrics_column(columns: list[str]) -> str | None:
    return resolve_named_column(columns, ("metrics",)) or next(
        (column for column in columns if column.strip().lower() == "metrics"), None
    )


def resolve_column(columns: list[str], name: str) -> str | None:
    if name in columns:
        return name
    lower = name.lower()
    return next((column for column in columns if column.lower() == lower), None)


def require_source_column(columns: list[str], name: str) -> str:
    resolved = resolve_column(columns, name)
    if resolved is None:
        raise ValueError(f"source column '{name}' not found")
    return resolved


def iter_sample(values: Iterable[Any]) -> Iterable[str]:
    for value in values:
        source = normalized_source_text(value)
        if source is not None:
            yield source


def numeric_metric_type(values: Any) -> bool | None:
    """Return True for numbers, False for booleans and None when sampling is needed."""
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


def resolve_source_column(
    columns: list[str],
    data: dict[str, Any],
    source_column: str | None,
    *,
    loadable_threshold: float,
    sample_size: int,
    allow_local: bool,
    is_loadable_value: Callable[[str], bool],
) -> str:
    if source_column:
        return require_source_column(columns, source_column)

    # Sampling counts strings. Scanning a numeric column would visit every row.
    detected = best_source_column_name(
        [name for name in columns if numeric_metric_type(data.get(name)) is None],
        lambda column: data.get(column, []),
        is_loadable_value=is_loadable_value,
        loadable_threshold=loadable_threshold,
        sample_size=sample_size,
    )
    if detected is not None:
        return detected

    if not allow_local:
        raise ValueError(
            "No loadable column found. Local file sources are disabled; provide an S3/HTTP column. "
            "For trusted remote parquet/HF tables that intentionally reference local files, rerun "
            "the CLI with --trust-remote-paths."
        )
    raise ValueError(
        "No loadable column found. Pass source_column explicitly or provide a base_dir for local paths."
    )


def resolve_path_column(columns: list[str], path_column: str | None) -> str | None:
    if path_column:
        resolved = resolve_column(columns, path_column)
        if resolved is None:
            raise ValueError(f"path column '{path_column}' not found")
        return resolved
    return resolve_named_column(columns, ("path", "logical_path", "rel_path", "relative_path", "display_path"))


def coerce_float(value: object) -> float | None:
    if value is None:
        return None
    if hasattr(value, "as_py"):
        try:
            value = value.as_py()
        except Exception:
            return None
    if isinstance(value, (int, float)):
        return float(value)
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def coerce_int(value: object) -> int | None:
    if value is None:
        return None
    if hasattr(value, "as_py"):
        try:
            value = value.as_py()
        except Exception:
            return None
    if isinstance(value, int):
        return value
    try:
        return int(value)
    except (OverflowError, TypeError, ValueError):
        return None


def coerce_dimension(value: object) -> int:
    # Tables can use negative sentinels or NaN for an unmeasured size.
    size = value if type(value) is int else coerce_int(value)
    return size if size is not None and size > 0 else 0


def coerce_timestamp(value: object) -> float | None:
    if value is None:
        return None
    if hasattr(value, "as_py"):
        try:
            value = value.as_py()
        except Exception:
            return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, datetime):
        return float(value.timestamp())
    if hasattr(value, "timestamp"):
        try:
            return float(value.timestamp())
        except Exception:
            return None
    return coerce_float(value)
