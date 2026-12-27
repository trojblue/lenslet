from __future__ import annotations

from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import contextmanager
from copy import copy
import gc
import hashlib
import logging
import os
import stat
import time
from datetime import datetime, timezone
from dataclasses import dataclass, field, replace
from functools import cached_property
from io import BytesIO
from threading import Lock
from typing import Any, Callable
from urllib.parse import urlparse

logger = logging.getLogger(__name__)

from ...browse.query import (
    BrowseQueryFolderEntry,
    BrowseQueryResult,
    BrowseQuerySpec,
)
from ...media_errors import (
    MediaDecodeError,
    MediaReadError,
    RemoteMediaNotFoundError,
    RemoteMediaReadError,
)
from ...media_policy import OriginalMediaPolicy, build_original_media_policy
from ...metrics import coerce_finite_metric_value, histogram_summary
from ..base import SidecarState, join_storage_path
from ..progress import ProgressBar
from ..sidecar_state import default_sidecar_state
from ..source.backed import SourceBackedConfig, SourceBackedServices, SourceBackedStorageBase
from ..source.state import SourceBackedIndexState, SourceRowIndexState
from .categoricals import infer_categorical_columns, normalize_categorical_value
from .dimension_cache import InspectedDimensions, local_dimension_key
from .display import is_internal_metric_key
from .index import (
    build_index_columns,
    extract_row_display_fields,
)
from .index_types import (
    TableCachedRowDimensions,
    TableIndexData,
    TableIndexInput,
    TableIndexPolicy,
    TableSourceResolver,
)
from .input import (
    TableInput,
    TableRow,
    TableRows,
    _startup_column_values,
    is_table_input,
    table_input_columns,
    table_input_length,
    table_to_columns,
    validate_table_input,
)
from ..thumbnail_cache import ThumbnailMemoryCache, local_thumbnail_cache_key
from ..image_media import (
    DEFAULT_THUMB_QUALITY,
    DEFAULT_THUMB_SIZE,
    ImageMime,
    guess_image_mime,
    image_display_dimensions,
    make_webp_thumbnail,
    read_dimensions_from_bytes,
)
from ..source.paths import (
    canonical_sidecar_key,
    derive_http_logical_path,
    extract_name,
    is_http_url,
    is_s3_uri,
    is_supported_image,
    normalize_item_path,
    normalize_path,
    resolve_local_source,
    resolve_local_source_lexical,
)
from .row_paths import has_image_references, http_path_alias, path_prefixes, source_kind, source_path_order
from .row_scan import IndexColumns
from .schema import (
    coerce_int,
    iter_sample,
    resolve_named_column,
    resolve_column,
    resolve_path_column,
    resolve_source_column,
)
from .source_detection import (
    is_remote_source,
    normalized_source_text,
    score_source_column_values,
    source_column_name_priority,
)
from .source_refresh import TableSourceRefreshStatus, TableSourceRefreshTracker
from .pyarrow_runtime import pyarrow_exception_types
from . import query_execution
from .query_engine import (
    CancellationProbe,
    TableFilterAnalysis,
    TableFilterKey,
    TableOrderAnalysis,
    TableOrderKey,
    TableQueryEngine,
)
from .row_store import (
    TableRowRemoteDimensionTask,
    TableRowStore,
    TableRowStoreBuildResult,
    TableRowViewItem,
    build_table_row_store,
)
from ..search_text import normalize_search_path


TABLE_IMAGE_EXTS = (".jpg", ".jpeg", ".png", ".webp")
GC_DISABLE_ROW_THRESHOLD = 100_000
SOURCE_COLUMN_SAMPLE_SIZE = 100

def _table_field_provider_errors() -> tuple[type[BaseException], ...]:
    return pyarrow_exception_types() + (
        IndexError,
        KeyError,
        OSError,
        ValueError,
    )


@contextmanager
def _bulk_table_gc_pause(row_count: int):
    if row_count < GC_DISABLE_ROW_THRESHOLD or not gc.isenabled():
        yield
        return
    gc.disable()
    try:
        yield
    finally:
        gc.enable()


@dataclass(slots=True)
class TableBrowseIndex:
    """In-memory cached folder index."""
    path: str
    generated_at: str
    dirs: list[str] = field(default_factory=list)
    total_items: int = 0
    _item_rows: tuple[int, ...] = ()
    _item_loader: Callable[[tuple[int, ...]], list[TableRowViewItem]] | None = field(default=None, repr=False)
    _items: list[TableRowViewItem] | None = field(default=None, repr=False)

    @property
    def items(self) -> list[TableRowViewItem]:
        items = self._items
        if items is None:
            if self._item_loader is None:
                items = []
            else:
                items = self._item_loader(self._item_rows)
            self._items = items
        return items


@dataclass(frozen=True, slots=True)
class TableStorageOptions:
    root: str | None = None
    thumb_size: int = DEFAULT_THUMB_SIZE
    thumb_quality: int = DEFAULT_THUMB_QUALITY
    source_column: str | None = None
    path_column: str | None = None
    sample_size: int = 50
    loadable_threshold: float = 0.7
    include_source_in_search: bool = True
    skip_dimension_probe: bool = False
    allow_local: bool = True
    skip_local_realpath_validation: bool = False
    row_field_provider: Callable[[int], dict[str, Any]] | None = None
    table_field_columns: tuple[str, ...] = ()
    categorical_columns: tuple[str, ...] = ()
    categorical_row_provider: Callable[[int], dict[str, Any]] | None = None
    browse_signature_seed: str = ""
    dimension_overrides: dict[int, TableCachedRowDimensions] | None = None
    dimension_cache_policy: str = "none"
    dimension_write_policy: str = "none"
    launch_warnings: tuple[str, ...] = ()
    source_refresh_tracker: TableSourceRefreshTracker | None = None
    show_source: bool = True


@dataclass(frozen=True, slots=True)
class TableSourceColumnStatus:
    name: str
    selected: bool
    sample_total: int
    sample_loadable: int
    sample_usable: int
    score: float

    @property
    def warning(self) -> str | None:
        if self.selected and self.sample_total > 0 and self.sample_usable == 0:
            return "The selected source column has no image-like values in the startup sample."
        return None


@dataclass(frozen=True, slots=True)
class TableSourceColumnState:
    enabled: bool
    current: str | None
    columns: tuple[TableSourceColumnStatus, ...]
    warning: str | None = None
    source_column_id: str | None = None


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


@dataclass(frozen=True, slots=True)
class TableDimensionCoverage:
    known: int
    missing: int
    total: int


@dataclass(frozen=True, slots=True)
class TableLaunchStatus:
    source_column: str | None
    path_column: str | None
    path_mode: str
    root_policy: str
    base_dir: str | None
    workspace_mode: str | None
    source_table_rows: int
    gallery_rows: int
    skipped_rows: TableSkippedRowCounts
    media_source_kind: str
    dimension_coverage: TableDimensionCoverage
    dimension_cache_policy: str
    dimension_write_policy: str
    original_media_policy: OriginalMediaPolicy
    warnings: tuple[str, ...]
    source_refresh: TableSourceRefreshStatus | None = None
    source_column_id: str | None = None


@dataclass(frozen=True, slots=True)
class _RowRemoteProbeResult:
    row_idx: int
    path: str
    dims: tuple[int, int] | None
    total_size: int | None


@dataclass(frozen=True, slots=True)
class _TableMedia:
    """One published image column, including the owners of delayed reads."""
    source_column: str
    source_kind: str | None
    row_store: TableRowStore
    query_engine: TableQueryEngine
    thumbnails: ThumbnailMemoryCache
    generation: object = field(default_factory=object)


def _is_supported_table_image(name: str) -> bool:
    return is_supported_image(name, TABLE_IMAGE_EXTS)


class TableStorage(SourceBackedStorageBase[TableRowViewItem]):
    """
    In-memory storage backed by a single table (DataFrame or Parquet).
    Supports local paths, S3 URIs, and HTTP/HTTPS URLs as sources.
    """

    IMAGE_EXTS = TABLE_IMAGE_EXTS
    EXTENSIONLESS_IMAGE_SOURCE_COLUMNS = frozenset({"s3key"})
    REMOTE_HEADER_BYTES = 65536
    REMOTE_DIM_WORKERS = 16  # baseline concurrency for remote header probing
    REMOTE_DIM_WORKERS_MAX = 128  # avoid unbounded thread creation on huge hosts
    RECURSIVE_ITEMS_HARD_LIMIT = 10_000
    BROWSE_SIGNATURE_SAMPLE_SIZE = 128

    LOGICAL_PATH_COLUMNS = (
        "path",
        "logical_path",
        "rel_path",
        "relative_path",
        "display_path",
    )

    NAME_COLUMNS = (
        "name",
        "filename",
        "file_name",
    )

    MIME_COLUMNS = (
        "mime",
        "mime_type",
    )

    WIDTH_COLUMNS = (
        "width",
        "w",
    )

    HEIGHT_COLUMNS = (
        "height",
        "h",
    )

    SIZE_COLUMNS = (
        "size",
        "bytes",
    )

    MTIME_COLUMNS = (
        "mtime",
        "modified",
        "modified_at",
    )

    def __init__(
        self,
        table: TableInput,
        *,
        options: TableStorageOptions | None = None,
    ):
        options = options or TableStorageOptions()
        self.root = os.path.abspath(options.root) if options.root else None
        self._root_real = os.path.realpath(self.root) if self.root else None
        self._allow_local = options.allow_local
        self._skip_local_realpath_validation = bool(options.skip_local_realpath_validation)
        self._initialize_source_backed_state(
            config=SourceBackedConfig(
                thumb_size=options.thumb_size,
                thumb_quality=options.thumb_quality,
                include_source_in_search=options.include_source_in_search and options.show_source,
                remote_header_bytes=self.REMOTE_HEADER_BYTES,
                remote_dim_workers=self.REMOTE_DIM_WORKERS,
                remote_dim_workers_max=self.REMOTE_DIM_WORKERS_MAX,
            ),
            services=SourceBackedServices(
                normalize_item_path=normalize_item_path,
                canonical_sidecar_key=canonical_sidecar_key,
                is_s3_uri=is_s3_uri,
                is_http_url=is_http_url,
                resolve_local_source=self._resolve_local_source,
                read_dimensions_from_bytes=read_dimensions_from_bytes,
                progress=self._progress,
            ),
        )
        self.sample_size = options.sample_size
        self.loadable_threshold = options.loadable_threshold
        self._skip_dimension_probe = options.skip_dimension_probe
        self._row_field_provider = options.row_field_provider
        self._row_field_provider_error_logged = False
        self._table_field_columns = tuple(options.table_field_columns)
        self._categorical_columns = tuple(options.categorical_columns)
        self._categorical_row_provider = options.categorical_row_provider
        self._browse_signature_seed = options.browse_signature_seed
        self._dimension_overrides = options.dimension_overrides
        self._inspected_dimensions = InspectedDimensions()
        self._dimension_cache_policy = options.dimension_cache_policy
        self._dimension_write_policy = options.dimension_write_policy
        self._launch_warnings = tuple(options.launch_warnings)
        self._source_refresh_tracker = options.source_refresh_tracker
        self._last_skipped_rows = TableSkippedRowCounts()
        self._progress_bar = ProgressBar()

        self._indexes: dict[str, TableBrowseIndex] = {}
        self._row_store: TableRowStore | None = None
        self._generated_at = datetime.now(timezone.utc).isoformat()
        self._search_paths_lower: list[str] | None = None
        self._search_names_lower: list[str] | None = None
        self._search_sources_lower: list[str] | None = None
        self._path_column_aliases_source = False

        validated_table = validate_table_input(table)
        initial_columns = table_input_columns(validated_table)
        python_columns = self._startup_python_columns(initial_columns, options)
        columns, data, row_count = table_to_columns(validated_table, python_columns=python_columns)
        if row_count == 0:
            raise ValueError("table is empty")

        self._columns = columns
        self._data = data
        self._row_count = row_count
        self._configured_path_column = options.path_column
        self._configured_categorical_columns = tuple(options.categorical_columns)
        self._source_column_warning: str | None = None
        self._source_lock = Lock()
        self._resolve_table_fields()

        source_column = resolve_source_column(
            columns,
            data,
            options.source_column,
            loadable_threshold=self.loadable_threshold,
            sample_size=self.sample_size,
            allow_local=self._allow_local,
            is_loadable_value=self._is_loadable_value,
        )
        # The launch choice must remain selectable even if all its early rows are empty.
        self._named_source_columns = frozenset(
            name for name in columns if name == source_column or source_column_name_priority(name) > 0
        )
        source_column = self._source_column_with_sample_fallback(
            source_column,
            explicit=options.source_column is not None,
        )
        self._metadata_source_column = source_column
        self.show_source = options.show_source
        self._hidden_source_columns = frozenset() if options.show_source else self._image_columns()
        initial = self._rebuild_for_source_column(source_column)
        self._launch_dimension_keys = initial.local_dimension_keys

    def _resolve_table_fields(self) -> None:
        self._path_column = resolve_path_column(
            self._columns,
            self._configured_path_column,
            logical_path_columns=self.LOGICAL_PATH_COLUMNS,
        )
        self._name_column = resolve_named_column(self._columns, self.NAME_COLUMNS)
        self._mime_column = resolve_named_column(self._columns, self.MIME_COLUMNS)
        self._width_column = resolve_named_column(self._columns, self.WIDTH_COLUMNS)
        self._height_column = resolve_named_column(self._columns, self.HEIGHT_COLUMNS)
        self._size_column = resolve_named_column(self._columns, self.SIZE_COLUMNS)
        self._mtime_column = resolve_named_column(self._columns, self.MTIME_COLUMNS)
        for column in (
            self._name_column,
            self._mime_column,
            self._width_column,
            self._height_column,
            self._size_column,
            self._mtime_column,
        ):
            if column:
                self._ensure_python_column(column)
        self._metrics_column = next((col for col in self._columns if col.lower() == "metrics"), None)

    def _rebuild_for_source_column(self, source_column: str) -> TableRowStoreBuildResult:
        # A denied remote probe must leave the entire previous table usable.
        # Build rows, metadata and the query engine before publishing any of them.
        context = self._build_index_context(source_column)
        columns = build_index_columns(context, metadata_source_column=self._metadata_source_column)
        categories = context.table.categorical_columns
        with _bulk_table_gc_pause(self._row_count):
            result = build_table_row_store(context, columns=columns)
        if result.remote_tasks:
            self._probe_row_remote_dimensions(result.store, result.remote_tasks)
        metric_keys = self._compute_metric_keys(columns, result.store)
        with _bulk_table_gc_pause(self._row_count):
            engine = self._build_query_engine(context.table, columns, result.store, metric_keys)
        status = self._source_column_status(source_column, selected=True, context=context)
        warning = status.warning if result.store.total_rows() else (
            "The selected source column produced no loadable gallery entries."
        )
        # Include edits made while the new source was being read and indexed.
        with self._source_lock:
            if self._sidecars:
                engine.replace_sidecars(self._sidecars)
            self._source_column = source_column
            if not self.show_source:
                self._hidden_source_columns |= {source_column}
            self._source_kind = context.table.source_kind
            self._path_column_aliases_source = self._path_column is not None and context.table.path_column is None
            self._categorical_columns = categories
            self._index_context = context
            self._index_columns = columns
            self._metric_keys = metric_keys
            self._source_column_warning = warning
            self._browse_signature = engine.columns.source_generation
            self._table_query_engine = engine
            self._generated_at = datetime.now(timezone.utc).isoformat()
            self._build_path_index()
            self._apply_row_store_result(result)
            self._thumbnails = ThumbnailMemoryCache()
            self._media = _TableMedia(source_column, self._source_kind, result.store, engine, self._thumbnails)
        self._report_row_store_skips(result)
        return result

    def _build_query_engine(
        self, table: TableIndexData, columns: IndexColumns, store: TableRowStore, metric_keys: tuple[str, ...],
    ) -> TableQueryEngine:
        return TableQueryEngine.from_row_store(
            store,
            source_generation=self._compute_browse_signature(table, columns, store),
            metric_keys=metric_keys,
            categorical_keys=table.categorical_columns,
            metrics_for_row=lambda row: self._metrics_for_row(row, columns),
            categoricals_for_row=lambda row: self._query_categoricals_for_row(row, table.categorical_columns),
            include_source_in_search=self._include_source_in_search,
            show_source=self.show_source,
        )

    def with_hidden_sources(self) -> TableStorage:
        """Restrict an already-built table without re-reading images or changing its caller."""
        if not self.show_source:
            return self
        view = self.query_snapshot()
        view._source_catalog = copy(view._source_catalog)
        view.show_source = False
        view._include_source_in_search = False
        view._hidden_source_columns = view._image_columns() | {view._source_column}
        view._categorical_columns = view._source_categories(view._source_column)
        table = replace(view._index_context.table, categorical_columns=view._categorical_columns)
        view._index_context = replace(view._index_context, table=table)
        engine = view._build_query_engine(table, view._index_columns, view._media.row_store, view._metric_keys)
        if view._sidecars:
            engine.replace_sidecars(view._sidecars)
        view._table_query_engine = engine
        view._browse_signature = engine.columns.source_generation
        view._media = replace(view._media, query_engine=engine, generation=object())
        return view

    def query_snapshot(self) -> TableStorage:
        # An async query may yield between filtering, ordering and projection.
        # Pin references to one source without copying any rows or image data.
        with self._source_lock:
            return copy(self)

    def _source_column_with_sample_fallback(self, source_column: str, *, explicit: bool) -> str:
        if explicit:
            return source_column
        current_status = self._source_column_status(source_column, selected=True)
        if current_status.sample_usable > 0 or current_status.sample_total == 0:
            return source_column
        for status in self._source_column_statuses(selected=source_column):
            if status.name == source_column:
                continue
            if status.sample_usable > 0:
                return status.name
        return source_column

    def _ensure_python_column(self, column: str) -> None:
        values = self._data.get(column)
        if values is None or isinstance(values, list):
            return
        to_pylist = getattr(values, "to_pylist", None)
        if callable(to_pylist):
            self._data[column] = _startup_column_values(values)

    def _sample_column_values(self, column: str, sample_size: int = SOURCE_COLUMN_SAMPLE_SIZE) -> list[Any]:
        values = self._data.get(column)
        if values is None:
            return []
        if isinstance(values, list):
            return values[:sample_size]
        sliced = values
        if hasattr(sliced, "slice"):
            try:
                sliced = sliced.slice(0, sample_size)
            except Exception:
                sliced = values
        to_pylist = getattr(sliced, "to_pylist", None)
        if callable(to_pylist):
            try:
                return list(to_pylist())
            except Exception:
                return []
        result: list[Any] = []
        try:
            iterator = iter(values)
        except TypeError:
            return []
        for value in iterator:
            result.append(value)
            if len(result) >= sample_size:
                break
        return result

    def _sample_dimension_present(self, row_idx: int) -> bool:
        width_column = resolve_named_column(self._columns, self.WIDTH_COLUMNS)
        height_column = resolve_named_column(self._columns, self.HEIGHT_COLUMNS)
        if width_column is None or height_column is None:
            return False
        width = coerce_int(self._column_value(width_column, row_idx)) or 0
        height = coerce_int(self._column_value(height_column, row_idx)) or 0
        return width > 0 and height > 0

    def _column_value(self, column: str, row_idx: int) -> Any:
        values = self._data.get(column)
        if values is None:
            return None
        try:
            return values[row_idx]
        except (IndexError, KeyError, TypeError):
            return None

    def _sample_source_value_usable(
        self, column: str, value: str, row_idx: int, context: TableIndexInput | None,
    ) -> bool:
        if not self._is_loadable_value(value):
            return False
        if _is_supported_table_image(extract_name(value)):
            return True
        priority = source_column_name_priority(column)
        if is_s3_uri(value) or is_http_url(value):
            if column.lower() in self.EXTENSIONLESS_IMAGE_SOURCE_COLUMNS:
                return True
            if context and column == context.table.source_column and (
                context.source_resolver.allows_extensionless_source_image(value)
            ):
                return True
            return priority >= 80 and self._sample_dimension_present(row_idx)
        return False

    def _source_column_status(
        self, column: str, *, selected: bool, context: TableIndexInput | None = None,
    ) -> TableSourceColumnStatus:
        context = context or getattr(self, "_index_context", None)
        sample = self._sample_column_values(column)
        total = 0
        loadable = 0
        usable = 0
        for row_idx, raw_value in enumerate(sample):
            value = normalized_source_text(raw_value)
            if value is None:
                continue
            total += 1
            if self._is_loadable_value(value):
                loadable += 1
            if self._sample_source_value_usable(column, value, row_idx, context):
                usable += 1
        score = 0.0
        scored = score_source_column_values(
            column,
            sample,
            is_loadable_value=self._is_loadable_value,
            loadable_threshold=0.0,
        )
        if scored is not None:
            score = scored.score
        return TableSourceColumnStatus(
            name=column,
            selected=selected,
            sample_total=total,
            sample_loadable=loadable,
            sample_usable=usable,
            score=score,
        )

    @cached_property
    def _source_column_choices(self) -> tuple[str, ...]:
        # The table is a snapshot. Use the same bounded startup sample for
        # the picker and shared links without probing files on health polls.
        return tuple(
            name for name in self._columns
            if name in self._named_source_columns or any(
                (value := normalized_source_text(raw)) is not None and self._is_loadable_value(value)
                for raw in self._sample_column_values(name)
            )
        )

    def _source_column_id(self, name: str) -> str | None:
        # Two named choices let health skip sampling unrelated table fields.
        if len(self._named_source_columns) < 2 and len(self._source_column_choices) < 2:
            return None
        # An identity check for links and media reads, never an access credential.
        return hashlib.blake2s(name.encode(), digest_size=8).hexdigest()

    def _image_columns(self) -> frozenset[str]:
        # Keep ordinary metadata, including links to non-image documents.
        # Named image fields can be sparse or lazily loaded from Parquet.
        hidden = {self._metadata_source_column}
        projected = {*self._table_field_columns, *self._configured_categorical_columns}
        hidden.update(name for name in projected if name not in self._data and source_column_name_priority(name) >= 80)
        for name in set(self._source_column_choices) - hidden:
            named = source_column_name_priority(name) >= 80
            sample = [value for raw in self._sample_column_values(name) if (value := normalized_source_text(raw))]
            if (named and not sample) or any(
                _is_supported_table_image(extract_name(value)) or (named and is_remote_source(value))
                for value in sample
            ):
                hidden.add(name)
        return frozenset(hidden)

    def _source_column_statuses(self, *, selected: str | None = None) -> tuple[TableSourceColumnStatus, ...]:
        statuses = (self._source_column_status(name, selected=name == selected) for name in self._source_column_choices)
        return tuple(sorted(
            statuses,
            key=lambda status: (
                status.name != selected,
                -status.sample_usable,
                -status.score,
                status.name.lower(),
            ),
        ))

    def table_source_column_state(self) -> TableSourceColumnState:
        statuses = self._source_column_statuses(selected=self._source_column)
        warning = self._source_column_warning
        if warning is None:
            selected_status = next((status for status in statuses if status.selected), None)
            warning = selected_status.warning if selected_status is not None else None
        return TableSourceColumnState(
            enabled=True,
            current=self._source_column,
            source_column_id=self._source_column_id(self._source_column),
            columns=statuses,
            warning=warning,
        )

    def switch_source_column(self, source_column: str) -> TableSourceColumnState:
        resolved = resolve_column(self._columns, source_column)
        if resolved is None:
            raise ValueError(f"source column '{source_column}' not found")
        if resolved != self._source_column:
            self._rebuild_for_source_column(resolved)
        return self.table_source_column_state()

    def _startup_python_columns(
        self,
        columns: list[str],
        options: TableStorageOptions,
    ) -> set[str] | None:
        if options.source_column is None:
            return None

        source_column = resolve_source_column(
            columns,
            {},
            options.source_column,
            loadable_threshold=self.loadable_threshold,
            sample_size=self.sample_size,
            allow_local=self._allow_local,
            is_loadable_value=self._is_loadable_value,
        )
        selected = {
            source_column,
            resolve_named_column(columns, self.NAME_COLUMNS),
            resolve_named_column(columns, self.MIME_COLUMNS),
            resolve_named_column(columns, self.WIDTH_COLUMNS),
            resolve_named_column(columns, self.HEIGHT_COLUMNS),
            resolve_named_column(columns, self.SIZE_COLUMNS),
            resolve_named_column(columns, self.MTIME_COLUMNS),
        }
        for column in columns:
            if column.lower() == "metrics":
                selected.add(column)
                break
        return {column for column in selected if column}

    def _preceding_source_columns(self, selected: str) -> tuple[str, ...]:
        if self._path_column is not None:
            return ()
        rank = source_path_order(selected)
        earlier = [name for name in self._columns if source_path_order(name) < rank]
        if not earlier:
            return ()
        candidates = set(self._source_column_choices)
        return tuple(
            name for name in sorted(earlier, key=source_path_order)
            if name in candidates or has_image_references(self._data[name], self.IMAGE_EXTS)
        )

    def _source_categories(self, source_column: str) -> tuple[str, ...]:
        columns = self._configured_categorical_columns or infer_categorical_columns(
            columns=self._columns,
            data=self._data,
            source_column=source_column,
            path_column=self._path_column,
            name_column=self._name_column,
            mime_column=self._mime_column,
            width_column=self._width_column,
            height_column=self._height_column,
            size_column=self._size_column,
            mtime_column=self._mtime_column,
            metrics_column=self._metrics_column,
        )
        if self.show_source:
            return columns
        return tuple(key for key in columns if key != source_column and key not in self._hidden_source_columns)

    def _build_index_context(self, source_column: str) -> TableIndexInput:
        self._ensure_python_column(source_column)
        sources = self._data.get(source_column, [])
        kind = source_kind(sources)
        index_path_column = self._path_column
        if (
            kind == "http"
            and self._configured_path_column is None
            and index_path_column is not None
            and index_path_column != source_column
            and http_path_alias(sources, self._data[index_path_column])
        ):
            index_path_column = None
        if index_path_column:
            self._ensure_python_column(index_path_column)
        paths = self._data[index_path_column] if index_path_column else sources
        local_prefix, s3_prefixes, s3_use_bucket = path_prefixes(
            paths, kind=kind if paths is sources else source_kind(paths), allow_local=self._allow_local,
        )
        if local_prefix and not self.root and index_path_column:
            # Rooted gallery names for remote images have no filesystem prefix.
            # Check the same candidate set regardless of the active column.
            sibling_kinds = {
                source_kind(self._data[name]) for name in self._source_column_choices if name != index_path_column
            } - {None}
            if sibling_kinds and sibling_kinds <= {"http", "s3"}:
                local_prefix = None
        preceding = self._preceding_source_columns(source_column)
        for column in preceding:
            self._ensure_python_column(column)
        scope = self._selected_extensionless_source_trust_scope(source_column)
        return TableIndexInput(
            table=TableIndexData(
                root=self.root,
                row_count=self._row_count,
                column_values=self._data,
                columns=self._columns,
                source_column=source_column,
                path_column=index_path_column,
                preceding_source_columns=preceding,
                name_column=self._name_column,
                mime_column=self._mime_column,
                width_column=self._width_column,
                height_column=self._height_column,
                size_column=self._size_column,
                mtime_column=self._mtime_column,
                metrics_column=self._metrics_column,
                categorical_columns=self._source_categories(source_column),
                local_prefix=local_prefix,
                s3_prefixes=s3_prefixes,
                s3_use_bucket=s3_use_bucket,
                image_exts=self.IMAGE_EXTS,
                source_kind=kind,
                extensionless_source_all_trusted=scope == "*",
                dimension_overrides=self._dimension_overrides,
                inspected_dimensions=self._inspected_dimensions.snapshot(),
            ),
            policy=TableIndexPolicy(
                allow_local=self._allow_local,
                skip_dimension_probe=self._skip_dimension_probe,
                skip_local_realpath_validation=self._skip_local_realpath_validation,
            ),
            source_resolver=TableSourceResolver(
                guess_mime=guess_image_mime,
                allows_extensionless_source_image=lambda source: self._allows_extensionless_source_image(source, scope),
                resolve_local_source=self._resolve_local_source,
                resolve_local_source_lexical=self._resolve_local_source_lexical,
            ),
            progress=self._progress,
        )

    def _apply_row_store_result(self, result: TableRowStoreBuildResult) -> None:
        self._indexes = {}
        self._row_store = result.store
        self._last_skipped_rows = self._skipped_rows_from_build_result(result)
        self._bind_source_state(
            SourceBackedIndexState(
                items={},
                source_paths={},
                dimensions=result.store.dimensions,
            )
        )
        self._bind_row_index_state(
            SourceRowIndexState(
                row_dimensions=result.store.row_dimensions,
                path_to_row=result.store.path_to_row,
                row_to_path=result.store.row_to_path,
            )
        )

    def _skipped_rows_from_build_result(self, result: TableRowStoreBuildResult) -> TableSkippedRowCounts:
        local_total = (
            result.skipped_local_disabled
            + result.skipped_local_outside_root
            + result.skipped_local_resolved_outside_root
            + result.skipped_local_missing
        )
        other = max(0, self._row_count - result.store.total_rows() - local_total)
        return TableSkippedRowCounts(
            local_disabled=result.skipped_local_disabled,
            local_outside_root=result.skipped_local_outside_root,
            local_resolved_outside_root=result.skipped_local_resolved_outside_root,
            local_missing=result.skipped_local_missing,
            other=other,
        )

    def _report_row_store_skips(self, result: TableRowStoreBuildResult) -> None:
        if result.skipped_local_disabled:
            print(
                f"[lenslet] Skipped {result.skipped_local_disabled} local path(s): local filesystem "
                "access from this table is disabled. This protects you from remote parquet/HF datasets "
                "that reference files on your machine. If you trust the remote table and truly want "
                "Lenslet to read those local paths, rerun with --trust-remote-paths; use --base-dir "
                "to constrain local reads when possible."
            )
        if result.skipped_local_outside_root:
            boundary = self.root or "(unset)"
            print(
                f"[lenslet] Skipped {result.skipped_local_outside_root} local path(s) outside "
                f"base_dir boundary: {boundary}"
            )
        if result.skipped_local_resolved_outside_root:
            boundary = self.root or "(unset)"
            print(
                f"[lenslet] Skipped {result.skipped_local_resolved_outside_root} local path(s) that are "
                f"inside base_dir but resolve outside it: {boundary}. "
                "This commonly means symlinks point outside the launched directory."
            )
        if result.skipped_local_missing:
            print(f"[lenslet] Skipped {result.skipped_local_missing} missing local path(s).")

    def _require_row_store(self) -> TableRowStore:
        if self._row_store is None:
            raise RuntimeError("table row store is not initialized")
        return self._row_store

    def _probe_row_remote_dimensions(
        self, row_store: TableRowStore, tasks: list[TableRowRemoteDimensionTask],
    ) -> None:
        total = len(tasks)
        if total == 0:
            return
        workers = self._effective_remote_workers(total)
        if workers <= 0:
            return
        first, *remaining = tasks
        self._apply_row_remote_probe_result(row_store, self._probe_row_remote_dimension(first))
        done = 1
        last_print = 0.0
        self._progress(done, total, "remote headers")
        if not remaining:
            return
        with ThreadPoolExecutor(max_workers=workers) as executor:
            futures = [executor.submit(self._probe_row_remote_dimension, task) for task in remaining]
            for future in as_completed(futures):
                self._apply_row_remote_probe_result(row_store, future.result())
                done += 1
                now = time.monotonic()
                if now - last_print > 0.1 or done == total:
                    self._progress(done, total, "remote headers")
                    last_print = now

    def _probe_row_remote_dimension(self, task: TableRowRemoteDimensionTask) -> _RowRemoteProbeResult:
        source = task.source
        if is_s3_uri(source):
            try:
                dims, total_size = self._media_reads.remote_header_info(
                    source,
                    task.name,
                    path=task.path,
                )
            except RemoteMediaReadError as exc:
                if exc.category == "permission":
                    raise
                return _RowRemoteProbeResult(task.row_idx, task.path, None, None)
            except RemoteMediaNotFoundError:
                return _RowRemoteProbeResult(task.row_idx, task.path, None, None)
            return _RowRemoteProbeResult(task.row_idx, task.path, dims, total_size)
        dims, total_size = self._get_remote_header_info(source, task.name)
        return _RowRemoteProbeResult(task.row_idx, task.path, dims, total_size)

    @staticmethod
    def _apply_row_remote_probe_result(row_store: TableRowStore, result: _RowRemoteProbeResult) -> None:
        if result.dims:
            row_store.update_dimensions(result.path, result.dims, size=result.total_size)
        elif result.total_size:
            row_store.update_size(result.path, result.total_size)

    def _metrics_for_row(self, row_idx: int, columns: IndexColumns | None = None) -> dict[str, float]:
        columns = columns or self._index_columns
        metrics: dict[str, float] = {}
        for column, values in columns.metric_columns:
            num = coerce_finite_metric_value(values[row_idx])
            if num is not None:
                metrics[column] = num
        if self._metrics_column is None:
            return metrics
        raw_metrics = columns.metrics_values[row_idx]
        if not isinstance(raw_metrics, dict):
            return metrics
        for raw_key, raw_value in raw_metrics.items():
            if is_internal_metric_key(raw_key) or str(raw_key) in columns.exact_metric_keys:
                continue
            num = coerce_finite_metric_value(raw_value)
            if num is not None:
                metrics[str(raw_key)] = num
        return metrics

    @staticmethod
    def _signature_value(value: Any) -> Any:
        if hasattr(value, "as_py"):
            try:
                return value.as_py()
            except Exception:
                return value
        return value

    def _signature_metric_items(self, row_idx: int, columns: IndexColumns) -> list[tuple[str, float]]:
        metrics: list[tuple[str, float]] = []
        for column, values in columns.metric_columns:
            num = coerce_finite_metric_value(self._signature_value(values[row_idx]))
            if num is not None:
                metrics.append((column, num))
        if self._metrics_column is None:
            return metrics
        raw_metrics = self._signature_value(columns.metrics_values[row_idx])
        if not isinstance(raw_metrics, dict):
            return metrics
        for raw_key, raw_value in raw_metrics.items():
            if is_internal_metric_key(raw_key) or str(raw_key) in columns.exact_metric_keys:
                continue
            num = coerce_finite_metric_value(self._signature_value(raw_value))
            if num is not None:
                metrics.append((str(raw_key), num))
        return sorted(metrics)

    def _compute_metric_keys(self, columns: IndexColumns, row_store: TableRowStore) -> tuple[str, ...]:
        keys = {column for column, _ in columns.metric_columns}
        if self._metrics_column is None:
            return tuple(sorted(keys))
        for row_idx, path in enumerate(row_store.row_to_path):
            if path is None:
                continue
            raw_metrics = columns.metrics_values[row_idx]
            metrics = self._signature_value(raw_metrics)
            if not isinstance(metrics, dict):
                continue
            for raw_key, raw_value in metrics.items():
                if is_internal_metric_key(raw_key) or str(raw_key) in columns.exact_metric_keys:
                    continue
                key = str(raw_key).strip()
                if not key:
                    continue
                value = self._signature_value(raw_value)
                if coerce_finite_metric_value(value) is not None:
                    keys.add(key)
        return tuple(sorted(keys))

    def _compute_browse_signature(
        self, table: TableIndexData, columns: IndexColumns, row_store: TableRowStore,
    ) -> str:
        digest = hashlib.sha256()
        digest.update(b"table-browse-v5")
        if not self.show_source:
            digest.update(b"hidden-sources")
        digest.update(row_store.source_digest)
        digest.update(str(self.root or "").encode("utf-8"))
        digest.update(self._browse_signature_seed.encode("utf-8"))
        digest.update(str(self._row_count).encode("utf-8"))
        for column in self._columns:
            digest.update(repr(column).encode("utf-8"))
        for column in table.categorical_columns:
            digest.update(repr(("categorical", column)).encode("utf-8"))
        for column in (
            table.source_column,
            self._path_column,
            self._name_column,
            self._mime_column,
            self._width_column,
            self._height_column,
            self._size_column,
            self._mtime_column,
            self._metrics_column,
        ):
            digest.update(repr(column).encode("utf-8"))
        sample_size = self.BROWSE_SIGNATURE_SAMPLE_SIZE
        sorted_paths = row_store.sorted_paths
        if len(sorted_paths) <= sample_size * 2:
            sampled_paths = sorted_paths
        else:
            sampled_paths = [
                *sorted_paths[:sample_size],
                *sorted_paths[-sample_size:],
            ]
        for path in sampled_paths:
            row_idx = row_store.row_index_for_path(path)
            if row_idx is None:
                continue
            for value in row_store.item_fields_for_row(row_idx):
                digest.update(repr(value).encode("utf-8"))
            for key, value in self._signature_metric_items(row_idx, columns):
                digest.update(repr((key, value)).encode("utf-8"))
            if self._categorical_row_provider is None:
                for key, value in sorted(self._categoricals_for_row(row_idx, table.categorical_columns).items()):
                    digest.update(repr((key, value)).encode("utf-8"))
        return digest.hexdigest()

    def _is_loadable_value(self, value: str) -> bool:
        if is_s3_uri(value) or is_http_url(value):
            return True
        if not self._allow_local:
            return False
        if os.path.isabs(value):
            return os.path.exists(value)
        if self.root:
            try:
                if self._skip_local_realpath_validation:
                    resolved = self._resolve_local_source_lexical(value)
                else:
                    resolved = self._resolve_local_source(value)
            except ValueError:
                return False
            return os.path.exists(resolved)
        return False

    def _selected_extensionless_source_trust_scope(self, source_column: str) -> str | None:
        if source_column.lower() in self.EXTENSIONLESS_IMAGE_SOURCE_COLUMNS:
            return "*"
        for source in iter_sample(self._data.get(source_column, [])):
            if _is_supported_table_image(extract_name(source)):
                continue
            if self._source_header_is_image(source):
                return self._extensionless_source_scope(source)
            return None
        return None

    def _allows_extensionless_source_image(self, source: str, scope: str | None) -> bool:
        return scope == "*" or (scope is not None and scope == self._extensionless_source_scope(source))

    def _extensionless_source_scope(self, source: str) -> str | None:
        if is_s3_uri(source):
            parsed = urlparse(source)
            return f"s3://{parsed.netloc.lower()}" if parsed.netloc else None
        if is_http_url(source):
            parsed = urlparse(source)
            if parsed.username or parsed.password or not parsed.hostname:
                return None
            if parsed.port not in {None, 80, 443}:
                return None
            port = parsed.port or (443 if parsed.scheme == "https" else 80)
            return f"{parsed.scheme}://{parsed.hostname.lower()}:{port}"
        return "local"

    def _source_header_is_image(self, source: str) -> bool:
        name = extract_name(source)
        if is_s3_uri(source):
            try:
                url = self._get_presigned_url(source)
            except (ImportError, RuntimeError, ValueError):
                return False
            dims, _total = self._get_safe_remote_header_info(url, name)
            return dims is not None

        if is_http_url(source):
            dims, _total = self._get_safe_remote_header_info(source, name)
            return dims is not None

        if not self._allow_local:
            return False
        try:
            if self._skip_local_realpath_validation:
                resolved = self._resolve_local_source_lexical(source)
            else:
                resolved = self._resolve_local_source(source)
        except ValueError:
            return False
        try:
            with open(resolved, "rb") as handle:
                header = handle.read(self.REMOTE_HEADER_BYTES)
        except OSError:
            return False
        return read_dimensions_from_bytes(header, None) is not None

    def _build_path_index(self) -> None:
        self._search_paths_lower = None
        self._search_names_lower = None
        self._search_sources_lower = None

    def _ensure_search_paths_lower(self) -> list[str]:
        search_paths = self._search_paths_lower
        if search_paths is None:
            store = self._require_row_store()
            search_paths = [path.lower() for path in store.sorted_paths]
            if store.paths_disambiguated and self._source_search_covered_by_path():
                # Preserve the unsuffixed filename without indexing signed URL parameters.
                for i, row in enumerate(store.sorted_rows):
                    original = derive_http_logical_path(store.source_for_row(row)).lower()
                    if original != search_paths[i]:
                        search_paths[i] += "\n" + original
            self._search_paths_lower = search_paths
        return search_paths

    def _ensure_search_names_lower(self) -> list[str]:
        search_names = self._search_names_lower
        if search_names is None:
            row_store = self._require_row_store()
            search_names = [
                row_store.name_for_row(row_idx).lower() for row_idx in row_store.sorted_rows
            ]
            self._search_names_lower = search_names
        return search_names

    def _ensure_search_sources_lower(self) -> list[str]:
        search_sources = self._search_sources_lower
        if search_sources is None:
            values: list[str] = []
            row_store = self._require_row_store()
            for row_idx in row_store.sorted_rows:
                source = row_store.source_for_row(row_idx)
                url = row_store.url_for_row(row_idx) or ""
                if url and url != source:
                    source = f"{source} {url}" if source else url
                values.append(source.lower())
            search_sources = values
            self._search_sources_lower = search_sources
        return search_sources

    def _sidecar_search_text(self, path: str) -> str:
        sidecar = self._sidecars.get(self._canonical_source_sidecar_key(path))
        if not sidecar:
            return ""
        tags = sidecar.get("tags", [])
        notes = sidecar.get("notes", "")
        parts: list[str] = []
        if isinstance(tags, list):
            parts.append(" ".join(str(tag) for tag in tags if tag is not None))
        if isinstance(notes, str):
            parts.append(notes)
        return " ".join(part for part in parts if part).lower()

    def _query_categoricals_for_row(
        self, row_idx: int, keys: tuple[str, ...] | None = None,
    ) -> dict[str, str]:
        columns = self._categorical_columns if keys is None else keys
        if self._categorical_row_provider is not None:
            return self._extract_categoricals_from_row(
                self._categorical_row_provider(row_idx), columns,
            )
        return self._categoricals_for_row(row_idx, columns)

    def _query_rows_for_scope(
        self,
        row_store: TableRowStore,
        path: str,
        *,
        recursive: bool,
    ) -> tuple[int, ...]:
        return row_store.rows_in_scope(path) if recursive else row_store.direct_rows(path)

    def _query_folder_entries(
        self,
        row_store: TableRowStore,
        path: str,
    ) -> tuple[BrowseQueryFolderEntry, ...]:
        return tuple(
            BrowseQueryFolderEntry(
                name=name,
                kind="leaf" if self.is_known_leaf_folder(self.join(path, name)) else "branch",
            )
            for name in row_store.folder_dirs(path)
        )

    def table_filter_key(self, spec: BrowseQuerySpec) -> TableFilterKey:
        return query_execution.filter_key(self, spec)

    def analyze_table_filter(
        self,
        spec: BrowseQuerySpec,
        expected_key: TableFilterKey | None,
        cancel: CancellationProbe,
    ) -> TableFilterAnalysis:
        return query_execution.analyze_filter(self, spec, expected_key, cancel)

    def refresh_table_filter(
        self,
        spec: BrowseQuerySpec,
        analysis: TableFilterAnalysis,
    ) -> TableFilterAnalysis:
        return self._table_query_engine.refresh_analysis(analysis, spec)

    def table_order_key(
        self,
        spec: BrowseQuerySpec,
        analysis: TableFilterAnalysis,
    ) -> TableOrderKey:
        return query_execution.order_key(self, spec, analysis)

    def order_table_analysis(
        self,
        spec: BrowseQuerySpec,
        analysis: TableFilterAnalysis,
        key: TableOrderKey,
        cancel: CancellationProbe,
    ) -> TableOrderAnalysis:
        return query_execution.order_analysis(self, spec, analysis, key, cancel)

    def query_browse_scope(self, spec: BrowseQuerySpec) -> BrowseQueryResult[TableRowViewItem]:
        return query_execution.query_scope(self, spec)

    def query_browse_scope_from_analysis(
        self,
        spec: BrowseQuerySpec,
        analysis: TableFilterAnalysis,
        ordered: TableOrderAnalysis,
    ) -> BrowseQueryResult[TableRowViewItem]:
        return query_execution.query_scope_from_analysis(
            self, spec, analysis, ordered,
        )

    def _source_search_covered_by_path(self) -> bool:
        return self._source_kind == "http" and (
            self._path_column is None
            or self._path_column == self._source_column
            or self._path_column_aliases_source
        )

    def _name_search_covered_by_path(self) -> bool:
        return self._name_column is None and self._source_search_covered_by_path()

    @staticmethod
    def _path_search_needle(needle: str, *, source_search_covered_by_path: bool) -> str:
        if not source_search_covered_by_path or "://" not in needle:
            return needle
        return normalize_item_path(derive_http_logical_path(needle))

    def _materialize_row_item(self, row_idx: int) -> TableRowViewItem:
        return self._require_row_store().materialize_item(
            row_idx,
            metrics_provider=self._metrics_for_row,
        )

    def _materialize_query_item(
        self,
        row_idx: int,
        analysis: TableFilterAnalysis,
        metric_keys: tuple[str, ...],
        categorical_keys: tuple[str, ...],
    ) -> TableRowViewItem:
        item = self._require_row_store().materialize_item(
            row_idx,
            dimensions=self._table_query_engine.project_dimensions(analysis, row_idx),
            sidecar_snapshot=self._table_query_engine.project_sidecar(analysis, row_idx),
            mutable_metric_keys=self._table_query_engine.project_mutable_metric_keys(
                analysis,
                row_idx,
                metric_keys,
            ),
        )
        item.metrics = self._table_query_engine.project_metrics(
            analysis,
            row_idx,
            metric_keys,
        )
        item.categoricals = self._table_query_engine.project_categoricals(
            row_idx,
            categorical_keys,
        )
        return item

    def _lookup_item(self, norm: str) -> TableRowViewItem | None:
        row_idx = self._require_row_store().row_index_for_path(norm)
        if row_idx is None:
            return None
        return self._materialize_row_item(row_idx)

    def get_browse_item(self, path: str) -> TableRowViewItem:
        # The Inspector can arrive before either media request.
        self.inspect_local_dimensions(path)
        return super().get_browse_item(path)

    def _materialize_rows(self, rows: tuple[int, ...]) -> list[TableRowViewItem]:
        return [self._materialize_row_item(row_idx) for row_idx in rows]

    def project_ranked_rows(self, rows: tuple[int, ...]) -> list[TableRowViewItem]:
        """Keep search order and project the matched rows from one browse snapshot."""
        if not rows:
            return []
        spec = BrowseQuerySpec(path="/", recursive=True, offset=0, limit=len(rows))
        analysis = self.query_engine.analyze_filter(rows, spec)
        return [
            self._materialize_query_item(row, analysis, analysis.metric_keys, self._categorical_columns)
            for row in rows
        ]

    def search(self, query: str = "", path: str = "/", limit: int = 100) -> list[TableRowViewItem]:
        if limit <= 0:
            return []
        row_store = self._require_row_store()
        start, end = row_store.scope_bounds(path)
        if start >= end:
            return []

        needle = (query or "").lower()
        if not needle:
            return self._materialize_rows(row_store.sorted_rows[start:min(end, start + limit)])

        results: list[TableRowViewItem] = []
        has_sidecars = bool(self._sidecars)
        search_paths = self._ensure_search_paths_lower()
        source_search_covered_by_path = self._source_search_covered_by_path()
        name_search_covered_by_path = self._name_search_covered_by_path()
        path_needle = self._path_search_needle(
            needle,
            source_search_covered_by_path=source_search_covered_by_path,
        )
        if not path_needle:
            return self._materialize_rows(row_store.sorted_rows[start:min(end, start + limit)])
        search_sources: list[str] | None = None
        search_names = None if name_search_covered_by_path else self._ensure_search_names_lower()
        for idx in range(start, end):
            row_idx = row_store.sorted_rows[idx]
            base_match = path_needle in search_paths[idx]
            if not base_match and search_names is not None:
                base_match = path_needle in search_names[idx]
            if (
                not base_match
                and self._include_source_in_search
                and not source_search_covered_by_path
            ):
                if search_sources is None:
                    search_sources = self._ensure_search_sources_lower()
                base_match = needle in search_sources[idx]
            if base_match:
                results.append(self._materialize_row_item(row_idx))
                if len(results) >= limit:
                    break
                continue
            if has_sidecars and needle in self._sidecar_search_text(
                row_store.path_for_row_index(row_idx) or ""
            ):
                results.append(self._materialize_row_item(row_idx))
                if len(results) >= limit:
                    break
        return results

    def _resolve_local_source(self, source: str) -> str:
        return resolve_local_source(
            source,
            root=self.root,
            root_real=self._root_real,
            allow_local=self._allow_local,
        )

    def _resolve_local_source_lexical(self, source: str) -> str:
        return resolve_local_source_lexical(
            source,
            root=self.root,
            allow_local=self._allow_local,
        )

    def exists(self, path: str) -> bool:
        return self._require_row_store().exists(path)

    def size(self, path: str) -> int:
        return self._require_row_store().size_for_path(path)

    def etag(self, path: str) -> str | None:
        row_store = self._media.row_store
        row_idx = row_store.row_index_for_path(path)
        if row_idx is None:
            return None
        return f"{int(row_store.mtime_for_row(row_idx))}-{row_store.size_for_row(row_idx)}"

    def get_source_path(self, logical_path: str) -> str:
        return self._media.row_store.source_for_path(logical_path)

    def guess_mime(self, path: str) -> ImageMime:
        return self._media.row_store.mime_for_path(path) or guess_image_mime(path)

    def read_bytes(self, path: str) -> bytes:
        source = self.get_source_path(path)
        return self._media_reads.read_bytes(path, source)

    def open_remote_media_stream(self, path: str, *, range_header: str | None = None) -> Any:
        source = self.get_source_path(path)
        return self._media_reads.open_remote_stream(path, source, range_header=range_header)

    @property
    def source_column_id(self) -> str | None:
        return self._source_column_id(self._media.source_column)

    @property
    def source_generation(self) -> object:
        return self._media.generation

    def _local_image_file(self, source: str) -> tuple[str, os.stat_result] | None:
        if self._source_is_s3_uri(source) or self._source_is_http_url(source):
            return None
        try:
            resolved = self._resolve_local_source(source)
            info = os.stat(resolved)
        except (ValueError, OSError):
            return None
        return (resolved, info) if stat.S_ISREG(info.st_mode) else None

    def inspect_local_dimensions(
        self, path: str, local_file: tuple[str, os.stat_result] | None = None,
    ) -> None:
        """Publish the original's display size without decoding or fetching media."""
        media = self._media
        norm = normalize_item_path(path)
        local_file = local_file or self._local_image_file(media.row_store.source_for_path(norm))
        if local_file is None:
            return
        dims = self._inspected_dimensions.inspect(*local_file)
        if dims:
            self._update_dimensions(norm, dims, size=local_file[1].st_size, media=media)

    def get_or_build_thumbnail(self, path: str) -> bytes:
        norm = normalize_item_path(path)
        media = self._media
        source = media.row_store.source_for_path(norm)
        local_file = self._local_image_file(source)
        identity = (
            local_thumbnail_cache_key(local_file[0], self.thumb_size, self.thumb_quality, file_stat=local_file[1])
            if local_file else self._thumbnail_cache_key_for_source(source)
        )
        cached = media.thumbnails.get(norm, lambda _: identity)
        if cached is not None:
            return cached

        try:
            raw = self._media_reads.read_bytes(norm, source)
        except FileNotFoundError:
            raise
        except MediaReadError:
            raise
        except Exception as exc:
            raise MediaReadError.from_exception(path, exc) from exc
        try:
            thumb, dims = make_webp_thumbnail(
                raw,
                thumb_size=self.thumb_size,
                thumb_quality=self.thumb_quality,
            )
        except Exception as exc:
            raise MediaDecodeError.from_exception(path, exc) from exc
        if dims:
            if local_file:
                self._inspected_dimensions.remember(local_dimension_key(*local_file), dims)
            self._update_dimensions(norm, dims, size=len(raw), media=media)
        media.thumbnails.put(norm, identity, thumb)
        return thumb

    def get_dimensions(self, path: str) -> tuple[int, int]:
        return self._media.row_store.dimensions_for_path(path)

    def load_dimensions(self, path: str) -> tuple[int, int]:
        norm = normalize_item_path(path)
        media = self._media
        row_store = media.row_store
        row_idx = row_store.row_index_for_path(norm)
        if row_idx is None:
            raise FileNotFoundError(path)
        width, height = row_store.dimensions_for_row(row_idx)
        if width > 0 and height > 0:
            self._update_dimensions(norm, (width, height), media=media)
            return width, height

        source = row_store.source_for_row(row_idx)
        name = row_store.name_for_row(row_idx)
        if self._source_is_s3_uri(source) or self._source_is_http_url(source):
            dims, total = self._media_reads.remote_header_info(source, name)
            if total:
                row_store.update_size(norm, total)
            if dims:
                self._update_dimensions(norm, dims, size=total, media=media)
                return dims

        try:
            raw = self._media_reads.read_bytes(norm, source)
        except FileNotFoundError:
            raise
        except MediaReadError:
            raise
        except (OSError, ValueError) as exc:
            raise MediaReadError.from_exception(path, exc) from exc

        try:
            from PIL import Image

            with Image.open(BytesIO(raw)) as image:
                dims = image_display_dimensions(image)
        except (OSError, ValueError) as exc:
            raise MediaDecodeError.from_exception(path, exc) from exc

        self._update_dimensions(norm, dims, size=len(raw), media=media)
        return dims

    def _update_dimensions(
        self,
        path: str,
        dimensions: tuple[int, int],
        *,
        size: int | None = None,
        media: _TableMedia | None = None,
    ) -> None:
        owner = media or self._media
        owner.row_store.update_dimensions(path, dimensions, size=size)
        owner.query_engine.update_dimensions(path, dimensions)

    def _default_sidecar(self, norm: str):
        try:
            width, height = self._require_row_store().dimensions_for_path(norm)
        except FileNotFoundError:
            width, height = 0, 0
        return default_sidecar_state(width=width, height=height)

    @property
    def query_engine(self) -> TableQueryEngine:
        return self._table_query_engine

    def set_sidecar(self, path: str, sidecar: SidecarState) -> None:
        with self._source_lock:
            super().set_sidecar(path, sidecar)
            self._table_query_engine.update_sidecar(path, sidecar)

    def replace_sidecars(self, sidecars: dict[str, SidecarState]) -> None:
        with self._source_lock:
            super().replace_sidecars(sidecars)
            self._table_query_engine.replace_sidecars(self._sidecars)

    def is_known_leaf_folder(self, path: str) -> bool:
        row_store = self._require_row_store()
        return bool(row_store.direct_rows(path)) and not row_store.folder_dirs(path)

    def load_index(self, path: str) -> TableBrowseIndex | None:
        norm = normalize_path(path)
        row_store = self._require_row_store()
        rows = row_store.direct_rows(norm)
        dirs = list(row_store.folder_dirs(norm))
        if not rows and not dirs and norm:
            return None
        return TableBrowseIndex(
            path="/" + norm if norm else "/",
            generated_at=self._generated_at,
            dirs=dirs,
            total_items=len(rows),
            _item_rows=rows,
            _item_loader=self._materialize_rows,
        )

    def load_recursive_index(self, path: str) -> TableBrowseIndex | None:
        return self.load_index(path)

    def validate_image_path(self, path: str) -> None:
        if not path:
            raise ValueError("empty path")
        if not self._require_row_store().exists(path):
            raise FileNotFoundError(path)

    def join(self, *parts: str) -> str:
        return join_storage_path(*parts)

    def recursive_items_hard_limit(self) -> int | None:
        return self.RECURSIVE_ITEMS_HARD_LIMIT

    def _scope_bounds(self, path: str) -> tuple[int, int]:
        return self._require_row_store().scope_bounds(path)

    def items_in_scope(self, path: str) -> list[TableRowViewItem]:
        return self._materialize_rows(self._require_row_store().rows_in_scope(path))

    def items_in_scope_window(self, path: str, offset: int, limit: int) -> list[TableRowViewItem]:
        return self._materialize_rows(self._require_row_store().rows_in_scope_window(path, offset, limit))

    def count_in_scope(self, path: str) -> int:
        return self._require_row_store().count_in_scope(path)

    def facet_summary_for_scope(
        self,
        path: str,
        *,
        recursive: bool = True,
        bins: int = 40,
    ) -> dict[str, Any]:
        row_store = self._require_row_store()
        rows = row_store.rows_in_scope(path) if recursive else row_store.direct_rows(path)

        metric_values: dict[str, list[float]] = {key: [] for key in self._metric_keys}
        categorical_counts: dict[str, Counter[str]] = {
            key: Counter()
            for key in self._categorical_columns
        }

        for row_idx in rows:
            for key, value in self._metrics_for_row(row_idx).items():
                metric_values.setdefault(key, []).append(value)

            categoricals = self._query_categoricals_for_row(row_idx)
            for key, value in categoricals.items():
                categorical_counts.setdefault(key, Counter())[value] += 1

        metric_keys = sorted(metric_values)
        categorical_keys = sorted(categorical_counts)
        return {
            "version": 1,
            "path": "/" + normalize_path(path),
            "generated_at": self._generated_at,
            "total_items": len(rows),
            "metric_keys": metric_keys,
            "categorical_keys": categorical_keys,
            "metrics": {
                key: {
                    "histogram": histogram_summary(values, bins),
                    "categories": [],
                }
                for key, values in metric_values.items()
                if values
            },
            "categoricals": {
                key: {
                    "values": [
                        {"value": value, "population_count": count}
                        for value, count in sorted(
                            counts.items(),
                            key=lambda item: (-item[1], item[0]),
                        )
                    ]
                }
                for key, counts in categorical_counts.items()
                if counts
            },
        }

    def facet_summary_for_query(
        self,
        spec: BrowseQuerySpec,
        *,
        bins: int = 40,
    ) -> dict[str, Any]:
        return query_execution.facets(self, spec, bins=bins)

    def facet_summary_for_query_from_analysis(
        self,
        spec: BrowseQuerySpec,
        analysis: TableFilterAnalysis,
        *,
        bins: int = 40,
    ) -> dict[str, Any]:
        return query_execution.facets_from_analysis(
            self, spec, analysis, bins=bins,
        )

    def categorical_keys(self) -> list[str]:
        return list(self._categorical_columns)

    def metric_keys(self) -> list[str]:
        return list(self._table_query_engine.available_metric_keys())

    def categoricals_for_path(self, path: str) -> dict[str, str]:
        row_idx = self.row_index_for_path(path)
        if row_idx is None:
            return {}
        return self._query_categoricals_for_row(row_idx)

    @staticmethod
    def _extract_categoricals_from_row(
        row_values: dict[str, Any], columns: tuple[str, ...],
    ) -> dict[str, str]:
        categoricals: dict[str, str] = {}
        for column in columns:
            value = normalize_categorical_value(row_values.get(column))
            if value is not None:
                categoricals[column] = value
        return categoricals

    def _categoricals_for_row(self, row_idx: int, columns: tuple[str, ...]) -> dict[str, str]:
        categoricals: dict[str, str] = {}
        for column in columns:
            values = self._data.get(column)
            if values is None or row_idx >= len(values):
                continue
            value = normalize_categorical_value(values[row_idx])
            if value is not None:
                categoricals[column] = value
        return categoricals

    def row_dimensions(self) -> list[tuple[int, int] | None]:
        return list(self._require_row_store().row_dimensions)

    def take_launch_dimension_rows(self) -> list[tuple[int, TableCachedRowDimensions]]:
        """Transfer startup fingerprints to the workspace writer before serving."""
        row_store = self._require_row_store()
        local_keys, self._launch_dimension_keys = self._launch_dimension_keys, None
        rows: list[tuple[int, TableCachedRowDimensions]] = []
        for row_idx, dims in enumerate(row_store.row_dimensions):
            if dims is None or dims[0] <= 0 or dims[1] <= 0:
                continue
            path = row_store.path_for_row_index(row_idx)
            if path is None:
                continue
            try:
                source = row_store.source_for_row(row_idx)
            except FileNotFoundError:
                continue
            rows.append(
                (
                    row_idx,
                    TableCachedRowDimensions(
                        source=source,
                        logical_path=path,
                        width=dims[0],
                        height=dims[1],
                        local_key=local_keys[row_idx] if local_keys is not None else None,
                    ),
                )
            )
        return rows

    def table_launch_status(self, *, workspace_mode: str | None = None) -> TableLaunchStatus:
        media = self._media
        row_store = media.row_store
        gallery_rows = row_store.total_rows()
        known_dimensions = sum(
            1
            for dims in row_store.row_dimensions
            if dims is not None and dims[0] > 0 and dims[1] > 0
        )
        sample_source = next((source for source in row_store.sources if source), None)
        media_source_kind = media.source_kind or "unknown"
        policy_warnings: list[str] = []
        if media_source_kind == "mixed":
            policy_warnings.append("table contains mixed media source kinds; policy is based on a representative row")
        original_policy = build_original_media_policy(
            sample_source,
            show_source=self.show_source,
            proxy_available=sample_source is not None and media_source_kind in {"local", "http", "s3", "mixed"},
            direct_browser_allowed=media_source_kind == "http",
            direct_browser_preferred=media_source_kind == "http",
            local_streaming_available=media_source_kind == "local",
            warnings=tuple(policy_warnings),
        )
        path_mode = "source-derived"
        if self._configured_path_column:
            path_mode = "explicit"
        elif self._path_column:
            path_mode = "detected"
        elif media_source_kind == "http":
            path_mode = "http-derived"
        elif media_source_kind == "s3":
            path_mode = "s3-derived"
        root_policy = "none"
        if self.root:
            root_policy = "base-dir"
        if self._skip_local_realpath_validation:
            root_policy = f"{root_policy}:lexical"
        warnings = [
            *self._launch_warnings,
            *policy_warnings,
        ]
        if self._source_column_warning:
            warnings.append(self._source_column_warning)
        return TableLaunchStatus(
            source_column=media.source_column,
            source_column_id=self._source_column_id(media.source_column),
            path_column=self._path_column,
            path_mode=path_mode,
            root_policy=root_policy,
            base_dir=self.root,
            workspace_mode=workspace_mode,
            source_table_rows=self._row_count,
            gallery_rows=gallery_rows,
            skipped_rows=self._last_skipped_rows,
            media_source_kind=media_source_kind,
            dimension_coverage=TableDimensionCoverage(
                known=min(known_dimensions, gallery_rows),
                missing=max(0, gallery_rows - known_dimensions),
                total=gallery_rows,
            ),
            dimension_cache_policy=self._dimension_cache_policy,
            dimension_write_policy=self._dimension_write_policy,
            original_media_policy=original_policy,
            warnings=tuple(dict.fromkeys(warnings)),
            source_refresh=(
                self._source_refresh_tracker.status()
                if self._source_refresh_tracker is not None
                else None
            ),
        )

    def set_source_refresh_tracker(self, tracker: TableSourceRefreshTracker) -> None:
        self._source_refresh_tracker = tracker
        bind_tracker = getattr(self._row_field_provider, "set_source_refresh_tracker", None)
        if callable(bind_tracker):
            bind_tracker(tracker)

    def set_row_field_provider(self, provider: Callable[[int], dict[str, Any]]) -> None:
        self._row_field_provider = provider
        self._row_field_provider_error_logged = False

    def source_refresh_pollable(self) -> bool:
        return (
            self._source_refresh_tracker is not None
            and self._source_refresh_tracker.is_pollable()
        )

    def ensure_source_current(self) -> None:
        if self._source_refresh_tracker is not None:
            self._source_refresh_tracker.ensure_current()

    def poll_source_refresh(self) -> tuple[TableSourceRefreshStatus | None, bool]:
        if self._source_refresh_tracker is None:
            return None, False
        return self._source_refresh_tracker.poll()

    def path_for_row_index(self, index: int) -> str | None:
        return self._require_row_store().path_for_row_index(index)

    def row_index_for_path(self, path: str) -> int | None:
        return self._require_row_store().row_index_for_path(path)

    def total_items(self) -> int:
        return self._require_row_store().total_rows()

    def sidecar_enrichment_for_path(self, path: str) -> dict[str, Any]:
        row_idx = self.row_index_for_path(path)
        if row_idx is None:
            return {}
        projected = None
        if self._row_field_provider is not None:
            try:
                row_values = self._row_field_provider(row_idx)
            except _table_field_provider_errors() as exc:
                if not self._row_field_provider_error_logged:
                    self._row_field_provider_error_logged = True
                    logger.warning(
                        "table field enrichment skipped after row provider failure for %s: %s",
                        path,
                        exc,
                    )
                row_values = {}
            projected = {key: row_values[key] for key in self._table_field_columns if key in row_values}
        table_fields = extract_row_display_fields(
            self._index_context, row_idx, columns=self._index_columns, projected=projected
        )
        for name in self._hidden_source_columns:
            table_fields.pop(name, None)
        if not table_fields:
            return {}
        return {"table_fields": table_fields}

    def row_index_map(self) -> dict[int, str]:
        return {
            row_idx: path
            for row_idx, path in enumerate(self._require_row_store().row_to_path)
            if path is not None
        }

    def s3_client_creations(self) -> int:
        return self._media_reads.s3_client_creations
