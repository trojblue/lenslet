from __future__ import annotations

from array import array
from bisect import bisect_left
from copy import copy
from dataclasses import dataclass, field
from functools import cached_property
import hashlib

from ...browse.names import natural_name_key
from ...browse.query import BrowseQueryFolderEntry
from ..base import SidecarState
from ..image_media import ImageMime
from ..progress import ProgressTicker
from ..search_text import normalize_search_path
from ..source.backed import SourceBackedConfig, SourceBackedServices
from ..source.media import MediaReadService
from ..source.probe import RemoteDimensionTask
from ..source.paths import derive_http_logical_path, normalize_item_path
from .index import IndexColumns, metric_map_values
from .row_scan import (
    LocalSkipCounts,
    ScannedRow,
    scan_rows,
)
from .index_types import TableIndexInput
from .row_paths import RowPaths


def row_slot(row: int, slots: memoryview | None, count: int) -> int | None:
    """Translate a physical source ID without treating a gap as the last image."""
    if slots is not None:
        if not 0 <= row < len(slots):
            return None
        row = slots[row]
    return row if 0 <= row < count else None


def _search_key(text: str) -> str:
    # Reuse lowercase text instead of keeping a second copy of every path.
    lowered = text.lower()
    return text if text == lowered else lowered


def _has_dimensions(dims: tuple[int, int] | None) -> bool:
    return dims is not None and dims[0] > 0 and dims[1] > 0


@dataclass(slots=True)
class TableRowViewItem:
    """Materialized table-row browse item produced only at API/media boundaries."""

    path: str
    name: str
    mime: ImageMime
    _width: int
    _height: int
    _size: int
    mtime: float
    url: str | None
    source: str | None
    row_idx: int
    _store: TableRowStore = field(repr=False, compare=False)
    sidecar_snapshot: SidecarState | None = None
    metric_labels: dict[str, str] = field(default_factory=dict)
    categoricals: dict[str, str] = field(default_factory=dict)
    _metrics: dict[str, float] | None = None
    mutable_metric_keys: tuple[str, ...] = ()

    @property
    def width(self) -> int:
        return self._width

    @width.setter
    def width(self, value: int) -> None:
        self._width = value
        _, height = self._store.dimensions_for_row(self.row_idx)
        self._store._set_row_dimensions(self.row_idx, (value, height))

    @property
    def height(self) -> int:
        return self._height

    @height.setter
    def height(self, value: int) -> None:
        self._height = value
        width, _ = self._store.dimensions_for_row(self.row_idx)
        self._store._set_row_dimensions(self.row_idx, (width, value))

    @property
    def size(self) -> int:
        return self._size

    @size.setter
    def size(self, value: int) -> None:
        self._size = value
        self._store.size_overrides[self.row_idx] = value

    @property
    def metrics(self) -> dict[str, float]:
        metrics = self._metrics
        if metrics is None:
            metrics = self._store.columns.metrics_for_row(self.row_idx)
            self._metrics = metrics
        return metrics

    @metrics.setter
    def metrics(self, value: dict[str, float]) -> None:
        self._metrics = value


@dataclass
class TableRowStore:
    """Compact row-owned table state for the row-view backend."""

    columns: IndexColumns = field(repr=False)
    row_count: int
    paths: tuple[str, ...]
    sources: tuple[str, ...]
    names: tuple[str, ...]
    mimes: tuple[ImageMime, ...]
    sizes: tuple[int, ...]
    mtimes: tuple[float, ...]
    urls: tuple[str | None, ...]
    sorted_paths: tuple[str, ...] = field(init=False)
    sorted_rows: tuple[int, ...] = field(init=False)
    source_digest: bytes = field(init=False)
    path_to_row: dict[str, int]
    row_to_slot: memoryview | None
    folder_rows: dict[str, tuple[int, ...]]
    folder_children: dict[str, tuple[BrowseQueryFolderEntry, ...]]
    row_dimensions: list[tuple[int, int] | None]
    known_dimensions: int
    paths_disambiguated: bool
    source_in_path: bool
    size_overrides: dict[int, int] = field(default_factory=dict)
    materialized_item_count: int = 0

    def __post_init__(self) -> None:
        # Recursive browse snapshots depend on all rows, including those
        # outside the metadata sample. Prefix lengths disambiguate names.
        digest = hashlib.sha256()
        self.sorted_paths = tuple(sorted(self.path_to_row))
        rows = []
        for path in self.sorted_paths:
            row = self.path_to_row[path]
            rows.append(row)
            slot = row if self.row_to_slot is None else self.row_to_slot[row]
            source = self.sources[slot]
            width, height = self.dimensions_for_row(row)
            digest.update(
                f"{row}:{width}:{height}:{len(path)}:{path}{len(source)}:{source}".encode()
            )
        self.sorted_rows = tuple(rows)
        self.source_digest = digest.digest()

    def total_rows(self) -> int:
        return len(self.paths)

    def _slot_for_row(self, row_idx: int) -> int:
        slot = row_slot(row_idx, self.row_to_slot, len(self.paths))
        if slot is None:
            raise FileNotFoundError(row_idx)
        return slot

    def fork(self) -> TableRowStore:
        """Share the scan and its indexes, keeping subsequent measurements local."""
        store = copy(self)
        store.row_dimensions = self.row_dimensions.copy()
        store.size_overrides = self.size_overrides.copy()
        return store

    def row_index_for_path(self, path: str) -> int | None:
        normalized = normalize_item_path(path)
        row = self.path_to_row.get(normalized)
        if row is None and normalized.startswith("./"):
            return self.path_to_row.get(normalize_item_path(normalized))
        return row

    def path_for_row_index(self, row_idx: int) -> str | None:
        slot = row_slot(row_idx, self.row_to_slot, len(self.paths))
        return None if slot is None else self.paths[slot]

    def source_for_path(self, path: str) -> str:
        row_idx = self.row_index_for_path(path)
        if row_idx is None:
            raise FileNotFoundError(path)
        return self.sources[self._slot_for_row(row_idx)]

    def mime_for_path(self, path: str) -> ImageMime | None:
        row_idx = self.row_index_for_path(path)
        return None if row_idx is None else self.mimes[self._slot_for_row(row_idx)]

    def exists(self, path: str) -> bool:
        return self.row_index_for_path(path) is not None

    def size_for_row(self, row_idx: int) -> int:
        if row_idx in self.size_overrides:
            return self.size_overrides[row_idx]
        return self.sizes[self._slot_for_row(row_idx)]

    def size_for_path(self, path: str) -> int:
        row_idx = self.row_index_for_path(path)
        if row_idx is None:
            raise FileNotFoundError(path)
        return self.size_for_row(row_idx)

    def mtime_for_row(self, row_idx: int) -> float:
        return self.mtimes[self._slot_for_row(row_idx)]

    def source_for_row(self, row_idx: int) -> str:
        return self.sources[self._slot_for_row(row_idx)]

    def name_for_row(self, row_idx: int) -> str:
        return self.names[self._slot_for_row(row_idx)]

    def item_fields_for_row(
        self,
        row_idx: int,
        *,
        dimensions: tuple[int, int] | None = None,
    ) -> tuple[str, str, ImageMime, int, int, int, float, str | None, str]:
        slot = self._slot_for_row(row_idx)
        width, height = dimensions or self.dimensions_for_row(row_idx)
        return (
            self.paths[slot],
            self.names[slot],
            self.mimes[slot],
            width,
            height,
            self.size_overrides.get(row_idx, self.sizes[slot]),
            self.mtimes[slot],
            self.urls[slot],
            self.sources[slot],
        )

    def dimensions_for_row(self, row_idx: int) -> tuple[int, int]:
        # Every accepted row has a pair, including (0, 0) for unknown sizes.
        dims = self.row_dimensions[row_idx] if 0 <= row_idx < len(self.row_dimensions) else None
        if dims is None:
            raise FileNotFoundError(row_idx)
        return dims

    def dimensions_for_path(self, path: str) -> tuple[int, int]:
        row_idx = self.row_index_for_path(path)
        if row_idx is None:
            raise FileNotFoundError(path)
        return self.dimensions_for_row(row_idx)

    def _set_row_dimensions(self, row_idx: int, dims: tuple[int, int]) -> None:
        # Health checks read coverage without walking every image on each reconnect.
        previous = self.row_dimensions[row_idx]
        if previous != dims:
            self.row_dimensions[row_idx] = dims
            self.known_dimensions += _has_dimensions(dims) - _has_dimensions(previous)

    def update_dimensions(
        self,
        path: str,
        dims: tuple[int, int],
        *,
        size: int | None = None,
    ) -> int:
        row_idx = self.row_index_for_path(path)
        if row_idx is None:
            raise FileNotFoundError(path)
        self._set_row_dimensions(row_idx, dims)
        if size is not None:
            self.size_overrides[row_idx] = size
        return row_idx

    def update_size(self, path: str, size: int) -> None:
        row_idx = self.row_index_for_path(path)
        if row_idx is None:
            raise FileNotFoundError(path)
        self.size_overrides[row_idx] = size

    def folder_entries(self, path: str) -> tuple[BrowseQueryFolderEntry, ...]:
        return self.folder_children.get(normalize_search_path(path), ())

    def direct_rows(self, path: str) -> tuple[int, ...]:
        return self.folder_rows.get(normalize_search_path(path), ())

    # A search can outlive a source switch. Keep its lazy indexes with the
    # sorted rows they describe, including when a new column skips rows.
    @cached_property
    def search_paths(self) -> list[str]:
        paths = list(map(_search_key, self.sorted_paths))
        if self.paths_disambiguated and self.source_in_path:
            # Preserve the unsuffixed name without indexing signed URL parameters.
            for i, row in enumerate(self.sorted_rows):
                original = derive_http_logical_path(self.source_for_row(row)).lower()
                if original != paths[i]:
                    paths[i] += "\n" + original
        return paths

    @cached_property
    def search_names(self) -> list[str]:
        return [_search_key(self.name_for_row(row)) for row in self.sorted_rows]

    @cached_property
    def search_sources(self) -> list[str]:
        values: list[str] = []
        for row in self.sorted_rows:
            slot = self._slot_for_row(row)
            source, url = self.sources[slot], self.urls[slot]
            if url and url != source:
                source = f"{source} {url}" if source else url
            values.append(_search_key(source))
        return values

    def scope_bounds(self, path: str) -> tuple[int, int]:
        scope_norm = normalize_search_path(path)
        if not scope_norm:
            return 0, len(self.sorted_rows)
        start = bisect_left(self.sorted_paths, f"{scope_norm}/")
        # "0" immediately follows "/" in Unicode order. This exclusive bound
        # includes every descendant, even names beginning with emoji.
        end = bisect_left(self.sorted_paths, f"{scope_norm}0", lo=start)
        return start, end

    def rows_in_scope(self, path: str) -> tuple[int, ...]:
        start, end = self.scope_bounds(path)
        return self.sorted_rows[start:end]

    def rows_in_scope_window(self, path: str, offset: int, limit: int) -> tuple[int, ...]:
        start, end = self.scope_bounds(path)
        window_start = min(end, start + max(0, offset))
        window_end = min(end, window_start + max(0, limit))
        return self.sorted_rows[window_start:window_end]

    def count_in_scope(self, path: str) -> int:
        start, end = self.scope_bounds(path)
        return max(0, end - start)

    def metric_keys(self) -> tuple[str, ...]:
        keys = {key for key, _ in self.columns.metric_columns}
        nested = self.columns.nested_metric_keys
        if nested:
            for row in self.path_to_row.values():
                keys.update(metric_map_values(self.columns.metrics_values[row], nested))
        return tuple(sorted(keys))

    def materialize_rows(self, rows: tuple[int, ...]) -> list[TableRowViewItem]:
        return [self.materialize_item(row) for row in rows]

    def materialize_item(
        self,
        row_idx: int,
        *,
        dimensions: tuple[int, int] | None = None,
        sidecar_snapshot: SidecarState | None = None,
    ) -> TableRowViewItem:
        fields = self.item_fields_for_row(row_idx, dimensions=dimensions)
        self.materialized_item_count += 1
        return TableRowViewItem(*fields, row_idx, self, sidecar_snapshot)


@dataclass(slots=True)
class TableRowStoreBuildResult:
    store: TableRowStore
    remote_tasks: list[RemoteDimensionTask]
    skipped_local_disabled: int
    skipped_local_outside_root: int
    skipped_local_resolved_outside_root: int
    skipped_local_missing: int
    local_dimension_keys: list[str | None] | None = None


def _folder_index(path_to_row: dict[str, int]) -> tuple[
    dict[str, tuple[int, ...]], dict[str, tuple[BrowseQueryFolderEntry, ...]]
]:
    # Reuse the row numbers in the final path index, including its gaps.
    rows: dict[str, list[int]] = {"": []}
    children: dict[str, set[str]] = {}
    for path, row in path_to_row.items():
        folder = path.rpartition("/")[0]
        if folder not in rows:
            rows[folder] = []
            parts = folder.split("/")
            for depth, child in enumerate(parts):
                parent = "/".join(parts[:depth])
                children.setdefault(parent, set()).add(child)
        rows[folder].append(row)

    entries: dict[str, tuple[BrowseQueryFolderEntry, ...]] = {}
    for parent, names in children.items():
        prefix = f"{parent}/" if parent else ""
        entries[parent] = tuple(
            BrowseQueryFolderEntry(name=name, kind="branch" if prefix + name in children else "leaf")
            for name in sorted(names, key=natural_name_key)
        )
    return {key: tuple(value) for key, value in rows.items()}, entries


def build_table_row_store(
    context: TableIndexInput,
    columns: IndexColumns,
) -> TableRowStoreBuildResult:
    row_paths = RowPaths(context, columns.path_values)
    table = context.table
    policy = context.policy
    row_count = table.row_count
    skipped = LocalSkipCounts()
    remote_tasks: list[RemoteDimensionTask] = []

    paths: list[str] = []
    sources: list[str] = []
    names: list[str] = []
    mimes: list[ImageMime] = []
    sizes: list[int] = []
    mtimes: list[float] = []
    urls: list[str | None] = []
    row_to_slot: array[int] | None = None
    row_dimensions: list[tuple[int, int] | None] = [None] * row_count
    local_dimension_keys: list[str | None] | None = None
    shapes: dict[tuple[int, int], tuple[int, int]] = {}
    known_dimensions = 0

    progress = ProgressTicker(
        total=table.row_count,
        label=f"table:{table.source_column}",
        emit=context.progress,
    )

    batch = 2048 if table.trusted_http else 1
    for row_idx, row in enumerate(scan_rows(context, columns, row_paths)):
        if (row_idx + 1) % batch == 0:
            progress.step(batch)
        if not isinstance(row, ScannedRow):
            skipped.record(row)
            continue

        path = row.logical_path
        # Fixed-size and bucketed datasets can share immutable pairs. Bound
        # the index for collections where every image has a different size.
        dims = row.dimensions
        if len(shapes) < 1024:
            dims = shapes.setdefault(dims, dims)
        else:
            dims = shapes.get(dims, dims)
        if row.local_key is not None:
            if local_dimension_keys is None:
                local_dimension_keys = [None] * row_count
            local_dimension_keys[row_idx] = row.local_key
        slot = len(paths)
        if row_idx != slot:
            if row_to_slot is None:
                # Until the first skipped row every row occupied its own slot.
                row_to_slot = array("q", [-1]) * row_count
                for previous in range(slot):
                    row_to_slot[previous] = previous
            row_to_slot[row_idx] = slot

        paths.append(path)
        sources.append(row.source)
        names.append(row.name)
        mimes.append(row.mime)
        sizes.append(row.size)
        mtimes.append(row.mtime or 0.0)
        urls.append(row.source if row.kind == "http" else None)
        row_dimensions[row_idx] = dims
        if _has_dimensions(dims):
            known_dimensions += 1
        elif policy.probe_remote_dimensions and row.kind != "local":
            remote_tasks.append(RemoteDimensionTask(path, row.source, row.name))

    progress.finish()
    # The path allocator already collected the exact index on a complete
    # scan. Skipped rows and earlier sources reserve additional names.
    path_to_row = row_paths.owners
    if len(paths) != row_count or table.preceding_source_columns:
        path_to_row = {path: row_paths.owners[path] for path in paths}
    folder_rows, folder_children = _folder_index(path_to_row)
    store = TableRowStore(
        columns=columns,
        row_count=row_count,
        paths=tuple(paths),
        sources=tuple(sources),
        names=tuple(names),
        mimes=tuple(mimes),
        sizes=tuple(sizes),
        mtimes=tuple(mtimes),
        urls=tuple(urls),
        path_to_row=path_to_row,
        row_to_slot=memoryview(row_to_slot).toreadonly() if row_to_slot is not None else None,
        folder_rows=folder_rows,
        folder_children=folder_children,
        row_dimensions=row_dimensions,
        known_dimensions=known_dimensions,
        paths_disambiguated=bool(row_paths.next_suffix),
        source_in_path=table.source_kind == "http" and table.path_column in (None, table.source_column),
    )
    return TableRowStoreBuildResult(
        store=store,
        local_dimension_keys=local_dimension_keys,
        remote_tasks=remote_tasks,
        skipped_local_disabled=skipped.disabled,
        skipped_local_outside_root=skipped.outside_root,
        skipped_local_resolved_outside_root=skipped.resolved_outside_root,
        skipped_local_missing=skipped.missing,
    )


@dataclass(slots=True)
class TableRowSourceAdapter:
    """Row-native source/media lookup without a dense item map."""

    row_store: TableRowStore
    media_reads: MediaReadService

    @classmethod
    def from_services(
        cls,
        row_store: TableRowStore,
        *,
        config: SourceBackedConfig,
        services: SourceBackedServices,
    ) -> TableRowSourceAdapter:
        return cls(
            row_store=row_store,
            media_reads=MediaReadService(
                remote_header_bytes=config.remote_header_bytes,
                resolve_local_source=services.resolve_local_source,
                is_s3_uri=services.is_s3_uri,
                is_http_url=services.is_http_url,
                read_dimensions_from_bytes=services.read_dimensions_from_bytes,
            ),
        )

    def exists(self, path: str) -> bool:
        return self.row_store.exists(path)

    def get_source_path(self, logical_path: str) -> str:
        return self.row_store.source_for_path(logical_path)

    def read_bytes(self, path: str) -> bytes:
        source = self.get_source_path(path)
        return self.media_reads.read_bytes(path, source)

    def size(self, path: str) -> int:
        return self.row_store.size_for_path(path)

    def get_dimensions(self, path: str) -> tuple[int, int]:
        return self.row_store.dimensions_for_path(path)

    def row_index_for_path(self, path: str) -> int | None:
        return self.row_store.row_index_for_path(path)

    def etag(self, path: str) -> str | None:
        row_idx = self.row_index_for_path(path)
        if row_idx is None:
            return None
        return f"{int(self.row_store.mtime_for_row(row_idx))}-{self.row_store.size_for_row(row_idx)}"
