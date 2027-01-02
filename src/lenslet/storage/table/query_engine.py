from __future__ import annotations

from array import array
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field, replace
import hashlib
import math
from time import monotonic
from types import MappingProxyType
from typing import NamedTuple, Protocol

import pyarrow as pa
import pyarrow.compute as pc

from ...browse.names import sort_by_filename
from ...browse.query import (
    BrowseFilterAst,
    BrowseFilterClause,
    BrowseQuerySpec,
    BrowseSortSpec,
    BrowseWindowProjection,
    CategoricalInFilter,
    DateRangeFilter,
    DescendingTextSortKey,
    DimensionFilter,
    MetricFilter,
    MetricSortSpec,
    OrderEdit,
    ScalarFilter,
    SortTerm,
    StarsFilter,
    WidthCompareFilter,
    browse_filter_query_key,
    browse_order_key,
    browse_order_query_key,
    compile_filters,
    missing_fields_available,
    parse_query_date_bound,
    random_order_key,
    sort_by_terms,
    sort_terms,
    validate_sort_metrics,
)
from ...browse.ratings import rating_counts
from ...browse.windows import nearest_metric_index, selected_window_positions
from ...metrics import (
    DerivedMetricSpec,
    DerivedMetricStatus,
    DerivedMetricZStat,
    HistogramDomain,
    MetricHistogram,
    applied_derived_metric,
    derived_metric_score,
    histogram_summary,
    is_derived_metric_key,
    prepare_derived_metric,
    z_score_stats,
)
from ..base import SidecarState
from . import query_numeric
from .query_columns import (
    PACKED_MIN_ROWS,
    MutableColumns,
    MutableSnapshot,
    TableColumnStore,
    TableDependencyStamp,
    normalized_keys,
)
from .query_distributions import DistributionIndex
from .row_store import TableRowStore, TableRowViewItem


_MAX_HISTOGRAMS = 256
# Once a scope has paid for Arrow slots, keep them through narrower filters.
_PACKED_MIN_RESULT = PACKED_MIN_ROWS // 2
CHECKPOINT_ROWS = 256
CHECKPOINT_SECONDS = 0.025


class CancellationProbe(Protocol):
    def __call__(self) -> bool: ...


class TableQueryCancelled(RuntimeError):
    """Raised when columnar analysis no longer has a live subscriber."""


class TableQueryStale(RuntimeError):
    """Raised when mutable dependencies change before analysis captures its snapshot."""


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
    _mutable: MutableSnapshot = field(repr=False, compare=False)
    _selection: query_numeric.RowSelection | None = field(repr=False, compare=False)
    _population: object = field(default_factory=object, repr=False, compare=False)

    @property
    def _slots(self) -> pa.Array | None:
        return self._selection.slots if self._selection is not None else None

    def order_key(self, sort: BrowseSortSpec, semantic_key: str) -> TableOrderKey:
        # Counts and visible stars use the fresh snapshot. Only a rating sort
        # (including a tie breaker) can move rows within the same population.
        generation = self.dependency_stamp.star_generation
        if generation and not any(term.kind == "builtin" and term.key == "rating" for term in sort_terms(sort)):
            generation = 0
        return TableOrderKey(self.key, semantic_key, generation)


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
    metric_generations: tuple[tuple[str, int], ...]
    spec: DerivedMetricSpec
    scores: Mapping[int, float]
    status: DerivedMetricStatus

    def unchanged_stats(self, generations: tuple[tuple[str, int], ...]) -> Mapping[str, DerivedMetricZStat]:
        if generations == self.metric_generations:
            return self.status.z_stats
        previous, current = dict(self.metric_generations), dict(generations)
        return {
            key: stats for key, stats in self.status.z_stats.items()
            if previous.get(key) == current.get(key)
        }


class _SourceOrder(NamedTuple):
    sort: BrowseSortSpec
    edits: object | None
    slots: pa.Array


class _EditedColumn(NamedTuple):
    revision: object
    key: str | int
    slots: pa.Array | None
    values: pa.Array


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
        self._mutable = MutableColumns(columns)
        self._clock = clock
        self._name_ranks: dict[str, pa.Array] = {}
        self._last_scope: _ScopeRows | None = None
        self._source_order: _SourceOrder | None = None
        self._last_scores: _ScoredPopulation | None = None
        # Keep four edited fields at 250k rows. Limit double buffers to
        # 8 MiB, or one column if the source is larger than that.
        self._edited_limit = max(1, min(4, (1 << 20) // max(1, len(columns.row_ids))))
        self._edited_columns: tuple[_EditedColumn, ...] = ()
        self._distributions = DistributionIndex(columns)
        self._histograms: dict[tuple[object, object, str, int, HistogramDomain | None], MetricHistogram] = {}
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

    def update_dimensions(self, row: int, dimensions: tuple[int, int]) -> None:
        self._mutable.update_dimensions(row, dimensions)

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
        return analysis.order_key(spec.sort, browse_order_query_key(spec))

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
            metric_keys=normalized_keys(metric_keys),
            categorical_keys=normalized_keys(categorical_keys),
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

    def project_rows(
        self,
        store: TableRowStore,
        analysis: TableFilterAnalysis,
        rows: Iterable[int],
        projection: BrowseWindowProjection,
    ) -> Iterator[TableRowViewItem]:
        """Resolve the requested columns once and stream rows from the selecting snapshot."""
        columns = self.columns
        mutable = analysis._mutable
        keys = projection.metric_keys
        metrics = [(key, columns.metrics[key]) for key in keys if key in columns.metrics]
        categories = [
            (key, columns.categoricals[key]) for key in projection.categorical_keys if key in columns.categoricals
        ]
        derived = analysis.derived_metric_status.key in keys
        for row_id in rows:
            slot = columns.slot_for_row(row_id)
            width, height = mutable.dimension_overrides.at(slot) or (
                columns.widths.value(slot), columns.heights.value(slot),
            )
            item = store.materialize_item(
                row_id,
                dimensions=(int(width or 0), int(height or 0)),
                sidecar_snapshot=mutable.sidecar(slot),
            )
            overrides = mutable.dynamic_metrics.at(slot)
            if overrides or derived:
                item.metrics = {
                    key: value for key in keys
                    if (value := self._analysis_metric_value(analysis, row_id, slot, key)) is not None
                }
                if overrides:
                    edited = {key for key, _ in overrides}
                    item.mutable_metric_keys = tuple(key for key in keys if key in edited)
            else:
                item.metrics = {
                    key: value for key, column in metrics if (value := column.value(slot)) is not None
                }
            for key, column in categories:
                if (label := column[slot]) is not None:
                    item.categoricals[key] = label
            yield item

    def project_sidecar(
        self,
        analysis: TableFilterAnalysis,
        row_id: int,
    ) -> SidecarState:
        return analysis._mutable.sidecar(self.columns.slot_for_row(row_id))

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
        return self._distributions.category_counts(key, analysis._selection, self._analysis_slots(analysis), values)

    def _rank_source(self, count: int) -> bool:
        # Ranking sibling folders costs more than the sort on a short visit.
        total = len(self.columns.row_ids)
        return count == total or (count >= 512 and query_numeric.use_dense_column(count, total))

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
        dense = slots is None or self._rank_source(len(slots))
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

    def _column_values(
        self, slots: pa.Array | None, key: str | int, mutable: MutableSnapshot,
        check: Callable[[], None] | None = None,
    ) -> pa.Array:
        """Read a numeric field or dimension axis, in source or selected order."""
        population = len(self.columns.row_ids)
        count = population if slots is None else len(slots)
        if isinstance(key, int):
            column = self.columns.widths if key == 0 else self.columns.heights
            edits = mutable.dimension_overrides
            if not edits.size:
                return column.take(slots)
        else:
            column = self.columns.metrics.get(key)
            if key not in mutable.dynamic_keys:
                return column.take(slots) if column else query_numeric.float_values(array("d", [math.nan]) * count)
            edits = mutable.dynamic_metrics

        recent = self._edited_columns
        for prior in recent:
            if prior.revision is not edits.identity or prior.key != key:
                continue
            if prior.slots is slots:
                return prior.values
            if prior.slots is None and slots is not None:
                return pc.take(prior.values, slots)

        # Patch in source order for a broad query with sparse changes.
        # For a narrow folder, visit only the slots in the selection.
        selected = None if slots is None or edits.use_source_order(count, population) else slots
        size = population if selected is None else count
        values = column.copy_values(selected) if column else array("d", [math.nan]) * size
        if isinstance(key, int):
            for index, dims in mutable.dimension_overrides.selected(selected):
                if check is not None:
                    check()
                if dims is not None:
                    values[index] = dims[key] or math.nan
        else:
            remaining = 0
            for index, entries in mutable.dynamic_metrics.selected(selected):
                if check is not None:
                    if not remaining:
                        check()
                        remaining = CHECKPOINT_ROWS
                    remaining -= 1
                for candidate, value in entries:
                    if candidate == key:
                        values[index] = value
                        break
        result = query_numeric.float_values(values)
        # Publish a complete snapshot. Concurrent requests may replace
        # entries but cannot change a reader's values or slot order.
        current = _EditedColumn(edits.identity, key, selected, result)
        revisions = (mutable.dimension_overrides.identity, mutable.dynamic_metrics.identity)
        others = (item for item in recent if item.key != key and item.revision in revisions)
        self._edited_columns = (current, *others)[:self._edited_limit]
        return pc.take(result, slots) if selected is None and slots is not None else result

    def _numeric_values(
        self, analysis: TableFilterAnalysis, key: str, check: Callable[[], None] | None = None,
    ) -> pa.Array:
        assert analysis._slots is not None
        if key == analysis.derived_metric_status.key:
            scores = analysis.derived_scores
            if isinstance(scores, query_numeric.ScoreColumn):
                return scores.take(analysis._slots)
            return query_numeric.float_values(array("d", (scores.get(row, math.nan) for row in analysis.row_ids)))
        return self._column_values(analysis._slots, key, analysis._mutable, check)

    def metric_histogram(
        self, analysis: TableFilterAnalysis, key: str, bins: int, domain: HistogramDomain | None,
    ) -> MetricHistogram | None:
        if analysis._slots is None:
            return histogram_summary(list(self.iter_metric_values(analysis, key)), bins, domain=domain)
        # The population changes when an edit affects membership. A metric
        # override can also change the values of a projection-only field.
        source = (
            key in self.columns.metrics and key not in analysis._mutable.dynamic_keys
            and key != analysis.derived_metric_status.key
        )
        revision = None if source else analysis._mutable.dynamic_metrics.identity
        cache_key = (analysis._population, revision, key, bins, domain)
        summary = self._histograms.get(cache_key)
        if summary is None:
            summary = self._distributions.histogram(
                key, bins, domain, analysis._selection if source else None, lambda: self._numeric_values(analysis, key),
            )
            if summary is None:
                return None
            if len(self._histograms) >= _MAX_HISTOGRAMS:
                self._histograms.clear()
            self._histograms[cache_key] = summary
        return {**summary, "bins": summary["bins"].copy()}

    def _scope_mask(
        self, slots: pa.Array, clause: BrowseFilterClause, mutable: MutableSnapshot,
        checkpoint: _CancellationCheckpoint,
    ) -> pa.Array | None:
        if isinstance(clause, CategoricalInFilter):
            checkpoint.force()
            return self._distributions.category_mask(slots, clause.key, clause.values)
        if isinstance(clause, DimensionFilter):
            checkpoint.force()
            axis = 0 if isinstance(clause, WidthCompareFilter) else 1
            values = self._column_values(slots, axis, mutable, checkpoint.scan_step)
            return query_numeric.dimension_mask(values, clause)
        if isinstance(clause, DateRangeFilter):
            checkpoint.force()
            try:
                lower = parse_query_date_bound(clause.from_value, as_end=False)
                upper = parse_query_date_bound(clause.to_value, as_end=True)
            except (TypeError, ValueError):
                return pa.nulls(len(slots), type=pa.bool_())
            return query_numeric.date_mask(self.columns.added_ms.take(slots), lower, upper)
        return None

    def _scope_rows(
        self, rows: tuple[int, ...], filters: BrowseFilterAst, text_query: str | None,
        mutable: MutableSnapshot, checkpoint: _CancellationCheckpoint,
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
                mask = self._scope_mask(slots, clause, mutable, checkpoint)
                if mask is None:
                    remaining.append(clause)
                else:
                    slots = query_numeric.filter_slots(slots, mask)
            if len(remaining) != len(filters.and_clauses):
                selected = self.columns.source_rows(slots)
                if len(slots) < _PACKED_MIN_RESULT:
                    selected, slots = tuple(selected), None
                filters = BrowseFilterAst(tuple(remaining))
        if filters.and_clauses or text_query is not None:
            selected, slots = self._scan_rows(selected, slots, filters, mutable, checkpoint, text_query=text_query)
        scope = _ScopeRows(key, source_slots, selected, slots, query_numeric.contiguous_start(slots))
        if source_slots is not None:
            self._last_scope = scope
        return scope

    def _source_ranges(
        self, slots: pa.Array, start: int | None, clauses: tuple[BrowseFilterClause, ...],
        mutable: MutableSnapshot, checkpoint: _CancellationCheckpoint,
    ) -> tuple[pa.Array, tuple[BrowseFilterClause, ...]]:
        # Combine bitmaps in source order before gathering any rows.
        # Only the final bitmap has to follow a reordered folder traversal.
        combined = None
        used = 0
        for clause in clauses:
            if not isinstance(clause, MetricFilter) or clause.key not in mutable.available_metric_keys:
                break
            if clause.key in mutable.dynamic_keys and not mutable.dynamic_metrics.use_source_order(
                len(slots), len(self.columns.row_ids),
            ):
                break
            checkpoint.force()
            values = self._column_values(None, clause.key, mutable, checkpoint.force)
            if start is not None:
                values = values.slice(start, len(slots))
            mask = query_numeric.metric_mask(values, clause)
            combined = mask if combined is None else pc.and_(combined, mask)
            used += 1
            # A selective first clause can leave only a handful of matches.
            if used < len(clauses) and pc.sum(combined).as_py() * 8 < len(combined):
                break
        if combined is None:
            return slots, clauses
        if start is None:
            combined = pc.take(combined, slots)
        return query_numeric.filter_slots(slots, combined), clauses[used:]

    def _select_rows(
        self,
        rows: Sequence[int],
        slots: pa.Array | None,
        filters: BrowseFilterAst,
        mutable: MutableSnapshot,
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
            return self._scan_rows(rows, slots, filters, mutable, checkpoint, scores=scores, score_key=score_key)
        clauses = filters.and_clauses
        if scores is None and (start is not None or 2 * len(slots) >= len(self.columns.row_ids)):
            slots, clauses = self._source_ranges(slots, start, clauses, mutable, checkpoint)
        for clause in clauses:
            checkpoint.force()
            if not len(slots):
                return (), None
            if isinstance(clause, StarsFilter):
                slots = query_numeric.filter_ratings(slots, mutable.rating_buckets(slots), clause)
                continue
            assert isinstance(clause, MetricFilter)
            if scores is None:
                values = self._column_values(slots, clause.key, mutable, checkpoint.force)
            elif clause.key == score_key:
                values = scores.take(slots)
            else:
                return (), None
            slots = query_numeric.filter_slots(slots, query_numeric.metric_mask(values, clause))
        if len(slots) < _PACKED_MIN_RESULT:
            return tuple(self.columns.source_rows(slots)), None
        return self.columns.source_rows(slots), slots

    def _scan_rows(
        self, rows: Sequence[int], slots: pa.Array | None, filters: BrowseFilterAst,
        mutable: MutableSnapshot, checkpoint: _CancellationCheckpoint, *, text_query: str | None = None,
        scores: Mapping[int, float] | None = None, score_key: str | None = None,
    ) -> tuple[Sequence[int], pa.Array | None]:
        matches = (
            self._matches_filters(filters, mutable, scores, score_key, len(rows)) if filters.and_clauses else None
        )
        needle = text_query.lower() if text_query else None
        static = self.columns.static_search_text
        overrides = mutable.search_overrides.reader(len(rows) if needle else 0)
        # The scope already mapped source rows to gallery slots. Keep that
        # representation through the scan, including categories and scores.
        candidates = self.columns.scan_slots(rows, slots)
        step = checkpoint.scan_step
        kept = array("q")
        for slot in candidates:
            if step is not None:
                step()
            if needle and needle not in (overrides(slot) or static[slot]):
                continue
            if matches is None or matches(slot):
                kept.append(slot)
        if len(kept) == len(rows):
            return rows, slots
        if slots is None or len(kept) < _PACKED_MIN_RESULT:
            return tuple(map(self.columns.row_ids.__getitem__, kept)), None
        selected = query_numeric.int64_values(kept)
        return self.columns.source_rows(selected), selected

    @staticmethod
    def _partition_filters(
        filters: BrowseFilterAst,
    ) -> tuple[BrowseFilterAst, BrowseFilterAst, BrowseFilterAst]:
        # Keep the stable scope separate from interactive ranges. A score
        # condition is applied only after the population has been measured.
        if not filters.and_clauses:
            return filters, filters, filters
        fixed, ranges, derived = [], [], []
        for clause in filters.and_clauses:
            if isinstance(clause, MetricFilter) and is_derived_metric_key(clause.key):
                derived.append(clause)
            elif isinstance(clause, (MetricFilter, StarsFilter)):
                ranges.append(clause)
            else:
                fixed.append(clause)
        return BrowseFilterAst(tuple(fixed)), BrowseFilterAst(tuple(ranges)), BrowseFilterAst(tuple(derived))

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
        mutable = self._mutable.snapshot(spec)
        key = self._filter_key(spec, mutable.dependency_stamp)
        if expected_key is not None and key != expected_key:
            raise TableQueryStale("table query dependencies changed")
        conditions, ranges, derived_filters = self._partition_filters(spec.filters)
        scope = self._scope_rows(
            checkpoint.collect(row_ids), conditions, spec.text_query, mutable, checkpoint,
        )
        base_filtered, slots = self._select_rows(
            scope.rows, scope.slots, ranges, mutable, checkpoint, start=scope.contiguous_start,
        )
        derived_scores: Mapping[int, float] = MappingProxyType({})
        derived_status = DerivedMetricStatus()
        if spec.derived_metric is not None:
            prepared = prepare_derived_metric(
                spec.derived_metric, len(base_filtered),
                metric_keys=mutable.available_metric_keys,
                categorical_keys=self.columns.categoricals,
            )
            if isinstance(prepared, DerivedMetricStatus):
                derived_status = prepared
            else:
                derived_scores, derived_status = self._score_population(
                    base_filtered, slots, prepared, mutable, checkpoint,
                )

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
        # Calculated scores depend on the population. A manual override
        # can keep its order through interval changes until the next edit.
        reusable = query_numeric.use_dense_column(len(slots), population)
        edits = None
        for term in terms:
            if term.kind == "builtin":
                reusable &= term.key == "added"
            elif is_derived_metric_key(term.key):
                reusable = False
            elif term.key in analysis._mutable.dynamic_keys:
                edits = analysis._mutable.dynamic_metrics.identity
        prior = self._source_order
        if (
            reusable and prior is not None and prior.sort == sort and prior.edits is edits
            and len(slots) <= len(prior.slots)
        ):
            # Tightening an interval can reuse a partial order. Widening or
            # shifting it can introduce new rows, even with the same count.
            matched = selection.restrict_order(prior.slots)
            if len(matched) == len(slots):
                return self.columns.source_rows(matched)

        # Sorting a narrow selection should never require sorting the table.
        full = reusable and edits is None and 2 * len(slots) >= population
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
            self._source_order = _SourceOrder(sort, edits, order)
        if full:
            order = selection.restrict_order(order)
        return self.columns.source_rows(order)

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
        order_key = analysis.order_key(sort, browse_order_key(analysis.key.semantic_key, sort, random_seed))
        if key is not None and key != order_key:
            raise TableQueryStale("table order changed")
        rows = analysis.row_ids
        numeric = isinstance(sort, MetricSortSpec) or sort.key == "rating"
        ordered: list[int] | memoryview
        if analysis._slots is not None and (numeric or sort.key == "added"):
            ordered = self._packed_order(analysis, sort, checkpoint)
        elif sort.key == "name" and (
            analysis._slots is None or ("natural" not in self._name_ranks and not self._rank_source(len(rows)))
        ):
            paths = self.columns.stable_identities
            path = paths.__getitem__ if self.columns.row_to_slot is None else self._identity
            ordered = sort_by_filename(rows, path, descending=sort.direction == "desc")
        elif analysis._slots is not None and sort.key in ("row", "name"):
            slots = analysis._slots
            # Source slots preserve physical order even when ingestion skipped
            # rows. Filename order shares the natural ranks used by ratings.
            values = slots if sort.key == "row" else self._tie_ranks(sort, slots)
            checkpoint.force()
            direction = "descending" if sort.direction == "desc" else "ascending"
            positions = pc.array_sort_indices(values, order=direction)
            ordered = self.columns.source_rows(pc.take(slots, positions))
        elif numeric:
            ordered = self._sparse_order(analysis, sort, checkpoint)
        elif sort.key == "random":
            ordered = sorted(rows, key=lambda row: random_order_key(random_seed, self._identity(row)))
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
        # A rating filter is the only way a star edit can change membership.
        if stamp.star_generation:
            clauses = spec.filters.and_clauses
            if not any(isinstance(clause, StarsFilter) for clause in clauses):
                stamp = replace(stamp, star_generation=0)
        return TableFilterKey(
            semantic_key=browse_filter_query_key(spec),
            source_generation=self.columns.source_generation,
            dependency_stamp=stamp,
        )

    def _matches_filters(
        self, filters: BrowseFilterAst, mutable: MutableSnapshot,
        scores: Mapping[int, float] | None, score_key: str | None, count: int,
    ) -> Callable[[int], bool]:
        columns = self.columns

        def metric(slot: int, key: str) -> float | None:
            if is_derived_metric_key(key):
                return scores.get(columns.row_ids[slot]) if scores and key == score_key else None
            return self._metric_value(slot, key, mutable)

        def added_ms(slot: int) -> float | None:
            # Table timestamps use zero or negative sentinels for missing dates.
            value = columns.added_ms.value(slot)
            return value if value is not None and value > 0 else None

        reads_notes = any(isinstance(c, ScalarFilter) and "notes" in c.dependencies for c in filters.and_clauses)
        return compile_filters(
            filters,
            star=lambda slot: mutable.star(slot) or 0,
            path=columns.paths.__getitem__,
            notes=mutable.notes.reader(count if reads_notes else 0),
            url=lambda slot: columns.sources[slot] or columns.urls[slot],
            added_ms=added_ms,
            width=lambda slot: self._dimension_value(slot, "width", mutable),
            height=lambda slot: self._dimension_value(slot, "height", mutable),
            metric=metric,
            category=columns.categorical_value,
            parse_bound=parse_query_date_bound,
        )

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
        mutable: MutableSnapshot,
        checkpoint: _CancellationCheckpoint,
    ) -> tuple[Mapping[int, float], DerivedMetricStatus]:
        checkpoint.force()
        packed = slots is not None and bool(spec.numeric_terms or spec.categorical_terms)
        if packed:
            assert slots is not None
            # Scores use the ordered population before the score cutoff.
            # Ratings can change that population, but updating a count alone
            # cannot change a score. Only metric overrides change input values.
            generations = mutable.dependency_stamp.metric_generations
            if generations:
                inputs = {term.key for term in spec.numeric_terms}
                generations = tuple(entry for entry in generations if entry[0] in inputs)
            prior = self._last_scores
            stats: Mapping[str, DerivedMetricZStat] = {}
            if prior is not None and prior.rows == row_ids:
                if prior.spec == spec and prior.metric_generations == generations:
                    return prior.scores, prior.status
                stats = prior.unchanged_stats(generations)
            values, z_stats = query_numeric.score_rows(
                spec, lambda key: self._column_values(slots, key, mutable, checkpoint.force),
                lambda key, value: self._category_matches(slots, key, value, checkpoint),
                stats, checkpoint.force, CHECKPOINT_ROWS,
            )
            frozen = query_numeric.index_scores(
                row_ids, slots, values, len(self.columns.row_ids), self.columns.row_to_slot,
            )
        else:
            z_stats = self._derived_z_stats(row_ids, spec, mutable, checkpoint)
            checkpoint.force()

            def metric(slot: int, key: str) -> float | None:
                return self._metric_value(slot, key, mutable)

            scores: dict[int, float] = {}
            for row_id in row_ids:
                slot = self.columns.slot_for_row(row_id)
                score = derived_metric_score(slot, spec, z_stats, metric, self.columns.categorical_value)
                if score is not None:
                    scores[row_id] = score
                checkpoint.step()
            frozen = MappingProxyType(scores)
        checkpoint.force()
        status = applied_derived_metric(spec, len(row_ids), len(frozen), MappingProxyType(z_stats))
        if packed:
            self._last_scores = _ScoredPopulation(row_ids, generations, spec, frozen, status)
        return frozen, status

    def _derived_z_stats(
        self,
        row_ids: Sequence[int],
        spec: DerivedMetricSpec,
        mutable: MutableSnapshot,
        checkpoint: _CancellationCheckpoint,
    ) -> dict[str, DerivedMetricZStat]:
        keys = {term.key for term in spec.numeric_terms if term.z_normalize}

        def values(key: str) -> Iterator[float | None]:
            for row_id in row_ids:
                checkpoint.step()
                yield self._metric_value(self.columns.slot_for_row(row_id), key, mutable)

        return {key: stats for key in keys if (stats := z_score_stats(values(key))) is not None}

    def _metric_value(self, slot: int, key: str, mutable: MutableSnapshot) -> float | None:
        if key in mutable.dynamic_keys:
            value = mutable.dynamic_metric_value(slot, key)
            if value is not None:
                return value
        return self.columns.metric_value(slot, key)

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
        mutable: MutableSnapshot,
    ) -> float | None:
        override = mutable.dimension_overrides.at(slot)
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

    @property
    def scan_step(self) -> Callable[[], None] | None:
        return self.step if self._probe is not None else None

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
