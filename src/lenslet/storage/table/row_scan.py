from __future__ import annotations

import os
import time
from collections.abc import Iterator
from dataclasses import dataclass
from stat import S_ISREG
from typing import Literal

from ..image_media import ImageMime, normalize_image_mime, read_dimensions_fast
from ..local_io import map_local_io
from .dimension_cache import local_dimension_key
from .index import IndexColumns
from .index_types import TableIndexData, TableIndexInput
from ..source.paths import (
    LocalSourcePathError,
    extract_name,
    extract_remote_name,
    is_http_url,
    is_s3_uri,
    is_supported_image,
    normalize_item_path,
)
from .row_paths import RowPaths, http_gallery_path
from .schema import coerce_dimension, coerce_int, coerce_timestamp
from .source_detection import normalized_source_text, table_path_text

_MAX_REPEATED_FILES = 512


LocalSkip = Literal["local_disabled", "local_outside_root", "local_resolved_outside_root", "local_missing"]


@dataclass(frozen=True, slots=True)
class TableSkippedRowCounts:
    local_disabled: int = 0
    local_outside_root: int = 0
    local_resolved_outside_root: int = 0
    local_missing: int = 0
    other: int = 0

    @property
    def total(self) -> int:
        return (
            self.local_disabled
            + self.local_outside_root
            + self.local_resolved_outside_root
            + self.local_missing
            + self.other
        )

    def report(self, base_dir: str | None) -> None:
        if self.local_disabled:
            print(
                f"[lenslet] Skipped {self.local_disabled} local path(s): local filesystem "
                "access from this table is disabled. This protects you from remote parquet/HF datasets "
                "that reference files on your machine. If you trust the remote table and truly want "
                "Lenslet to read those local paths, rerun with --trust-remote-paths; use --base-dir "
                "to constrain local reads when possible."
            )
        boundary = base_dir or "(unset)"
        if self.local_outside_root:
            print(
                f"[lenslet] Skipped {self.local_outside_root} local path(s) outside "
                f"base_dir boundary: {boundary}"
            )
        if self.local_resolved_outside_root:
            print(
                f"[lenslet] Skipped {self.local_resolved_outside_root} local path(s) that are "
                f"inside base_dir but resolve outside it: {boundary}. "
                "This commonly means symlinks point outside the launched directory."
            )
        if self.local_missing:
            print(f"[lenslet] Skipped {self.local_missing} missing local path(s).")

@dataclass(frozen=True, slots=True)
class LocalSourceResolution:
    resolved_path: str | None
    skip_reason: LocalSkip | None = None
    stat: os.stat_result | None = None

    def dimension_key(self) -> str | None:
        # Reuse the validation stat so a replacement between probing and
        # cache publication cannot inherit its predecessor's dimensions.
        if self.resolved_path is None or self.stat is None:
            return None
        return local_dimension_key(self.resolved_path, self.stat)


@dataclass(slots=True)
class ScannedRow:
    source: str
    name: str
    logical_path: str
    mime: ImageMime
    kind: Literal["http", "s3", "local"]
    size: int = 0
    mtime: float = 0.0
    dimensions: tuple[int, int] = (0, 0)
    local_key: str | None = None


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
) -> ScannedRow | None:
    source = normalized_source_text(columns.source_values[idx])
    logical_path = paths.resolve(idx, source)
    if source is None or not logical_path:
        return None

    kind: Literal["http", "s3", "local"] = "local"
    if is_http_url(source):
        kind = "http"
    elif is_s3_uri(source):
        kind = "s3"
    source_name = extract_name(source) if kind == "local" else extract_remote_name(source)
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
    return ScannedRow(source, image_name, logical_path, mime, kind)


def _resolve_local_source(
    context: TableIndexInput,
    source: str,
    idx: int,
) -> LocalSourceResolution:
    policy = context.policy
    resolver = context.source_resolver
    if not policy.allow_local:
        return LocalSourceResolution(resolved_path=None, skip_reason="local_disabled")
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
            return LocalSourceResolution(resolved_path=None, skip_reason="local_resolved_outside_root")
        return LocalSourceResolution(resolved_path=None, skip_reason="local_outside_root")
    if policy.skip_local_realpath_validation:
        return LocalSourceResolution(resolved_path=resolved)
    try:
        stat = os.stat(resolved)
    except (OSError, ValueError):
        return LocalSourceResolution(resolved_path=None, skip_reason="local_missing")
    return LocalSourceResolution(resolved_path=resolved, stat=stat)


def _trusted_http_rows(
    context: TableIndexInput, columns: IndexColumns, row_paths: RowPaths,
) -> Iterator[ScannedRow | None]:
    """Read a uniformly trusted HTTP source without per-row filesystem checks."""
    table = context.table
    has_path_column = table.path_column is not None
    has_name_column = table.name_column is not None
    has_size_column = table.size_column is not None
    has_mtime_column = table.mtime_column is not None
    has_dimensions = table.width_column is not None or table.height_column is not None

    for row_idx in range(table.row_count):
        source = normalized_source_text(columns.source_values[row_idx])
        if has_path_column:
            logical_path = row_paths.resolve(row_idx, source)
            if not source or not is_http_url(source) or not logical_path:
                yield None
                continue
            source_name = extract_remote_name(source)
        else:
            if not source or not is_http_url(source):
                yield None
                continue
            # Parse the URL once. Only the gallery path receives a suffix.
            path = http_gallery_path(source)
            if not path:
                yield None
                continue
            source_name = path.rpartition("/")[2]
            logical_path = row_paths.reserve(row_idx, path)
        explicit_name = table_path_text(columns.name_values[row_idx]) if has_name_column else ""
        image_name = explicit_name or source_name or extract_name(logical_path) or "image"
        mime_value = columns.mime_values[row_idx]
        if mime_value is None and not has_path_column and not explicit_name:
            # The URL provides both names, so there are no other extensions to inspect.
            mime = context.source_resolver.guess_mime(image_name)
        else:
            mime = _row_mime(context, mime_value, source_name, logical_path, image_name)
        size = (coerce_int(columns.size_values[row_idx]) or 0) if has_size_column else 0
        mtime = (coerce_timestamp(columns.mtime_values[row_idx]) or 0.0) if has_mtime_column else 0.0
        dims = (0, 0)
        if has_dimensions:
            dims = coerce_dimension(columns.width_values[row_idx]), coerce_dimension(columns.height_values[row_idx])
        if table.dimension_overrides and not all(dims):
            dims = _cached_dimensions_for_row(table, row_idx, source, logical_path) or dims
        yield ScannedRow(source, image_name, logical_path, mime, "http", size, mtime, dims)


def scan_rows(
    context: TableIndexInput,
    columns: IndexColumns,
    paths: RowPaths,
) -> Iterator[ScannedRow | LocalSkip | None]:
    """Return one media row, local skip reason or unsupported marker per input."""
    if context.table.trusted_http:
        return _trusted_http_rows(context, columns, paths)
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

    def read(task: tuple[int, ScannedRow | None]) -> ScannedRow | LocalSkip | None:
        idx, identity = task
        if identity is None:
            return None
        dimensions = (coerce_dimension(columns.width_values[idx]), coerce_dimension(columns.height_values[idx]))
        local = identity.kind == "local"
        source = resolve(identity.source, idx, dimensions) if local else remote
        if source.skip_reason:
            return source.skip_reason
        identity.size = _resolved_file_size(columns.size_values[idx], source)
        identity.mtime = _resolved_file_mtime(columns.mtime_values[idx], source, is_local=local)
        identity.dimensions, identity.local_key = _resolved_dimensions(context, dimensions, idx, identity, source)
        return identity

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
    identity: ScannedRow,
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
    if identity.kind != "local" or local_key is not None:
        cached = _cached_dimensions_for_row(context.table, idx, identity.source, identity.logical_path, local_key)
        if cached is not None:
            return cached, local_key
    if identity.kind != "local" or not context.policy.probe_local_dimensions or local_source.resolved_path is None:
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
