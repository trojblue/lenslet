from __future__ import annotations

import math
import sys

import pytest

from lenslet.metrics import ZScoreAccumulator, histogram_summary


@pytest.mark.parametrize(
    ("values", "expected"),
    [
        ([7.0], [1, 0, 0, 0]),
        ([1.7e18], [1, 0, 0, 0]),
        ([-1e308, 0.0, 1e308], [1, 0, 1, 1]),
        ([0.0, 1e-313, 2e-313], [1, 0, 1, 1]),
        ([-1.0, -0.5, 0.0, 0.5, 1.0], [1, 1, 1, 2]),
    ],
)
def test_histogram_keeps_all_finite_values(values: list[float], expected: list[int]) -> None:
    histogram = histogram_summary(values, bins=4)
    assert histogram is not None
    assert histogram["bins"] == expected
    assert histogram["count"] == len(values)


def test_histogram_empty_and_constant_domains() -> None:
    assert histogram_summary([], bins=4) is None
    assert histogram_summary([7.0, 7.0], bins=0) == {
        "bins": [2],
        "min": 7.0,
        "max": 7.0,
        "count": 2,
    }


def test_filtered_histogram_keeps_the_population_scale_and_all_finite_scores() -> None:
    domain = (0.0, 2e-313)
    assert histogram_summary([], 4, domain=domain) is None
    histogram = histogram_summary([-1e308, 1e-313, 1e-313, 1e308], 4, domain=domain)
    assert histogram == {"min": 0.0, "max": 2e-313, "count": 4, "bins": [1, 0, 2, 1]}
    assert histogram_summary([0.0], 4, domain=(-1e308, 1e308)) == {
        "min": -1e308, "max": 1e308, "count": 1, "bins": [0, 0, 1, 0],
    }
    assert histogram_summary([1.7e18], 4, domain=(1.7e18, 1.7e18)) == {
        "min": 1.7e18, "max": 1.7e18, "count": 1, "bins": [1, 0, 0, 0],
    }
    # Both edges coincide when a filtered score uses a constant population scale.
    assert histogram_summary([-1.0, 1.0], 4, domain=(0.0, 0.0)) == {
        "min": 0.0, "max": 0.0, "count": 2, "bins": [2, 0, 0, 0],
    }


@pytest.mark.parametrize(
    ("values", "expected"),
    [
        ([1.7323e12, 1.7323e12 + 1, 1.7323e12 + 2], [-math.sqrt(1.5), 0.0, math.sqrt(1.5)]),
        ([1e16, 1e16 + 2], [-1.0, 1.0]),
        ([1e16, 30.0, 31.0, 32.0, 33.0], [2.0, -0.5, -0.5, -0.5, -0.5]),
        ([0.0, 1e-313, 2e-313], [-math.sqrt(1.5), 0.0, math.sqrt(1.5)]),
        ([-1e308, 0.0, 1e308], [-math.sqrt(1.5), 0.0, math.sqrt(1.5)]),
        ([-sys.float_info.max, sys.float_info.max] * 8, [-1.0, 1.0] * 8),
        ([1e308] * 3, [0.0] * 3),
    ],
)
def test_z_normalization_preserves_finite_differences(values: list[float], expected: list[float]) -> None:
    accumulator = ZScoreAccumulator()
    for value in values:
        accumulator.add(value)
    stats = accumulator.finish()
    assert stats.count == len(values)
    assert math.isfinite(stats.mean) and math.isfinite(stats.std)
    scores = [stats.normalize(value) for value in values]
    assert scores == pytest.approx(expected, abs=1e-10)
    for index, value in enumerate(values[1:], start=1):
        if value > values[index - 1]:
            assert scores[index] > scores[index - 1]
