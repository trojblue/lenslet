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

from lenslet.server import StorageAppOptions, create_app_from_storage
from lenslet.storage.dataset import DatasetStorage
from lenslet.storage.memory import MemoryStorage
from lenslet.storage.table import TableStorage, TableStorageOptions
from lenslet.web.models import BrowseFacetFieldsPayload, BrowseQueryMetricRangePayload, BrowseQueryRequest
from lenslet.workspace import Workspace


def _storage(
    root: Path, kind: str, scores: tuple[float | None, ...] = (None, -2.0, 0.0, 2.0, 3.0),
) -> MemoryStorage | DatasetStorage | TableStorage:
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
def test_metric_anchor_centers_the_first_closest_filtered_score(tmp_path: Path, kind: str) -> None:
    app = create_app_from_storage(_storage(tmp_path, kind, (None, -2, -2, 0, 2, 2, 4, 4, 6)))
    headers = {"X-Lenslet-Client-Session": "seek", "X-Lenslet-Query-Revision": "1"}
    sort = {"kind": "metric", "key": "score", "dir": "asc"}
    body = {
        "path": "/gallery", "recursive": True, "limit": 3, "sort": sort,
        "filters": {"and": [{"nameNotContains": {"value": "image8"}}]},
        "projection": {"metric_keys": ["score"]},
    }

    async def check() -> None:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test", headers=headers,
        ) as client:
            async def post(route: str = "query", **options: Any) -> dict[str, Any]:
                response = await client.post("/folders/" + route, json={**body, **options})
                assert response.status_code == 200, response.text
                return response.json()

            first = await post()
            tied = await post(anchor_value=3)
            last = await post(anchor_value=6)
            facets = await post("facets", anchor_value=6)
            assert len({page["request_token"] for page in (first, tied, last)}) == 3
            assert all(page["analysis_query_key"] == facets["analysis_query_key"] for page in (first, tied, last))
            assert tied["filtered_total"] == facets["total_items"] == 8
            assert facets["metrics"]["score"]["histogram"]["count"] == 7
            assert tied["offset"] == 2
            assert [row["name"] for row in tied["items"]] == ["image3.jpg", "image4.jpg", "image5.jpg"]
            assert last["offset"] == 4
            assert [row["metrics"]["score"] for row in last["items"]] == [2, 4, 4]

            path = tied["items"][1]["path"]
            align_left = await post(anchor_path=path, anchor_before=0)
            align_right = await post(anchor_path=path, anchor_before=2)
            centered = await post(anchor_path=path)
            assert [page["offset"] for page in (align_left, align_right, centered)] == [3, 1, 2]
            assert align_left["items"][0]["path"] == align_right["items"][-1]["path"] == path
            assert len({page["request_token"] for page in (align_left, align_right, centered)}) == 3
            assert align_left["analysis_query_key"] == align_right["analysis_query_key"] == facets["analysis_query_key"]
            final = await post(anchor_path="/gallery/image0.jpg", anchor_before=0)
            assert final["offset"] == 7 and len(final["items"]) == 1

            desc = {**sort, "dir": "desc"}
            for target, expected in ((3, 6), (2.4, 4), (0, 3), (-10, 1)):
                page = await post(sort=desc, anchor_value=target, limit=1, projection={})
                assert page["items"][0]["name"] == f"image{expected}.jpg"
                assert page["items"][0]["metrics"] is None

            derived = "@derived/negative"
            page = await post(
                sort={**desc, "key": derived}, anchor_value=-3.8, projection={"metric_keys": [derived]},
                derived_metric={
                    "version": 1, "id": "negative", "name": "Negative", "intercept": 0,
                    "numericTerms": [{"key": "score", "weight": -1, "missing": "invalid"}],
                },
            )
            assert page["offset"] == 4
            assert page["items"][1]["metrics"] == {derived: -4}
            assert page["derived_metric_status"]["score_population_count"] == 8
            missing = await client.post("/folders/query", json={
                **body, "sort": {**sort, "key": "absent"}, "anchor_value": 1,
            })
            assert missing.status_code == 422 and "absent" in missing.json()["detail"]
            empty = await post(anchor_value=1, filters={"and": [{"metricRange": {"key": "score", "min": 9}}]})
            assert empty["offset"] == empty["filtered_total"] == 0 and empty["items"] == []

    asyncio.run(check())


def test_anchor_before_requires_a_path_and_a_position_within_the_page() -> None:
    for invalid in (
        {"anchor_path": None}, {"anchor_before": -1}, {"anchor_before": 3},
        {"anchor_before": "1"}, {"anchor_before": True},
    ):
        with pytest.raises(ValidationError):
            BrowseQueryRequest.model_validate({
                "anchor_path": "/gallery/image0.jpg", "limit": 3, "anchor_before": 1, **invalid,
            })


def test_metric_anchor_requires_one_finite_value_and_a_metric_sort() -> None:
    body = {"anchor_value": 0, "sort": {"kind": "metric", "key": "score"}}
    for invalid in (
        {"sort": {"kind": "builtin", "key": "name"}}, {"offset": 1},
        {"anchor_path": "/image.jpg"}, {"window_paths": ["/image.jpg"]},
        {"anchor_value": False}, {"anchor_value": "0"}, {"anchor_value": math.inf},
        {"anchor_value": -math.inf}, {"anchor_value": math.nan},
    ):
        with pytest.raises(ValidationError):
            BrowseQueryRequest.model_validate({**body, **invalid})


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


def test_missing_filter_requires_only_a_nonempty_metric_key() -> None:
    for raw in ({}, {"key": None}, {"key": 4}, {"key": " "}, {"key": "score", "min": 0}):
        with pytest.raises(ValidationError):
            BrowseQueryRequest.model_validate({"filters": {"and": [{"metricMissing": raw}]}})


@pytest.mark.parametrize("kind", ["folder", "dataset", "table"])
def test_missing_values_filter_known_fields_before_scoring_and_applied_scores_afterwards(
    tmp_path: Path, kind: str,
) -> None:
    storage = _storage(tmp_path, kind, (None, 0, None, 2, None))
    app = create_app_from_storage(storage)
    headers = {"X-Lenslet-Client-Session": "missing", "X-Lenslet-Query-Revision": "1"}
    key = "@derived/result"
    raw = {"metricMissing": {"key": "score"}}
    derived = {"metricMissing": {"key": key}}
    term = {"key": "score", "weight": 1, "missing": "invalid", "zNormalize": True}
    formula = {"version": 1, "id": "result", "name": "Result", "intercept": 0, "numericTerms": [term]}
    body = {
        "path": "/gallery", "recursive": True, "limit": 2, "derived_metric": formula,
        "sort": {"kind": "builtin", "key": "name", "dir": "asc"},
        "facet_fields": {"metric_keys": ["score", key], "include_ratings": True},
        "projection": {"metric_keys": ["score", key]},
    }

    async def check() -> None:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test", headers=headers,
        ) as client:
            async def post(*clauses: dict[str, Any], route: str = "query", **options: Any) -> dict[str, Any]:
                response = await client.post("/folders/" + route, json={
                    **body, "filters": {"and": list(clauses)}, **options,
                })
                assert response.status_code == 200, response.text
                return response.json()

            page = await post(derived)
            facets = await post(derived, route="facets")
            assert page["analysis_query_key"] == facets["analysis_query_key"]
            assert page["filtered_total"] == facets["total_items"] == facets["rating_counts"]["0"] == 3
            assert page["derived_metric_status"]["score_population_count"] == 5
            assert page["derived_metric_status"]["valid_count"] == 2
            assert not facets["metrics"].get(key, {}).get("histogram")
            assert [item["name"] for item in page["items"]] == ["image0.jpg", "image2.jpg"]
            selected = await post(raw, derived, window_paths=["/gallery/image1.jpg", "/gallery/image4.jpg"])
            assert selected["window_positions"] == [2]
            status = selected["derived_metric_status"]
            assert status["status"] == "applied" and status["invalid_count"] == status["score_population_count"] == 3
            assert selected["analysis_query_key"] != page["analysis_query_key"]
            zero = {**formula, "numericTerms": [{**term, "missing": "zero"}]}
            assert (await post(derived, derived_metric=zero))["filtered_total"] == 0
            histogram = (await post(raw, route="facets", derived_metric=zero))["metrics"][key]["histogram"]
            assert histogram["count"] == sum(histogram["bins"]) == 3
            assert histogram["min"] == histogram["max"] == 0

            unknown = {"metricMissing": {"key": "absent"}}
            absent = {**formula, "numericTerms": [{**term, "key": "absent"}]}
            for clause, spec in (
                (unknown, None), (derived, None), (derived, absent), (derived, {**formula, "id": "old"}),
            ):
                assert (await post(clause, derived_metric=spec))["filtered_total"] == 0

            path = "/gallery/image2.jpg"
            previous = storage.ensure_sidecar(path)
            storage.set_sidecar(path, {**previous, "metrics": {"score": 0}})
            assert (await post(derived))["filtered_total"] == 2
            assert (await post(raw, route="facets"))["total_items"] == 2
            storage.set_sidecar(path, previous)
            assert (await post(raw))["filtered_total"] == 3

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


@pytest.mark.parametrize("kind", ["folder", "dataset", "table"])
def test_combined_sort_uses_unprojected_values_and_reorders_after_peer_edits(tmp_path: Path, kind: str) -> None:
    storage = _storage(tmp_path, kind, (2, 2, 2, 2, 2, 2, 1, None))
    paths = [f"/gallery/image{i}.jpg" for i in range(8)]

    def update(i: int, star: int, blur: int, rating: int) -> None:
        sidecar = storage.ensure_sidecar(paths[i])
        metrics = {**(sidecar.get("metrics") or {}), "blur": blur, "rating": rating}
        storage.set_sidecar(paths[i], {**sidecar, "star": star, "metrics": metrics})

    for index, values in enumerate(((2, 1, 8), (4, 1, 3), (4, 2, 0), (5, 1, 5), (5, 1, 4), (0, 0, 0))):
        update(index, *values)
    app = create_app_from_storage(storage)
    headers = {"X-Lenslet-Client-Session": "multi", "X-Lenslet-Query-Revision": "1"}
    body = {
        "path": "/gallery", "recursive": True, "limit": 2,
        "sort": {"kind": "metric", "key": "score", "dir": "asc", "thenBy": [
            {"kind": "builtin", "key": "rating", "dir": "desc"},
            {"kind": "metric", "key": "@derived/sharpness", "dir": "desc"},
            {"kind": "metric", "key": "rating", "dir": "asc"},
        ]},
        "derived_metric": {
            "version": 1, "id": "sharpness", "name": "Sharpness", "intercept": 0,
            "numericTerms": [{"key": "blur", "weight": -1, "missing": "invalid"}],
        },
        "projection": {"metric_keys": ["score"]},
    }

    async def check() -> None:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test", headers=headers,
        ) as client:
            async def page(expected: list[int], **options: Any) -> dict[str, Any]:
                response = await client.post("/folders/query", json={**body, **options})
                assert response.status_code == 200, response.text
                result = response.json()
                assert [row["path"] for row in result["items"]] == [paths[i] for i in expected]
                return result

            first = await page([6, 4])
            assert first["items"][1]["metrics"] == {"score": 2}
            assert "star" in first["dependency_manifest"]["fields"]
            assert set(first["dependency_manifest"]["metric_keys"]) >= {"score", "rating", "blur", "@derived/sharpness"}
            await page([3, 1], offset=2)
            await page([4], anchor_value=2, limit=1)
            await page([2, 0], anchor_path=paths[2], anchor_before=0)
            picks = await page([3, 5], window_paths=[paths[5], paths[3]])
            assert picks["window_positions"] == [2, 6]
            assert picks["generation_token"] == first["generation_token"]
            update(5, 5, 0, 0)
            changed = await page([6, 5])
            assert changed["generation_token"] != first["generation_token"]
            update(3, 5, 1, 3)
            await page([3, 4], offset=2)
            update(4, 5, -1, 4)
            await page([6, 4])

    asyncio.run(check())


@pytest.mark.parametrize("kind", ["folder", "dataset", "table"])
@pytest.mark.parametrize("combined", [False, True])
def test_sort_distinguishes_missing_fields_from_empty_matches(tmp_path: Path, kind: str, combined: bool) -> None:
    app = create_app_from_storage(
        _storage(tmp_path, kind, (None, None, 2)),
        options=StorageAppOptions(workspace=Workspace.for_dataset(None, can_write=False)),
    )
    headers = {"X-Lenslet-Client-Session": "sparse", "X-Lenslet-Query-Revision": "1"}

    def request(key: str) -> dict[str, Any]:
        term = {"kind": "metric", "key": key, "dir": "desc"}
        return {
            "path": "/gallery", "recursive": True,
            "filters": {"and": [{"nameNotContains": {"value": "image2"}}]},
            "sort": {"kind": "builtin", "key": "rating", "dir": "asc", "thenBy": [term]} if combined else term,
        }

    async def check() -> None:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test", headers=headers,
        ) as client:
            assert (await client.get("/health")).json()["can_write"] is False
            for route, total in (("/folders/query", "filtered_total"), ("/folders/facets", "total_items")):
                sparse = await client.post(route, json=request("score"))
                assert sparse.status_code == 200, sparse.text
                assert sparse.json()[total] == 2
                missing = await client.post(route, json=request("unknown"))
                assert missing.status_code == 422 and "unknown" in missing.json()["detail"]
                assert (await client.post(route, json=request("@derived/a"))).status_code == 422
            derived = {**request("@derived/a"), "derived_metric": {
                "version": 1, "id": "a", "name": "A", "intercept": 0,
                "numericTerms": [{"key": "unknown", "weight": 1, "missing": "invalid"}],
            }}
            unavailable = await client.post("/folders/query", json=derived)
            assert unavailable.status_code == 200, unavailable.text
            assert unavailable.json()["derived_metric_status"]["status"] == "unavailable"
            mismatch = {**derived, **request("@derived/b")}
            assert (await client.post("/folders/query", json=mismatch)).status_code == 422

    asyncio.run(check())


def test_combined_sort_requires_two_to_four_distinct_numeric_or_rating_fields() -> None:
    metric = {"kind": "metric", "key": "score", "dir": "asc"}
    stars = {"kind": "builtin", "key": "rating", "dir": "desc"}
    assert BrowseQueryRequest.model_validate({"sort": metric}).sort.model_dump(by_alias=True) == metric
    for sort in (
        {**metric, "thenBy": []},
        {**metric, "thenBy": None},
        {**metric, "thenBy": stars},
        {**metric, "thenBy": [{**metric, "key": key} for key in "abcd"]},
        {**metric, "thenBy": [{**metric, "dir": "desc"}]},
        {**metric, "thenBy": [stars, stars]},
        {**metric, "thenBy": [{**stars, "thenBy": [metric]}]},
        {**stars, "key": "random", "thenBy": [metric]},
        {**metric, "thenBy": [{**stars, "key": "name"}]},
        {**stars, "thenBy": [{**metric, "key": " a "}]},
        {**metric, "thenBy": [{**stars, "dir": "down"}]},
        {"kind": "metric", "key": "score", "thenBy": [stars]},
        {**metric, "thenBy": [{"kind": "builtin", "key": "rating"}]},
        {**metric, "then_by": [stars]},
    ):
        with pytest.raises(ValidationError):
            BrowseQueryRequest.model_validate({"sort": sort})
