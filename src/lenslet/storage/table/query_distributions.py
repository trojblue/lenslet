"""Reusable one-byte labels for fixed-scale charts and categorical filters."""

from __future__ import annotations

from collections import Counter
from collections.abc import Callable, Iterable
from functools import lru_cache
import math
from typing import NamedTuple

import pyarrow as pa
import pyarrow.compute as pc

from ...metrics import HistogramDomain, MetricHistogram, histogram_summary
from . import query_numeric
from .query_columns import TableColumnStore


_ChartKey = str | tuple[str, int, HistogramDomain]
_Counts = dict[int, int]
_MAX_CHARTS = 128


class _Changes(NamedTuple):
    totals: dict[_ChartKey, _Counts]
    added: pa.Array
    removed: pa.Array


class _ChartBatch:
    """Share one exact selection difference across adjacent fixed-scale charts."""

    def __init__(self, rows: query_numeric.RowSelection, previous: _ChartBatch | None) -> None:
        self.rows = rows
        self.totals: dict[_ChartKey, _Counts] = {}
        # Keep only the preceding counts. Linking entire batches would retain
        # every selection a user visited while dragging an interval.
        self.changes = self._changes(previous)

    def _changes(self, previous: _ChartBatch | None) -> _Changes | None:
        # For a handful of charts, simply counting again is cheaper.
        if previous is None or len(previous.totals) < 5:
            return None
        old, new = previous.rows.membership, self.rows.membership
        if pc.sum(pc.xor(old, new)).as_py() * 3 >= len(self.rows.slots):
            return None
        # A set difference is only valid for traversals with unique rows.
        if pc.sum(old).as_py() != len(previous.rows.slots) or pc.sum(new).as_py() != len(self.rows.slots):
            return None
        return _Changes(
            previous.totals,
            pc.indices_nonzero(pc.and_not(new, old)),
            pc.indices_nonzero(pc.and_not(old, new)),
        )

    def count(self, chart: _ChartKey, codes: pa.Array) -> _Counts:
        if chart in self.totals:
            return self.totals[chart]
        changes = self.changes
        prior = changes.totals.get(chart) if changes is not None else None
        if changes is None or prior is None:
            counts = query_numeric.code_counts(codes, self.rows.slots)
        else:
            counts = prior.copy()
            for slots, sign in ((changes.added, 1), (changes.removed, -1)):
                if len(slots):
                    for i, n in query_numeric.code_counts(codes, slots).items():
                        counts[i] = counts.get(i, 0) + sign * n
            counts = {i: n for i, n in counts.items() if n}
        if len(self.totals) < _MAX_CHARTS:
            self.totals[chart] = counts
        return counts


class _Categories(NamedTuple):
    labels: tuple[str, ...]
    codes: pa.Array


def _categories(values: tuple[str | None, ...]) -> _Categories | None:
    # Dictionary keys keep the scalar path's label normalization and order.
    labels = tuple(value for value in dict.fromkeys(values) if value)
    if len(labels) > 255:
        return None
    codes: dict[str | None, int] = {label: i for i, label in enumerate(labels)}
    codes[None] = codes[""] = 255
    return _Categories(labels, query_numeric.byte_values(bytes(map(codes.__getitem__, values))))


def _byte_scale(bins: int, domain: HistogramDomain) -> bool:
    low, high = domain
    return bins <= 255 and low < high and 0 < bins / (high - low) < math.inf


def _histogram(
    counts: dict[int, int], bins: int, domain: HistogramDomain,
) -> MetricHistogram | None:
    if not counts:
        return None
    return {
        "bins": [counts.get(i, 0) for i in range(bins)],
        "min": domain[0], "max": domain[1], "count": sum(counts.values()),
    }


class DistributionIndex:
    """Reuse source distributions only for immutable, fixed-scale columns."""

    def __init__(self, columns: TableColumnStore) -> None:
        self._size = len(columns.row_ids)
        self._batch: _ChartBatch | None = None
        # A code costs one byte per source row. Keep up to 32 MiB of bins
        # and 4 MiB of categories per table, even with many custom domains.
        rows = max(self._size, 1)

        @lru_cache(maxsize=min(_MAX_CHARTS, (32 << 20) // rows))
        def buckets(key: str, bins: int, domain: HistogramDomain) -> pa.Array:
            return query_numeric.bucket_codes(columns.metrics[key].take(None), bins, domain)

        @lru_cache(maxsize=min(16, (4 << 20) // rows))
        def categories(key: str) -> _Categories | None:
            values = columns.categoricals.get(key)
            return _categories(values) if values is not None else None

        self._buckets = buckets
        self._categories = categories

    def category_mask(self, slots: pa.Array, key: str, values: Iterable[str]) -> pa.Array | None:
        if not query_numeric.use_dense_column(len(slots), self._size):
            return None
        column = self._categories(key)
        if column is None:
            return None
        # Label indices stop below 255, so a missing label never matches.
        wanted = set(values)
        allowed = (i for i, label in enumerate(column.labels) if label in wanted)
        return query_numeric.code_mask(pc.take(column.codes, slots), allowed)

    def _counts(self, source: query_numeric.RowSelection, chart: _ChartKey, codes: pa.Array) -> _Counts:
        if source.slots.nbytes > 8 << 20:
            return query_numeric.code_counts(codes, source.slots)
        # Category labels and fixed-scale bins are immutable for this table.
        # Keep a local reference if a concurrent view changes the active batch.
        batch = self._batch
        if batch is None or batch.rows is not source:
            batch = self._batch = _ChartBatch(source, batch)
        return batch.count(chart, codes)

    def category_counts(
        self, key: str, source: query_numeric.RowSelection | None, selected: Iterable[int],
        values: tuple[str | None, ...],
    ) -> dict[str, int]:
        if source is not None and query_numeric.use_dense_column(len(source.slots), self._size):
            column = self._categories(key)
            if column is not None:
                counts = self._counts(source, key, column.codes)
                return {column.labels[i]: count for i, count in counts.items()}
        return Counter(filter(None, map(values.__getitem__, selected)))

    def histogram(
        self, key: str, bins: int, domain: HistogramDomain | None, source: query_numeric.RowSelection | None,
        selected: Callable[[], pa.Array],
    ) -> MetricHistogram | None:
        bins = max(1, bins)
        # Only a fixed scale can reuse the same bins across interval changes.
        if (
            domain is not None and source is not None
            and query_numeric.use_dense_column(len(source.slots), self._size)
            and _byte_scale(bins, domain)
        ):
            codes = self._buckets(key, bins, domain)
            counts = self._counts(source, (key, bins, domain), codes)
            return _histogram(counts, bins, domain)

        values = selected()
        if domain is None:
            bounds = pc.min_max(values)
            low, high = bounds["min"].as_py(), bounds["max"].as_py()
            if low is None or not math.isfinite(low):
                return None
            domain = (low, high)
        if domain[0] == domain[1]:
            count = pc.sum(pc.is_finite(values)).as_py()
            return _histogram({0: count}, bins, domain) if count else None
        if not _byte_scale(bins, domain):
            finite = pc.filter(values, pc.is_finite(values))
            return histogram_summary(list(query_numeric.unpack(finite)), bins, domain=domain)
        codes = query_numeric.bucket_codes(values, bins, domain)
        return _histogram(query_numeric.code_counts(codes), bins, domain)
