from __future__ import annotations

from collections.abc import Callable, Collection, Iterable, Mapping
from dataclasses import dataclass, field
import math
import re
import sys
from typing import Literal, TypeVar, TypedDict


T = TypeVar("T")
HistogramDomain = tuple[float, float]


class MetricHistogram(TypedDict):
    bins: list[int]
    min: float
    max: float
    count: int


DERIVED_METRIC_PREFIX = "@derived/"
DERIVED_METRIC_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$")
DerivedMetricNumericMissingPolicy = Literal["zero", "invalid"]
DerivedMetricStatusKind = Literal["none", "applied", "unavailable", "invalid"]
DerivedMetricScoreScope = Literal["none", "query_filtered"]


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

    @classmethod
    def from_moments(
        cls, count: int, scale: float, origin: float, offset: float, m2: float,
    ) -> DerivedMetricZStat | None:
        if not count:
            return None
        deviation = math.sqrt(max(0.0, m2) / count)
        # A first-row outlier can erase small differences when subtracted
        # from every score. Recenter once, keeping the mean's rounding error
        # so adjacent large values still straddle an unrepresentable midpoint.
        center = origin + offset
        shift = center - origin
        residual = (origin - (center - shift)) + (offset - shift)
        return cls(count, scale, center, residual, deviation)


def z_score_stats(values: Iterable[float | None]) -> DerivedMetricZStat | None:
    """Compute population statistics in traversal order, skipping missing observations."""
    count = 0
    limit = scale = origin = offset = m2 = 0.0
    for value in values:
        if value is None or not math.isfinite(value):
            continue
        # Scale by powers of two so differences can be squared without
        # overflowing or underflowing, even for opposite finite extremes.
        magnitude = abs(value)
        if magnitude and magnitude >= limit:
            new_scale = math.ldexp(1.0, math.frexp(magnitude)[1] - 1)
            ratio = scale / new_scale
            origin *= ratio
            offset *= ratio
            m2 *= ratio * ratio
            scale = new_scale
            limit = 2 * scale

        # Welford's update in coordinates relative to the first value retains
        # small differences even when their midpoint is unrepresentable.
        scaled = value / scale if scale else 0.0
        if not count:
            origin = scaled
        centered = scaled - origin
        count += 1
        delta = centered - offset
        offset += delta / count
        m2 += delta * (centered - offset)

    return DerivedMetricZStat.from_moments(count, scale, origin, offset, m2)


def derived_metric_key(spec: DerivedMetricSpec | str) -> str:
    metric_id = spec if isinstance(spec, str) else spec.id
    return f"{DERIVED_METRIC_PREFIX}{metric_id}"


def is_derived_metric_key(key: str | None) -> bool:
    return (
        isinstance(key, str)
        and key.startswith(DERIVED_METRIC_PREFIX)
        and len(key) > len(DERIVED_METRIC_PREFIX)
    )


@dataclass(frozen=True, slots=True)
class DerivedMetricNumericTerm:
    key: str
    weight: float
    missing: DerivedMetricNumericMissingPolicy
    z_normalize: bool = False

    def __post_init__(self) -> None:
        object.__setattr__(self, "key", self.key.strip())


@dataclass(frozen=True, slots=True)
class DerivedMetricCategoricalTerm:
    key: str
    value: str
    weight: float

    def __post_init__(self) -> None:
        object.__setattr__(self, "key", self.key.strip())
        object.__setattr__(self, "value", self.value.strip())


@dataclass(frozen=True, slots=True)
class DerivedMetricSpec:
    id: str
    name: str
    intercept: float
    numeric_terms: tuple[DerivedMetricNumericTerm, ...] = ()
    categorical_terms: tuple[DerivedMetricCategoricalTerm, ...] = ()
    valid: bool = field(init=False, repr=False, compare=False)

    def __post_init__(self) -> None:
        # Validate once. Both the evaluators and the cache keys need the
        # original identity even when the formula cannot be applied.
        object.__setattr__(self, "id", self.id.strip())
        valid = (
            bool(DERIVED_METRIC_ID_RE.fullmatch(self.id))
            and math.isfinite(self.intercept)
            and all(
                term.key and not is_derived_metric_key(term.key) and math.isfinite(term.weight)
                for term in (*self.numeric_terms, *self.categorical_terms)
            )
            and all(term.missing in {"zero", "invalid"} for term in self.numeric_terms)
            and all(term.value for term in self.categorical_terms)
        )
        object.__setattr__(self, "name", self.name.strip() or ("Derived score" if valid else ""))
        object.__setattr__(self, "valid", valid)


@dataclass(frozen=True, slots=True)
class DerivedMetricStatus:
    key: str | None = None
    display_name: str | None = None
    status: DerivedMetricStatusKind = "none"
    score_scope: DerivedMetricScoreScope = "none"
    score_population_count: int = 0
    valid_count: int = 0
    invalid_count: int = 0
    missing_numeric_inputs: tuple[str, ...] = ()
    unavailable_categorical_inputs: tuple[str, ...] = ()
    z_stats: Mapping[str, DerivedMetricZStat] = field(default_factory=dict)


def prepare_derived_metric(
    spec: DerivedMetricSpec, population: int, *,
    metric_keys: Collection[str], categorical_keys: Collection[str],
) -> DerivedMetricSpec | DerivedMetricStatus:
    """Return a score ready to evaluate, or the reason it cannot be applied."""
    if not spec.valid:
        return DerivedMetricStatus(
            key=derived_metric_key(spec) if DERIVED_METRIC_ID_RE.fullmatch(spec.id) else None,
            display_name=spec.name or None,
            status="invalid",
            score_population_count=population,
            invalid_count=population,
        )
    missing = {term.key for term in spec.numeric_terms if term.key not in metric_keys}
    unavailable = {term.key for term in spec.categorical_terms if term.key not in categorical_keys}
    if not missing and not unavailable:
        return spec
    return DerivedMetricStatus(
        key=derived_metric_key(spec),
        display_name=spec.name,
        status="unavailable",
        score_scope="query_filtered",
        score_population_count=population,
        invalid_count=population,
        missing_numeric_inputs=tuple(sorted(missing)),
        unavailable_categorical_inputs=tuple(sorted(unavailable)),
    )


def applied_derived_metric(
    spec: DerivedMetricSpec, population: int, valid: int, z_stats: Mapping[str, DerivedMetricZStat],
) -> DerivedMetricStatus:
    return DerivedMetricStatus(
        key=derived_metric_key(spec),
        display_name=spec.name,
        status="applied",
        score_scope="query_filtered",
        score_population_count=population,
        valid_count=valid,
        invalid_count=population - valid,
        z_stats=z_stats,
    )


def derived_metric_score(
    row: T,
    spec: DerivedMetricSpec,
    z_stats: Mapping[str, DerivedMetricZStat],
    metric: Callable[[T, str], float | None],
    category: Callable[[T, str], str | None],
) -> float | None:
    score = spec.intercept
    for term in spec.numeric_terms:
        value = metric(row, term.key)
        if value is None:
            if term.missing == "invalid":
                return None
            continue
        if term.z_normalize:
            stats = z_stats.get(term.key)
            value = stats.normalize(value) if stats else 0.0
        score += value * term.weight
    for term in spec.categorical_terms:
        if category(row, term.key) == term.value:
            score += term.weight
    return score if math.isfinite(score) else None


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
