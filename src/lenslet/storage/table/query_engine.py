from __future__ import annotations

from array import array
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field, replace
import hashlib
import math
import struct
from threading import RLock
from time import monotonic
from types import MappingProxyType
from typing import NamedTuple, Protocol

import pyarrow as pa
import pyarrow.compute as pc

from ...browse.names import filename_contains, sort_by_filename
from ...browse.query import (
    DERIVED_METRIC_ID_RE,
    BrowseFilterAst,
    BrowseFilterClause,
    BrowseQuerySpec,
    BrowseSortSpec,
    CategoricalInFilter,
    DateRangeFilter,
    DescendingTextSortKey,
    DerivedMetricSpec,
    DerivedMetricStatus,
    HeightCompareFilter,
    MetricFilter,
    MetricSortSpec,
    NameContainsFilter,
    NameNotContainsFilter,
    NotesContainsFilter,
    NotesNotContainsFilter,
    OrderEdit,
    QueryDependencyManifest,
    SortTerm,
    StarsInFilter,
    StarsNotInFilter,
    UrlContainsFilter,
    UrlNotContainsFilter,
    WidthCompareFilter,
    browse_filter_query_key,
    browse_order_key,
    browse_order_query_key,
    derived_metric_key,
    is_derived_metric_key,
    missing_fields_available,
    normalize_derived_metric_spec,
    normalize_filter_ast,
    parse_query_date_bound,
    query_dependency_manifest,
    query_references_derived_metric,
    sort_by_terms,
    sort_terms,
    split_derived_metric_filters,
    validate_sort_metrics,
)
from ...browse.ratings import normalize_rating, rating_counts
from ...browse.windows import nearest_metric_index, selected_window_positions
from ...metrics import (
    DerivedMetricZStat,
    HistogramDomain,
    MetricHistogram,
    coerce_finite_metric_value,
    histogram_summary,
    normalize_metric_mapping,
    z_score_stats,
)
from ..base import SidecarState
from ..sidecar_state import sidecar_version
from ..search_text import build_search_haystack, sidecar_source_fields
from ..source.paths import normalize_item_path
from . import query_numeric
from .categoricals import build_categorical_columns
from .query_distributions import DistributionIndex
from .row_store import TableRowStore
from .schema import query_column_names


# Below a few hundred matches, building Arrow columns can cost more than a
# scalar scan. Keep ordinary narrow intervals on the columnar path.
_PACKED_MIN_ROWS = 512
_MAX_HISTOGRAMS = 256
CHECKPOINT_ROWS = 256
CHECKPOINT_SECONDS = 0.025
_POINTER_BYTES = struct.calcsize("P")
# Keep missing ratings distinct from explicit zero for annotation reads.
_MISSING_STAR = 6
_RATING_BUCKETS = bytes((*range(_MISSING_STAR), 0))


class CancellationProbe(Protocol):
    def __call__(self) -> bool: ...


class TableQueryCancelled(RuntimeError):
    """Raised when columnar analysis no longer has a live subscriber."""


class TableQueryStale(RuntimeError):
    """Raised when mutable dependencies change before analysis captures its snapshot."""


@dataclass(frozen=True, slots=True)
class _NumericColumn:
    _values: memoryview

    @classmethod
    def from_buffer(cls, values: array[float]) -> _NumericColumn:
        return cls(memoryview(values).toreadonly())

    @property
    def nbytes(self) -> int:
        return self._values.nbytes

    def take(self, slots: pa.Array | None) -> pa.Array:
        values = query_numeric.float_values(self._values)
        return values if slots is None else pc.take(values, slots)

    def copy_values(self) -> array[float]:
        values = array("d")
        values.frombytes(self._values.cast("B"))
        return values

    def value(self, slot: int) -> float | None:
        value = float(self._values[slot])
        return None if math.isnan(value) else value


@dataclass(frozen=True, slots=True)
class TableColumnStore:
    """Immutable dense columns keyed externally by stable source row IDs."""

    source_generation: str
    row_ids: tuple[int, ...]
    paths: tuple[str, ...]
    stable_identities: tuple[str, ...]
    names: tuple[str, ...]
    sources: tuple[str | None, ...]
    urls: tuple[str | None, ...]
    static_search_text: tuple[str, ...]
    added_ms: _NumericColumn
    widths: _NumericColumn
    heights: _NumericColumn
    metrics: Mapping[str, _NumericColumn]
    categoricals: Mapping[str, tuple[str | None, ...]]
    include_source_in_search: bool
    show_source: bool
    buffer_nbytes: int
    _row_to_slot: Mapping[int, int] | None = field(repr=False)
    _path_to_slot: Mapping[str, int] = field(repr=False)

    @classmethod
    def build(
        cls,
        row_store: TableRowStore,
        *,
        source_generation: str,
        metric_keys: Iterable[str],
        categorical_keys: Iterable[str],
        metrics_for_row: Callable[[int], Mapping[str, object]],
        categoricals_for_row: Callable[[int], Mapping[str, object]],
        include_source_in_search: bool,
        metric_columns: Mapping[str, object] | None = None,
        show_source: bool = True,
    ) -> TableColumnStore:
        row_ids = tuple(row_store.path_to_row[path] for path in row_store.paths)
        metric_names = _normalized_keys(metric_keys)
        categorical_names = query_column_names(categorical_keys)
        packed = query_numeric.source_columns(metric_columns, metric_names, row_ids)
        metric_buffers = {} if packed is not None else {
            key: array("d", [math.nan]) * len(row_ids)
            for key in metric_names
        }
        # Row-store tuples are already immutable and in gallery slot order.
        # URL clauses need source fields even when text search omits them.
        paths, names = row_store.paths, row_store.names
        sources = row_store.sources if show_source else (None,) * len(row_ids)
        urls = row_store.urls if show_source else (None,) * len(row_ids)
        identities: list[str] = []
        search_text: list[str] = []
        added_ms = array("d")
        widths = array("d")
        heights = array("d")

        for slot, row_id in enumerate(row_ids):
            canonical = _canonical_path(paths[slot])
            identities.append(canonical)
            width, height = row_store.dimensions_for_row(row_id)
            mtime = row_store.mtimes[slot]
            added_ms.append(mtime * 1000.0 if math.isfinite(mtime) and mtime > 0 else 0.0)
            widths.append(_finite_or_nan(width))
            heights.append(_finite_or_nan(height))
            search_text.append(
                build_search_haystack(
                    logical_path=canonical,
                    name=names[slot],
                    tags=[],
                    notes="",
                    source=sources[slot] if include_source_in_search else None,
                    url=urls[slot] if include_source_in_search else None,
                    include_source_fields=include_source_in_search,
                )
            )

            if metric_buffers:
                row_metrics = metrics_for_row(row_id)
                for key, buffer in metric_buffers.items():
                    value = coerce_finite_metric_value(row_metrics.get(key))
                    if value is not None:
                        buffer[slot] = value

        numeric_columns = (
            {key: _NumericColumn(values) for key, values in packed.items()}
            if packed is not None
            else {key: _NumericColumn.from_buffer(buffer) for key, buffer in metric_buffers.items()}
        )
        # Providers also serve raw inspector fields and address the original
        # column names. Remap once after projection, including the Arrow path.
        categories = build_categorical_columns(categoricals_for_row, tuple(categorical_names.values()), row_ids)
        categorical_columns = {key: categories[source] for key, source in categorical_names.items()}
        reference_slots = sum(
            len(values)
            for values in (
                paths,
                identities,
                names,
                sources,
                urls,
                search_text,
                row_ids,
                *categorical_columns.values(),
            )
        )
        numeric_nbytes = (
            added_ms.buffer_info()[1] * added_ms.itemsize
            + widths.buffer_info()[1] * widths.itemsize
            + heights.buffer_info()[1] * heights.itemsize
            + sum(column.nbytes for column in numeric_columns.values())
        )
        return cls(
            source_generation=source_generation,
            row_ids=row_ids,
            paths=paths,
            stable_identities=tuple(identities),
            names=names,
            sources=sources,
            urls=urls,
            static_search_text=tuple(search_text),
            added_ms=_NumericColumn.from_buffer(added_ms),
            widths=_NumericColumn.from_buffer(widths),
            heights=_NumericColumn.from_buffer(heights),
            metrics=MappingProxyType(numeric_columns),
            categoricals=MappingProxyType(categorical_columns),
            include_source_in_search=include_source_in_search,
            show_source=show_source,
            buffer_nbytes=numeric_nbytes + reference_slots * _POINTER_BYTES,
            _row_to_slot=(
                MappingProxyType({row_id: slot for slot, row_id in enumerate(row_ids)})
                if row_store.row_to_slot is not None else None
            ),
            _path_to_slot=MappingProxyType({
                normalize_item_path(path): slot
                for slot, path in enumerate(paths)
            }),
        )

    def slot_for_row(self, row_id: int) -> int:
        if self._row_to_slot is None:
            if 0 <= row_id < len(self.row_ids):
                return row_id
            raise KeyError(f"unknown table row ID: {row_id}")
        try:
            return self._row_to_slot[row_id]
        except KeyError as exc:
            raise KeyError(f"unknown table row ID: {row_id}") from exc

    def slots_for_rows(self, rows: Sequence[int]) -> pa.Array | None:
        if len(rows) < _PACKED_MIN_ROWS:
            return None
        if self._row_to_slot is None:
            return query_numeric.slots_for(rows)
        return query_numeric.slots_for(map(self._row_to_slot.__getitem__, rows))

    def slot_for_path(self, path: str) -> int | None:
        return self._path_to_slot.get(normalize_item_path(path))

    def metric_value(self, slot: int, key: str) -> float | None:
        column = self.metrics.get(key)
        return column.value(slot) if column is not None else None

    def categorical_value(self, slot: int, key: str) -> str | None:
        column = self.categoricals.get(key)
        return column[slot] if column is not None else None


@dataclass(frozen=True, slots=True)
class TableDependencyStamp:
    source_generation: str
    star_generation: int = 0
    text_generation: int = 0
    dimension_generation: int = 0
    metric_generations: tuple[tuple[str, int], ...] = ()
    unknown_generation: int = 0


@dataclass(frozen=True, slots=True)
class _MutableSnapshot:
    versions: tuple[int, ...]
    stars: bytes
    notes: tuple[str, ...]
    tags: tuple[tuple[str, ...], ...]
    search_text: tuple[str, ...]
    dimension_overrides: tuple[tuple[float | None, float | None] | None, ...]
    dynamic_metrics: tuple[tuple[tuple[str, float], ...], ...]
    available_metric_keys: frozenset[str]
    dynamic_keys: frozenset[str]
    sparse_metric_slots: tuple[int, ...]
    generation: int
    dependency_stamp: TableDependencyStamp

    def star(self, slot: int) -> int | None:
        value = self.stars[slot]
        return None if value == _MISSING_STAR else value

    def rating_buckets(self, slots: pa.Array) -> pa.Array:
        selected = pc.take(query_numeric.byte_values(self.stars), slots)
        return pc.take(query_numeric.byte_values(_RATING_BUCKETS), selected)

    def dynamic_metric_value(self, slot: int, key: str) -> float | None:
        for candidate, value in self.dynamic_metrics[slot]:
            if candidate == key:
                return value
        return None


class _MutableColumns:
    def __init__(self, store: TableColumnStore) -> None:
        self._store = store
        self._lock = RLock()
        self._versions = [1] * len(store.row_ids)
        self._stars = bytearray([_MISSING_STAR]) * len(store.row_ids)
        self._notes = [""] * len(store.row_ids)
        self._tags: list[tuple[str, ...]] = [()] * len(store.row_ids)
        self._search_text = list(store.static_search_text)
        self._dimension_overrides: list[tuple[float | None, float | None] | None] = [
            None for _row_id in store.row_ids
        ]
        self._dynamic_metrics: list[tuple[tuple[str, float], ...]] = [
            () for _row_id in store.row_ids
        ]
        self._dynamic_metric_counts: dict[str, int] = {}
        self._star_generation = 0
        self._text_generation = 0
        self._dimension_generation = 0
        self._metric_generations: dict[str, int] = {}
        self._mutation_generation = 0
        self._snapshot: _MutableSnapshot | None = None

    def update(self, path: str, sidecar: SidecarState) -> bool:
        slot = self._store.slot_for_path(path)
        if slot is None:
            return False
        star, notes, tags, search_text, metrics = _sidecar_columns(self._store, slot, sidecar)
        with self._lock:
            version = sidecar_version(sidecar)
            changed = self._versions[slot] != version
            self._versions[slot] = version
            if self._stars[slot] != star:
                self._stars[slot] = star
                self._star_generation += 1
                changed = True
            if self._notes[slot] != notes or self._tags[slot] != tags or self._search_text[slot] != search_text:
                self._notes[slot] = notes
                self._tags[slot] = tags
                self._search_text[slot] = search_text
                self._text_generation += 1
                changed = True
            if self._replace_row_metrics(slot, metrics):
                changed = True
            if changed:
                self._mutation_generation += 1
                self._snapshot = None
        return True

    def update_dimensions(self, path: str, dimensions: tuple[int, int]) -> bool:
        slot = self._store.slot_for_path(path)
        if slot is None:
            return False
        values = (_finite_dimension(dimensions[0]), _finite_dimension(dimensions[1]))
        static = (self._store.widths.value(slot), self._store.heights.value(slot))
        override = None if values == static else values
        with self._lock:
            if self._dimension_overrides[slot] != override:
                self._dimension_overrides[slot] = override
                self._dimension_generation += 1
                self._mutation_generation += 1
                self._snapshot = None
        return True

    def replace(self, sidecars: Mapping[str, SidecarState]) -> None:
        versions = [1] * len(self._store.row_ids)
        stars = bytearray([_MISSING_STAR]) * len(self._store.row_ids)
        notes = [""] * len(self._store.row_ids)
        tags: list[tuple[str, ...]] = [()] * len(self._store.row_ids)
        search_text = list(self._store.static_search_text)
        metrics: list[tuple[tuple[str, float], ...]] = [() for _row_id in self._store.row_ids]
        for path, sidecar in sidecars.items():
            slot = self._store.slot_for_path(path)
            if slot is None:
                continue
            versions[slot] = sidecar_version(sidecar)
            stars[slot], notes[slot], tags[slot], search_text[slot], metrics[slot] = _sidecar_columns(
                self._store,
                slot,
                sidecar,
            )

        with self._lock:
            star_changed = stars != self._stars
            text_changed = notes != self._notes or tags != self._tags or search_text != self._search_text
            if star_changed:
                self._star_generation += 1
            if text_changed:
                self._text_generation += 1
            changed_metric_keys = _changed_metric_keys(self._dynamic_metrics, metrics)
            for key in changed_metric_keys:
                self._metric_generations[key] = self._metric_generations.get(key, 0) + 1
            if star_changed or text_changed or changed_metric_keys or versions != self._versions:
                self._mutation_generation += 1
                self._snapshot = None
            self._versions = versions
            self._stars = stars
            self._notes = notes
            self._tags = tags
            self._search_text = search_text
            self._dynamic_metrics = metrics
            self._dynamic_metric_counts = _metric_counts(metrics)

    def snapshot(self, spec: BrowseQuerySpec) -> _MutableSnapshot:
        requirements = _dependency_requirements(spec)
        with self._lock:
            stamp = self._dependency_stamp_locked(*requirements)
            # One immutable copy per annotation generation. Changing the query
            # may change the dependencies, but never the values we captured.
            if self._snapshot is not None:
                if self._snapshot.dependency_stamp == stamp:
                    return self._snapshot
                return replace(self._snapshot, dependency_stamp=stamp)
            self._snapshot = _MutableSnapshot(
                versions=tuple(self._versions),
                stars=bytes(self._stars),
                notes=tuple(self._notes),
                tags=tuple(self._tags),
                search_text=tuple(self._search_text),
                dimension_overrides=tuple(self._dimension_overrides),
                dynamic_metrics=tuple(self._dynamic_metrics),
                dynamic_keys=frozenset(self._dynamic_metric_counts),
                sparse_metric_slots=self._sparse_metric_slots(),
                generation=self._mutation_generation,
                available_metric_keys=frozenset(
                    (*self._store.metrics.keys(), *self._dynamic_metric_counts.keys())
                ),
                dependency_stamp=stamp,
            )
            return self._snapshot

    def _sparse_metric_slots(self) -> tuple[int, ...]:
        # A small set of edits can be applied directly to a copied column.
        # Dense edits already have a compact lookup indexed by source slot.
        count = len(self._dynamic_metrics)
        if count < _PACKED_MIN_ROWS or not self._dynamic_metric_counts:
            return ()
        if query_numeric.use_dense_column(sum(self._dynamic_metric_counts.values()), count):
            return ()
        return tuple(slot for slot, metrics in enumerate(self._dynamic_metrics) if metrics)

    def available_metric_keys(self) -> tuple[str, ...]:
        with self._lock:
            return tuple(sorted({
                *self._store.metrics.keys(),
                *self._dynamic_metric_counts.keys(),
            }))

    def dependency_stamp(self, spec: BrowseQuerySpec) -> TableDependencyStamp:
        requirements = _dependency_requirements(spec)
        with self._lock:
            return self._dependency_stamp_locked(*requirements)

    def _dependency_stamp_locked(
        self,
        star_dependency: bool,
        text_dependency: bool,
        dimension_dependency: bool,
        metric_dependencies: frozenset[str],
        unknown_dependency: bool,
    ) -> TableDependencyStamp:
        return TableDependencyStamp(
            source_generation=self._store.source_generation,
            star_generation=self._star_generation if star_dependency else 0,
            text_generation=self._text_generation if text_dependency else 0,
            dimension_generation=(
                self._dimension_generation if dimension_dependency else 0
            ),
            # A static sort column cannot invalidate filter membership. Track
            # only keys with real edits, including a cleared metric override.
            metric_generations=tuple(
                (key, self._metric_generations[key])
                for key in sorted(metric_dependencies)
                if key in self._metric_generations
            ),
            unknown_generation=self._mutation_generation if unknown_dependency else 0,
        )

    def _replace_row_metrics(
        self,
        slot: int,
        metrics: tuple[tuple[str, float], ...],
    ) -> bool:
        previous = self._dynamic_metrics[slot]
        if previous == metrics:
            return False
        previous_map = dict(previous)
        next_map = dict(metrics)
        for key in previous_map.keys() | next_map.keys():
            if previous_map.get(key) == next_map.get(key):
                continue
            self._metric_generations[key] = self._metric_generations.get(key, 0) + 1
        for key in previous_map:
            count = self._dynamic_metric_counts[key] - 1
            if count:
                self._dynamic_metric_counts[key] = count
            else:
                self._dynamic_metric_counts.pop(key, None)
        for key in next_map:
            self._dynamic_metric_counts[key] = self._dynamic_metric_counts.get(key, 0) + 1
        self._dynamic_metrics[slot] = metrics
        return True


@dataclass(frozen=True, slots=True)
class TableFilterKey:
    semantic_key: str
    source_generation: str
    dependency_stamp: TableDependencyStamp


@dataclass(frozen=True, slots=True)
class TableOrderKey:
    filter_key: TableFilterKey
    semantic_key: str
    star_generation: int


@dataclass(frozen=True, slots=True)
class TableWindowKey:
    order_key: TableOrderKey
    offset: int
    limit: int
    metric_keys: tuple[str, ...] = ()
    categorical_keys: tuple[str, ...] = ()
    anchor_path: str | None = None
    anchor_before: int | None = None
    anchor_value: float | None = None
    window_paths: tuple[str, ...] = ()
    order_check: tuple[OrderEdit, ...] = ()


@dataclass(frozen=True, slots=True)
class TableFilterAnalysis:
    key: TableFilterKey
    source_generation: str
    dependency_stamp: TableDependencyStamp
    row_ids: Sequence[int]
    metric_keys: tuple[str, ...]
    derived_scores: Mapping[int, float]
    derived_metric_status: DerivedMetricStatus
    _mutable: _MutableSnapshot = field(repr=False, compare=False)
    _selection: query_numeric.RowSelection | None = field(repr=False, compare=False)
    _population: object = field(default_factory=object, repr=False, compare=False)

    @property
    def _slots(self) -> pa.Array | None:
        return self._selection.slots if self._selection is not None else None


def table_order_token(key: TableOrderKey, segments: Iterable[Sequence[int]]) -> str:
    digest = hashlib.sha256(key.filter_key.source_generation.encode())
    for ids in segments:
        digest.update(ids if isinstance(ids, memoryview) else array("Q", ids))
    return digest.hexdigest()[:24]


@dataclass(frozen=True, slots=True)
class TableOrderAnalysis:
    key: TableOrderKey
    ordered_row_ids: Sequence[int]
    order_token: str

    def position(self, row_id: int) -> int | None:
        positions = self.positions({row_id}, 1)
        return positions[0] if positions else None

    def positions(self, wanted: set[int], limit: int) -> tuple[int, ...]:
        if not wanted or limit <= 0:
            return ()
        if isinstance(self.ordered_row_ids, memoryview):
            return query_numeric.row_positions(self.ordered_row_ids, wanted, limit)
        if len(wanted) > 1:
            return selected_window_positions(self.ordered_row_ids, wanted, limit)
        try:
            return (self.ordered_row_ids.index(next(iter(wanted))),)
        except ValueError:
            return ()


class _ScopeKey(NamedTuple):
    rows: tuple[int, ...]
    filters: BrowseFilterAst
    text_query: str | None
    text_generation: int
    dimension_generation: int


class _ScopeRows(NamedTuple):
    key: _ScopeKey
    source_slots: pa.Array | None
    rows: Sequence[int]
    slots: pa.Array | None
    contiguous_start: int | None


@dataclass(frozen=True, slots=True)
class _ScoredPopulation:
    rows: Sequence[int]
    stamp: TableDependencyStamp
    spec: DerivedMetricSpec
    scores: Mapping[int, float]
    status: DerivedMetricStatus


class TableQueryEngine:
    """Columnar filtering, derived analysis, and ordering for table rows."""

    def __init__(
        self,
        columns: TableColumnStore,
        *,
        sidecars: Mapping[str, SidecarState] | None = None,
        clock: Callable[[], float] = monotonic,
    ) -> None:
        self.columns = columns
        self._mutable = _MutableColumns(columns)
        self._clock = clock
        self._name_ranks: dict[str, pa.Array] = {}
        self._last_scope: _ScopeRows | None = None
        self._source_order: tuple[BrowseSortSpec, pa.Array] | None = None
        self._source_ids = (
            query_numeric.slots_for(columns.row_ids)
            if columns._row_to_slot is not None and len(columns.row_ids) >= _PACKED_MIN_ROWS else None
        )
        self._last_scores: _ScoredPopulation | None = None
        self._distributions = DistributionIndex(columns)
        self._histograms: dict[tuple[object, int, str, int, HistogramDomain | None], MetricHistogram] = {}
        if sidecars:
            self._mutable.replace(sidecars)

    @classmethod
    def from_row_store(
        cls,
        row_store: TableRowStore,
        *,
        source_generation: str,
        metric_keys: Iterable[str],
        categorical_keys: Iterable[str],
        metrics_for_row: Callable[[int], Mapping[str, object]],
        categoricals_for_row: Callable[[int], Mapping[str, object]],
        include_source_in_search: bool,
        metric_columns: Mapping[str, object] | None = None,
        show_source: bool = True,
        sidecars: Mapping[str, SidecarState] | None = None,
        clock: Callable[[], float] = monotonic,
    ) -> TableQueryEngine:
        columns = TableColumnStore.build(
            row_store,
            source_generation=source_generation,
            metric_keys=metric_keys,
            categorical_keys=categorical_keys,
            metrics_for_row=metrics_for_row,
            metric_columns=metric_columns,
            categoricals_for_row=categoricals_for_row,
            include_source_in_search=include_source_in_search,
            show_source=show_source,
        )
        return cls(columns, sidecars=sidecars, clock=clock)

    def update_sidecar(self, path: str, sidecar: SidecarState) -> bool:
        return self._mutable.update(path, sidecar)

    def update_dimensions(self, path: str, dimensions: tuple[int, int]) -> bool:
        return self._mutable.update_dimensions(path, dimensions)

    def replace_sidecars(self, sidecars: Mapping[str, SidecarState]) -> None:
        self._mutable.replace(sidecars)

    def available_metric_keys(self) -> tuple[str, ...]:
        return self._mutable.available_metric_keys()

    def dependency_stamp(self, spec: BrowseQuerySpec) -> TableDependencyStamp:
        return self._mutable.dependency_stamp(spec)

    def filter_key(self, spec: BrowseQuerySpec) -> TableFilterKey:
        stamp = self._mutable.dependency_stamp(spec)
        return self._filter_key(spec, stamp)

    def order_key(
        self,
        analysis: TableFilterAnalysis,
        spec: BrowseQuerySpec,
    ) -> TableOrderKey:
        return TableOrderKey(
            filter_key=analysis.key,
            semantic_key=browse_order_query_key(spec),
            star_generation=analysis.dependency_stamp.star_generation,
        )

    def window_key(
        self,
        order: TableOrderAnalysis,
        spec: BrowseQuerySpec,
        *,
        metric_keys: Iterable[str] = (),
        categorical_keys: Iterable[str] = (),
    ) -> TableWindowKey:
        return TableWindowKey(
            order_key=order.key,
            offset=max(0, spec.offset),
            limit=max(0, spec.limit),
            metric_keys=_normalized_keys(metric_keys),
            categorical_keys=_normalized_keys(categorical_keys),
            anchor_path=spec.anchor_path,
            anchor_before=spec.anchor_before,
            anchor_value=spec.anchor_value,
            window_paths=tuple(sorted(set(spec.window_paths))),
            order_check=spec.order_check,
        )

    def metric_anchor_index(
        self,
        analysis: TableFilterAnalysis,
        order: TableOrderAnalysis,
        sort: MetricSortSpec,
        target: float,
    ) -> int | None:
        def score(row_id: int) -> float | None:
            slot = self.columns.slot_for_row(row_id)
            return self._analysis_metric_value(analysis, row_id, slot, sort.key)

        return nearest_metric_index(
            order.ordered_row_ids, target, descending=sort.direction == "desc", score=score,
        )

    def refresh_analysis(
        self,
        analysis: TableFilterAnalysis,
        spec: BrowseQuerySpec,
    ) -> TableFilterAnalysis:
        mutable = self._mutable.snapshot(spec)
        key = self._filter_key(spec, mutable.dependency_stamp)
        if key != analysis.key:
            raise TableQueryStale("table query dependencies changed")
        # Concurrent tabs may share a projection only while the complete
        # annotation snapshot is unchanged, including fields outside the filter.
        if mutable is analysis._mutable:
            return analysis
        return replace(
            analysis,
            dependency_stamp=mutable.dependency_stamp,
            metric_keys=tuple(sorted(mutable.available_metric_keys)),
            _mutable=mutable,
        )

    def project_metrics(
        self,
        analysis: TableFilterAnalysis,
        row_id: int,
        metric_keys: tuple[str, ...],
    ) -> tuple[dict[str, float], tuple[str, ...]]:
        slot = self.columns.slot_for_row(row_id)
        overrides = analysis._mutable.dynamic_metrics[slot]
        # Most rows need only immutable source columns. Read the full
        # analysis when an edit or derived score can change a value.
        if not overrides and analysis.derived_metric_status.key is None:
            return {
                key: value for key in metric_keys
                if (value := self.columns.metric_value(slot, key)) is not None
            }, ()

        values = {
            key: value for key in metric_keys
            if (value := self._analysis_metric_value(analysis, row_id, slot, key)) is not None
        }
        mutable_keys = {key for key, _ in overrides}
        return values, tuple(key for key in metric_keys if key in mutable_keys)

    def project_sidecar(
        self,
        analysis: TableFilterAnalysis,
        row_id: int,
    ) -> SidecarState:
        slot = self.columns.slot_for_row(row_id)
        return {
            "version": analysis._mutable.versions[slot],
            "star": analysis._mutable.star(slot),
            "notes": analysis._mutable.notes[slot],
            "tags": list(analysis._mutable.tags[slot]),
        }

    def project_categoricals(
        self,
        row_id: int,
        categorical_keys: Iterable[str],
    ) -> dict[str, str]:
        slot = self.columns.slot_for_row(row_id)
        values: dict[str, str] = {}
        for key in categorical_keys:
            value = self.columns.categorical_value(slot, key)
            if value is not None:
                values[key] = value
        return values

    def project_dimensions(
        self,
        analysis: TableFilterAnalysis,
        row_id: int,
    ) -> tuple[int, int]:
        slot = self.columns.slot_for_row(row_id)
        return (
            int(self._dimension_value(slot, "width", analysis._mutable) or 0),
            int(self._dimension_value(slot, "height", analysis._mutable) or 0),
        )

    def _analysis_slots(self, analysis: TableFilterAnalysis) -> Iterable[int]:
        if analysis._slots is not None:
            return query_numeric.unpack(analysis._slots)
        return map(self.columns.slot_for_row, analysis.row_ids)

    def rating_counts(self, analysis: TableFilterAnalysis) -> dict[str, int]:
        if analysis._slots is None:
            return rating_counts(map(analysis._mutable.star, self._analysis_slots(analysis)))
        counts = query_numeric.code_counts(analysis._mutable.rating_buckets(analysis._slots))
        return {str(star): counts.get(star, 0) for star in range(6)}

    def iter_metric_values(
        self,
        analysis: TableFilterAnalysis,
        key: str,
    ) -> Iterator[float]:
        for row_id in analysis.row_ids:
            slot = self.columns.slot_for_row(row_id)
            value = self._analysis_metric_value(analysis, row_id, slot, key)
            if value is not None:
                yield value

    def category_counts(
        self,
        analysis: TableFilterAnalysis,
        key: str,
    ) -> dict[str, int]:
        values = self.columns.categoricals.get(key)
        if values is None:
            return {}
        return self._distributions.category_counts(key, analysis._slots, self._analysis_slots(analysis), values)

    def _tie_ranks(self, sort: BrowseSortSpec, slots: pa.Array | None) -> pa.Array:
        # Only the primary field decides how complete ties break. These three
        # orders depend on immutable names, never on annotations or direction
        # changes to a metric or rating.
        mode = "asc"
        if not isinstance(sort, MetricSortSpec):
            mode = "natural" if sort.key in ("rating", "name") else sort.direction
        cached = self._name_ranks.get(mode)
        if cached is not None:
            return cached if slots is None else pc.take(cached, slots)

        # A first visit to a narrow branch should not rank the entire table.
        paths = self.columns.stable_identities
        names = self.columns.names
        dense = slots is None or query_numeric.use_dense_column(len(slots), len(paths))
        if not dense:
            assert slots is not None
            selected = query_numeric.unpack(slots)
            paths = tuple(map(paths.__getitem__, selected))
            names = tuple(map(names.__getitem__, selected))
        if mode == "natural":
            indices = sort_by_filename(range(len(paths)), paths.__getitem__, descending=False)
            ranks = pc.inverse_permutation(query_numeric.slots_for(indices))
        else:
            ranks = query_numeric.tie_ranks(names, paths, descending=mode == "desc")
        if not dense:
            return ranks
        self._name_ranks[mode] = ranks
        return ranks if slots is None else pc.take(ranks, slots)

    def _metric_column(
        self, slots: pa.Array, key: str, mutable: _MutableSnapshot, check: Callable[[], None] | None = None,
    ) -> pa.Array:
        column = self.columns.metrics.get(key)
        if key not in mutable.dynamic_keys:
            if column is None:
                return query_numeric.float_values(array("d", [math.nan]) * len(slots))
            return column.take(slots)
        # Patch a temporary copy for a large selection. One edited photo
        # should not force Python to look up every other source value again.
        population = len(mutable.dynamic_metrics)
        if mutable.sparse_metric_slots and query_numeric.use_dense_column(len(slots), population):
            patched = column.copy_values() if column else array("d", [math.nan]) * population
            for i, slot in enumerate(mutable.sparse_metric_slots):
                if check is not None and i % CHECKPOINT_ROWS == 0:
                    check()
                if (value := mutable.dynamic_metric_value(slot, key)) is not None:
                    patched[slot] = value
            return pc.take(query_numeric.float_values(patched), slots)
        values = array("d")
        for i, slot in enumerate(query_numeric.unpack(slots)):
            if check is not None and i % CHECKPOINT_ROWS == 0:
                check()
            value = self._metric_value(slot, key, mutable)
            values.append(value if value is not None else math.nan)
        return query_numeric.float_values(values)

    def _numeric_values(
        self, analysis: TableFilterAnalysis, key: str, check: Callable[[], None] | None = None,
    ) -> pa.Array:
        assert analysis._slots is not None
        if key == analysis.derived_metric_status.key:
            scores = analysis.derived_scores
            if isinstance(scores, query_numeric.ScoreColumn):
                return scores.take(analysis._slots)
            return query_numeric.float_values(array("d", (scores.get(row, math.nan) for row in analysis.row_ids)))
        return self._metric_column(analysis._slots, key, analysis._mutable, check)

    def metric_histogram(
        self, analysis: TableFilterAnalysis, key: str, bins: int, domain: HistogramDomain | None,
    ) -> MetricHistogram | None:
        if analysis._slots is None:
            return histogram_summary(list(self.iter_metric_values(analysis, key)), bins, domain=domain)
        # A direction change or page seek can reuse counts. A fresh annotation
        # snapshot may include an override even for a projection-only field.
        cache_key = (analysis._population, analysis._mutable.generation, key, bins, domain)
        summary = self._histograms.get(cache_key)
        if summary is None:
            source = (
                key in self.columns.metrics and key not in analysis._mutable.dynamic_keys
                and key != analysis.derived_metric_status.key
            )
            summary = self._distributions.histogram(
                key, bins, domain, analysis._selection if source else None, lambda: self._numeric_values(analysis, key),
            )
            if summary is None:
                return None
            if len(self._histograms) >= _MAX_HISTOGRAMS:
                self._histograms.clear()
            self._histograms[cache_key] = summary
        return {**summary, "bins": summary["bins"].copy()}

    def _scope_rows(
        self, rows: tuple[int, ...], filters: BrowseFilterAst, text_query: str | None,
        mutable: _MutableSnapshot, checkpoint: _CancellationCheckpoint,
    ) -> _ScopeRows:
        # A new interval usually keeps the same folder and other conditions.
        # Ratings and metric overrides are applied separately on every change.
        stamp = mutable.dependency_stamp
        key = _ScopeKey(rows, filters, text_query, stamp.text_generation, stamp.dimension_generation)
        prior = self._last_scope
        if prior is not None and prior.key == key:
            return prior
        selected: Sequence[int] = rows
        # A category toggle changes the filter but keeps the same ordered source.
        if prior is not None and (prior.key.rows is rows or prior.key.rows == rows):
            source_slots = prior.source_slots
        else:
            source_slots = self.columns.slots_for_rows(rows)
        slots = source_slots
        if slots is not None and filters.and_clauses:
            remaining = []
            for clause in filters.and_clauses:
                if isinstance(clause, CategoricalInFilter):
                    checkpoint.force()
                    mask = self._distributions.category_mask(slots, clause.key, clause.values)
                    if mask is not None:
                        slots = pc.filter(slots, mask)
                        continue
                remaining.append(clause)
            if len(remaining) != len(filters.and_clauses):
                selected = self._source_rows(slots)
                if len(slots) < _PACKED_MIN_ROWS:
                    selected, slots = tuple(selected), None
                filters = BrowseFilterAst(tuple(remaining))
        if filters.and_clauses or text_query is not None:
            selected, slots = self._scan_rows(selected, filters, mutable, checkpoint, text_query=text_query)
        scope = _ScopeRows(key, source_slots, selected, slots, query_numeric.contiguous_start(slots))
        if len(rows) >= _PACKED_MIN_ROWS:
            self._last_scope = scope
        return scope

    def _source_rows(self, slots: pa.Array) -> memoryview:
        # Source row IDs equal gallery slots unless ingestion skipped images.
        rows = slots if self._source_ids is None else pc.take(self._source_ids, slots)
        return query_numeric.unpack(rows)

    def _source_ranges(
        self, slots: pa.Array, start: int | None, clauses: tuple[BrowseFilterClause, ...],
        mutable: _MutableSnapshot, checkpoint: _CancellationCheckpoint,
    ) -> tuple[pa.Array, tuple[BrowseFilterClause, ...]]:
        # Combine bitmaps on immutable columns before gathering any rows.
        # Only the final bitmap has to follow a reordered folder traversal.
        combined = None
        used = 0
        for clause in clauses:
            if not isinstance(clause, MetricFilter) or clause.key in mutable.dynamic_keys:
                break
            column = self.columns.metrics.get(clause.key)
            if column is None:
                break
            checkpoint.force()
            values = column.take(None)
            if start is not None:
                values = values.slice(start, len(slots))
            mask = query_numeric.metric_mask(values, clause)
            combined = mask if combined is None else pc.and_(combined, mask)
            used += 1
            # A selective first clause can leave only a handful of matches.
            if used < len(clauses) and pc.sum(combined).as_py() * 8 < len(slots):
                break
        if combined is None:
            return slots, clauses
        if start is None:
            combined = pc.take(combined, slots)
        return pc.filter(slots, combined), clauses[used:]

    def _select_rows(
        self,
        rows: Sequence[int],
        slots: pa.Array | None,
        filters: BrowseFilterAst,
        mutable: _MutableSnapshot,
        checkpoint: _CancellationCheckpoint,
        *,
        start: int | None = None,
        scores: Mapping[int, float] | None = None,
        score: DerivedMetricStatus | None = None,
    ) -> tuple[Sequence[int], pa.Array | None]:
        if not filters.and_clauses:
            return rows, slots
        if not missing_fields_available(filters, mutable.available_metric_keys, score):
            return (), None
        score_key = score.key if score else None
        if slots is None or (scores is not None and not isinstance(scores, query_numeric.ScoreColumn)):
            return self._scan_rows(rows, filters, mutable, checkpoint, scores=scores, score_key=score_key)
        clauses = filters.and_clauses
        if scores is None and (start is not None or 2 * len(slots) >= len(self.columns.row_ids)):
            slots, clauses = self._source_ranges(slots, start, clauses, mutable, checkpoint)
        for clause in clauses:
            checkpoint.force()
            if not len(slots):
                return (), None
            if isinstance(clause, (StarsInFilter, StarsNotInFilter)):
                slots = query_numeric.filter_ratings(slots, mutable.rating_buckets(slots), clause)
                continue
            assert isinstance(clause, MetricFilter)
            if scores is None:
                values = self._metric_column(slots, clause.key, mutable, checkpoint.force)
            elif clause.key == score_key:
                values = scores.take(slots)
            else:
                return (), None
            slots = pc.filter(slots, query_numeric.metric_mask(values, clause))
        if len(slots) < _PACKED_MIN_ROWS:
            return tuple(self._source_rows(slots)), None
        return self._source_rows(slots), slots

    def _scan_rows(
        self, rows: Sequence[int], filters: BrowseFilterAst, mutable: _MutableSnapshot,
        checkpoint: _CancellationCheckpoint, *, text_query: str | None = None,
        scores: Mapping[int, float] | None = None, score_key: str | None = None,
    ) -> tuple[tuple[int, ...], pa.Array | None]:
        date_bounds = _prepare_date_bounds(filters)
        kept: list[int] = []
        for row in rows:
            slot = self.columns.slot_for_row(row)
            if _matches_text(mutable.search_text[slot], text_query) and self._matches_filters(
                slot, filters, mutable, scores, score_key, date_bounds,
            ):
                kept.append(row)
            checkpoint.step()
        matched = tuple(kept)
        return matched, self.columns.slots_for_rows(matched)

    def analyze_filter(
        self,
        row_ids: Iterable[int],
        spec: BrowseQuerySpec,
        cancel: CancellationProbe | None = None,
        *,
        expected_key: TableFilterKey | None = None,
    ) -> TableFilterAnalysis:
        checkpoint = _CancellationCheckpoint(cancel, self._clock)
        checkpoint.force()
        filters = normalize_filter_ast(spec.filters)
        base_filters, derived_filters = split_derived_metric_filters(filters)
        text_query = _normalize_text(spec.text_query)
        mutable = self._mutable.snapshot(spec)
        key = self._filter_key(spec, mutable.dependency_stamp)
        if expected_key is not None and key != expected_key:
            raise TableQueryStale("table query dependencies changed")
        packed = (MetricFilter, StarsInFilter, StarsNotInFilter)
        clauses = base_filters.and_clauses
        conditions = BrowseFilterAst(tuple(c for c in clauses if not isinstance(c, packed)))
        ranges = BrowseFilterAst(tuple(c for c in clauses if isinstance(c, packed)))
        scope = self._scope_rows(
            checkpoint.collect(row_ids), conditions, text_query, mutable, checkpoint,
        )
        base_filtered, slots = self._select_rows(
            scope.rows, scope.slots, ranges, mutable, checkpoint, start=scope.contiguous_start,
        )
        if spec.derived_metric is not None or query_references_derived_metric(spec):
            derived_scores, derived_status = self._evaluate_derived(
                base_filtered,
                spec.derived_metric,
                mutable,
                checkpoint,
                slots,
            )
        else:
            derived_scores = MappingProxyType({})
            derived_status = DerivedMetricStatus()

        filtered, slots = self._select_rows(
            base_filtered, slots, derived_filters, mutable, checkpoint,
            scores=derived_scores, score=derived_status,
        )
        checkpoint.force()
        return TableFilterAnalysis(
            key=key,
            source_generation=self.columns.source_generation,
            dependency_stamp=mutable.dependency_stamp,
            row_ids=filtered,
            metric_keys=tuple(sorted(mutable.available_metric_keys)),
            derived_scores=derived_scores,
            derived_metric_status=derived_status,
            _selection=query_numeric.RowSelection(slots, len(self.columns.row_ids)) if slots is not None else None,
            _mutable=mutable,
        )

    def _packed_order(
        self, analysis: TableFilterAnalysis, sort: BrowseSortSpec, checkpoint: _CancellationCheckpoint,
    ) -> memoryview:
        selection = analysis._selection
        assert selection is not None
        slots = selection.slots
        terms = sort_terms(sort)
        population = len(self.columns.row_ids)
        # Only immutable source fields define a reusable order. A derived
        # score can change when its normalization population changes.
        static = all(
            term.key == "added" if term.kind == "builtin" else (
                term.key in self.columns.metrics and term.key not in analysis._mutable.dynamic_keys
                and not is_derived_metric_key(term.key)
            )
            for term in terms
        )
        prior = self._source_order
        reusable = static and query_numeric.use_dense_column(len(slots), population)
        if reusable and prior is not None and prior[0] == sort and len(slots) <= len(prior[1]):
            # Tightening an interval can reuse a partial order. Widening or
            # shifting it can introduce new rows, even with the same count.
            matched = selection.restrict_order(prior[1])
            if len(matched) == len(slots):
                return self._source_rows(matched)

        # Sorting a narrow selection should never require sorting the table.
        full = static and 2 * len(slots) >= population
        columns = []
        for term in terms:
            if full:
                column = self.columns.metrics[term.key] if term.kind == "metric" else self.columns.added_ms
                values = column.take(None)
            elif term.kind == "metric":
                values = self._numeric_values(analysis, term.key, checkpoint.force)
            elif term.key == "rating":
                # Unrated and zero-star images sort last in either direction.
                weights = query_numeric.float_values(array("d", [math.nan, 1, 2, 3, 4, 5]))
                values = pc.take(weights, analysis._mutable.rating_buckets(slots))
            else:
                values = self.columns.added_ms.take(slots)
            columns.append((values, term.direction))
            checkpoint.force()

        ranks = self._tie_ranks(sort, None if full else slots)
        checkpoint.force()
        positions = query_numeric.sort_positions(columns, ranks)
        order = positions if full else pc.take(slots, positions)
        if reusable:
            self._source_order = sort, order
        if full:
            order = selection.restrict_order(order)
        return self._source_rows(order)

    def _sparse_order(
        self, analysis: TableFilterAnalysis, sort: BrowseSortSpec, checkpoint: _CancellationCheckpoint,
    ) -> list[int]:
        def value(row_id: int, term: SortTerm) -> float | None:
            checkpoint.step()
            slot = self.columns.slot_for_row(row_id)
            if term.kind == "builtin":
                return analysis._mutable.star(slot) or None
            return self._analysis_metric_value(analysis, row_id, slot, term.key)

        def tie(row_id: int) -> tuple[str, str]:
            slot = self.columns.slot_for_row(row_id)
            return self.columns.names[slot], self.columns.stable_identities[slot]

        return sort_by_terms(analysis.row_ids, sort, value=value, path=self._identity, tie=tie)

    def order(
        self,
        analysis: TableFilterAnalysis,
        sort: BrowseSortSpec,
        *,
        random_seed: str | None = None,
        cancel: CancellationProbe | None = None,
        key: TableOrderKey | None = None,
    ) -> TableOrderAnalysis:
        checkpoint = _CancellationCheckpoint(cancel, self._clock)
        checkpoint.force()
        validate_sort_metrics(sort, analysis.metric_keys)
        order_key = TableOrderKey(
            filter_key=analysis.key,
            semantic_key=browse_order_key(analysis.key.semantic_key, sort, random_seed),
            star_generation=analysis.dependency_stamp.star_generation,
        )
        if key is not None and key != order_key:
            raise TableQueryStale("table order changed")
        rows = analysis.row_ids
        numeric = isinstance(sort, MetricSortSpec) or sort.key == "rating"
        ordered: list[int] | memoryview
        if analysis._slots is not None and (numeric or sort.key == "added"):
            ordered = self._packed_order(analysis, sort, checkpoint)
        elif analysis._slots is not None and sort.key in ("row", "name"):
            slots = analysis._slots
            # Source slots preserve physical order even when ingestion skipped
            # rows. Filename order shares the natural ranks used by ratings.
            values = slots if sort.key == "row" else self._tie_ranks(sort, slots)
            checkpoint.force()
            direction = "descending" if sort.direction == "desc" else "ascending"
            positions = pc.array_sort_indices(values, order=direction)
            ordered = self._source_rows(pc.take(slots, positions))
        elif numeric:
            ordered = self._sparse_order(analysis, sort, checkpoint)
        elif sort.key == "random":
            seed = str(random_seed if random_seed is not None else "")
            ordered = sorted(
                rows,
                key=lambda row_id: (
                    _random_key(seed, self._identity(row_id)),
                    self._identity(row_id),
                ),
            )
        elif sort.key == "name":
            ordered = sort_by_filename(rows, self._identity, descending=sort.direction == "desc")
        elif sort.key == "row":
            # Folder traversal yields path order. Row IDs retain the physical
            # source position even when unusable rows left gaps in the table.
            ordered = sorted(rows, reverse=sort.direction == "desc")
        else:
            sort_key = self._descending_added_sort_key if sort.direction == "desc" else self._added_sort_key
            ordered = sorted(rows, key=sort_key)
        checkpoint.force()
        # A new rating can invalidate analysis without moving a single row.
        # Identify the actual sequence once, before slicing it into pages.
        row_ids = ordered if isinstance(ordered, memoryview) else tuple(ordered)
        return TableOrderAnalysis(order_key, row_ids, table_order_token(order_key, (row_ids,)))

    def _filter_key(
        self,
        spec: BrowseQuerySpec,
        stamp: TableDependencyStamp,
    ) -> TableFilterKey:
        # A rating sort needs fresh stars for ordering, but a stream of edits
        # cannot invalidate membership unless ratings also affect the filter.
        if stamp.star_generation and not (spec.facet_fields and spec.facet_fields.include_ratings):
            clauses = normalize_filter_ast(spec.filters).and_clauses
            if not any(isinstance(clause, (StarsInFilter, StarsNotInFilter)) for clause in clauses):
                stamp = replace(stamp, star_generation=0)
        return TableFilterKey(
            semantic_key=browse_filter_query_key(spec),
            source_generation=self.columns.source_generation,
            dependency_stamp=stamp,
        )

    def _matches_filters(
        self,
        slot: int,
        filters: BrowseFilterAst,
        mutable: _MutableSnapshot,
        derived_scores: Mapping[int, float] | None,
        derived_key: str | None,
        date_bounds: Mapping[
            DateRangeFilter,
            tuple[float | None, float | None] | None,
        ],
    ) -> bool:
        return all(
            self._matches_clause(
                slot,
                clause,
                mutable,
                derived_scores,
                derived_key,
                date_bounds,
            )
            for clause in filters.and_clauses
        )

    def _matches_clause(
        self,
        slot: int,
        clause: BrowseFilterClause,
        mutable: _MutableSnapshot,
        derived_scores: Mapping[int, float] | None,
        derived_key: str | None,
        date_bounds: Mapping[
            DateRangeFilter,
            tuple[float | None, float | None] | None,
        ],
    ) -> bool:
        if isinstance(clause, StarsInFilter):
            return (mutable.star(slot) or 0) in clause.values
        if isinstance(clause, StarsNotInFilter):
            return (mutable.star(slot) or 0) not in clause.values
        if isinstance(clause, NameContainsFilter):
            return filename_contains(self.columns.paths[slot], clause.value)
        if isinstance(clause, NameNotContainsFilter):
            return not filename_contains(self.columns.paths[slot], clause.value)
        if isinstance(clause, NotesContainsFilter):
            notes = mutable.notes[slot]
            return bool(notes) and clause.value.lower() in notes.lower()
        if isinstance(clause, NotesNotContainsFilter):
            notes = mutable.notes[slot]
            return bool(notes) and clause.value.lower() not in notes.lower()
        if isinstance(clause, (UrlContainsFilter, UrlNotContainsFilter)):
            value = self.columns.sources[slot] or self.columns.urls[slot]
            if not value:
                return False
            contains = clause.value.lower() in value.lower()
            return contains if isinstance(clause, UrlContainsFilter) else not contains
        if isinstance(clause, DateRangeFilter):
            return _matches_date(self.columns.added_ms.value(slot), date_bounds[clause])
        if isinstance(clause, WidthCompareFilter):
            value = self._dimension_value(slot, "width", mutable)
            return _matches_dimension(value, clause.op, clause.value)
        if isinstance(clause, HeightCompareFilter):
            value = self._dimension_value(slot, "height", mutable)
            return _matches_dimension(value, clause.op, clause.value)
        if isinstance(clause, MetricFilter):
            if is_derived_metric_key(clause.key):
                row_id = self.columns.row_ids[slot]
                value = derived_scores.get(row_id) if derived_scores and clause.key == derived_key else None
            else:
                value = self._metric_value(slot, clause.key, mutable)
            return clause.matches(value)
        if isinstance(clause, CategoricalInFilter):
            value = self.columns.categorical_value(slot, clause.key)
            return bool(value) and value in clause.values
        return True

    def _evaluate_derived(
        self,
        row_ids: Sequence[int],
        raw_spec: DerivedMetricSpec | None,
        mutable: _MutableSnapshot,
        checkpoint: _CancellationCheckpoint,
        slots: pa.Array | None,
    ) -> tuple[Mapping[int, float], DerivedMetricStatus]:
        population = len(row_ids)
        spec = normalize_derived_metric_spec(raw_spec)
        if raw_spec is None:
            return MappingProxyType({}), DerivedMetricStatus()
        if spec is None:
            raw_id = _normalize_text(raw_spec.id)
            raw_name = _normalize_text(raw_spec.name)
            key = derived_metric_key(raw_id) if raw_id and DERIVED_METRIC_ID_RE.fullmatch(raw_id) else None
            return MappingProxyType({}), DerivedMetricStatus(
                key=key,
                display_name=raw_name,
                status="invalid",
                score_population_count=population,
                invalid_count=population,
            )

        missing_numeric = tuple(
            sorted({
                term.key
                for term in spec.numeric_terms
                if term.key not in mutable.available_metric_keys
            })
        )
        missing_categorical = tuple(
            sorted({
                term.key
                for term in spec.categorical_terms
                if term.key not in self.columns.categoricals
            })
        )
        key = derived_metric_key(spec)
        if missing_numeric or missing_categorical:
            return MappingProxyType({}), DerivedMetricStatus(
                key=key,
                display_name=spec.name,
                status="unavailable",
                score_scope="query_filtered",
                score_population_count=population,
                invalid_count=population,
                missing_numeric_inputs=missing_numeric,
                unavailable_categorical_inputs=missing_categorical,
            )

        return self._score_population(row_ids, slots, spec, mutable, checkpoint)

    def _category_matches(
        self, slots: pa.Array, key: str, value: str, checkpoint: _CancellationCheckpoint,
    ) -> pa.Array:
        mask = self._distributions.category_mask(slots, key, (value,))
        if mask is not None:
            return mask
        # For sparse selections and fields with more than 255 labels, only
        # compare the selected labels. The numeric terms stay columnar.
        labels = self.columns.categoricals[key]
        matched = bytearray()
        for slot in query_numeric.unpack(slots):
            matched.append(labels[slot] == value)
            checkpoint.step()
        return pc.cast(query_numeric.byte_values(bytes(matched)), pa.bool_())

    def _score_population(
        self,
        row_ids: Sequence[int],
        slots: pa.Array | None,
        spec: DerivedMetricSpec,
        mutable: _MutableSnapshot,
        checkpoint: _CancellationCheckpoint,
    ) -> tuple[Mapping[int, float], DerivedMetricStatus]:
        checkpoint.force()
        packed = slots is not None and bool(spec.numeric_terms or spec.categorical_terms)
        if packed:
            assert slots is not None
            # A score-range edit follows normalization. Only an identical
            # ordered input population and unchanged dependencies can share it.
            prior = self._last_scores
            stats: Mapping[str, DerivedMetricZStat] = {}
            if prior is not None and prior.stamp == mutable.dependency_stamp and prior.rows == row_ids:
                if prior.spec == spec:
                    return prior.scores, prior.status
                stats = prior.status.z_stats
            values, z_stats = query_numeric.score_rows(
                spec, lambda key: self._metric_column(slots, key, mutable, checkpoint.force),
                lambda key, value: self._category_matches(slots, key, value, checkpoint),
                stats, checkpoint.force, CHECKPOINT_ROWS,
            )
            frozen = query_numeric.index_scores(
                row_ids, slots, values, len(self.columns.row_ids), self.columns._row_to_slot,
            )
        else:
            z_stats = self._derived_z_stats(row_ids, spec, mutable, checkpoint)
            checkpoint.force()
            scores: dict[int, float] = {}
            for row_id in row_ids:
                slot = self.columns.slot_for_row(row_id)
                score = self._derived_score(slot, spec, mutable, z_stats)
                if score is not None:
                    scores[row_id] = score
                checkpoint.step()
            frozen = MappingProxyType(scores)
        checkpoint.force()
        status = DerivedMetricStatus(
            key=derived_metric_key(spec),
            display_name=spec.name,
            status="applied",
            score_scope="query_filtered",
            score_population_count=len(row_ids),
            valid_count=len(frozen),
            invalid_count=len(row_ids) - len(frozen),
            z_stats=MappingProxyType(z_stats),
        )
        if packed:
            self._last_scores = _ScoredPopulation(row_ids, mutable.dependency_stamp, spec, frozen, status)
        return frozen, status

    def _derived_z_stats(
        self,
        row_ids: Sequence[int],
        spec: DerivedMetricSpec,
        mutable: _MutableSnapshot,
        checkpoint: _CancellationCheckpoint,
    ) -> dict[str, DerivedMetricZStat]:
        keys = {term.key for term in spec.numeric_terms if term.z_normalize}

        def values(key: str) -> Iterator[float | None]:
            for row_id in row_ids:
                checkpoint.step()
                yield self._metric_value(self.columns.slot_for_row(row_id), key, mutable)

        return {key: stats for key in keys if (stats := z_score_stats(values(key))) is not None}

    def _derived_score(
        self,
        slot: int,
        spec: DerivedMetricSpec,
        mutable: _MutableSnapshot,
        z_stats: Mapping[str, DerivedMetricZStat],
    ) -> float | None:
        score = spec.intercept
        for term in spec.numeric_terms:
            value = self._metric_value(slot, term.key, mutable)
            if value is None:
                if term.missing == "invalid":
                    return None
                continue
            if term.z_normalize:
                stats = z_stats.get(term.key)
                value = stats.normalize(value) if stats else 0.0
            score += value * term.weight
        for term in spec.categorical_terms:
            if self.columns.categorical_value(slot, term.key) == term.value:
                score += term.weight
        return score if math.isfinite(score) else None

    def _metric_value(self, slot: int, key: str, mutable: _MutableSnapshot) -> float | None:
        dynamic = mutable.dynamic_metric_value(slot, key)
        return dynamic if dynamic is not None else self.columns.metric_value(slot, key)

    def _analysis_metric_value(
        self,
        analysis: TableFilterAnalysis,
        row_id: int,
        slot: int,
        key: str,
    ) -> float | None:
        if key == analysis.derived_metric_status.key:
            return analysis.derived_scores.get(row_id)
        return self._metric_value(slot, key, analysis._mutable)

    def _dimension_value(
        self,
        slot: int,
        axis: str,
        mutable: _MutableSnapshot,
    ) -> float | None:
        override = mutable.dimension_overrides[slot]
        if override is not None:
            return override[0] if axis == "width" else override[1]
        column = self.columns.widths if axis == "width" else self.columns.heights
        return column.value(slot)

    def _identity(self, row_id: int) -> str:
        return self.columns.stable_identities[self.columns.slot_for_row(row_id)]

    def _added_sort_key(self, row_id: int) -> tuple[float, str, str]:
        slot = self.columns.slot_for_row(row_id)
        added = self.columns.added_ms.value(slot) or 0.0
        name = self.columns.names[slot]
        identity = self.columns.stable_identities[slot]
        return added, name, identity

    def _descending_added_sort_key(
        self,
        row_id: int,
    ) -> tuple[float, DescendingTextSortKey, DescendingTextSortKey]:
        added, name, identity = self._added_sort_key(row_id)
        return -added, DescendingTextSortKey(name), DescendingTextSortKey(identity)


class _CancellationCheckpoint:
    def __init__(self, probe: CancellationProbe | None, clock: Callable[[], float]) -> None:
        self._probe = probe
        self._clock = clock
        self._rows = 0
        self._deadline = clock() + CHECKPOINT_SECONDS if probe is not None else 0.0

    def force(self) -> None:
        if self._probe is not None and self._probe():
            raise TableQueryCancelled("table query analysis cancelled")

    def collect(self, row_ids: Iterable[int]) -> tuple[int, ...]:
        if isinstance(row_ids, tuple) or self._probe is None:
            return tuple(row_ids)
        rows: list[int] = []
        for row in row_ids:
            rows.append(row)
            self.step()
        return tuple(rows)

    def step(self) -> None:
        if self._probe is None:
            return
        self._rows += 1
        now = self._clock()
        if self._rows < CHECKPOINT_ROWS and now < self._deadline:
            return
        self.force()
        self._rows = 0
        self._deadline = now + CHECKPOINT_SECONDS


def _canonical_path(path: str) -> str:
    normalized = normalize_item_path(path)
    return f"/{normalized}" if normalized else "/"


def _normalized_keys(keys: Iterable[str]) -> tuple[str, ...]:
    return tuple(dict.fromkeys(key.strip() for key in keys if isinstance(key, str) and key.strip()))


def _finite_or_nan(value: object) -> float:
    number = coerce_finite_metric_value(value)
    return number if number is not None else math.nan


def _finite_dimension(value: object) -> float | None:
    number = coerce_finite_metric_value(value)
    return number if number is not None and number > 0 else None


def _normalize_text(value: str | None) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    return text or None


def _sidecar_columns(
    store: TableColumnStore,
    slot: int,
    sidecar: SidecarState,
) -> tuple[int, str, tuple[str, ...], str, tuple[tuple[str, float], ...]]:
    star = normalize_rating(sidecar.get("star"))
    raw_notes = sidecar.get("notes", "")
    notes = raw_notes if isinstance(raw_notes, str) else ""
    raw_tags = sidecar.get("tags", [])
    tags = tuple(tag for tag in raw_tags if isinstance(tag, str)) if isinstance(raw_tags, list) else ()
    sidecar_source, sidecar_url = sidecar_source_fields(sidecar) if store.show_source else (None, None)
    row_source = store.sources[slot] if store.include_source_in_search else None
    row_url = store.urls[slot] if store.include_source_in_search else None
    search_source = " ".join(value for value in (row_source, sidecar_source) if value) or None
    search_url = " ".join(value for value in (row_url, sidecar_url) if value) or None
    search_text = build_search_haystack(
        logical_path=store.stable_identities[slot],
        name=store.names[slot],
        tags=tags,
        notes=notes,
        source=search_source,
        url=search_url,
        include_source_fields=store.include_source_in_search or bool(
            sidecar_source or sidecar_url
        ),
    )
    metrics = normalize_metric_mapping(sidecar.get("metrics")) or {}
    return _MISSING_STAR if star is None else star, notes, tags, search_text, tuple(sorted(metrics.items()))


def _changed_metric_keys(
    previous: list[tuple[tuple[str, float], ...]],
    current: list[tuple[tuple[str, float], ...]],
) -> set[str]:
    changed: set[str] = set()
    for before, after in zip(previous, current):
        if before == after:
            continue
        before_map = dict(before)
        after_map = dict(after)
        for key in before_map.keys() | after_map.keys():
            if before_map.get(key) != after_map.get(key):
                changed.add(key)
    return changed


def _metric_counts(rows: Iterable[tuple[tuple[str, float], ...]]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for metrics in rows:
        for key, _value in metrics:
            counts[key] = counts.get(key, 0) + 1
    return counts


def _dependency_requirements(
    spec: BrowseQuerySpec,
) -> tuple[bool, bool, bool, frozenset[str], bool]:
    manifest: QueryDependencyManifest = query_dependency_manifest(spec)
    star = "star" in manifest.fields
    text = bool(_normalize_text(spec.text_query)) or any(
        isinstance(clause, (NotesContainsFilter, NotesNotContainsFilter))
        for clause in normalize_filter_ast(spec.filters).and_clauses
    )
    dimensions = bool({"width", "height"} & manifest.fields)
    metric_keys = frozenset(key for key in manifest.metric_keys if not is_derived_metric_key(key))
    return star, text, dimensions, metric_keys, manifest.unknown


def _matches_text(search_text: str, query: str | None) -> bool:
    return query is None or query.lower() in search_text.lower()


def _prepare_date_bounds(
    filters: BrowseFilterAst,
) -> dict[DateRangeFilter, tuple[float | None, float | None] | None]:
    bounds: dict[DateRangeFilter, tuple[float | None, float | None] | None] = {}
    for clause in filters.and_clauses:
        if not isinstance(clause, DateRangeFilter) or clause in bounds:
            continue
        try:
            bounds[clause] = (
                parse_query_date_bound(clause.from_value, as_end=False),
                parse_query_date_bound(clause.to_value, as_end=True),
            )
        except (TypeError, ValueError):
            bounds[clause] = None
    return bounds


def _matches_date(
    value_ms: float | None,
    bounds: tuple[float | None, float | None] | None,
) -> bool:
    if value_ms is None or value_ms <= 0 or bounds is None:
        return False
    from_ms, to_ms = bounds
    return not (
        (from_ms is not None and value_ms < from_ms) or (to_ms is not None and value_ms > to_ms)
    )


def _matches_dimension(value: float | None, op: str, target: float) -> bool:
    if value is None or value <= 0:
        return False
    if op == "<":
        return value < target
    if op == "<=":
        return value <= target
    if op == ">":
        return value > target
    if op == ">=":
        return value >= target
    return True


def _random_key(seed: str, stable_identity: str) -> int:
    digest = hashlib.sha256(f"{seed}\0{stable_identity}".encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "big", signed=False)
