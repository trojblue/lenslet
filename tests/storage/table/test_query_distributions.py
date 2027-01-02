"""Distribution primitives must agree at machine precision on sliced Arrow data."""
from __future__ import annotations

from array import array
from collections import Counter
import math
import sys
from unittest.mock import Mock, patch

import pytest

from lenslet.browse.query import BrowseFilterAst, BrowseQuerySpec, MetricRangeFilter
from lenslet.metrics import histogram_summary, z_score_stats
from lenslet.storage.table import TableStorage, TableStorageOptions, query_numeric
from lenslet.storage.table.query_engine import TableQueryStale


def test_ordered_statistics_respect_offsets_extreme_values_and_cancellation() -> None:
    largest, smallest = sys.float_info.max, math.ulp(0.0)
    for values in (
        [math.nan, math.inf, -math.inf],
        [smallest, 2 * smallest, smallest],
        [largest, -largest, 1.0, math.nan, largest],
        [1e16, 1e16 + 2.0, 1e16],
    ):
        column = query_numeric.float_values(array("d", [13.0, *values, -21.0])).slice(1, len(values))
        check = Mock()
        assert query_numeric._moments(column, check, 2) == z_score_stats(values)
        assert check.call_count == math.ceil(len(values) / 2)
        with pytest.raises(TableQueryStale):
            query_numeric._moments(column, Mock(side_effect=[None, TableQueryStale()]), 2)


def test_arrow_chart_codes() -> None:
    # A clipped score, neighboring representable doubles and a missing value.
    values = [
        math.nan, -1e308, -3.0, math.nextafter(-1.0, -math.inf), -1.0, -0.0, 0.0,
        math.nextafter(1.0, 0), 1.0, math.nextafter(1.0, 2), 2.0, 3.0, 1e308,
    ]
    column = query_numeric.float_values(array("d", [7.0, *values, -8.0])).slice(1, len(values))
    selected = [12, 3, 7, 0, 1, 4, 5, 9]
    slots = query_numeric.slots_for([1000, *selected]).slice(1)
    for bins in (1, 4, 40, 255):
        domain = (-2.0, 2.0)
        codes = query_numeric.bucket_codes(column, bins, domain)
        for positions, indices in ((None, range(len(values))), (slots, selected)):
            counts = query_numeric.code_counts(codes, positions)
            finite = [values[i] for i in indices if math.isfinite(values[i])]
            expected = histogram_summary(finite, bins, domain=domain)
            assert expected is not None
            assert [counts.get(i, 0) for i in range(bins)] == expected["bins"]
            assert sum(counts.values()) == len(finite)
    assert query_numeric.code_counts(query_numeric.byte_values(b"\x03\xff\x00\x01").slice(1)) == {0: 1, 1: 1}


def test_chart_counts_follow_equal_length_shifts_and_changed_scales() -> None:
    rows = [
        {
            "path": f"group-{i % 4}/frame-{i}.jpg", "source": "https://example.test/frame.jpg",
            "position": i, "rare": 3 if i == 10 else None,
            "label": "only once" if i == 10 else str(i % 3),
            **{f"m{k}": None if i % 13 == k else float((i + k) % 17) for k in range(6)},
        }
        for i in range(3200)
    ]
    storage = TableStorage(rows, options=TableStorageOptions(
        source_column="source", path_column="path", categorical_columns=("label",), skip_dimension_probe=True,
    ))
    engine = storage.query_engine
    scope = storage._row_store.rows_in_scope("")
    # Lose the last valid observation, widen to recover it, then change most
    # members and finally alter a single scale while leaving the others alone.
    for lo, hi in ((0, 1999), (20, 2019), (0, 2150), (1200, 3099), (1220, 3099)):
        spec = BrowseQuerySpec("/", True, 0, 10, filters=BrowseFilterAst((MetricRangeFilter("position", lo, hi),)))
        result = engine.analyze_filter(scope, spec)
        with patch.object(query_numeric, "code_counts", wraps=query_numeric.code_counts) as count:
            for key in ("rare", *(f"m{k}" for k in range(6))):
                domain = (1.0, 12.0) if key == "m3" and lo == 1220 else (0.0, 16.0)
                values = [v for row in rows[lo:hi + 1] if (v := row[key]) is not None]
                assert engine.metric_histogram(result, key, 8, domain) == histogram_summary(values, 8, domain=domain)
            assert engine.category_counts(result, "label") == Counter(row["label"] for row in rows[lo:hi + 1])
            if lo == 20:
                # Only the twenty rows leaving and twenty entering affect the bars.
                assert sum(len(call.args[1]) for call in count.call_args_list) == 8 * 40

    unchanged = engine.metric_histogram(result, "position", 20, None)
    storage.set_sidecar("/group-0/frame-2000.jpg", {"metrics": {"m1": 3.0}})
    refreshed = engine.refresh_analysis(result, spec)
    with patch.object(engine, "_numeric_values", side_effect=AssertionError("reread unedited histogram")):
        assert engine.metric_histogram(refreshed, "position", 20, None) == unchanged
