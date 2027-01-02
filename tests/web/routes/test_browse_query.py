from __future__ import annotations

import asyncio
import math
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from functools import partial
from pathlib import Path
from threading import Event
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import httpx
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from fastapi import FastAPI, HTTPException, Request

import lenslet.web.browse as browse
from lenslet.browse.query import BrowseQuerySpec
from lenslet.server import (
    LocalAppOptions,
    TableAppOptions,
    create_app,
    create_app_from_storage,
    create_app_from_table,
)
from lenslet.storage.dataset import DatasetStorage
from lenslet.storage.memory import MemoryStorage
from lenslet.storage.table import TableStorage, TableStorageOptions
from lenslet.storage.table.query_engine import TableFilterAnalysis
from lenslet.web.context import get_app_context, get_app_runtime
from lenslet.web.models import BrowseItemPayload
from tests.helpers import app_client, make_image, query_headers
from tests.web.folders import post_folder

pytestmark = pytest.mark.anyio

GALLERY = {"path": "/gallery", "recursive": True}
PAGE = {**GALLERY, "offset": 0, "limit": 2}
NAME_SORT = {"kind": "builtin", "key": "name", "dir": "asc"}
SCORE_SORT = {"kind": "metric", "key": "score", "dir": "desc"}
TARGET_FILTER = {"and": [{"categoricalIn": {"key": "source_column", "values": ["target"]}}]}


def _six_row_table(root: Path) -> FastAPI:
    rows = []
    for i in range(6):
        path = f"gallery/img{i}.jpg"
        make_image(root / path)
        rows.append({"path": path, "source_column": "target" if i >= 4 else "other", "score": float(i)})
    return create_app_from_table(
        rows,
        options=TableAppOptions(base_dir=str(root), source_column="path", skip_dimension_probe=True),
    )


@asynccontextmanager
async def _browse_client(
    app: FastAPI, session: str = "browse-query-tests",
) -> AsyncIterator[httpx.AsyncClient]:
    # Exercise lazy query startup without starting the other background services.
    try:
        async with app_client(app, headers=query_headers(session), lifespan=False) as client:
            yield client
    finally:
        await get_app_runtime(app).query_coordinator.close()


@pytest.fixture
async def table_client(tmp_path: Path) -> AsyncIterator[httpx.AsyncClient]:
    async with _browse_client(_six_row_table(tmp_path)) as client:
        yield client


async def test_query_can_resolve_selected_images_without_fetching_intervening_pages(
    table_client: httpx.AsyncClient,
) -> None:
    body = {
        "path": "/gallery",
        "recursive": True,
        "limit": 3,
        "filters": {"and": [{"categoricalIn": {"key": "source_column", "values": ["other"]}}]},
        "sort": {"kind": "builtin", "key": "name", "dir": "desc"},
        "window_paths": ["/gallery/img0.jpg", "/gallery/img5.jpg", "/gallery/img2.jpg"],
    }
    payload = await post_folder(table_client, body)
    assert payload["filtered_total"] == 4
    assert payload["window_positions"] == [1, 3]
    assert [item["path"] for item in payload["items"]] == ["/gallery/img2.jpg", "/gallery/img0.jpg"]

    for invalid in ({"offset": 1}, {"limit": 2}, {"anchor_path": "/gallery/img0.jpg"}, {"window_paths": []}):
        response = await table_client.post("/folders/query", json={**body, **invalid})
        assert response.status_code == 422


async def test_browse_query_contract_filters_before_windowing(table_client: httpx.AsyncClient) -> None:
    body = {
        **PAGE,
        "filters": TARGET_FILTER,
        "sort": NAME_SORT,
        "text_query": "img",
        "random_seed": "seed-a",
    }
    query = partial(post_folder, table_client, body)
    payload = await query()
    assert payload["path"] == "/gallery"
    assert payload["scope_total"] == 6
    assert payload["filtered_total"] == 2
    assert payload["offset"] == 0
    assert payload["limit"] == 2
    assert payload["request_token"].startswith("bq_")
    assert payload["analysis_query_key"].startswith("aq_")
    assert payload["generation_token"]
    assert "total_items" not in payload
    assert [item["name"] for item in payload["items"]] == ["img4.jpg", "img5.jpg"]
    assert all(item["metrics"] is None for item in payload["items"])
    assert all(item["categoricals"] is None for item in payload["items"])
    assert payload["folders"] == []
    assert payload["metric_keys"] == []
    assert payload["categorical_keys"] == []
    assert payload["field_capabilities"]["display_metrics"] == []
    assert payload["dependency_manifest"] == {
        "fields": ["name", "notes", "path", "source", "tags", "url"],
        "metric_keys": [],
        "categorical_keys": ["source_column"],
        "unknown": False,
    }

    response = await table_client.get("/folders/fields", params={"path": "/gallery", "recursive": "1"})
    fields = response.raise_for_status().json()
    assert fields["path"] == "/gallery"
    assert fields["metric_keys"] == ["score"]
    assert fields["categorical_keys"] == ["source_column"]
    assert fields["field_capabilities"]["metrics"]["score"]["sortable"] is True
    assert fields["field_capabilities"]["categoricals"]["source_column"]["categorical_input"] is True

    next_payload = await query(offset=1, limit=1)
    assert [item["name"] for item in next_payload["items"]] == ["img5.jpg"]
    assert next_payload["analysis_query_key"] == payload["analysis_query_key"]

    inactive_seed = await query(random_seed="seed-b")
    assert inactive_seed["request_token"] == payload["request_token"]
    changed = await query(sort={**NAME_SORT, "key": "random"}, random_seed="seed-b")
    assert changed["request_token"] != payload["request_token"]

    projection = {"metric_keys": ["score"], "categorical_keys": ["source_column"]}
    projected_payload = await query(projection=projection)
    assert projected_payload["analysis_query_key"] == payload["analysis_query_key"]
    assert projected_payload["request_token"] != payload["request_token"]
    assert projected_payload["items"][0]["metrics"] == {"score": 4.0}
    assert projected_payload["items"][0]["categoricals"] == {"source_column": "target"}
    assert projected_payload["metric_keys"] == ["score"]
    assert projected_payload["categorical_keys"] == ["source_column"]
    assert projected_payload["field_capabilities"]["display_metrics"] == ["score"]

    unfiltered = {"filters": {"and": []}, "text_query": None}
    unanchored = await query(**unfiltered)
    anchored = await query(**unfiltered, anchor_path="gallery/img4.jpg")
    assert anchored["offset"] == 3
    assert [item["name"] for item in anchored["items"]] == ["img3.jpg", "img4.jpg"]
    assert anchored["analysis_query_key"] == unanchored["analysis_query_key"]
    assert anchored["request_token"] != unanchored["request_token"]


async def test_local_parquet_query_keeps_projected_edits_and_categories(tmp_path: Path) -> None:
    make_image(tmp_path / "image.jpg")
    pq.write_table(pa.table({
        "source": ["image.jpg"] * 12,
        "path": [f"frame-{i}.jpg" for i in range(12)],
        "score": [i / 12 for i in range(12)],
        "scene": ["coast", "forest"] * 6,
        "split": ["valid", "train", "train"] * 4,
    }), tmp_path / "items.parquet")
    app = create_app(str(tmp_path), options=LocalAppOptions(source_column="source", path_column="path"))

    async with app_client(app) as client:
        storage = get_app_context(app).storage
        assert isinstance(storage, TableStorage)
        storage.set_sidecar("/frame-0.jpg", {"metrics": {"score": 2.0}, "notes": "check this"})
        response = await client.post("/folders/query", json={
            "path": "/", "recursive": True, "limit": 1,
            "sort": {"kind": "metric", "key": "score", "dir": "desc"},
            "projection": {"metric_keys": ["score"], "categorical_keys": ["scene"]},
        }, headers=query_headers("local-table"))
        assert response.status_code == 200, response.text
        item, = response.json()["items"]
        assert item["path"] == "/frame-0.jpg"
        assert item["metrics"] == {"score": 2.0}
        assert item["notes"] == "check this"
        assert item["mutable_metric_keys"] == ["score"]
        assert item["categoricals"] == {"scene": "coast"}


async def test_table_query_builds_one_lean_payload_per_returned_row(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    conversions: list[int] = []
    original = browse.build_table_query_item_payload

    def count_conversion(*args, **kwargs):
        conversions.append(rows.materialized_item_count)
        return original(*args, **kwargs)

    def reject_generic_conversion(*_args, **_kwargs):
        raise AssertionError("table query windows must bypass generic payload conversion")

    monkeypatch.setattr(browse, "build_table_query_item_payload", count_conversion)
    monkeypatch.setattr(browse, "build_item_payload", reject_generic_conversion)
    app = _six_row_table(tmp_path)
    storage = get_app_context(app).storage
    assert isinstance(storage, TableStorage)
    rows = storage._row_store
    rows.materialized_item_count = 0

    async with _browse_client(app) as client:
        page = await post_folder(
            client, PAGE, sort=NAME_SORT, filters={"and": []},
            projection={"metric_keys": ["score"], "categorical_keys": []},
        )
    assert [item["metrics"] for item in page["items"]] == [{"score": 0.0}, {"score": 1.0}]
    # Convert each row before materializing the next one in the window.
    assert conversions == [1, 2]


async def test_item_detail_hydrates_complete_metrics_outside_query_window(
    table_client: httpx.AsyncClient,
) -> None:
    detail = await table_client.get("/item/detail", params={"path": "/gallery/img0.jpg"})
    assert detail.status_code == 200
    assert detail.json()["metrics"] == {"score": 0.0}


@pytest.mark.parametrize(
    "projection",
    [
        {"metric_keys": [f"metric_{index}" for index in range(65)], "categorical_keys": []},
        {"metric_keys": [], "categorical_keys": [f"category_{index}" for index in range(33)]},
        {"metric_keys": [""], "categorical_keys": []},
        {"metric_keys": ["score", "score"], "categorical_keys": []},
    ],
)
async def test_browse_query_rejects_invalid_projection(
    table_client: httpx.AsyncClient, projection: dict[str, list[str]],
) -> None:
    body = {**PAGE, "sort": NAME_SORT, "filters": {"and": []}, "projection": projection}
    assert (await table_client.post("/folders/query", json=body)).status_code == 422


@pytest.mark.parametrize(
    "facet_fields",
    [
        {"metric_keys": [f"metric_{index}" for index in range(25)], "categorical_keys": []},
        {"metric_keys": ["score", "score"], "categorical_keys": []},
        {"metric_keys": [], "categorical_keys": [""]},
    ],
)
async def test_browse_facets_reject_invalid_field_batches(
    table_client: httpx.AsyncClient, facet_fields: dict[str, list[str]],
) -> None:
    body = {**GALLERY, "filters": {"and": []}, "facet_fields": facet_fields}
    assert (await table_client.post("/folders/facets", json=body)).status_code == 422


@pytest.mark.parametrize("table", [False, True])
async def test_rating_facet_counts_all_matches_independently_of_window(
    tmp_path: Path, table: bool,
) -> None:
    if table:
        app = _six_row_table(tmp_path)
    else:
        paths = [f"/gallery/img{i}.jpg" for i in range(6)]
        storage = _browse_storage(tmp_path, "folder", paths)
        storage.set_sidecar(paths[1], {**storage.get_sidecar_readonly(paths[1]), "star": 4})
        app = create_app_from_storage(storage)
    session = "browse-query-tests" if table else "rating-tests"
    async with _browse_client(app, session) as client:
        payload = await post_folder(
            client, GALLERY, "facets", limit=2,
            filters={"and": [{"nameNotContains": {"value": "img0"}}]},
            window_paths=["/gallery/img1.jpg", "/gallery/img2.jpg"],
            facet_fields={"include_ratings": True},
        )
    assert payload["total_items"] == 5
    assert payload["rating_counts"] == {
        "0": 5 if table else 4, "1": 0, "2": 0, "3": 0, "4": 0 if table else 1, "5": 0,
    }
    assert "star" in payload["dependency_manifest"]["fields"]
    assert not payload["metrics"] and not payload["categoricals"]


def _browse_storage(tmp_path: Path, kind: str, paths: list[str]) -> MemoryStorage | DatasetStorage | TableStorage:
    for path in paths:
        make_image(tmp_path / path[1:])
    if kind == "dataset":
        return DatasetStorage({"gallery": [str(tmp_path / path[1:]) for path in paths]})
    if kind == "table":
        return TableStorage(
            [{"path": path[1:]} for path in paths],
            options=TableStorageOptions(root=str(tmp_path), source_column="path", skip_dimension_probe=True),
        )
    storage = MemoryStorage(str(tmp_path))
    storage.load_index("/")
    storage.load_index("/gallery")
    return storage


@pytest.mark.parametrize("kind", ["folder", "dataset", "table"])
async def test_note_filter_rechecks_off_page_picks_after_equal_size_membership_change(
    tmp_path: Path, kind: str,
) -> None:
    paths = [f"/gallery/img{i}.jpg" for i in range(4)]
    storage = _browse_storage(tmp_path, kind, paths)
    for path in paths[:3]:
        storage.set_sidecar(path, {**storage.get_sidecar_readonly(path), "notes": "keep"})
    app = create_app_from_storage(storage)

    body = {**GALLERY, "limit": 1, "text_query": "keep", "sort": NAME_SORT}
    async with app_client(app, headers=query_headers("note-filter")) as client:
        query = partial(post_folder, client, body)
        before = await query()
        selected = await query(window_paths=[paths[2]])
        assert selected["window_positions"] == [2]
        assert selected["generation_token"] == before["generation_token"]
        for path, note in ((paths[2], "done"), (paths[3], "keep")):
            storage.set_sidecar(path, {**storage.get_sidecar_readonly(path), "notes": note})
        after = await query()
        assert before["filtered_total"] == after["filtered_total"] == 3
        assert before["items"] == after["items"]
        assert (await query(window_paths=[paths[2]]))["window_positions"] == []
        assert after["generation_token"] != before["generation_token"]


@pytest.mark.parametrize("kind", ["folder", "dataset", "table"])
async def test_rating_order_and_sparse_selection_follow_edits_across_pages(
    tmp_path: Path, kind: str,
) -> None:
    names = ["image10.jpg", "image2.jpg", "image3.jpg", "frame2.jpg", "frame10.jpg"]
    paths = [f"/gallery/{name}" for name in names]
    storage = _browse_storage(tmp_path, kind, paths)
    for path, star in zip(paths, [5, 5, 1, 0, None], strict=True):
        storage.set_sidecar(path, {**storage.get_sidecar_readonly(path), "star": star})
    app = create_app_from_storage(storage)

    async with app_client(app, headers=query_headers("rating-order")) as client:
        async def query(key: str = "rating", direction: str = "desc", **options: Any) -> dict[str, Any]:
            sort = {"kind": "builtin", "key": key, "dir": direction}
            return await post_folder(client, {**GALLERY, "limit": 5, "sort": sort}, **options)

        for direction, expected in (("desc", [1, 0, 2, 3, 4]), ("asc", [2, 1, 0, 3, 4])):
            result = await query(direction=direction)
            assert [item["path"] for item in result["items"]] == [paths[i] for i in expected]
        sparse = {"window_paths": [paths[4], paths[2]], "limit": 2}
        before = await query(**sparse)
        assert before["window_positions"] == [2, 4]
        other_page = await query(offset=2, limit=2)
        assert before["generation_token"] == other_page["generation_token"]
        assert before["order_token"] == other_page["order_token"]
        # One star becomes two, still behind the two five-star photos.
        storage.set_sidecar(paths[2], {**storage.get_sidecar_readonly(paths[2]), "star": 2})
        assert before["order_token"] == (await query(**sparse))["order_token"]
        by_name = await query("name")
        unrated = {"filters": {"and": [{"starsIn": {"values": [0]}}]}}
        filtered = await query("name", **unrated)
        storage.set_sidecar(paths[4], {**storage.get_sidecar_readonly(paths[4]), "star": 4})
        after = await query(**sparse)
        assert after["window_positions"] == [2, 3]
        assert [item["path"] for item in after["items"]] == [paths[4], paths[2]]
        assert after["generation_token"] != before["generation_token"]
        assert after["order_token"] != before["order_token"]
        assert by_name["generation_token"] == (await query("name"))["generation_token"]
        assert filtered["generation_token"] != (await query("name", **unrated))["generation_token"]

        # Malformed imports and explicitly cleared ratings are both unrated.
        storage.set_sidecar(paths[3], {**storage.get_sidecar_readonly(paths[3]), "star": True})
        storage.set_sidecar(paths[4], {**storage.get_sidecar_readonly(paths[4]), "star": None})
        cleared = await query(**unrated)
        assert [(row["path"], row["star"]) for row in cleared["items"]] == [
            (paths[3], None), (paths[4], None),
        ]
        assert cleared["generation_token"] != after["generation_token"]


@pytest.mark.parametrize("kind", ["folder", "dataset", "table"])
async def test_order_check_distinguishes_own_removals_from_an_unseen_peer_swap(
    tmp_path: Path, kind: str,
) -> None:
    paths = [f"/gallery/{n}.jpg" for n in range(6)]
    storage = _browse_storage(tmp_path, kind, paths)
    app = create_app_from_storage(storage)

    def rate(index: int, stars: int) -> None:
        path = paths[index]
        storage.set_sidecar(path, {**storage.get_sidecar_readonly(path), "star": stars})

    body = {
        **GALLERY,
        "limit": 1,
        "sort": {"kind": "builtin", "key": "rating", "dir": "desc"},
        "filters": {"and": [{"starsNotIn": {"values": [1]}}]},
    }
    async with app_client(app, headers=query_headers("viewer-order")) as client:
        query = partial(post_folder, client, body)
        rate(0, 5)
        before = await query()
        assert "adjusted_order_token" not in before
        rate(1, 1)
        rate(2, 1)
        edits = [{"path": path, "index": 1, "insert": True} for path in paths[1:3]]
        removed = await query(order_check=edits)
        assert removed["adjusted_order_token"] == before["order_token"]
        assert removed["request_token"] != (await query())["request_token"]
        rate(5, 4)
        peer = await query(order_check=edits)
        assert peer["items"] == removed["items"]
        assert peer["filtered_total"] == removed["filtered_total"]
        assert peer["adjusted_order_token"] != before["order_token"]
        rate(5, 0)
        rate(2, 0)
        undo = {"path": paths[2], "index": 1, "insert": False}
        assert (await query(order_check=[undo]))["adjusted_order_token"] == removed["order_token"]
        assert "adjusted_order_token" not in await query(order_check=[{**undo, "index": 2}])


def _remote_table(
    entries: list[dict[str, Any]], *, categorical_columns: tuple[str, ...] = (),
) -> TableStorage:
    rows = [
        {
            "source": f"https://example.test/gallery/img{i}.jpg",
            "path": f"gallery/img{i}.jpg",
            "width": 8,
            "height": 6,
            **entry,
        }
        for i, entry in enumerate(entries)
    ]
    return TableStorage(rows, options=TableStorageOptions(
        source_column="source", path_column="path", categorical_columns=categorical_columns,
        skip_dimension_probe=True, allow_local=False,
    ))


def _facet_table(count: int) -> TableStorage:
    rows = [
        {"score": float(i), "unused": float(i + 10), "split": "train" if i % 2 else "test"}
        for i in range(count)
    ]
    return _remote_table(rows, categorical_columns=("split",))


async def test_table_facets_read_only_requested_fields(monkeypatch: pytest.MonkeyPatch) -> None:
    storage = _facet_table(6)
    read_metrics: list[str] = []
    original = storage.query_engine.iter_metric_values

    def track_metric(analysis, key):
        read_metrics.append(key)
        return original(analysis, key)

    monkeypatch.setattr(storage.query_engine, "iter_metric_values", track_metric)
    async with _browse_client(create_app_from_storage(storage)) as client:
        payload = await post_folder(
            client, GALLERY, "facets", filters={"and": []},
            facet_fields={"metric_keys": ["score"], "categorical_keys": ["split"]},
        )
    assert read_metrics == ["score"]
    assert payload["metric_keys"] == ["score"]
    assert payload["categorical_keys"] == ["split"]
    assert set(payload["metrics"]) == {"score"}
    assert set(payload["categoricals"]) == {"split"}


async def test_concurrent_table_facet_batches_keep_distinct_results() -> None:
    storage = _facet_table(50)
    original = storage.facet_summary_for_query_from_analysis

    def slow_facets(*args, **kwargs):
        time.sleep(0.05)
        return original(*args, **kwargs)

    storage.facet_summary_for_query_from_analysis = slow_facets
    app = create_app_from_storage(storage)
    body = {**GALLERY, "filters": {"and": []}}
    async with _browse_client(app, "facet-batch-tab") as client:
        async def facets(metric: str, categories: list[str]) -> httpx.Response:
            fields = {"metric_keys": [metric], "categorical_keys": categories}
            return await client.post("/folders/facets", json={**body, "facet_fields": fields})

        score_response, other_response = await asyncio.gather(
            facets("score", []), facets("unused", ["split"]),
        )

    assert score_response.status_code == other_response.status_code == 200
    assert score_response.json()["metric_keys"] == ["score"]
    assert score_response.json()["categorical_keys"] == []
    assert other_response.json()["metric_keys"] == ["unused"]
    assert other_response.json()["categorical_keys"] == ["split"]


async def test_concurrent_tabs_share_one_filter_and_only_matching_projections() -> None:
    storage = _remote_table([{"score": float(i)} for i in range(200)])
    original = storage.query_engine.analyze_filter
    calls = 0

    def counted_analysis(*args, **kwargs):
        nonlocal calls
        calls += 1
        time.sleep(0.05)
        return original(*args, **kwargs)

    storage.query_engine.analyze_filter = counted_analysis
    app = create_app_from_storage(storage)
    body = {
        "path": "/gallery",
        "recursive": True,
        "offset": 0,
        "limit": 20,
        "filters": {"and": [{"metricRange": {"key": "score", "min": 10, "max": 150}}]},
        "sort": {"kind": "metric", "key": "score", "dir": "desc"},
    }
    with_ratings = {**body, "facet_fields": {"include_ratings": True}}
    async with _browse_client(app, "shared-tab") as client:
        query, peer, ratings, facets = await asyncio.gather(
            client.post("/folders/query", json=body),
            client.post("/folders/query", json=body, headers={"X-Lenslet-Client-Session": "peer"}),
            client.post("/folders/query", json=with_ratings),
            client.post("/folders/facets", json=body),
        )
        assert storage._row_store.materialized_item_count == 40
        path = query.json()["items"][0]["path"]
        storage.set_sidecar(path, {"star": 5})
        with patch.object(storage, "order_table_analysis", side_effect=AssertionError("redundant metric sort")):
            page, counts = await asyncio.gather(
                post_folder(client, with_ratings), post_folder(client, with_ratings, "facets"),
            )
        assert page["items"][0]["path"] == path
        assert page["items"][0]["star"] == 5
        assert counts["rating_counts"]["5"] == 1
        health = await client.get("/health")

    assert query.status_code == peer.status_code == ratings.status_code == facets.status_code == 200
    assert calls == 1
    assert query.json() == peer.json()
    assert "star" not in query.json()["dependency_manifest"]["fields"]
    assert "star" in ratings.json()["dependency_manifest"]["fields"]
    assert query.json()["filtered_total"] == facets.json()["total_items"] == 141
    counters = health.json()["hotpath"]["counters"]
    assert counters["analysis_active_work"] == 0
    assert counters["analysis_queued_work"] == 0


@pytest.mark.parametrize("column_bound", [False, True])
@pytest.mark.parametrize(("route", "stage"), [
    ("/folders/query", "order_table_analysis"),
    ("/folders/facets", "facet_summary_for_query_from_analysis"),
])
async def test_pending_analysis_cannot_project_rows_into_a_new_image_column(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, route: str, stage: str, column_bound: bool,
) -> None:
    for name in ("first.jpg", "last.jpg"):
        make_image(tmp_path / name)
    app = create_app_from_table(
        [
            {"path": "one.jpg", "original": "first.jpg", "candidate": "last.jpg"},
            {"path": "two.jpg", "original": "last.jpg", "candidate": None},
        ],
        options=TableAppOptions(
            base_dir=str(tmp_path), source_column="original", path_column="path",
            trusted_write_origins=("http://test",),
        ),
    )
    started, release = Event(), Event()
    operation = getattr(TableStorage, stage)

    def hold_after_filter(storage: TableStorage, *args: Any, **kwargs: Any) -> Any:
        started.set()
        assert release.wait(timeout=10)
        return operation(storage, *args, **kwargs)

    monkeypatch.setattr(TableStorage, stage, hold_after_filter)

    headers = {"Origin": "http://test", **query_headers("tab")}
    async with app_client(app, headers=headers) as client:
        body = {"path": "/", "recursive": True, "limit": 3}
        ownership = {}
        if column_bound:
            options = await client.get("/table/source-columns")
            ownership["X-Lenslet-Image-Column"] = options.json()["source_column_id"]
        pending = asyncio.create_task(client.post(route, json=body, headers=ownership))
        try:
            assert await asyncio.to_thread(started.wait, 3)
            change = await client.post("/table/source-column", json={"source_column": "candidate"})
            assert change.status_code == 200
        finally:
            release.set()
            previous = await pending
        expected = "image_column_changed" if column_bound else "analysis_superseded"
        assert previous.status_code == 409 and previous.json()["detail"] == expected
        current = await client.post(route, json=body)
        assert current.status_code == 200
        count = "filtered_total" if route == "/folders/query" else "total_items"
        assert current.json()[count] == 1


async def test_new_interval_releases_worker_after_current_chart(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    storage = TableStorage(
        [{"source": "https://example.test/photo.jpg", "path": "photo.jpg", "a": 1.0, "b": 2.0}],
        options=TableStorageOptions(source_column="source", path_column="path", skip_dimension_probe=True),
    )
    app = create_app_from_storage(storage)
    entered, release = Event(), Event()
    calculated: list[str] = []
    histogram = storage.query_engine.metric_histogram

    def hold_first(analysis: TableFilterAnalysis, key: str, *args: Any) -> Any:
        calculated.append(key)
        entered.set()
        assert release.wait(timeout=10)
        return histogram(analysis, key, *args)

    monkeypatch.setattr(storage.query_engine, "metric_histogram", hold_first)

    async with app_client(app, headers={"X-Lenslet-Client-Session": "range-test"}) as client:
        prior = asyncio.create_task(client.post(
            "/folders/facets", headers={"X-Lenslet-Query-Revision": "1"},
            json={"path": "/", "recursive": True, "facet_fields": {"metric_keys": ["a", "b"]}},
        ))
        try:
            assert await asyncio.to_thread(entered.wait, 3)
            current = asyncio.create_task(client.post(
                "/folders/query", headers={"X-Lenslet-Query-Revision": "2"},
                json={"path": "/", "recursive": True, "filters": {"and": [{"metricRange": {"key": "a", "min": 1}}]}},
            ))
            assert (await asyncio.wait_for(prior, timeout=3)).status_code == 409
        finally:
            release.set()
        response = await asyncio.wait_for(current, timeout=3)
        assert response.status_code == 200 and response.json()["filtered_total"] == 1
        assert calculated == ["a"]


@pytest.mark.parametrize(("route", "stage", "disconnect"), [
    ("/folders/query", "analyze_table_filter", False),
    ("/folders/facets", "analyze_table_filter", True),
    ("/folders/query", "build_table_query_item_payload", False),
    ("/folders/query", "build_table_query_item_payload", True),
])
async def test_new_query_can_replace_abandoned_work_with_the_same_filter(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, route: str, stage: str, disconnect: bool,
) -> None:
    app = _six_row_table(tmp_path)
    owner = get_app_context(app).storage if stage == "analyze_table_filter" else browse
    operation = getattr(owner, stage)
    started, release = Event(), Event()
    replacement_waiting = asyncio.Event()

    def hold_first(*args: Any, **kwargs: Any) -> Any:
        started.set()
        assert release.wait(timeout=10)
        return operation(*args, **kwargs)

    async def is_disconnected(request: Request) -> bool:
        if request.headers["X-Lenslet-Query-Revision"] == "2":
            replacement_waiting.set()
            return False
        return disconnect and started.is_set()

    monkeypatch.setattr(owner, stage, hold_first)
    monkeypatch.setattr(Request, "is_disconnected", is_disconnected)

    async with app_client(app, headers={"X-Lenslet-Client-Session": "tab"}) as client:
        async def read(endpoint: str, revision: int) -> httpx.Response:
            return await client.post(
                endpoint, json={"path": "/gallery", "recursive": True, "limit": 2},
                headers={"X-Lenslet-Query-Revision": str(revision)},
            )

        previous = asyncio.create_task(read(route, 1))
        try:
            assert await asyncio.to_thread(started.wait, 3)
            if disconnect:
                await asyncio.wait_for(previous, timeout=3)
            replacement = asyncio.create_task(read("/folders/query", 2))
            retired = await asyncio.wait_for(previous, timeout=3)
            await asyncio.wait_for(replacement_waiting.wait(), timeout=3)
        finally:
            release.set()
        current = await asyncio.wait_for(replacement, timeout=3)
        assert current.status_code == 200
        assert len(current.json()["items"]) == 2
        if disconnect:
            assert retired.status_code == 204 and not retired.content
        else:
            assert retired.status_code == 409 and retired.json()["detail"] == "analysis_superseded"


async def test_analysis_ownership_headers_are_validated_together(
    table_client: httpx.AsyncClient,
) -> None:
    table_client.headers.pop("X-Lenslet-Client-Session")
    table_client.headers.pop("X-Lenslet-Query-Revision")
    for headers in (
        {"X-Lenslet-Client-Session": "tab-a"},
        {"X-Lenslet-Client-Session": "tab-a", "X-Lenslet-Query-Revision": "01"},
        query_headers("a" * 129),
    ):
        response = await table_client.post("/folders/query", json=PAGE, headers=headers)
        assert response.status_code == 400


async def test_browse_query_rejects_large_metric_sort_hydration_window(
    table_client: httpx.AsyncClient,
) -> None:
    body = {**PAGE, "limit": 50_000, "sort": SCORE_SORT}
    assert (await table_client.post("/folders/query", json=body)).status_code == 422


async def test_browse_query_metric_sort_page_stays_bounded(table_client: httpx.AsyncClient) -> None:
    payload = await post_folder(table_client, PAGE, sort=SCORE_SORT)
    assert payload["limit"] == 2
    assert payload["filtered_total"] == 6
    assert [item["name"] for item in payload["items"]] == ["img5.jpg", "img4.jpg"]


RUBRIC_QUERY = {
    **PAGE,
    "limit": 1,
    "sort": {"kind": "metric", "key": "@derived/rubric_1", "dir": "desc"},
    "derived_metric": {
        "version": 1,
        "id": "rubric_1",
        "name": "Rubric score",
        "intercept": 0.0,
        "numericTerms": [{"key": "score", "weight": 1.0, "missing": "invalid", "zNormalize": True}],
        "categoricalTerms": [{"key": "source_column", "value": "target", "weight": 10.0}],
    },
}


async def test_clearing_or_renaming_an_invalid_score_updates_the_cached_status(
    table_client: httpx.AsyncClient,
) -> None:
    for name in ("First", "Second", None, "First"):
        score = {**RUBRIC_QUERY["derived_metric"], "id": "bad id", "name": name} if name else None
        result = await post_folder(table_client, PAGE, derived_metric=score)
        status = result["derived_metric_status"]
        assert status["status"] == ("invalid" if name else "none")
        assert status.get("display_name") == name
        assert result["filtered_total"] == 6


async def test_browse_query_accepts_derived_metric_for_backend_sort_and_filter(
    table_client: httpx.AsyncClient,
) -> None:
    bounds = {"key": "@derived/rubric_1", "min": 8.0, "max": 20.0}
    payload = await post_folder(
        table_client, RUBRIC_QUERY, filters={"and": [{"metricRange": bounds}]},
        projection={"metric_keys": ["@derived/rubric_1"], "categorical_keys": []},
    )
    assert payload["filtered_total"] == 2
    assert [item["name"] for item in payload["items"]] == ["img5.jpg"]
    expected_score = 10.0 + (5.0 - 2.5) / math.sqrt(35 / 12)
    assert math.isclose(
        payload["items"][0]["metrics"]["@derived/rubric_1"],
        expected_score,
    )
    assert payload["derived_metric_status"] == {
        "key": "@derived/rubric_1",
        "display_name": "Rubric score",
        "status": "applied",
        "score_scope": "query_filtered",
        "score_population_count": 6,
        "valid_count": 6,
        "invalid_count": 0,
        "missing_numeric_inputs": [],
        "unavailable_categorical_inputs": [],
        "z_stats": {
            "score": {
                "mean": 2.5,
                "std": math.sqrt(35 / 12),
                "count": 6,
            },
        },
    }


async def test_browse_facets_include_derived_metric_histogram(table_client: httpx.AsyncClient) -> None:
    payload = await post_folder(table_client, RUBRIC_QUERY, "facets")
    assert "@derived/rubric_1" in payload["metric_keys"]
    assert payload["metrics"]["@derived/rubric_1"]["histogram"]["count"] == 6
    assert payload["field_capabilities"]["metrics"]["@derived/rubric_1"]["source"] == "derived"


@pytest.mark.parametrize("invalid", [
    pytest.param({"filters": {"and": [{
        "nameContains": {"value": "img"},
        "categoricalIn": {"key": "source_column", "values": ["target"]},
    }]}}, id="multiple-operators"),
    pytest.param({"sort": {**NAME_SORT, "key": "unknown"}}, id="unknown-sort"),
    pytest.param({"filters": {"and": [{"dateRange": {"from": "not-a-date"}}]}}, id="invalid-date"),
    pytest.param(
        {"filters": {"and": [{"categoricalIn": {"key": " ", "values": ["target"]}}]}},
        id="blank-categorical-key",
    ),
])
async def test_browse_query_rejects_invalid_filters_and_sort(
    table_client: httpx.AsyncClient, invalid: dict[str, Any],
) -> None:
    response = await table_client.post("/folders/query", json={"path": "/gallery", **invalid})
    assert response.status_code == 422


async def test_browse_query_text_search_includes_sidecar_source_fields(tmp_path: Path) -> None:
    image_path = tmp_path / "cat.jpg"
    make_image(image_path)
    storage = MemoryStorage(str(tmp_path))
    storage.load_index("/")
    sidecar = storage.get_sidecar_readonly("/cat.jpg")
    sidecar["source"] = "source-token"
    sidecar["tags"] = ["Pale sky", "portrait"]
    storage.set_sidecar("/cat.jpg", sidecar)
    async with _browse_client(create_app_from_storage(storage)) as client:
        page = await post_folder(client, PAGE, path="/", limit=10, text_query="source-token")
    assert [item["path"] for item in page["items"]] == ["/cat.jpg"]
    assert page["items"][0]["tags"] == ["Pale sky", "portrait"]


async def test_table_query_totals_and_facets_are_separate_backend_truth() -> None:
    storage = _remote_table([
        {"source_column": "target" if i in {4, 5} else "other", "score": float(i)}
        for i in range(6)
    ])
    row_store = storage._row_store
    assert row_store is not None
    async with _browse_client(create_app_from_storage(storage)) as client:
        query_payload = await post_folder(client, PAGE, sort=NAME_SORT)
        facets_payload = await post_folder(
            client, PAGE, "facets", offset=1, limit=1, sort=NAME_SORT, filters=TARGET_FILTER,
        )

    assert [item["name"] for item in query_payload["items"]] == ["img0.jpg", "img1.jpg"]
    assert query_payload["scope_total"] == 6
    assert query_payload["filtered_total"] == 6
    assert row_store.materialized_item_count == 2

    values = facets_payload["categoricals"]["source_column"]["values"]
    assert values == [
        {"value": "target", "population_count": 2},
    ]
    assert facets_payload["total_items"] == 2
    assert facets_payload["count_provenance"] == {
        "scope_total": 6,
        "query_filtered_total": 2,
        "loaded_window_total": None,
        "source": "backend_query",
    }
    assert facets_payload["field_capabilities"]["categorical_inputs"]


async def test_query_projection_uses_the_same_annotation_snapshot_as_membership(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    storage = _remote_table([{}])
    original_order = storage.query_engine.order

    def mutate_after_analysis(*args, **kwargs):
        ordered = original_order(*args, **kwargs)
        sidecar = storage.get_sidecar_readonly("/gallery/img0.jpg")
        sidecar["star"] = 5
        storage.set_sidecar("/gallery/img0.jpg", sidecar)
        return ordered

    monkeypatch.setattr(storage.query_engine, "order", mutate_after_analysis)
    async with _browse_client(create_app_from_storage(storage)) as client:
        page = await post_folder(
            client, PAGE, limit=10, filters={"and": [{"starsIn": {"values": [0]}}]},
        )
    assert page["items"][0]["star"] is None
    assert storage.get_sidecar_readonly("/gallery/img0.jpg")["star"] == 5


def test_browse_query_fallback_refuses_unbounded_recursive_materialization() -> None:
    class _Storage:
        def load_recursive_index(self, path: str):
            assert path == "/huge"
            return SimpleNamespace(
                generated_at="2026-06-09T00:00:00+00:00",
                dirs=[],
                items=[],
            )

        def count_in_scope(self, path: str) -> int:
            assert path == "/huge"
            return browse.BROWSE_QUERY_FALLBACK_MAX_ITEMS + 1

        def recursive_items_hard_limit(self) -> None:
            return None

        def items_in_scope(self, path: str):
            raise AssertionError(
                f"fallback should not materialize unbounded query scope for {path}"
            )

    with pytest.raises(HTTPException) as exc_info:
        browse.build_folder_query(
            _Storage(),
            BrowseQuerySpec(path="/huge", recursive=True, offset=0, limit=10),
            lambda _storage, _item: BrowseItemPayload(
                path="/unused.jpg",
                name="unused.jpg",
                mime="image/jpeg",
                width=1,
                height=1,
                size=1,
            ),
        )

    assert exc_info.value.status_code == 413
    assert "browse query fallback exceeds server safety limit" in exc_info.value.detail
