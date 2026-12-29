from __future__ import annotations

from datetime import datetime
from typing import Any, Callable, Iterable, TypeVar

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


def resolve_metrics_column(columns: list[str]) -> str | None:
    return resolve_named_column(columns, ("metrics",)) or next(
        (column for column in columns if column.strip().lower() == "metrics"), None
    )


def resolve_column(columns: list[str], name: str) -> str | None:
    for column in columns:
        if column == name:
            return column
    name_lower = name.lower()
    for column in columns:
        if column.lower() == name_lower:
            return column
    return None


def iter_sample(values: list[Any]) -> Iterable[str]:
    for value in values:
        source = normalized_source_text(value)
        if source is not None:
            yield source


def loadable_score(
    values: list[Any],
    *,
    sample_size: int,
    is_loadable_value: Callable[[str], bool],
) -> tuple[int, int]:
    total = 0
    matches = 0
    for value in iter_sample(values):
        total += 1
        if is_loadable_value(value):
            matches += 1
        if total >= sample_size:
            break
    return total, matches


def resolve_source_column(
    columns: list[str],
    data: dict[str, list[Any]],
    source_column: str | None,
    *,
    loadable_threshold: float,
    sample_size: int,
    allow_local: bool,
    is_loadable_value: Callable[[str], bool],
) -> str:
    if source_column:
        resolved = resolve_column(columns, source_column)
        if resolved is None:
            raise ValueError(f"source column '{source_column}' not found")
        return resolved

    detected = best_source_column_name(
        columns,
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


def resolve_path_column(
    columns: list[str],
    path_column: str | None,
    *,
    logical_path_columns: tuple[str, ...],
) -> str | None:
    if path_column:
        resolved = resolve_column(columns, path_column)
        if resolved is None:
            raise ValueError(f"path column '{path_column}' not found")
        return resolved
    return resolve_named_column(columns, logical_path_columns)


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
    size = coerce_int(value)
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
