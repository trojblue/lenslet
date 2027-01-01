"""Immutable table columns, editable annotations and per-query snapshots."""

from __future__ import annotations

from array import array
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field, replace
from itertools import chain
import math
import struct
from threading import RLock
from types import MappingProxyType
from typing import Generic, TypeVar

import pyarrow as pa
import pyarrow.compute as pc

from ...browse.query import (
    BrowseQuerySpec,
    QueryDependencyManifest,
    is_derived_metric_key,
    query_dependency_manifest,
)
from ...browse.ratings import normalize_rating
from ...metrics import coerce_finite_metric_value, normalize_metric_mapping
from ..base import SidecarState
from ..sidecar_state import sidecar_version
from ..search_text import build_search_haystack, sidecar_source_fields
from ..source.paths import normalize_item_path
from . import query_numeric
from .categoricals import build_categorical_columns
from .pyarrow_runtime import numeric_buffer
from .row_store import TableRowStore, row_slot
from .schema import query_column_names


# Below a few hundred matches, building Arrow columns can cost more than a
# scalar scan. Keep ordinary narrow intervals on the columnar path.
PACKED_MIN_ROWS = 256
_POINTER_BYTES = struct.calcsize("P")
# Keep missing ratings distinct from explicit zero for annotation reads.
_MISSING_STAR = 6
_RATING_BUCKETS = bytes((*range(_MISSING_STAR), 0))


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

    def copy_values(self, slots: pa.Array | None = None) -> array[float]:
        source = self._values if slots is None else numeric_buffer(self.take(slots), "d")
        values = array("d")
        values.frombytes(source.cast("B"))
        return values

    def value(self, slot: int) -> float | None:
        value = self._values[slot]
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
    row_to_slot: memoryview | None = field(repr=False)
    _source_ids: pa.Array | None = field(repr=False)
    _path_to_row: Mapping[str, int] = field(repr=False)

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
        # The path index is built in accepted source order, including any gaps.
        row_ids = tuple(row_store.path_to_row.values())
        metric_names = normalized_keys(metric_keys)
        categorical_names = query_column_names(categorical_keys)
        # A complete scan is in source order, so the Arrow columns already align.
        selected_rows = None if len(row_ids) == row_store.row_count else row_ids
        packed = query_numeric.source_columns(metric_columns, metric_names, selected_rows)
        metric_buffers = {} if packed is not None else {
            key: array("d", [math.nan]) * len(row_ids)
            for key in metric_names
        }
        # Row-store tuples are already immutable and in gallery slot order.
        # URL clauses need source fields even when text search omits them.
        paths, names = row_store.paths, row_store.names
        normalized = tuple(map(normalize_item_path, paths))
        # Skipped source rows change slots, never the physical IDs kept by the path index.
        path_to_row = row_store.path_to_row
        if normalized != paths:
            path_to_row = dict(zip(normalized, row_ids, strict=True))
        sources = row_store.sources if show_source else (None,) * len(row_ids)
        urls = row_store.urls if show_source else (None,) * len(row_ids)
        identities: list[str] = []
        search_text: list[str] = []
        added_ms = array("d")
        widths = array("d")
        heights = array("d")

        for slot, row_id in enumerate(row_ids):
            canonical = "/" + normalized[slot]
            identities.append(canonical)
            width, height = row_store.dimensions_for_row(row_id)
            mtime = row_store.mtimes[slot]
            added_ms.append(mtime * 1000.0 if math.isfinite(mtime) and mtime > 0 else 0.0)
            widths.append(_finite_or_nan(width))
            heights.append(_finite_or_nan(height))
            search_text.append(
                build_search_haystack(
                    logical_path=normalized[slot],
                    name=names[slot],
                    tags=(),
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
        references = (paths, identities, names, sources, urls, search_text, row_ids, *categorical_columns.values())
        reference_slots = sum(map(len, references))
        numeric_nbytes = sum(len(values) * values.itemsize for values in (added_ms, widths, heights))
        numeric_nbytes += sum(column.nbytes for column in numeric_columns.values())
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
            row_to_slot=row_store.row_to_slot,
            _source_ids=query_numeric.slots_for(row_ids) if row_store.row_to_slot is not None else None,
            _path_to_row=MappingProxyType(path_to_row),
        )

    def slot_for_row(self, row_id: int) -> int:
        slot = row_slot(row_id, self.row_to_slot, len(self.row_ids))
        if slot is None:
            raise KeyError(f"unknown table row ID: {row_id}")
        return slot

    def scan_slots(self, rows: Sequence[int], slots: pa.Array | None) -> Iterable[int]:
        if slots is not None:
            return query_numeric.unpack(slots)
        # In a dense table each source row is already its own slot.
        if self.row_to_slot is None and rows and min(rows) >= 0 and max(rows) < len(self.row_ids):
            return rows
        return map(self.slot_for_row, rows)

    def slots_for_rows(self, rows: Sequence[int]) -> pa.Array | None:
        if len(rows) < PACKED_MIN_ROWS:
            return None
        ids = query_numeric.slots_for(rows)
        if self.row_to_slot is None:
            return ids
        # Translate source IDs in one gather. Reject a missing row before its
        # sentinel can become a valid negative Python index.
        lookup = query_numeric.int64_values(self.row_to_slot)
        try:
            slots = pc.take(lookup, ids)
        except pa.ArrowIndexError as exc:
            raise KeyError("unknown table row ID") from exc
        if pc.min(slots).as_py() < 0:
            raise KeyError("unknown table row ID")
        return slots

    def source_rows(self, slots: pa.Array) -> memoryview:
        # Source row IDs equal gallery slots unless ingestion skipped images.
        rows = slots if self._source_ids is None else pc.take(self._source_ids, slots)
        return query_numeric.unpack(rows)

    def slot_for_path(self, path: str) -> int | None:
        row = self._path_to_row.get(normalize_item_path(path))
        return row if row is None or self.row_to_slot is None else self.row_to_slot[row]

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


# A filter cache holds multiple revisions. Copy only the edited page
# so older queries can retain a consistent view without pinning every row.
_PAGE_ROWS = 1024
_Value = TypeVar("_Value")
_MetricValues = tuple[tuple[str, float], ...]
_Dimensions = tuple[float | None, float | None]


@dataclass(frozen=True, slots=True)
class _ColumnView(Generic[_Value]):
    pages: tuple[MappingProxyType[int, _Value], ...]
    default: _Value
    size: int = 0
    identity: object = field(default_factory=object, compare=False, repr=False)

    def entries(self) -> Iterator[tuple[int, _Value]]:
        return chain.from_iterable(page.items() for page in self.pages)

    def use_source_order(self, count: int, population: int) -> bool:
        # A sequential walk through the edits costs about half as much per
        # row as finding each selected slot. Avoid copying a large source
        # for a small folder, even if it only has a handful of overrides.
        return query_numeric.use_dense_column(count, population) and self.size <= 2 * count

    def selected(self, slots: pa.Array | None) -> Iterator[tuple[int, _Value]]:
        if slots is None:
            return self.entries()
        pages, default = self.pages, self.default
        return enumerate(pages[i // _PAGE_ROWS].get(i, default) for i in query_numeric.unpack(slots))

    def at(self, slot: int) -> _Value:
        if not self.size:
            return self.default
        return self.pages[slot // _PAGE_ROWS].get(slot, self.default)

    def reader(self, count: int) -> Callable[[int], _Value]:
        # Only flatten a column for a broad scan. A small folder can read
        # a few positions directly without touching the rest of the gallery.
        if not query_numeric.use_dense_column(count, _PAGE_ROWS * len(self.pages)):
            return self.at
        flat = [self.default] * (_PAGE_ROWS * len(self.pages))
        for slot, value in self.entries():
            flat[slot] = value
        return flat.__getitem__


class _ColumnBatch(Generic[_Value]):
    """Build replacement pages privately before publishing any of them."""

    def __init__(self, view: _ColumnView[_Value]) -> None:
        self.default = view.default
        self._pages: list[dict[int, _Value]] = [{} for _ in view.pages]

    def __setitem__(self, slot: int, value: _Value) -> None:
        page = self._pages[slot // _PAGE_ROWS]
        if value == self.default:
            page.pop(slot, None)
        else:
            page[slot] = value

    def finish(self) -> _ColumnView[_Value]:
        pages, self._pages = self._pages, []
        return _ColumnView(tuple(map(MappingProxyType, pages)), self.default, sum(map(len, pages)))


class _PagedColumn(Generic[_Value]):
    """Publish new immutable pages under the owning table's write lock."""

    def __init__(self, count: int, default: _Value) -> None:
        pages = (MappingProxyType({}),) * ((count + _PAGE_ROWS - 1) // _PAGE_ROWS)
        self.view = _ColumnView(pages, default)

    def update(self, slot: int, value: _Value) -> bool:
        if self.view.at(slot) == value:
            return False
        page = slot // _PAGE_ROWS
        pages = self.view.pages
        changed = pages[page].copy()
        if value == self.view.default:
            del changed[slot]
        else:
            changed[slot] = value
        current = pages[:page] + (MappingProxyType(changed),) + pages[page + 1:]
        size = self.view.size + len(changed) - len(pages[page])
        self.view = _ColumnView(current, self.view.default, size)
        return True

    def replace(self, batch: _ColumnBatch[_Value]) -> bool:
        view = batch.finish()
        if self.view == view:
            return False
        self.view = view
        return True


@dataclass(frozen=True, slots=True)
class MutableSnapshot:
    versions: _ColumnView[int]
    stars: bytes
    notes: _ColumnView[str]
    tags: _ColumnView[tuple[str, ...]]
    search_overrides: _ColumnView[str | None]
    dimension_overrides: _ColumnView[_Dimensions | None]
    dynamic_metrics: _ColumnView[_MetricValues]
    available_metric_keys: frozenset[str]
    dynamic_keys: frozenset[str]
    generation: int
    dependency_stamp: TableDependencyStamp

    def sidecar(self, slot: int) -> SidecarState:
        return {
            "version": self.versions.at(slot),
            "star": self.star(slot),
            "notes": self.notes.at(slot),
            "tags": list(self.tags.at(slot)),
        }

    def star(self, slot: int) -> int | None:
        value = self.stars[slot]
        return None if value == _MISSING_STAR else value

    def rating_buckets(self, slots: pa.Array) -> pa.Array:
        selected = pc.take(query_numeric.byte_values(self.stars), slots)
        return pc.take(query_numeric.byte_values(_RATING_BUCKETS), selected)

    def dimension_values(
        self, columns: TableColumnStore, axis: int, slots: pa.Array, step: Callable[[], None] | None,
    ) -> pa.Array:
        source = columns.widths if axis == 0 else columns.heights
        if not self.dimension_overrides.size:
            return source.take(slots)
        # A thumbnail may have corrected a missing or inaccurate source size.
        edits = self.dimension_overrides
        selection = None if edits.use_source_order(len(slots), len(columns.row_ids)) else slots
        values = source.copy_values(selection)
        for i, dims in edits.selected(selection):
            if step is not None:
                step()
            if dims is not None:
                values[i] = dims[axis] or math.nan
        result = query_numeric.float_values(values)
        return result if selection is not None else pc.take(result, slots)

    def dynamic_metric_value(self, slot: int, key: str) -> float | None:
        for candidate, value in self.dynamic_metrics.at(slot):
            if candidate == key:
                return value
        return None


class MutableColumns:
    def __init__(self, store: TableColumnStore) -> None:
        self._store = store
        self._lock = RLock()
        count = len(store.row_ids)
        self._versions = _PagedColumn(count, 1)
        self._stars = bytearray([_MISSING_STAR]) * count
        self._notes = _PagedColumn(count, "")
        self._tags = _PagedColumn[tuple[str, ...]](count, ())
        # Avoid retaining every long source string again on each note edit.
        self._search_overrides = _PagedColumn[str | None](count, None)
        self._dimension_overrides = _PagedColumn[_Dimensions | None](count, None)
        self._dynamic_metrics = _PagedColumn[_MetricValues](count, ())
        self._dynamic_metric_counts: dict[str, int] = {}
        self._star_generation = 0
        self._text_generation = 0
        self._dimension_generation = 0
        self._metric_generations: dict[str, int] = {}
        self._mutation_generation = 0
        self._snapshot: MutableSnapshot | None = None

    def update(self, path: str, sidecar: SidecarState) -> bool:
        slot = self._store.slot_for_path(path)
        if slot is None:
            return False
        star, notes, tags, search_text, metrics = _sidecar_columns(self._store, slot, sidecar)
        with self._lock:
            changed = self._versions.update(slot, sidecar_version(sidecar))
            if self._stars[slot] != star:
                self._stars[slot] = star
                self._star_generation += 1
                changed = True
            text_changes = (
                self._notes.update(slot, notes),
                self._tags.update(slot, tags),
                self._search_overrides.update(slot, search_text),
            )
            if any(text_changes):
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
            if self._dimension_overrides.update(slot, override):
                self._dimension_generation += 1
                self._mutation_generation += 1
                self._snapshot = None
        return True

    def replace(self, sidecars: Mapping[str, SidecarState]) -> None:
        count = len(self._store.row_ids)
        versions = _ColumnBatch(self._versions.view)
        stars = bytearray([_MISSING_STAR]) * count
        notes = _ColumnBatch(self._notes.view)
        tags = _ColumnBatch(self._tags.view)
        search_text = _ColumnBatch(self._search_overrides.view)
        metrics = _ColumnBatch(self._dynamic_metrics.view)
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
            versions_changed = self._versions.replace(versions)
            star_changed = stars != self._stars
            if star_changed:
                self._stars = stars
                self._star_generation += 1
            text_changed = any((
                self._notes.replace(notes),
                self._tags.replace(tags),
                self._search_overrides.replace(search_text),
            ))
            if text_changed:
                self._text_generation += 1
            previous = self._dynamic_metrics.view
            metrics_changed = self._dynamic_metrics.replace(metrics)
            if metrics_changed:
                current = self._dynamic_metrics.view
                self._dynamic_metric_counts = _metric_counts(value for _, value in current.entries())
                for key in _changed_metric_keys(previous, current):
                    self._metric_generations[key] = self._metric_generations.get(key, 0) + 1
            if star_changed or text_changed or metrics_changed or versions_changed:
                self._mutation_generation += 1
                self._snapshot = None

    def snapshot(self, spec: BrowseQuerySpec) -> MutableSnapshot:
        manifest = query_dependency_manifest(spec)
        with self._lock:
            stamp = self._dependency_stamp_locked(manifest)
            # Read all columns under one lock. A rating must not
            # copy every note or rescan sparse metrics in the gallery.
            if self._snapshot is not None:
                if self._snapshot.dependency_stamp == stamp:
                    return self._snapshot
                return replace(self._snapshot, dependency_stamp=stamp)
            self._snapshot = MutableSnapshot(
                versions=self._versions.view,
                stars=bytes(self._stars),
                notes=self._notes.view,
                tags=self._tags.view,
                search_overrides=self._search_overrides.view,
                dimension_overrides=self._dimension_overrides.view,
                dynamic_metrics=self._dynamic_metrics.view,
                dynamic_keys=frozenset(self._dynamic_metric_counts),
                generation=self._mutation_generation,
                available_metric_keys=frozenset(
                    (*self._store.metrics.keys(), *self._dynamic_metric_counts.keys())
                ),
                dependency_stamp=stamp,
            )
            return self._snapshot

    def available_metric_keys(self) -> tuple[str, ...]:
        with self._lock:
            return tuple(sorted({
                *self._store.metrics.keys(),
                *self._dynamic_metric_counts.keys(),
            }))

    def dependency_stamp(self, spec: BrowseQuerySpec) -> TableDependencyStamp:
        manifest = query_dependency_manifest(spec)
        with self._lock:
            return self._dependency_stamp_locked(manifest)

    def _dependency_stamp_locked(self, manifest: QueryDependencyManifest) -> TableDependencyStamp:
        return TableDependencyStamp(
            source_generation=self._store.source_generation,
            star_generation=self._star_generation if "star" in manifest.fields else 0,
            text_generation=self._text_generation if "notes" in manifest.fields else 0,
            dimension_generation=self._dimension_generation if {"width", "height"} & manifest.fields else 0,
            # A static sort column cannot invalidate filter membership. Track
            # only keys with real edits, including a cleared metric override.
            metric_generations=tuple(
                (key, self._metric_generations[key])
                for key in sorted(manifest.metric_keys)
                if key in self._metric_generations and not is_derived_metric_key(key)
            ),
            unknown_generation=self._mutation_generation if manifest.unknown else 0,
        )

    def _replace_row_metrics(
        self,
        slot: int,
        metrics: _MetricValues,
    ) -> bool:
        previous = self._dynamic_metrics.view.at(slot)
        if not self._dynamic_metrics.update(slot, metrics):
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
        return True


def normalized_keys(keys: Iterable[str]) -> tuple[str, ...]:
    return tuple(dict.fromkeys(key.strip() for key in keys if isinstance(key, str) and key.strip()))


def _finite_or_nan(value: object) -> float:
    number = coerce_finite_metric_value(value)
    return number if number is not None else math.nan


def _finite_dimension(value: object) -> float | None:
    number = coerce_finite_metric_value(value)
    return number if number is not None and number > 0 else None


def _sidecar_columns(
    store: TableColumnStore,
    slot: int,
    sidecar: SidecarState,
) -> tuple[int, str, tuple[str, ...], str | None, tuple[tuple[str, float], ...]]:
    star = normalize_rating(sidecar.get("star"))
    raw_notes = sidecar.get("notes", "")
    notes = raw_notes if isinstance(raw_notes, str) else ""
    raw_tags = sidecar.get("tags", [])
    tags = tuple(tag for tag in raw_tags if isinstance(tag, str)) if isinstance(raw_tags, list) else ()
    sidecar_source, sidecar_url = sidecar_source_fields(sidecar) if store.show_source else (None, None)
    metrics = tuple(sorted((normalize_metric_mapping(sidecar.get("metrics")) or {}).items()))
    rating = _MISSING_STAR if star is None else star
    if not (tags or notes or sidecar_source or sidecar_url):
        return rating, notes, tags, None, metrics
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
    return rating, notes, tags, search_text, metrics


def _changed_metric_keys(
    previous: _ColumnView[_MetricValues], current: _ColumnView[_MetricValues],
) -> set[str]:
    changed: set[str] = set()
    for before, after in zip(previous.pages, current.pages, strict=True):
        if before == after:
            continue
        for slot in before.keys() | after.keys():
            old, new = dict(before.get(slot, ())), dict(after.get(slot, ()))
            changed.update(key for key in old.keys() | new.keys() if old.get(key) != new.get(key))
    return changed


def _metric_counts(rows: Iterable[_MetricValues]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for metrics in rows:
        for key, _value in metrics:
            counts[key] = counts.get(key, 0) + 1
    return counts
