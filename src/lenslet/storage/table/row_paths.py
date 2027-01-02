"""Allocate gallery paths in table order, independently of media availability."""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from dataclasses import replace
import os
from typing import Any

from ..source.paths import (
    compute_local_prefix,
    compute_s3_prefixes,
    dedupe_path,
    derive_http_logical_path,
    derive_logical_path,
    is_http_url,
    is_s3_uri,
    normalize_item_path,
)
from .index_types import TableIndexData, TableIndexInput
from .source_detection import is_remote_source, normalized_source_text, source_column_name_priority, table_path_text


def source_kind(values: Iterable[object]) -> str | None:
    # The HTTP-only scanner skips non-HTTP rows, so its input must be uniform.
    kind: str | None = None
    for raw in values:
        source = normalized_source_text(raw)
        if source is None:
            continue
        current = "s3" if is_s3_uri(source) else "http" if is_http_url(source) else "local"
        if kind is None:
            kind = current
        elif kind != current:
            return "mixed"
    return kind


def path_prefixes(
    values: Sequence[Any], *, kind: str | None, allow_local: bool,
) -> tuple[str | None, dict[str, str], bool]:
    prefixes, use_bucket = ({}, False) if kind in ("http", "local") else compute_s3_prefixes(values)
    local = compute_local_prefix(values) if allow_local and kind not in ("http", "s3") else None
    return local, prefixes, use_bucket


def source_path_order(name: str) -> tuple[int, str, str]:
    # Projection puts the selected column first. Use the existing source
    # preference and a stable tiebreaker, even when launching on another column.
    return -source_column_name_priority(name), name.casefold(), name


def has_image_references(values: Iterable[object], extensions: tuple[str, ...]) -> bool:
    # A sparse image column can be absent from the picker's startup sample.
    # Inspect only projected strings, without probing files for existence.
    dtype = getattr(values, "type", None)
    if dtype is not None and "string" not in str(dtype):
        return False
    for raw in values:
        value = normalized_source_text(raw)
        if value and (is_remote_source(value) or value.lower().endswith(extensions)):
            return True
    return False


def http_path_alias(sources: Iterable[object], paths: Iterable[object]) -> bool:
    # A sample or independently ignoring missing cells can hide a distinct
    # logical path later in the table. Verify the same rows before eliding it.
    for raw_source, raw_path in zip(sources, paths, strict=True):
        source = normalized_source_text(raw_source)
        path = normalized_source_text(raw_path)
        if not source or not path or not is_http_url(source):
            return False
        if path != source and normalize_item_path(path) != normalize_item_path(derive_http_logical_path(source)):
            return False
    return True


def _matches_gallery_root(path: str, root: str) -> bool:
    # Display names only. Avoid splitting each virtual POSIX path into
    # components. Keep commonpath for alternate spellings and drives.
    if os.name == "posix" and "//" not in path and "/./" not in path:
        return root == "/" or path == root or path.startswith(root + "/")
    return os.path.commonpath((path, root)) == root


def _gallery_path(table: TableIndexData, value: str, *, explicit: bool) -> str:
    if not value:
        return ""
    if not explicit or is_remote_source(value):
        if is_http_url(value):
            return http_gallery_path(value)
        value = derive_logical_path(
            value,
            root=table.root,
            local_prefix=table.local_prefix,
            s3_prefixes=table.s3_prefixes,
            s3_use_bucket=table.s3_use_bucket,
        )
    elif table.local_prefix and os.path.isabs(value):
        try:
            # A rooted gallery name outside the media directory is virtual.
            if not table.root or _matches_gallery_root(value, table.root):
                value = os.path.relpath(value, table.local_prefix)
        except ValueError:
            pass
    return _canonical_path(normalize_item_path(value))


def http_gallery_path(source: str) -> str:
    path = derive_http_logical_path(source)
    return _canonical_path(path.replace("\\", "/"))


def _canonical_path(path: str) -> str:
    # Count all spellings that collapse to one browser URL as duplicates.
    if "//" in path or "/./" in path or path.startswith("./"):
        return "/".join(part for part in path.split("/") if part and part != ".")
    return path


class RowPaths:
    """A gallery path can belong to only one row, even across image columns."""

    def __init__(self, context: TableIndexInput, paths: Sequence[Any]) -> None:
        self.table = context.table
        self.paths = paths
        self.owners: dict[str, int] = {}
        self.next_suffix: dict[str, int] = {}
        self.duplicates: dict[tuple[str, int], str] = {}
        # With a path column there is only one set of names. Without one,
        # reserve higher-priority columns' paths before claiming new names.
        for column in self.table.preceding_source_columns:
            values = self.table.column_values[column]
            local, prefixes, use_bucket = path_prefixes(
                values, kind=source_kind(values), allow_local=context.policy.allow_local,
            )
            table = replace(self.table, local_prefix=local, s3_prefixes=prefixes, s3_use_bucket=use_bucket)
            for row, raw in enumerate(values):
                source = normalized_source_text(raw)
                if source:
                    self.reserve(row, _gallery_path(table, source, explicit=False))

    def resolve(self, row: int, source: str | None) -> str:
        explicit = self.table.path_column is not None
        value = table_path_text(self.paths[row]) if explicit else source or ""
        return self.reserve(row, _gallery_path(self.table, value, explicit=explicit))

    def reserve(self, row: int, path: str) -> str:
        if not path or self.owners.setdefault(path, row) == row:
            return path
        if self.table.preceding_source_columns:
            previous = self.duplicates.get((path, row))
            if previous:
                return previous
        unique = dedupe_path(path, self.owners, next_suffix=self.next_suffix)
        self.owners[unique] = row
        if self.table.preceding_source_columns:
            self.duplicates[path, row] = unique
        return unique
