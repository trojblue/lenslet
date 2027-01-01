from __future__ import annotations

from collections.abc import Iterable, Iterator, Mapping
from typing import Any

from ...browse.query import (
    BrowseQuerySpec,
    browse_analysis_query_key,
    derived_metric_key,
    normalize_derived_metric_spec,
)
from ...diagnostics import request_phase
from ...metrics import MetricHistogram
from .query_engine import CancellationProbe, TableFilterAnalysis, TableQueryCancelled, TableQueryEngine


def metric_keys_for_query_spec(
    spec: BrowseQuerySpec,
    metric_keys: Iterable[str],
) -> list[str]:
    result = list(metric_keys)
    normalized = normalize_derived_metric_spec(spec.derived_metric)
    if normalized is not None and (key := derived_metric_key(normalized)) not in result:
        result.append(key)
    return result


def _requested_fields(keys: Iterable[str], cancel: CancellationProbe | None) -> Iterator[str]:
    # A wide batch shares the query worker with the next interval. Stop
    # between columns once the last subscriber leaves the current request.
    for key in keys:
        if cancel is not None and cancel():
            raise TableQueryCancelled("table facet calculation cancelled")
        yield key


def facet_summary(
    *,
    path: str,
    generated_at: str,
    total: int,
    histograms: Mapping[str, MetricHistogram | None],
    categorical_counts: Mapping[str, Mapping[str, int]],
) -> dict[str, Any]:
    return {
        "version": 1,
        "path": path,
        "generated_at": generated_at,
        "total_items": total,
        "metric_keys": sorted(histograms),
        "categorical_keys": sorted(categorical_counts),
        "metrics": {
            key: {"histogram": histogram, "categories": []}
            for key, histogram in histograms.items() if histogram is not None
        },
        "categoricals": {
            key: {
                "values": [
                    {"value": value, "population_count": count}
                    for value, count in sorted(counts.items(), key=lambda item: (-item[1], item[0]))
                ]
            }
            for key, counts in categorical_counts.items() if counts
        },
    }


def build_table_query_facet_summary(
    *,
    spec: BrowseQuerySpec | None,
    engine: TableQueryEngine,
    analysis: TableFilterAnalysis,
    scope_total: int,
    generated_at: str,
    canonical_path: str,
    metric_keys: Iterable[str],
    categorical_keys: Iterable[str],
    bins: int,
    cancel: CancellationProbe | None = None,
) -> dict[str, Any]:
    domains = dict(spec.facet_fields.histogram_domains) if spec and spec.facet_fields else {}

    with request_phase("facet"):
        histograms = {
            key: engine.metric_histogram(analysis, key, bins, domains.get(key))
            for key in _requested_fields(metric_keys, cancel)
        }
        categorical_counts = {
            key: engine.category_counts(analysis, key)
            for key in _requested_fields(categorical_keys, cancel)
        }

        summary = facet_summary(
            path=canonical_path,
            generated_at=generated_at,
            total=len(analysis.row_ids),
            histograms=histograms,
            categorical_counts=categorical_counts,
        )
        if spec is None:
            return summary
        return {
            **summary,
            "analysis_query_key": browse_analysis_query_key(spec),
            "rating_counts": (
                engine.rating_counts(analysis)
                if spec.facet_fields and spec.facet_fields.include_ratings
                else None
            ),
            "count_provenance": {
                "scope_total": scope_total,
                "query_filtered_total": len(analysis.row_ids),
                "loaded_window_total": None,
                "source": "backend_query",
            },
        }
