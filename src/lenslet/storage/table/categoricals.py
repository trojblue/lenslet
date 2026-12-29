from __future__ import annotations

import math
import os
from collections.abc import Callable, Iterator, Mapping, Sequence
from typing import Any

from .display import is_internal_metric_key

CATEGORICAL_MAX_UNIQUE_VALUES = 60
CATEGORICAL_MAX_VALUE_LENGTH = 256

_CATEGORICAL_IDENTIFIER_LEAVES = {
    "id",
    "key",
    "hash",
    "sha",
    "source",
    "src",
    "url",
    "uri",
    "path",
    "s3key",
    "local_path",
    "image_path",
    "logical_path",
    "rel_path",
    "relative_path",
    "display_path",
    "name",
    "filename",
    "file_name",
    "mime",
    "mime_type",
}
_CATEGORICAL_LONG_TEXT_LEAVES = {
    "caption",
    "captions",
    "comment",
    "comments",
    "description",
    "explanation",
    "notes",
    "prompt",
    "prompts",
    "reason",
    "reasoning",
    "text",
}


def is_categorical_identifier_column(column: str) -> bool:
    lower = column.strip().lower()
    if not lower:
        return True
    leaf = lower.rsplit("__", 1)[-1]
    if lower in _CATEGORICAL_IDENTIFIER_LEAVES or leaf in _CATEGORICAL_IDENTIFIER_LEAVES:
        return True
    if leaf in _CATEGORICAL_LONG_TEXT_LEAVES:
        return True
    return leaf.endswith((
        "_id",
        "_key",
        "_hash",
        "_url",
        "_uri",
        "_path",
        "_caption",
        "_comment",
        "_description",
        "_explanation",
        "_notes",
        "_prompt",
        "_reason",
        "_reasoning",
        "_text",
    ))


def normalize_categorical_value(value: object) -> str | None:
    value = _as_python_scalar(value)
    if _is_null_scalar(value):
        return None
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, os.PathLike):
        value = os.fspath(value)
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    if len(text) > CATEGORICAL_MAX_VALUE_LENGTH:
        return None
    return text


def categorical_value_too_long(value: object) -> bool:
    value = _as_python_scalar(value)
    if _is_null_scalar(value):
        return False
    if isinstance(value, os.PathLike):
        value = os.fspath(value)
    return isinstance(value, str) and len(value.strip()) > CATEGORICAL_MAX_VALUE_LENGTH


def categorical_chunks(chunks: Iterator[Any]) -> list[Any]:
    """Keep the raw chunks for inspection only if the entire column qualifies."""
    import pyarrow.compute as compute

    retained = []
    seen: set[str | None] = set()
    labels: set[str] = set()
    # Allow a null and a blank in addition to the distinct values. Apply
    # both limits across chunks, even when their dictionaries differ.
    raw_limit = CATEGORICAL_MAX_UNIQUE_VALUES + 2
    for chunk in chunks:
        unique = compute.unique(chunk)
        if len(unique) > raw_limit:
            return []
        for value in unique.to_pylist():
            if value in seen:
                continue
            seen.add(value)
            if len(seen) > raw_limit or categorical_value_too_long(value):
                return []
            if (label := normalize_categorical_value(value)) is not None:
                labels.add(label)
                if len(labels) >= CATEGORICAL_MAX_UNIQUE_VALUES:
                    return []
        retained.append(chunk)
    return retained if labels else []


def infer_categorical_columns(
    *,
    columns: Sequence[str],
    data: Mapping[str, Any],
    source_column: str | None,
    path_column: str | None,
    name_column: str | None,
    mime_column: str | None,
    width_column: str | None,
    height_column: str | None,
    size_column: str | None,
    mtime_column: str | None,
    metrics_column: str | None,
    max_unique_values: int = CATEGORICAL_MAX_UNIQUE_VALUES,
) -> tuple[str, ...]:
    display_columns = {
        column
        for column in (
            source_column,
            path_column,
            name_column,
            mime_column,
            width_column,
            height_column,
            size_column,
            mtime_column,
            metrics_column,
        )
        if column
    }
    selected: list[str] = []
    for column in columns:
        if column in display_columns:
            continue
        if is_internal_metric_key(column):
            continue
        values = data.get(column)
        if _column_has_boolean_values(values):
            selected.append(column)
            continue
        if is_categorical_identifier_column(column):
            continue
        if _column_has_low_cardinality_strings(
            values,
            max_unique_values=max_unique_values,
        ):
            selected.append(column)
    return tuple(selected)


def _column_has_boolean_values(values: Any) -> bool:
    found = False
    for raw_value in _iter_values(values):
        value = _as_python_scalar(raw_value)
        if _is_null_scalar(value):
            continue
        if not isinstance(value, bool):
            return False
        found = True
    return found


def _column_has_low_cardinality_strings(
    values: Any,
    *,
    max_unique_values: int,
) -> bool:
    unique_values: set[str] = set()
    for raw_value in _iter_values(values):
        value = normalize_categorical_value(raw_value)
        if value is None:
            if categorical_value_too_long(raw_value):
                return False
            if _is_null_or_blank_string(raw_value):
                continue
            return False
        unique_values.add(value)
        if len(unique_values) >= max_unique_values:
            return False
    return 0 < len(unique_values) < max_unique_values


def _iter_values(values: Any) -> Iterator[Any]:
    if values is None:
        return
    try:
        iterator = iter(values)
    except TypeError:
        return
    yield from iterator


def _is_null_or_blank_string(value: object) -> bool:
    value = _as_python_scalar(value)
    if _is_null_scalar(value):
        return True
    if isinstance(value, os.PathLike):
        value = os.fspath(value)
    return isinstance(value, str) and not value.strip()


def _as_python_scalar(value: object) -> object:
    for method_name in ("as_py", "item"):
        method = getattr(value, method_name, None)
        if not callable(method):
            continue
        try:
            converted = method()
        except Exception:
            continue
        if converted is not value:
            return converted
    return value


def _is_null_scalar(value: object) -> bool:
    if value is None:
        return True
    if value.__class__.__name__ in {"NAType", "NaTType"}:
        return True
    if isinstance(value, float):
        return math.isnan(value)
    return False


class ArrowCategoricalRows:
    """The Parquet category projection serves both inspection and indexing."""

    def __init__(self, table: Any) -> None:
        self._columns = {
            column: table[column]
            for column in table.schema.names
        }
        self._row_count = table.num_rows

    @property
    def keys(self) -> tuple[str, ...]:
        return tuple(self._columns)

    def __call__(self, row_idx: int) -> dict[str, Any]:
        if row_idx < 0 or row_idx >= self._row_count:
            return {}
        return {
            column: values[row_idx].as_py()
            for column, values in self._columns.items()
        }

    def project(
        self, keys: tuple[str, ...], row_ids: tuple[int, ...],
    ) -> dict[str, tuple[str | None, ...]] | None:
        """Decode each category once per Arrow chunk in source-row order."""
        # Rejected files can leave holes in the source row IDs. Let the
        # ordinary row reader handle those tables and any reordered input.
        if len(row_ids) != self._row_count or any(i != row for i, row in enumerate(row_ids)):
            return None
        result: dict[str, tuple[str | None, ...]] = {}
        for key in keys:
            column = self._columns.get(key)
            if column is None:
                return None
            entries: list[str | None] = []
            try:
                for chunk in column.chunks:
                    encoded = chunk.dictionary_encode()
                    if len(encoded.dictionary) > CATEGORICAL_MAX_UNIQUE_VALUES + 2:
                        return None
                    # Different row groups can use the same index for unrelated labels.
                    labels = tuple(normalize_categorical_value(v) for v in encoded.dictionary.to_pylist())
                    entries.extend(labels[i] if i is not None else None for i in encoded.indices.to_pylist())
            except (AttributeError, IndexError, NotImplementedError, TypeError, ValueError):
                return None
            if len(entries) != self._row_count:
                return None
            result[key] = tuple(entries)
        return result


def build_categorical_columns(
    provider: Callable[[int], Mapping[str, object]],
    keys: tuple[str, ...],
    row_ids: tuple[int, ...],
) -> dict[str, tuple[str | None, ...]]:
    if not keys:
        return {}
    if isinstance(provider, ArrowCategoricalRows):
        projected = provider.project(keys, row_ids)
        if projected is not None:
            return projected

    # Scalar reads can allocate a new string for each occurrence of a label.
    labels: dict[str, str] = {}
    label_limit = CATEGORICAL_MAX_UNIQUE_VALUES * len(keys)
    buffers: dict[str, list[str | None]] = {key: [None] * len(row_ids) for key in keys}
    for slot, row_id in enumerate(row_ids):
        row = provider(row_id)
        for key, buffer in buffers.items():
            value = normalize_categorical_value(row.get(key))
            if value is not None:
                if len(labels) < label_limit:
                    labels.setdefault(value, value)
                buffer[slot] = labels.get(value, value)
    return {key: tuple(values) for key, values in buffers.items()}
