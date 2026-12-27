from __future__ import annotations

from dataclasses import dataclass
import math
import sys
from typing import TypedDict


HistogramDomain = tuple[float, float]


class MetricHistogram(TypedDict):
    bins: list[int]
    min: float
    max: float
    count: int


@dataclass(frozen=True, slots=True)
class DerivedMetricZStat:
    """Normalize before rounding the mean and deviation back into source units."""

    count: int
    scale: float
    origin: float
    offset: float
    deviation: float

    @property
    def mean(self) -> float:
        value = (self.origin + self.offset) * self.scale
        return min(sys.float_info.max, max(-sys.float_info.max, value))

    @property
    def std(self) -> float:
        # A population deviation cannot exceed the largest input magnitude.
        # At the float limit, roundoff in the last multiplication can overflow.
        return min(sys.float_info.max, self.deviation * self.scale)

    def normalize(self, value: float) -> float:
        if not self.deviation:
            return 0.0
        return (value / self.scale - self.origin - self.offset) / self.deviation


@dataclass(slots=True)
class ZScoreAccumulator:
    """One-pass population variance for finite source values."""

    count: int = 0
    scale: float = 0.0
    origin: float = 0.0
    offset: float = 0.0
    m2: float = 0.0

    def add(self, value: float) -> None:
        # Scale by powers of two so differences can be squared without
        # overflowing or underflowing, even for opposite finite extremes.
        magnitude = abs(value)
        if magnitude and magnitude >= 2 * self.scale:
            scale = math.ldexp(1.0, math.frexp(magnitude)[1] - 1)
            ratio = self.scale / scale
            self.origin *= ratio
            self.offset *= ratio
            self.m2 *= ratio * ratio
            self.scale = scale

        # Welford's update in coordinates relative to the first value retains
        # small differences even when their midpoint is unrepresentable.
        scaled = value / self.scale if self.scale else 0.0
        if not self.count:
            self.origin = scaled
        centered = scaled - self.origin
        self.count += 1
        delta = centered - self.offset
        self.offset += delta / self.count
        self.m2 += delta * (centered - self.offset)

    def finish(self) -> DerivedMetricZStat:
        deviation = math.sqrt(max(0.0, self.m2) / self.count)
        # A first-row outlier can erase small differences when subtracted
        # from every score. Recenter once, keeping the mean's rounding error
        # so adjacent large values still straddle an unrepresentable midpoint.
        center = self.origin + self.offset
        shift = center - self.origin
        residual = (self.origin - (center - shift)) + (self.offset - shift)
        return DerivedMetricZStat(self.count, self.scale, center, residual, deviation)


def coerce_finite_metric_value(value: object) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if hasattr(value, "as_py"):
        try:
            value = value.as_py()
        except Exception:
            return None
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return number if math.isfinite(number) else None


def normalize_metric_mapping(value: object) -> dict[str, float] | None:
    if not isinstance(value, dict):
        return None
    metrics: dict[str, float] = {}
    for raw_key, raw_value in value.items():
        key = str(raw_key).strip()
        if not key:
            continue
        metric_value = coerce_finite_metric_value(raw_value)
        if metric_value is not None:
            metrics[key] = metric_value
    return metrics


def histogram_summary(
    values: list[float], bins: int, *, domain: HistogramDomain | None = None,
) -> MetricHistogram | None:
    """Bin finite values, optionally on the full population's scale."""
    if not values:
        return None
    bins = max(1, bins)
    low, high = domain if domain is not None else (min(values), max(values))
    counts = [0] * bins
    span = high - low
    scale = bins / span if span else 0.0
    direct = 0 < scale < math.inf
    for value in values:
        # A score normalized over the filtered rows can fall outside the
        # population range. Match the local chart's edge bins before scaling.
        if low == high or value <= low:
            counts[0] += 1
            continue
        if value >= high:
            counts[-1] += 1
            continue
        if direct:
            position = (value - low) * scale
        elif math.isfinite(span):
            # Divide before scaling a very small span.
            position = (value - low) / span * bins
        else:
            # Finite endpoints can be more than one float's range apart.
            position = (value / 2 - low / 2) / (high / 2 - low / 2) * bins
        counts[min(bins - 1, int(position))] += 1
    return {"bins": counts, "min": low, "max": high, "count": len(values)}
