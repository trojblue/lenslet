from __future__ import annotations

import os
import time
from collections.abc import Iterator, Mapping
from dataclasses import dataclass
from stat import S_ISREG
from typing import Any, NamedTuple

from ..image_media import ImageMime, normalize_image_mime, read_dimensions_fast
from ..local_io import map_local_io
from .dimension_cache import local_dimension_key
from .index_types import TableIndexData, TableIndexInput
from ..source.paths import (
    LocalSourcePathError,
    extract_name,
    is_http_url,
    is_s3_uri,
    is_supported_image,
    normalize_item_path,
)
from .row_paths import RowPaths
from .schema import coerce_dimension, coerce_int, coerce_timestamp
from .source_detection import normalized_source_text, table_path_text

_MAX_REPEATED_FILES = 512


@dataclass(frozen=True, slots=True)
class IndexColumns:
    source_values: list[Any]
    path_values: list[Any]
    name_values: list[Any]
    mime_values: list[Any]
    width_values: list[Any]
    height_values: list[Any]
    size_values: list[Any]
    mtime_values: list[Any]
    metrics_values: list[Any]
    metric_columns: tuple[tuple[str, list[Any]], ...]
    metric_sources: frozenset[str]
    other_numeric_columns: tuple[str, ...]
    nested_metric_keys: Mapping[object, str]
    exact_columns: tuple[str, ...] = ()
    exact_metric_keys: frozenset[str] = frozenset()


@dataclass(slots=True)
class LocalSkipCounts:
    disabled: int = 0
    outside_root: int = 0
    resolved_outside_root: int = 0
    missing: int = 0

    def record(self, reason: str | None) -> None:
        if reason is None:
            return
        if reason == "disabled":
            self.disabled += 1
        elif reason == "outside_root":
            self.outside_root += 1
        elif reason == "resolved_outside_root":
            self.resolved_outside_root += 1
        elif reason == "missing":
            self.missing += 1
        else:
            raise ValueError(f"unknown local source skip reason: {reason}")


class RowIdentity(NamedTuple):
    source: str
    name: str
    logical_path: str
    mime: ImageMime
    is_s3: bool
    is_http: bool

    @property
    def is_local(self) -> bool:
        return not self.is_s3 and not self.is_http


@dataclass(frozen=True, slots=True)
class LocalSourceResolution:
    resolved_path: str | None
    skip_reason: str | None = None
    stat: os.stat_result | None = None

    def dimension_key(self) -> str | None:
        # Reuse the validation stat so a replacement between probing and
        # cache publication cannot inherit its predecessor's dimensions.
        if self.resolved_path is None or self.stat is None:
            return None
        return local_dimension_key(self.resolved_path, self.stat)


class ScannedRow(NamedTuple):
    identity: RowIdentity
    size: int
    mtime: float
    dimensions: tuple[int, int]
    local_key: str | None


def _can_scan_uniform_http_rows(context: TableIndexInput, columns: IndexColumns) -> bool:
    _ = columns
    table = context.table
    return table.source_kind == "http" and table.extensionless_source_all_trusted


def _row_mime(
    context: TableIndexInput, value: object, source_name: str, logical_path: str, display_name: str,
) -> ImageMime:
    # A column switch can change the file type. Opaque assets and signed URLs
    # may only have a usable extension in the logical gallery path.
    extensions = context.table.image_exts
    name = source_name
    if not is_supported_image(name, extensions):
        name = logical_path if is_supported_image(logical_path, extensions) else display_name
    if value is None:
        return context.source_resolver.guess_mime(name)
    return normalize_image_mime(value, name)


def _image_name_for_row(
    context: TableIndexInput,
    *,
    source: str,
    explicit_name: str,
    source_name: str,
    logical_path: str,
) -> str | None:
    if context.source_resolver.allows_extensionless_source_image(source):
        return explicit_name or source_name or extract_name(logical_path) or "image"

    image_exts = context.table.image_exts
    if explicit_name and is_supported_image(explicit_name, image_exts):
        return explicit_name
    if source_name and is_supported_image(source_name, image_exts):
        return source_name
    name = extract_name(logical_path)
    return name if name and is_supported_image(name, image_exts) else None


def _resolve_row_identity(
    context: TableIndexInput,
    columns: IndexColumns,
    idx: int,
    paths: RowPaths,
) -> RowIdentity | None:
    source = normalized_source_text(columns.source_values[idx])
    logical_path = paths.resolve(idx, source)
    if source is None or not logical_path:
        return None

    source_name = extract_name(source)
    name = columns.name_values[idx]
    image_name = _image_name_for_row(
        context,
        source=source,
        explicit_name=table_path_text(name) if name else "",
        source_name=source_name,
        logical_path=logical_path,
    )
    if image_name is None:
        return None

    mime = _row_mime(context, columns.mime_values[idx], source_name, logical_path, image_name)
    return RowIdentity(source, image_name, logical_path, mime, is_s3_uri(source), is_http_url(source))


def _resolve_local_source(
    context: TableIndexInput,
    source: str,
    idx: int,
) -> LocalSourceResolution:
    policy = context.policy
    resolver = context.source_resolver
    if not policy.allow_local:
        return LocalSourceResolution(resolved_path=None, skip_reason="disabled")
    try:
        # A regular file checked during this scan must still have the very
        # same lexical path. Links and unmatched rows require full validation.
        if context.scanned_paths is not None:
            scanned = context.scanned_paths[idx]
            if scanned is not None and resolver.resolve_local_source_lexical(source) == scanned:
                return LocalSourceResolution(resolved_path=scanned)
        if policy.skip_local_realpath_validation:
            resolved = resolver.resolve_local_source_lexical(source)
        else:
            resolved = resolver.resolve_local_source(source)
    except LocalSourcePathError as exc:
        if exc.reason == "resolved_outside_root":
            return LocalSourceResolution(resolved_path=None, skip_reason="resolved_outside_root")
        return LocalSourceResolution(resolved_path=None, skip_reason="outside_root")
    if policy.skip_local_realpath_validation:
        return LocalSourceResolution(resolved_path=resolved)
    try:
        stat = os.stat(resolved)
    except (OSError, ValueError):
        return LocalSourceResolution(resolved_path=None, skip_reason="missing")
    return LocalSourceResolution(resolved_path=resolved, stat=stat)


def scan_rows(
    context: TableIndexInput,
    columns: IndexColumns,
    paths: RowPaths,
) -> Iterator[ScannedRow | str | None]:
    """Return one media row, local skip reason or unsupported marker per input."""
    # Assign duplicate names serially, before checking any paths on disk. A
    # missing row must reserve the same name even when a later read wins.
    identities = (
        _resolve_row_identity(context, columns, idx, paths)
        for idx in range(context.table.row_count)
    )

    # An alias with embedded dimensions needs only the size and mtime of
    # the same regular file. Never reuse a path for a read or a cache key.
    file_stats: dict[str, LocalSourceResolution] = {}
    reuse_stats = context.scanned_paths is None and not context.table.inspected_dimensions

    def resolve(source: str, idx: int, dimensions: tuple[int, int]) -> LocalSourceResolution:
        if not reuse_stats or not all(dimensions):
            return _resolve_local_source(context, source, idx)
        if previous := file_stats.get(source):
            return previous
        result = _resolve_local_source(context, source, idx)
        if (
            len(file_stats) < _MAX_REPEATED_FILES and result.stat is not None and S_ISREG(result.stat.st_mode)
            and context.table.root and result.resolved_path == os.path.join(context.table.root, source)
        ):
            file_stats[source] = LocalSourceResolution(resolved_path=None, stat=result.stat)
        return result

    remote = LocalSourceResolution(resolved_path=None)

    def read(task: tuple[int, RowIdentity | None]) -> ScannedRow | str | None:
        idx, identity = task
        if identity is None:
            return None
        dimensions = (coerce_dimension(columns.width_values[idx]), coerce_dimension(columns.height_values[idx]))
        source = resolve(identity.source, idx, dimensions) if identity.is_local else remote
        if source.skip_reason:
            return source.skip_reason
        size = _resolved_file_size(columns.size_values[idx], source)
        mtime = _resolved_file_mtime(columns.mtime_values[idx], source, is_local=identity.is_local)
        return ScannedRow(identity, size, mtime, *_resolved_dimensions(context, dimensions, idx, identity, source))

    if context.table.source_kind == "local" and context.policy.allow_local:
        return map_local_io(read, enumerate(identities))
    return map(read, enumerate(identities))


def _resolved_file_size(value: object, local_source: LocalSourceResolution) -> int:
    size = coerce_int(value)
    if size is not None:
        return size
    if local_source.stat is not None:
        return local_source.stat.st_size
    if local_source.resolved_path is None:
        return 0
    try:
        return os.path.getsize(local_source.resolved_path)
    except OSError:
        return 0


def _resolved_file_mtime(
    value: object,
    local_source: LocalSourceResolution,
    *,
    is_local: bool,
) -> float:
    mtime = coerce_timestamp(value)
    if mtime is not None:
        return mtime
    if not is_local:
        return 0.0
    if local_source.stat is not None:
        return local_source.stat.st_mtime
    if local_source.resolved_path is None:
        return time.time()
    try:
        return os.path.getmtime(local_source.resolved_path)
    except OSError:
        return time.time()


def _resolved_dimensions(
    context: TableIndexInput,
    dimensions: tuple[int, int],
    idx: int,
    identity: RowIdentity,
    local_source: LocalSourceResolution,
) -> tuple[tuple[int, int], str | None]:
    # Reopening an image column can reuse the stat already required for
    # validation. Measured display sizes include any EXIF rotation.
    measured = context.table.inspected_dimensions
    local_key = None
    if measured:
        local_key = local_source.dimension_key()
        if local_key is not None and local_key in measured:
            return measured[local_key], None
    if all(dimensions):
        return dimensions, None
    if local_key is None and context.table.dimension_overrides is not None:
        local_key = local_source.dimension_key()
    if not identity.is_local or local_key is not None:
        cached = _cached_dimensions_for_row(context.table, idx, identity.source, identity.logical_path, local_key)
        if cached is not None:
            return cached, local_key
    if not identity.is_local or not context.policy.probe_local_dimensions or local_source.resolved_path is None:
        return dimensions, None

    dims = read_dimensions_fast(local_source.resolved_path)
    return dims or dimensions, local_key


def _cached_dimensions_for_row(
    table: TableIndexData,
    idx: int,
    source: str,
    logical_path: str,
    local_key: str | None = None,
) -> tuple[int, int] | None:
    overrides = table.dimension_overrides
    if not overrides:
        return None
    cached = overrides.get(idx)
    if cached is None or cached.width <= 0 or cached.height <= 0:
        return None
    if cached.source != source or cached.local_key != local_key:
        return None
    if normalize_item_path(cached.logical_path) != normalize_item_path(logical_path):
        return None
    return cached.width, cached.height
