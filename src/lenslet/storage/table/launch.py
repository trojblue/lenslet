from __future__ import annotations

import logging
import os
from collections import OrderedDict
from collections.abc import Iterator
from bisect import bisect_right
from dataclasses import dataclass, field
from itertools import chain
from pathlib import Path
from threading import RLock
from typing import TYPE_CHECKING, Any, Callable, Literal, TypeAlias

from .categoricals import (
    ArrowCategoricalRows,
    categorical_chunks,
    is_categorical_identifier_column,
)
from ...embeddings.config import EmbeddingConfig
from ..image_media import DEFAULT_THUMB_QUALITY, DEFAULT_THUMB_SIZE
from .display import is_internal_metric_key
from .dimension_cache import (
    TableDimensionCacheRow,
    load_dimension_cache,
    table_dimension_cache_identity,
    write_dimension_cache,
)
from .launch_sources import (
    detect_source_column,
    is_safe_auto_root,
    local_source_layout,
    path_is_within_root,
    source_column_score,
)
from .pyarrow_runtime import (
    load_parquet_schema,
    load_parquet_table,
    pyarrow_exception_types,
    require_pyarrow,
    row_field_read_errors,
)
from .input import _startup_column_values
from .schema import (
    require_source_column,
    resolve_display_columns,
    resolve_metrics_column,
    resolve_named_column,
    resolve_path_column,
)
from .source_detection import SourceColumnScore
from .source_refresh import (
    TABLE_SOURCE_CHANGED_MESSAGE,
    TableSourceChangedError,
    TableSourceRefreshTracker,
)

if TYPE_CHECKING:
    from ...embeddings.detect import EmbeddingDetection as EmbeddingDetectionType
    from .storage import TableStorage

else:
    EmbeddingDetectionType: TypeAlias = Any

PyArrowTable: TypeAlias = Any

logger = logging.getLogger(__name__)

_DIMENSION_VALUE_ERRORS = (OverflowError, TypeError, ValueError)
_ROW_GROUP_CACHE_SIZE = 4
_FIELD_BATCH_ROWS = 2048
_PARQUET_READ_BUFFER = 64 * 1024


def _table_schema_errors() -> tuple[type[BaseException], ...]:
    return pyarrow_exception_types() + (
        AttributeError,
        ImportError,
        KeyError,
        OSError,
        TypeError,
        ValueError,
    )


@dataclass(frozen=True, slots=True)
class TableLaunchNotice:
    kind: str
    message: str


@dataclass(frozen=True, slots=True)
class TableLaunchResult:
    storage: TableStorage
    effective_root: str | None
    default_root: str
    embedding_detection: EmbeddingDetectionType | None = None
    notices: tuple[TableLaunchNotice, ...] = field(default_factory=tuple)


@dataclass(frozen=True, slots=True)
class TableLaunchRequest:
    parquet_path: Path
    base_dir: str | None
    source_column: str | None
    cache_dimensions: bool
    skip_dimension_probe: bool
    path_column: str | None = None
    dimension_cache_dir: Path | None = None
    embedding_config: EmbeddingConfig | None = None
    auto_detect_root: bool = False
    thumb_size: int = DEFAULT_THUMB_SIZE
    thumb_quality: int = DEFAULT_THUMB_QUALITY
    allow_remote_source_probe: bool = True


@dataclass(frozen=True, slots=True)
class EmbeddingColumnSelection:
    columns: list[str] | None
    detection: EmbeddingDetectionType | None = None
    schema: Any | None = None
    notices: tuple[TableLaunchNotice, ...] = field(default_factory=tuple)


@dataclass(frozen=True, slots=True)
class BrowseColumnSelection:
    columns: list[str] | None
    source_column: str | None
    path_column: str | None
    table_field_columns: tuple[str, ...]
    categories: ArrowCategoricalRows | None
    is_projected: bool


@dataclass(frozen=True, slots=True)
class TableDimensionState:
    width_name: str | None
    height_name: str | None
    missing_count: int


@dataclass(frozen=True, slots=True)
class TableRootResolution:
    effective_root: str | None
    default_root: str
    notices: tuple[TableLaunchNotice, ...] = field(default_factory=tuple)


@dataclass(frozen=True, slots=True)
class SourceDimensionCacheResult:
    notices: tuple[TableLaunchNotice, ...] = ()
    rewritten_table: PyArrowTable | None = None


def prepare_table_launch(request: TableLaunchRequest) -> TableLaunchResult:
    from .storage import TableStorage, TableStorageOptions

    parquet_path = request.parquet_path
    source_refresh_tracker = TableSourceRefreshTracker.for_local_file(parquet_path)
    column_selection = select_embedding_columns(parquet_path, request.embedding_config)
    schema = column_selection.schema or load_parquet_schema(str(parquet_path))
    browse_columns = select_browse_columns(
        parquet_path=parquet_path,
        request=request,
        schema=schema,
        readable_columns=column_selection.columns,
    )
    table = load_parquet_table(str(parquet_path), columns=browse_columns.columns)
    dimensions = inspect_table_dimensions(
        table,
        count_missing=request.cache_dimensions or request.dimension_cache_dir is not None,
    )
    probe_notices = _dimension_probe_notices(request, dimensions.missing_count)
    source_column = browse_columns.source_column or request.source_column
    root_resolution = resolve_launch_root(
        parquet_path=parquet_path,
        table=table,
        source_column=source_column,
        base_dir=request.base_dir,
        auto_detect_root=request.auto_detect_root,
    )
    dimension_cache_identity = (
        table_dimension_cache_identity(
            parquet_path=parquet_path,
            schema=schema,
            row_count=table.num_rows,
            source_column=source_column,
            path_column=browse_columns.path_column,
            root=root_resolution.effective_root,
            base_dir=request.base_dir,
            workspace_cache_dir=request.dimension_cache_dir,
        )
        if request.dimension_cache_dir is not None and _needs_dimension_cache(table, dimensions)
        else None
    )
    dimension_overrides = (
        load_dimension_cache(request.dimension_cache_dir, dimension_cache_identity)
        if dimension_cache_identity is not None else None
    )
    categories = browse_columns.categories
    policy = _dimension_cache_policy(request)
    notices = [*column_selection.notices, *probe_notices, *root_resolution.notices]
    storage = TableStorage(
        table=table,
        options=TableStorageOptions(
            root=root_resolution.effective_root,
            thumb_size=request.thumb_size,
            thumb_quality=request.thumb_quality,
            source_column=source_column,
            path_column=request.path_column,
            skip_dimension_probe=request.skip_dimension_probe,
            allow_remote_source_probe=request.allow_remote_source_probe,
            table_field_columns=browse_columns.table_field_columns,
            categorical_columns=categories.keys if categories is not None else (),
            categorical_row_provider=categories,
            browse_signature_seed=parquet_browse_signature_seed(parquet_path),
            dimension_overrides=dimension_overrides,
            dimension_cache_policy=policy,
            dimension_write_policy=policy,
            launch_warnings=tuple(notice.message for notice in notices),
        ),
    )

    source_refresh_tracker.ensure_current()
    dimension_cache_result = cache_missing_dimensions(
        cache_dimensions=request.cache_dimensions,
        parquet_path=parquet_path,
        table=table,
        table_is_projected=browse_columns.is_projected,
        dimensions=dimensions,
        row_dims=storage.row_dimensions() if request.cache_dimensions and dimensions.missing_count else [],
        source_guard=source_refresh_tracker.ensure_current,
    )
    notices.extend(dimension_cache_result.notices)
    if dimension_cache_identity is not None:
        notices.extend(cache_workspace_dimensions(
            dimension_cache_dir=request.dimension_cache_dir,
            dimension_cache_identity=dimension_cache_identity,
            rows=storage.take_launch_dimension_rows(),
        ))
    if dimension_cache_result.rewritten_table is not None:
        source_refresh_tracker = TableSourceRefreshTracker.for_local_file(parquet_path)
        try:
            rewritten_source = load_parquet_table(str(parquet_path))
        except _table_schema_errors() as exc:
            source_refresh_tracker.ensure_current()
            raise TableSourceChangedError(TABLE_SOURCE_CHANGED_MESSAGE) from exc
        source_refresh_tracker.ensure_current()
        if not dimension_cache_result.rewritten_table.equals(
            rewritten_source,
            check_metadata=True,
        ):
            raise TableSourceChangedError(TABLE_SOURCE_CHANGED_MESSAGE)
    source_refresh_tracker.ensure_current()
    if browse_columns.is_projected and browse_columns.table_field_columns:
        loaded = set(categories.keys) if categories is not None else set()
        pending = tuple(name for name in browse_columns.table_field_columns if name not in loaded)
        if pending:
            storage.set_row_field_provider(ParquetRowFieldProvider(parquet_path, pending, categories))
        elif categories is not None:
            storage.set_row_field_provider(categories)
        source_refresh_tracker.ensure_current()
    storage.set_source_refresh_tracker(source_refresh_tracker)

    return TableLaunchResult(
        storage=storage,
        effective_root=root_resolution.effective_root,
        default_root=root_resolution.default_root,
        embedding_detection=column_selection.detection,
        notices=tuple(notices),
    )


def _dimension_cache_policy(request: TableLaunchRequest) -> str:
    if request.cache_dimensions:
        return "source"
    if request.dimension_cache_dir is not None:
        return "workspace"
    return "none"


def select_embedding_columns(
    parquet_path: Path,
    embedding_config: EmbeddingConfig | None,
) -> EmbeddingColumnSelection:
    if embedding_config is None:
        return EmbeddingColumnSelection(columns=None)

    try:
        from ...embeddings.detect import columns_without_embeddings, detect_embeddings

        schema = load_parquet_schema(str(parquet_path))
        detection = detect_embeddings(schema, embedding_config)
        return EmbeddingColumnSelection(
            columns=columns_without_embeddings(schema, detection),
            detection=detection,
            schema=schema,
        )
    except _table_schema_errors() as exc:
        return EmbeddingColumnSelection(
            columns=None,
            notices=(
                TableLaunchNotice(
                    kind="embedding_detection_degraded",
                    message=f"failed to detect embedding columns: {exc}",
                ),
            ),
        )


def select_browse_columns(
    *,
    parquet_path: Path,
    request: TableLaunchRequest,
    schema: Any,
    readable_columns: list[str] | None,
) -> BrowseColumnSelection:
    schema_names = list(schema.names)
    readable = set(readable_columns) if readable_columns is not None else set(schema_names)
    requested = require_source_column(schema_names, request.source_column) if request.source_column else None
    path_column = resolve_path_column(schema_names, request.path_column)
    display = resolve_display_columns(schema_names)
    metrics_column = resolve_metrics_column(schema_names)
    duplicates = {path_column, *display}
    kinds = {name: _column_kind(schema, name) for name in schema_names if name in readable}
    numeric = [name for name, kind in kinds.items() if kind == "numeric"]
    table_fields = [
        name for name, kind in kinds.items()
        if name not in duplicates and not is_internal_metric_key(name)
        and kind != "list" and (kind != "numeric" or name == metrics_column)
    ]
    source_column, source_candidates, categories = _scan_browse_columns(
        parquet_path=parquet_path,
        base_dir=request.base_dir or os.path.abspath(str(parquet_path.parent)),
        kinds=kinds,
        requested=requested,
        table_fields=set(table_fields),
    )
    if source_column is None:
        return BrowseColumnSelection(
            columns=readable_columns,
            source_column=None,
            path_column=request.path_column,
            table_field_columns=(),
            categories=None,
            is_projected=readable_columns is not None,
        )

    # The projection preserves the first use of each column, including aliases.
    ordered = (source_column, path_column, *display, metrics_column, *source_candidates, *numeric)
    selected = list(dict.fromkeys(name for name in ordered if name is not None and name in readable))
    return BrowseColumnSelection(
        columns=selected,
        source_column=source_column,
        path_column=path_column,
        table_field_columns=tuple(name for name in table_fields if name != source_column),
        categories=categories,
        is_projected=set(selected) != readable,
    )


def _scan_browse_columns(
    *,
    parquet_path: Path,
    base_dir: str,
    kinds: dict[str, _ColumnKind],
    requested: str | None,
    table_fields: set[str],
    sample_size: int = 50,
) -> tuple[str | None, tuple[str, ...], ArrowCategoricalRows | None]:
    """Share the first text batch between image detection and category indexing."""
    candidates: list[tuple[float, str]] = []
    categories: dict[str, Any] = {}
    best: SourceColumnScore | None = None
    arrow, parquet = require_pyarrow()
    with parquet.ParquetFile(str(parquet_path), buffer_size=_PARQUET_READ_BUFFER) as source:
        for column, kind in kinds.items():
            if column == requested:
                continue
            boolean = column in table_fields and kind == "boolean"
            if not boolean and kind != "string":
                continue
            try:
                batches = source.iter_batches(
                    columns=[column], batch_size=_FIELD_BATCH_ROWS, use_threads=False,
                )
                first = next(batches, None)
                if first is None:
                    continue
                if not boolean:
                    score = source_column_score(column, first.slice(0, sample_size), base_dir)
                    if score is not None:
                        candidates.append((score.score, column))
                        if best is None or score.rank > best.rank:
                            best = score
                    if column not in table_fields or is_categorical_identifier_column(column):
                        continue
                chunks = (batch.column(column) for batch in chain((first,), batches))
                values = list(chunks) if boolean else categorical_chunks(chunks)
                if values:
                    categories[column] = arrow.chunked_array(values)
            except _table_schema_errors():
                continue
    selected = requested or (best.name if best is not None else None)
    if selected is not None:
        categories.pop(selected, None)
    names = tuple(name for _score, name in sorted(candidates, reverse=True) if name != selected)
    return selected, names, ArrowCategoricalRows(arrow.table(categories)) if categories else None


_ColumnKind = Literal["numeric", "boolean", "string", "list", "other"]


def is_numeric_metric_candidate(schema: Any, column: str) -> bool:
    if is_internal_metric_key(column):
        return False
    try:
        arrow, _ = require_pyarrow()
        types = arrow.types
        dtype = schema.field(column).type
        return types.is_integer(dtype) or types.is_floating(dtype) or types.is_decimal(dtype)
    except _table_schema_errors():
        return False


def _column_kind(schema: Any, column: str) -> _ColumnKind:
    """Classify each projected field once. Unrecognized scalars remain inspectable."""
    if is_numeric_metric_candidate(schema, column):
        return "numeric"
    try:
        arrow, _ = require_pyarrow()
        types = arrow.types
        dtype = schema.field(column).type
        if types.is_list(dtype) or types.is_large_list(dtype) or types.is_fixed_size_list(dtype):
            return "list"
        if types.is_boolean(dtype):
            return "boolean"
        if types.is_dictionary(dtype):
            dtype = dtype.value_type
        if types.is_string(dtype) or types.is_large_string(dtype) or types.is_string_view(dtype):
            return "string"
    except _table_schema_errors():
        pass
    return "other"


def parquet_browse_signature_seed(parquet_path: Path) -> str:
    try:
        stat = parquet_path.stat()
    except OSError:
        return str(parquet_path)
    return f"{parquet_path.resolve()}:{stat.st_mtime_ns}:{stat.st_size}"


def inspect_table_dimensions(table: PyArrowTable, *, count_missing: bool = True) -> TableDimensionState:
    width_name = resolve_named_column(table.schema.names, ("width",))
    height_name = resolve_named_column(table.schema.names, ("height",))
    if not count_missing:
        missing_count = 0 if width_name and height_name else table.num_rows
    else:
        missing_count = count_missing_dimensions(table, width_name, height_name)
    return TableDimensionState(
        width_name=width_name,
        height_name=height_name,
        missing_count=missing_count,
    )


def _needs_dimension_cache(table: PyArrowTable, dimensions: TableDimensionState) -> bool:
    # Explicit source writes target width and height. The row index can use
    # a preceding w or h alias instead, so only elide matching complete data.
    display = resolve_display_columns(table.schema.names)
    return (
        dimensions.missing_count > 0
        or dimensions.width_name != display.width
        or dimensions.height_name != display.height
    )


def _dimension_probe_notices(
    request: TableLaunchRequest, missing_dimensions: int,
) -> tuple[TableLaunchNotice, ...]:
    if not request.skip_dimension_probe or missing_dimensions <= 0:
        return ()
    if request.cache_dimensions:
        message = "[lenslet] Measuring missing image dimensions for the source Parquet."
    elif request.dimension_cache_dir is not None:
        message = "[lenslet] The workspace measures local images at startup and remote images on demand."
    else:
        return ()
    return (TableLaunchNotice(kind="dimension_cache_requires_probe", message=message),)


def resolve_launch_root(
    *,
    parquet_path: Path,
    table: PyArrowTable,
    source_column: str | None,
    base_dir: str | None,
    auto_detect_root: bool,
) -> TableRootResolution:
    effective_root = resolve_table_root(
        parquet_path=parquet_path,
        table=table,
        source_column=source_column,
        base_dir=base_dir,
        auto_detect_root=auto_detect_root,
    )
    default_root = os.path.abspath(str(parquet_path.parent))
    notices: tuple[TableLaunchNotice, ...] = ()
    if auto_detect_root and base_dir is None and effective_root and effective_root != default_root:
        notices = (
            TableLaunchNotice(
                kind="auto_detected_root",
                message=f"[lenslet] Auto-detected local source root: {effective_root}",
            ),
        )
    return TableRootResolution(
        effective_root=effective_root,
        default_root=default_root,
        notices=notices,
    )


def cache_missing_dimensions(
    *,
    cache_dimensions: bool,
    parquet_path: Path,
    table: PyArrowTable,
    table_is_projected: bool,
    dimensions: TableDimensionState,
    row_dims: list[tuple[int, int] | None],
    source_guard: Callable[[], None],
) -> SourceDimensionCacheResult:
    if not cache_dimensions:
        return SourceDimensionCacheResult()
    if dimensions.missing_count <= 0 and dimensions.width_name and dimensions.height_name:
        return SourceDimensionCacheResult()

    source_guard()
    source_table = table
    if table_is_projected:
        source_table = load_parquet_table(str(parquet_path))
        source_guard()
    rewritten_table = write_missing_dimensions(
        parquet_path=parquet_path,
        table=source_table,
        width_name=dimensions.width_name,
        height_name=dimensions.height_name,
        row_dims=row_dims,
    )
    if rewritten_table is None:
        return SourceDimensionCacheResult()
    return SourceDimensionCacheResult(
        notices=(
            TableLaunchNotice(
                kind="dimensions_cached",
                message=f"[lenslet] Cached width/height into {parquet_path}",
            ),
        ),
        rewritten_table=rewritten_table,
    )


def cache_workspace_dimensions(
    *,
    dimension_cache_dir: Path | None,
    dimension_cache_identity: dict[str, Any] | None,
    rows: list[tuple[int, Any]],
) -> tuple[TableLaunchNotice, ...]:
    cached = write_dimension_cache(
        dimension_cache_dir,
        dimension_cache_identity,
        (
            TableDimensionCacheRow(row_idx=row_idx, dimensions=dimensions)
            for row_idx, dimensions in rows
        ),
    )
    if cached <= 0:
        return ()
    return (
        TableLaunchNotice(
            kind="workspace_dimensions_cached",
            message=f"[lenslet] Cached width/height for {cached} row(s) in the workspace dimension cache.",
        ),
    )


def resolve_table_root(
    *,
    parquet_path: Path,
    table: PyArrowTable,
    source_column: str | None,
    base_dir: str | None,
    auto_detect_root: bool,
) -> str | None:
    if base_dir:
        return os.path.abspath(base_dir)

    default_root = os.path.abspath(str(parquet_path.parent))
    if not auto_detect_root:
        return default_root

    detected_source = source_column or detect_source_column(str(parquet_path), default_root)
    if not detected_source:
        return default_root

    absolute_local_sources, has_relative_local_sources = local_source_layout(table, detected_source)
    if not absolute_local_sources or has_relative_local_sources:
        return default_root

    if all(path_is_within_root(source, default_root) for source in absolute_local_sources):
        return default_root

    try:
        common_root = os.path.commonpath(absolute_local_sources)
    except ValueError:
        return default_root

    common_root = os.path.abspath(common_root)
    if not common_root or common_root == os.path.sep:
        return default_root
    if not is_safe_auto_root(common_root):
        return default_root
    return common_root


def count_missing_dimensions(table: PyArrowTable, width_name: str | None, height_name: str | None) -> int:
    if width_name is None or height_name is None:
        return table.num_rows
    width = _startup_column_values(table[width_name])
    height = _startup_column_values(table[height_name])
    missing = 0
    for w, h in zip(width, height):
        if not valid_dimension(w) or not valid_dimension(h):
            missing += 1
    return missing


def valid_dimension(value: object) -> bool:
    try:
        return value is not None and int(value) > 0
    except _DIMENSION_VALUE_ERRORS:
        return False


def write_missing_dimensions(
    parquet_path: Path,
    table: PyArrowTable,
    width_name: str | None,
    height_name: str | None,
    row_dims: list[tuple[int, int] | None],
) -> PyArrowTable | None:
    pyarrow, parquet = require_pyarrow()
    names = (width_name, height_name)
    columns = [table[name].to_pylist() if name else [None] * table.num_rows for name in names]
    changed = False
    for row, dims in zip(range(table.num_rows), row_dims):
        if dims is None:
            continue
        for axis, values in enumerate(columns):
            if dims[axis] > 0 and not valid_dimension(values[row]):
                values[row] = dims[axis]
                changed = True
    if not changed and width_name and height_name:
        return None

    for name, fallback, values in zip(names, ("width", "height"), columns):
        column = pyarrow.array(values, type=pyarrow.int64())
        if name is None:
            table = table.append_column(fallback, column)
        else:
            table = table.set_column(table.schema.get_field_index(name), name, column)
    parquet.write_table(table, str(parquet_path))
    return table


@dataclass(slots=True)
class _RowWindow:
    start: int
    batch: Any
    following: Iterator[Any] | None = None

    @property
    def end(self) -> int:
        return self.start + self.batch.num_rows


class ParquetRowFieldProvider:
    def __init__(
        self,
        parquet_path: Path,
        columns: tuple[str, ...],
        categories: ArrowCategoricalRows | None = None,
    ) -> None:
        _pyarrow, parquet = require_pyarrow()
        self._parquet_path = parquet_path
        self._parquet_file = parquet.ParquetFile(str(parquet_path), buffer_size=_PARQUET_READ_BUFFER)
        self._columns = list(columns)
        self._categories = categories
        self._bounds = [0]
        metadata = self._parquet_file.metadata
        for idx in range(metadata.num_row_groups):
            self._bounds.append(self._bounds[-1] + metadata.row_group(idx).num_rows)
        self._row_group_cache: OrderedDict[int, _RowWindow] = OrderedDict()
        self._failed_row_groups: set[int] = set()
        self._lock = RLock()
        self._source_refresh_tracker: TableSourceRefreshTracker | None = None

    def set_source_refresh_tracker(self, tracker: TableSourceRefreshTracker) -> None:
        self._source_refresh_tracker = tracker

    def _read_window(self, group: int, row: int, previous: _RowWindow | None) -> _RowWindow:
        start, end = self._bounds[group], self._bounds[group + 1]
        if end - start <= _FIELD_BATCH_ROWS:
            return _RowWindow(start, self._parquet_file.read_row_group(group, columns=self._columns))

        # Parquet can seek to a group. Within a large group stream to the
        # requested row and reuse the cursor when moving to the next batch.
        if previous is not None and row >= previous.end and previous.following is not None:
            start = previous.end
            batches = previous.following
        else:
            batches = self._parquet_file.iter_batches(
                row_groups=[group], columns=self._columns, batch_size=_FIELD_BATCH_ROWS,
            )
        for batch in batches:
            if row < start + batch.num_rows:
                return _RowWindow(start, batch, batches if start + batch.num_rows < end else None)
            start += batch.num_rows
        raise IndexError(row)

    def _fields(self, group: int, row: int) -> dict[str, Any]:
        window = self._row_group_cache.get(group)
        if window is None or not window.start <= row < window.end:
            tracker = self._source_refresh_tracker
            if tracker is not None:
                tracker.ensure_current()
            try:
                window = self._read_window(group, row, window)
            finally:
                if tracker is not None:
                    tracker.ensure_current()
            self._row_group_cache[group] = window
            if len(self._row_group_cache) > _ROW_GROUP_CACHE_SIZE:
                self._row_group_cache.popitem(last=False)
        self._row_group_cache.move_to_end(group)
        index = row - window.start
        return {name: window.batch.column(name)[index].as_py() for name in self._columns}

    def __call__(self, row_idx: int) -> dict[str, Any]:
        if row_idx < 0 or row_idx >= self._bounds[-1]:
            return {}
        group = bisect_right(self._bounds, row_idx) - 1
        fields = self._categories(row_idx) if self._categories is not None else {}
        with self._lock:
            if group in self._failed_row_groups:
                return fields
            try:
                fields.update(self._fields(group, row_idx))
            except row_field_read_errors() as exc:
                self._failed_row_groups.add(group)
                self._row_group_cache.pop(group, None)
                logger.warning(
                    "table field enrichment skipped for parquet row group %s in %s: %s",
                    group,
                    self._parquet_path,
                    exc,
                )
            return fields
