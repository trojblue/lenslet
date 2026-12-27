from __future__ import annotations

import asyncio
import math
from pathlib import Path
from typing import Any

import httpx
import pyarrow as pa
import pytest
from PIL import Image
from pydantic import ValidationError

from lenslet.server import create_app_from_storage
from lenslet.storage.dataset import DatasetStorage
from lenslet.storage.memory import MemoryStorage
from lenslet.storage.table import TableStorage, TableStorageOptions
from lenslet.web.models import BrowseFacetFieldsPayload, BrowseQueryMetricRangePayload


def _storage(root: Path, kind: str) -> MemoryStorage | DatasetStorage | TableStorage:
    scores = [None, -2.0, 0.0, 2.0, 3.0]
    paths = [f"gallery/image{i}.jpg" for i in range(len(scores))]
    (root / "gallery").mkdir()
    for path in paths:
        Image.new("RGB", (8, 6)).save(root / path)
    if kind == "table":
        return TableStorage(
            pa.table({"path": paths, "score": scores}),
            options=TableStorageOptions(root=str(root), source_column="path", skip_dimension_probe=True),
        )
    if kind == "dataset":
        storage = DatasetStorage({"gallery": [str(root / path) for path in paths]})
    else:
        storage = MemoryStorage(str(root))
        storage.load_index("/")
        storage.load_index("/gallery")
    for path, score in zip(paths, scores, strict=True):
        if score is not None:
            item = "/" + path
            storage.set_sidecar(item, {**storage.ensure_sidecar(item), "metrics": {"score": score}})
    return storage


@pytest.mark.parametrize("kind", ["folder", "dataset", "table"])
def test_one_sided_filters_share_membership_and_counts_without_sharing_cache_entries(
    tmp_path: Path, kind: str,
) -> None:
    app = create_app_from_storage(_storage(tmp_path, kind))
    headers = {"X-Lenslet-Client-Session": "bounds", "X-Lenslet-Query-Revision": "1"}

    async def check() -> None:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test", headers=headers,
        ) as client:
            async def post(route: str, body: dict[str, Any]) -> dict[str, Any]:
                response = await client.post("/folders/" + route, json=body)
                assert response.status_code == 200, response.text
                return response.json()

            fields = await client.get("/folders/fields", params={"path": "/gallery"})
            assert fields.json()["metric_keys"] == ["score"]
            keys = set()
            for bounds, expected in (
                ({"max": 0}, [-2, 0]), ({"min": 0}, [0, 2, 3]), ({"min": 0, "max": 0}, [0]),
            ):
                body = {
                    "path": "/gallery", "recursive": True, "limit": 1,
                    "filters": {"and": [{"metricRange": {"key": "score", **bounds}}]},
                    "sort": {"kind": "metric", "key": "score", "dir": "asc"},
                    "projection": {"metric_keys": ["score"]},
                    "facet_fields": {"metric_keys": ["score"], "include_ratings": True},
                }
                page = await post("query", body)
                facets = await post("facets", body)
                assert page["analysis_query_key"] == facets["analysis_query_key"]
                keys.add(page["analysis_query_key"])
                assert page["scope_total"] == 5
                assert page["filtered_total"] == facets["total_items"] == len(expected)
                assert sum(facets["rating_counts"].values()) == len(expected)
                histogram = facets["metrics"]["score"]["histogram"]
                assert histogram["count"] == sum(histogram["bins"]) == len(expected)
                assert (histogram["min"], histogram["max"]) == (expected[0], expected[-1])
                assert page["items"][0]["metrics"]["score"] == expected[0]
                rest = await post("query", {**body, "offset": 1, "limit": 5})
                assert [row["metrics"]["score"] for row in rest["items"]] == expected[1:]
            assert len(keys) == 3

            # Exclude the highest score before computing the derived population.
            derived = "@derived/negative"
            combined = {
                "path": "/gallery", "recursive": True,
                "filters": {"and": [
                    {"metricRange": {"key": "score", "max": 2}},
                    {"metricRange": {"key": derived, "max": 0}},
                ]},
                "derived_metric": {
                    "version": 1, "id": "negative", "name": "Negative", "intercept": 0,
                    "numericTerms": [{"key": "score", "weight": -1, "missing": "invalid"}],
                },
                "facet_fields": {
                    "metric_keys": [derived],
                    "histogram_domains": {derived: {"min": -3, "max": 2}},
                },
                "window_paths": ["/gallery/image1.jpg", "/gallery/image3.jpg"],
            }
            page = await post("query", combined)
            assert page["filtered_total"] == 2
            assert page["derived_metric_status"]["score_population_count"] == 3
            assert [row["name"] for row in page["items"]] == ["image3.jpg"]
            facets = await post("facets", combined)
            assert facets["total_items"] == 2 and facets["metric_keys"] == [derived]
            histogram = facets["metrics"][derived]["histogram"]
            assert histogram["count"] == 2
            assert histogram["bins"][8] == histogram["bins"][24] == 1

    asyncio.run(check())


@pytest.mark.parametrize("kind", ["folder", "dataset", "table"])
def test_filtered_facets_use_population_bins_independent_of_page_and_missing_rows(
    tmp_path: Path, kind: str,
) -> None:
    app = create_app_from_storage(_storage(tmp_path, kind))
    headers = {"X-Lenslet-Client-Session": "overlay", "X-Lenslet-Query-Revision": "1"}

    async def check() -> None:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test", headers=headers,
        ) as client:
            async def facets(fields: dict[str, Any], **options: Any) -> dict[str, Any]:
                response = await client.post("/folders/facets", json={
                    "path": "/gallery", "recursive": True, "limit": 1,
                    "facet_fields": fields, **options,
                })
                assert response.status_code == 200, response.text
                return response.json()

            fields = {"metric_keys": ["score"]}
            population = await facets(fields)
            histogram = population["metrics"]["score"]["histogram"]
            assert population["total_items"] == 5 and histogram["count"] == 4
            domain = {"min": histogram["min"], "max": histogram["max"]}
            assert domain == {"min": -2, "max": 3}
            shared = {**fields, "histogram_domains": {"score": domain}}
            filters = {"and": [{"metricRange": {"key": "score", "min": 0, "max": 2}}]}
            automatic = await facets(fields, filters=filters)
            overlay = await facets(shared, filters=filters)
            assert automatic["analysis_query_key"] == overlay["analysis_query_key"]
            assert automatic["metrics"]["score"]["histogram"]["min"] == 0
            expected = [0] * 40
            expected[16] = expected[32] = 1
            assert overlay["metrics"]["score"]["histogram"] == {**domain, "count": 2, "bins": expected}
            empty = await facets(shared, filters={"and": [{"metricRange": {"key": "score", "min": 4}}]})
            assert empty["total_items"] == 0
            assert empty["metrics"].get("score", {}).get("histogram") is None

    asyncio.run(check())


def test_histogram_domains_must_describe_requested_fields_with_finite_endpoints() -> None:
    for bounds in (
        {}, {"min": 1}, {"min": None, "max": 1}, {"min": "0", "max": 1},
        {"min": 0, "max": True}, {"min": 1, "max": 0}, {"min": 0, "max": math.inf},
    ):
        with pytest.raises(ValidationError):
            BrowseFacetFieldsPayload.model_validate({
                "metric_keys": ["score"], "histogram_domains": {"score": bounds},
            })
    with pytest.raises(ValidationError):
        BrowseFacetFieldsPayload.model_validate({
            "metric_keys": ["score"], "histogram_domains": {"other": {"min": 0, "max": 1}},
        })


def test_metric_range_requires_at_least_one_finite_numeric_bound() -> None:
    for bounds in (
        {}, {"min": None}, {"min": None, "max": 2}, {"min": 2, "max": None},
        {"min": ""}, {"max": "0"}, {"min": False}, {"max": math.nan},
        {"min": -math.inf}, {"max": math.inf}, {"min": 2, "max": 1},
    ):
        with pytest.raises(ValidationError):
            BrowseQueryMetricRangePayload.model_validate({"key": "score", **bounds})
    for bounds in ({"min": 0}, {"max": 0}, {"min": -0.5, "max": 0.5}):
        payload = {"key": "score", **bounds}
        assert BrowseQueryMetricRangePayload.model_validate(payload).model_dump() == payload


def test_rejected_bounds_return_serializable_validation_errors(tmp_path: Path) -> None:
    app = create_app_from_storage(_storage(tmp_path, "table"))

    async def check() -> None:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test",
        ) as client:
            for route in ("/folders/query", "/folders/facets"):
                ordinary = await client.post(route, json={
                    "filters": {"and": [{"metricRange": {"key": "score", "min": None, "max": 2}}]},
                })
                assert ordinary.status_code == 422
                assert any(error["loc"][-1] == "min" for error in ordinary.json()["detail"])

                # A valid JSON literal can overflow the server's floating-point representation.
                overflow = await client.post(
                    route, headers={"Content-Type": "application/json"},
                    content='{"filters":{"and":[{"metricRange":{"key":"score","max":1e309}}]}}',
                )
                assert overflow.status_code == 422
                [error] = overflow.json()["detail"]
                assert error["type"] == "finite_number" and error["loc"][-1] == "max"
                assert "input" not in error

    asyncio.run(check())
