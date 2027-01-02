"""Packed operations over the table's immutable numeric columns."""

from __future__ import annotations

from array import array
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from functools import cached_property
from itertools import chain
import math
import sys
from types import MappingProxyType

import pyarrow as pa
import pyarrow.compute as pc

try:
    from lenslet_native import ordered_moments
except ImportError:
    ordered_moments = None

from ...browse.query import (
    DimensionFilter,
    MetricFilter,
    MetricMissingFilter,
    SortDirection,
    StarsFilter,
    StarsNotInFilter,
)
from ...metrics import DerivedMetricSpec, DerivedMetricZStat, HistogramDomain, z_score_stats
from .pyarrow_runtime import numeric_buffer
from .row_store import row_slot


def use_dense_column(count: int, population: int) -> bool:
    # Avoid whole-table copies and ranks below one eighth of the gallery.
    return count * 8 >= population


def int64_values(values: memoryview | array[int]) -> pa.Array:
    return pa.Array.from_buffers(pa.int64(), len(values), [None, pa.py_buffer(values)])


def slots_for(indices: Iterable[int]) -> pa.Array:
    return int64_values(array("q", indices))


def row_positions(rows: memoryview, wanted: set[int], limit: int) -> tuple[int, ...]:
    """Find off-page picks without a Python loop over the entire order."""
    values = int64_values(rows)
    needles = slots_for(wanted)
    if len(wanted) <= 8:
        # A few direct searches are cheaper than building a membership mask.
        found = (pc.index(values, row).as_py() for row in needles)
        return tuple(sorted(index for index in found if index >= 0)[:limit])
    indices = pc.indices_nonzero(pc.is_in(values, value_set=needles))
    return tuple(unpack(indices)[:limit])


def unpack(values: pa.Array) -> memoryview:
    """Read null-free numeric buffers directly. Missing measurements use NaN."""
    code = "d" if values.type == pa.float64() else "Q"
    return numeric_buffer(values, code)


def float_values(values: memoryview | array[float]) -> pa.Array:
    return pa.Array.from_buffers(pa.float64(), len(values), [None, pa.py_buffer(values)])


def byte_values(values: bytes | memoryview) -> pa.Array:
    return pa.Array.from_buffers(pa.uint8(), len(values), [None, pa.py_buffer(values)])


def _scalar(value: float) -> pa.DoubleScalar:
    # Python literals in Arrow kernels trigger optional pandas discovery
    # on the first interaction. Keep these values typed like the columns.
    return float_values(array("d", [value]))[0]


def source_columns(
    columns: Mapping[str, object] | None, keys: tuple[str, ...], rows: tuple[int, ...] | None,
) -> dict[str, memoryview] | None:
    """Pack typed Parquet metrics in gallery order, skipping rejected source rows."""
    if columns is None or columns.keys() != set(keys):
        return None
    if any(
        not isinstance(column, (pa.Array, pa.ChunkedArray))
        or not (pa.types.is_integer(column.type) or column.type in (pa.float32(), pa.float64()))
        for column in columns.values()
    ):
        return None
    if not keys:
        return {}
    slots = None if rows is None else slots_for(rows)
    missing = _scalar(math.nan)
    result: dict[str, memoryview] = {}
    for key in keys:
        # Index construction has already excluded integer identifiers that
        # would lose precision as doubles. Match scalar handling of infinities.
        values = columns[key] if slots is None else pc.take(columns[key], slots)
        values = pc.cast(values, pa.float64())
        values = pc.if_else(pc.is_finite(values), values, missing)
        if values.null_count:
            values = pc.fill_null(values, missing)
        result[key] = numeric_buffer(values, "d")
    return result


def code_mask(codes: pa.Array, allowed: Iterable[int]) -> pa.Array:
    # Low-cardinality codes take one byte. Look up membership per code
    # instead of probing a hash table for every selected row.
    table = bytearray(256)
    for code in allowed:
        table[code] = 1
    return pc.cast(pc.take(byte_values(bytes(table)), codes), pa.bool_())


def filter_slots(slots: pa.Array, mask: pa.Array) -> pa.Array:
    # Keep short-lived row lists separate from Arrow's bulk column pool.
    # Otherwise a small filter can pay for releasing a previous large scan.
    return pc.filter(slots, mask, memory_pool=pa.system_memory_pool())


def filter_ratings(
    slots: pa.Array,
    buckets: pa.Array,
    clause: StarsFilter,
) -> pa.Array:
    mask = code_mask(buckets, clause.values)
    return filter_slots(slots, pc.invert(mask) if isinstance(clause, StarsNotInFilter) else mask)


def contiguous_start(slots: pa.Array | None) -> int | None:
    """A folder slice is contiguous only if every neighboring slot is consecutive."""
    if slots is None or len(slots) < 2:
        return None
    start = slots[0].as_py()
    if slots[-1].as_py() != start + len(slots) - 1:
        return None
    delta = pc.min_max(pc.pairwise_diff(slots))
    return start if delta["min"].as_py() == delta["max"].as_py() == 1 else None


_COMPARE = {"<": pc.less, "<=": pc.less_equal, ">": pc.greater, ">=": pc.greater_equal}


def dimension_mask(values: pa.Array, clause: DimensionFilter) -> pa.Array:
    # Missing and non-positive dimensions never match, even for "<".
    known = pc.greater(values, _scalar(0.0))
    compare = _COMPARE.get(clause.op)
    return pc.and_(known, compare(values, _scalar(clause.value))) if compare else known


def date_mask(values: pa.Array, lower: float | None, upper: float | None) -> pa.Array:
    # A zero timestamp marks a row with no recorded date.
    mask = pc.greater(values, _scalar(0.0))
    if lower is not None:
        mask = pc.and_(mask, pc.greater_equal(values, _scalar(lower)))
    if upper is not None:
        mask = pc.and_(mask, pc.less_equal(values, _scalar(upper)))
    return mask


def metric_mask(values: pa.Array, clause: MetricFilter) -> pa.Array:
    if isinstance(clause, MetricMissingFilter):
        return pc.invert(pc.is_finite(values))
    # Finite defaults exclude infinity and both comparisons exclude NaN.
    low = -sys.float_info.max if clause.min_value is None else clause.min_value
    high = sys.float_info.max if clause.max_value is None else clause.max_value
    return pc.and_(pc.greater_equal(values, _scalar(low)), pc.less_equal(values, _scalar(high)))


_DESCENDING_BYTES = bytes(reversed(range(256)))


def tie_ranks(names: tuple[str, ...], paths: tuple[str, ...], *, descending: bool) -> pa.Array:
    """Rank by name then path. A prefix precedes its extension in either direction."""
    slots = list(range(len(paths)))
    for keys in (paths, names):
        if descending:
            # UTF-8 preserves code point order. Flip differing bytes while
            # keeping the shorter prefix first, as in DescendingTextSortKey.
            slots.sort(key=lambda i: keys[i].encode("utf-8", "surrogatepass").translate(_DESCENDING_BYTES))
        else:
            slots.sort(key=keys.__getitem__)
    return pc.inverse_permutation(slots_for(slots))


def sort_positions(columns: Iterable[tuple[pa.Array, SortDirection]], ranks: pa.Array) -> pa.Array:
    # Use positional names so a metric named "rating" can follow the star
    # rating. The primary field's canonical rank breaks only complete ties.
    arrays = []
    keys = []
    for index, (values, direction) in enumerate(columns):
        arrays.append(values)
        keys.append((str(index), "descending" if direction == "desc" else "ascending"))
    arrays.append(ranks)
    keys.append(("rank", "ascending"))
    table = pa.Table.from_arrays(arrays, names=[name for name, _ in keys])
    return pc.sort_indices(table, sort_keys=keys)


@dataclass(frozen=True, eq=False)
class RowSelection:
    """A filtered traversal and its shared, lazily computed source bitmap."""

    slots: pa.Array
    population: int

    @cached_property
    def membership(self) -> pa.Array:
        return pc.is_valid(pc.inverse_permutation(self.slots, max_index=self.population - 1))

    def restrict_order(self, order: pa.Array) -> pa.Array:
        if len(self.slots) == self.population:
            return order
        return filter_slots(order, pc.take(self.membership, order))


def bucket_codes(values: pa.Array, bins: int, domain: HistogramDomain) -> pa.Array:
    """Assign finite measurements to bins 0..254. Code 255 denotes a missing value."""
    low, high = domain
    positions = pc.multiply(pc.subtract(values, _scalar(low)), _scalar(bins / (high - low)))
    # Casting nonnegative positions truncates toward zero. Clamp before
    # conversion so filtered scores outside the population scale cannot wrap.
    clamped = pc.min_element_wise(pc.max_element_wise(positions, _scalar(0)), _scalar(bins - 1))
    codes = pc.cast(pc.if_else(pc.is_finite(values), clamped, _scalar(255)), pa.uint8(), safe=False)
    # The input uses NaN for missing measurements, now encoded as 255.
    # Drop the redundant all-valid bitmap so each subsequent gather can
    # take the null-free path. The byte buffer is shared, not copied.
    return byte_values(numeric_buffer(codes, "B"))


def code_counts(codes: pa.Array, slots: pa.Array | None = None) -> dict[int, int]:
    """Count selected one-byte labels, excluding the missing sentinel."""
    if slots is not None:
        codes = pc.take(codes, slots)
    frequencies = pc.value_counts(codes)
    labels = numeric_buffer(frequencies.field("values"), "B")
    counts = numeric_buffer(frequencies.field("counts"), "Q")
    return {label: count for label, count in zip(labels, counts, strict=True) if label != 255}


def _moments(
    values: pa.Array, check: Callable[[], None], batch: int,
) -> DerivedMetricZStat | None:
    # Preserve gallery traversal order and the exact scaled Welford operations
    # used by the scalar evaluator, including at adjacent finite extremes.
    raw = unpack(values)

    def batches() -> Iterator[memoryview]:
        for start in range(0, len(raw), batch):
            check()
            yield raw[start:start + batch]

    if ordered_moments is None:
        return z_score_stats(chain.from_iterable(batches()))
    # Hand over immutable blocks so both paths check for cancellation at
    # exactly the same rows, even for nonzero or unaligned Arrow offsets.
    return DerivedMetricZStat.from_moments(*ordered_moments(chunk.tobytes() for chunk in batches()))


def _normalized(values: pa.Array, stats: DerivedMetricZStat | None) -> pa.Array:
    if stats is None or not stats.deviation:
        return pc.if_else(pc.is_nan(values), _scalar(math.nan), _scalar(0.0))
    scaled = pc.divide(values, _scalar(stats.scale))
    centered = pc.subtract(pc.subtract(scaled, _scalar(stats.origin)), _scalar(stats.offset))
    return pc.divide(centered, _scalar(stats.deviation))


@dataclass(frozen=True, slots=True, eq=False)
class ScoreColumn(Mapping[int, float]):
    """Sparse source row IDs address compact gallery slots, even after skips."""

    rows: Sequence[int]
    _row_to_slot: memoryview | None
    _values: memoryview
    _count: int

    def __len__(self) -> int:
        return self._count

    def __iter__(self) -> Iterator[int]:
        return (row for row in self.rows if row in self)

    def __getitem__(self, row: int) -> float:
        slot = row_slot(row, self._row_to_slot, len(self._values))
        if slot is None:
            raise KeyError(row)
        score = self._values[slot]
        if math.isnan(score):
            raise KeyError(row)
        return score

    def take(self, slots: pa.Array) -> pa.Array:
        return pc.take(float_values(self._values), slots)


def index_scores(
    rows: Sequence[int], slots: pa.Array, scores: pa.Array,
    row_count: int, row_to_slot: memoryview | None,
) -> Mapping[int, float]:
    # A small filtered subset should not allocate a full gallery-sized column.
    if not use_dense_column(len(rows), row_count):
        return MappingProxyType({
            row: value for row, value in zip(rows, unpack(scores), strict=True) if math.isfinite(value)
        })
    finite = pc.is_finite(scores)
    count = pc.sum(finite).as_py() or 0
    selected = pc.if_else(finite, scores, _scalar(math.nan))
    indexed = pc.scatter(selected, slots, max_index=row_count - 1)
    values = unpack(pc.fill_null(indexed, _scalar(math.nan)))
    return ScoreColumn(rows, row_to_slot, values, count)


def score_rows(
    spec: DerivedMetricSpec,
    column: Callable[[str], pa.Array],
    category_matches: Callable[[str, str], pa.Array],
    previous: Mapping[str, DerivedMetricZStat],
    check: Callable[[], None],
    batch: int,
) -> tuple[pa.Array, dict[str, DerivedMetricZStat]]:
    z_stats: dict[str, DerivedMetricZStat] = {}
    scores = _scalar(spec.intercept)
    for term in spec.numeric_terms:
        check()
        values = column(term.key)
        if term.z_normalize:
            stats = z_stats.get(term.key) or previous.get(term.key) or _moments(values, check, batch)
            if stats is not None:
                z_stats[term.key] = stats
            values = _normalized(values, stats)
        if term.missing == "zero":
            values = pc.if_else(pc.is_nan(values), _scalar(0.0), values)
        scores = pc.add(scores, pc.multiply(values, _scalar(term.weight)))
    # Preserve the evaluator's addition order, including multiple bonuses
    # for one label. A missing category contributes nothing.
    for bonus in spec.categorical_terms:
        check()
        matches = category_matches(bonus.key, bonus.value)
        scores = pc.if_else(matches, pc.add(scores, _scalar(bonus.weight)), scores)
    check()
    return scores, z_stats
