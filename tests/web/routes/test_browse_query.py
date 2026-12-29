from __future__ import annotations

import asyncio
import math
from pathlib import Path
from threading import Event
import time
from types import SimpleNamespace
from typing import Any

import httpx
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from fastapi import HTTPException, Request
from fastapi.testclient import TestClient
from PIL import Image

import lenslet.web.browse as browse
from lenslet.browse.query import BrowseQuerySpec
from lenslet.server import LocalAppOptions, TableAppOptions, create_app, create_app_from_storage, create_app_from_table
from lenslet.storage.dataset import DatasetStorage
from lenslet.storage.memory import MemoryStorage
from lenslet.storage.table import TableStorage, TableStorageOptions
from lenslet.storage.table.query_engine import TableFilterAnalysis
from lenslet.web.context import get_app_context
from lenslet.web.models import BrowseItemPayload


def _make_image(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (8, 6), color=(20, 40, 60)).save(path, format="JPEG")


def _client_for_six_row_table(tmp_path: Path) -> TestClient:
    rows = []
    for index in range(6):
        rel_path = f"gallery/img{index}.jpg"
        _make_image(tmp_path / rel_path)
        rows.append(
            {
                "path": rel_path,
                "source_column": "target" if index in {4, 5} else "other",
                "score": float(index),
            }
        )
    app = create_app_from_table(
        rows,
        options=TableAppOptions(
            base_dir=str(tmp_path),
            source_column="path",
            skip_dimension_probe=True,
        ),
    )
    return TestClient(app, headers={
        "X-Lenslet-Client-Session": "browse-query-tests",
        "X-Lenslet-Query-Revision": "1",
    })


def test_query_can_resolve_selected_images_without_fetching_intervening_pages(tmp_path: Path) -> None:
    client = _client_for_six_row_table(tmp_path)
    body = {
        "path": "/gallery",
        "recursive": True,
        "limit": 3,
        "filters": {"and": [{"categoricalIn": {"key": "source_column", "values": ["other"]}}]},
        "sort": {"kind": "builtin", "key": "name", "dir": "desc"},
        "window_paths": ["/gallery/img0.jpg", "/gallery/img5.jpg", "/gallery/img2.jpg"],
    }
    response = client.post("/folders/query", json=body)
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["filtered_total"] == 4
    assert payload["window_positions"] == [1, 3]
    assert [item["path"] for item in payload["items"]] == ["/gallery/img2.jpg", "/gallery/img0.jpg"]

    for invalid in ({"offset": 1}, {"limit": 2}, {"anchor_path": "/gallery/img0.jpg"}, {"window_paths": []}):
        assert client.post("/folders/query", json={**body, **invalid}).status_code == 422


def test_browse_query_contract_filters_before_windowing(tmp_path: Path) -> None:
    client = _client_for_six_row_table(tmp_path)
    body = {
        "path": "/gallery",
        "recursive": True,
        "offset": 0,
        "limit": 2,
        "filters": {
            "and": [
                {"categoricalIn": {"key": "source_column", "values": ["target"]}},
            ],
        },
        "sort": {"kind": "builtin", "key": "name", "dir": "asc"},
        "text_query": "img",
        "random_seed": "seed-a",
    }

    response = client.post("/folders/query", json=body)

    assert response.status_code == 200
    payload = response.json()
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

    fields = client.get(
        "/folders/fields",
        params={"path": "/gallery", "recursive": "1"},
    ).json()
    assert fields["path"] == "/gallery"
    assert fields["metric_keys"] == ["score"]
    assert fields["categorical_keys"] == ["source_column"]
    assert fields["field_capabilities"]["metrics"]["score"]["sortable"] is True
    assert fields["field_capabilities"]["categoricals"]["source_column"]["categorical_input"] is True

    next_body = {**body, "offset": 1, "limit": 1}
    next_payload = client.post("/folders/query", json=next_body).json()
    assert [item["name"] for item in next_payload["items"]] == ["img5.jpg"]
    assert next_payload["analysis_query_key"] == payload["analysis_query_key"]

    inactive_seed_payload = client.post(
        "/folders/query", json={**body, "random_seed": "seed-b"}
    ).json()
    assert inactive_seed_payload["request_token"] == payload["request_token"]

    changed_token_body = {
        **body,
        "sort": {"kind": "builtin", "key": "random", "dir": "asc"},
        "random_seed": "seed-b",
    }
    changed_payload = client.post("/folders/query", json=changed_token_body).json()
    assert changed_payload["request_token"] != payload["request_token"]

    projected_payload = client.post(
        "/folders/query",
        json={
            **body,
            "projection": {
                "metric_keys": ["score"],
                "categorical_keys": ["source_column"],
            },
        },
    ).json()
    assert projected_payload["analysis_query_key"] == payload["analysis_query_key"]
    assert projected_payload["request_token"] != payload["request_token"]
    assert projected_payload["items"][0]["metrics"] == {"score": 4.0}
    assert projected_payload["items"][0]["categoricals"] == {"source_column": "target"}
    assert projected_payload["metric_keys"] == ["score"]
    assert projected_payload["categorical_keys"] == ["source_column"]
    assert projected_payload["field_capabilities"]["display_metrics"] == ["score"]

    unanchored = client.post(
        "/folders/query",
        json={
            **body,
            "filters": {"and": []},
            "text_query": None,
        },
    ).json()
    anchored = client.post(
        "/folders/query",
        json={
            **body,
            "filters": {"and": []},
            "text_query": None,
            "anchor_path": "gallery/img4.jpg",
        },
    ).json()
    assert anchored["offset"] == 3
    assert [item["name"] for item in anchored["items"]] == ["img3.jpg", "img4.jpg"]
    assert anchored["analysis_query_key"] == unanchored["analysis_query_key"]
    assert anchored["request_token"] != unanchored["request_token"]


def test_local_parquet_query_keeps_projected_edits_and_categories(tmp_path: Path) -> None:
    _make_image(tmp_path / "image.jpg")
    pq.write_table(pa.table({
        "source": ["image.jpg"] * 12,
        "path": [f"frame-{i}.jpg" for i in range(12)],
        "score": [i / 12 for i in range(12)],
        "scene": ["coast", "forest"] * 6,
        "split": ["valid", "train", "train"] * 4,
    }), tmp_path / "items.parquet")
    app = create_app(str(tmp_path), options=LocalAppOptions(source_column="source", path_column="path"))

    async def run() -> None:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test",
        ) as client:
            storage = get_app_context(app).storage
            assert isinstance(storage, TableStorage)
            storage.set_sidecar("/frame-0.jpg", {"metrics": {"score": 2.0}, "notes": "check this"})
            response = await client.post("/folders/query", json={
                "path": "/", "recursive": True, "limit": 1,
                "sort": {"kind": "metric", "key": "score", "dir": "desc"},
                "projection": {"metric_keys": ["score"], "categorical_keys": ["scene"]},
            }, headers={"X-Lenslet-Client-Session": "local-table", "X-Lenslet-Query-Revision": "1"})
            assert response.status_code == 200, response.text
            item, = response.json()["items"]
            assert item["path"] == "/frame-0.jpg"
            assert item["metrics"] == {"score": 2.0}
            assert item["notes"] == "check this"
            assert item["mutable_metric_keys"] == ["score"]
            assert item["categoricals"] == {"scene": "coast"}

    asyncio.run(run())


def test_table_query_builds_one_lean_payload_per_returned_row(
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
    client = _client_for_six_row_table(tmp_path)
    storage = get_app_context(client.app).storage
    assert isinstance(storage, TableStorage)
    rows = storage._require_row_store()
    rows.materialized_item_count = 0

    response = client.post(
        "/folders/query",
        json={
            "path": "/gallery",
            "recursive": True,
            "offset": 0,
            "limit": 2,
            "filters": {"and": []},
            "sort": {"kind": "builtin", "key": "name", "dir": "asc"},
            "projection": {"metric_keys": ["score"], "categorical_keys": []},
        },
    )

    assert response.status_code == 200
    assert [item["metrics"] for item in response.json()["items"]] == [{"score": 0.0}, {"score": 1.0}]
    # Convert each row before materializing the next one in the window.
    assert conversions == [1, 2]



def test_item_detail_hydrates_complete_metrics_outside_query_window(tmp_path: Path) -> None:
    client = _client_for_six_row_table(tmp_path)

    detail = client.get("/item/detail", params={"path": "/gallery/img0.jpg"})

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
def test_browse_query_rejects_invalid_projection(
    tmp_path: Path,
    projection: dict[str, list[str]],
) -> None:
    client = _client_for_six_row_table(tmp_path)

    response = client.post(
        "/folders/query",
        json={
            "path": "/gallery",
            "recursive": True,
            "offset": 0,
            "limit": 2,
            "filters": {"and": []},
            "sort": {"kind": "builtin", "key": "name", "dir": "asc"},
            "projection": projection,
        },
    )

    assert response.status_code == 422


@pytest.mark.parametrize(
    "facet_fields",
    [
        {"metric_keys": [f"metric_{index}" for index in range(25)], "categorical_keys": []},
        {"metric_keys": ["score", "score"], "categorical_keys": []},
        {"metric_keys": [], "categorical_keys": [""]},
    ],
)
def test_browse_facets_reject_invalid_field_batches(
    tmp_path: Path,
    facet_fields: dict[str, list[str]],
) -> None:
    client = _client_for_six_row_table(tmp_path)

    response = client.post(
        "/folders/facets",
        json={
            "path": "/gallery",
            "recursive": True,
            "filters": {"and": []},
            "facet_fields": facet_fields,
        },
    )

    assert response.status_code == 422


@pytest.mark.parametrize("table", [False, True])
def test_rating_facet_counts_all_matches_independently_of_window(tmp_path: Path, table: bool) -> None:
    if table:
        client = _client_for_six_row_table(tmp_path)
    else:
        for index in range(6):
            _make_image(tmp_path / "gallery" / f"img{index}.jpg")
        storage = MemoryStorage(str(tmp_path))
        storage.load_index("/")
        storage.load_index("/gallery")
        sidecar = storage.ensure_sidecar("/gallery/img1.jpg")
        sidecar["star"] = 4
        storage.set_sidecar("/gallery/img1.jpg", sidecar)
        client = TestClient(create_app_from_storage(storage), headers={
            "X-Lenslet-Client-Session": "rating-tests",
            "X-Lenslet-Query-Revision": "1",
        })
    response = client.post("/folders/facets", json={
        "path": "/gallery",
        "recursive": True,
        "limit": 2,
        "filters": {"and": [{"nameNotContains": {"value": "img0"}}]},
        "window_paths": ["/gallery/img1.jpg", "/gallery/img2.jpg"],
        "facet_fields": {"include_ratings": True},
    })
    assert response.status_code == 200
    payload = response.json()
    assert payload["total_items"] == 5
    assert payload["rating_counts"] == {
        "0": 5 if table else 4, "1": 0, "2": 0, "3": 0, "4": 0 if table else 1, "5": 0,
    }
    assert "star" in payload["dependency_manifest"]["fields"]
    assert not payload["metrics"] and not payload["categoricals"]


def _browse_storage(tmp_path: Path, kind: str, paths: list[str]) -> MemoryStorage | DatasetStorage | TableStorage:
    for path in paths:
        _make_image(tmp_path / path[1:])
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
def test_note_filter_rechecks_off_page_picks_after_equal_size_membership_change(tmp_path: Path, kind: str) -> None:
    paths = [f"/gallery/img{i}.jpg" for i in range(4)]
    storage = _browse_storage(tmp_path, kind, paths)
    for path in paths[:3]:
        storage.set_sidecar(path, {**storage.ensure_sidecar(path), "notes": "keep"})
    app = create_app_from_storage(storage)

    async def check() -> None:
        transport = httpx.ASGITransport(app=app)
        headers = {"X-Lenslet-Client-Session": "note-filter", "X-Lenslet-Query-Revision": "1"}
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=transport, base_url="http://test", headers=headers,
        ) as client:
            async def query(**options: Any) -> dict[str, Any]:
                response = await client.post("/folders/query", json={
                    "path": "/gallery", "recursive": True, "limit": 1, "text_query": "keep",
                    "sort": {"kind": "builtin", "key": "name", "dir": "asc"}, **options,
                })
                assert response.status_code == 200, response.text
                return response.json()

            before = await query()
            selected = await query(window_paths=[paths[2]])
            assert selected["window_positions"] == [2]
            assert selected["generation_token"] == before["generation_token"]
            for path, note in ((paths[2], "done"), (paths[3], "keep")):
                storage.set_sidecar(path, {**storage.ensure_sidecar(path), "notes": note})
            after = await query()
            assert before["filtered_total"] == after["filtered_total"] == 3
            assert before["items"] == after["items"]
            assert (await query(window_paths=[paths[2]]))["window_positions"] == []
            assert after["generation_token"] != before["generation_token"]

    asyncio.run(check())


@pytest.mark.parametrize("kind", ["folder", "dataset", "table"])
def test_rating_order_and_sparse_selection_follow_edits_across_pages(tmp_path: Path, kind: str) -> None:
    names = ["image10.jpg", "image2.jpg", "image3.jpg", "frame2.jpg", "frame10.jpg"]
    paths = [f"/gallery/{name}" for name in names]
    storage = _browse_storage(tmp_path, kind, paths)
    for path, star in zip(paths, [5, 5, 1, 0, None], strict=True):
        storage.set_sidecar(path, {**storage.ensure_sidecar(path), "star": star})
    app = create_app_from_storage(storage)

    async def check() -> None:
        transport = httpx.ASGITransport(app=app)
        headers = {"X-Lenslet-Client-Session": "rating-order", "X-Lenslet-Query-Revision": "1"}
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=transport, base_url="http://test", headers=headers,
        ) as client:
            async def query(key: str = "rating", direction: str = "desc", **options: Any) -> dict[str, Any]:
                response = await client.post("/folders/query", json={
                    "path": "/gallery", "recursive": True, "limit": 5,
                    "sort": {"kind": "builtin", "key": key, "dir": direction}, **options,
                })
                assert response.status_code == 200, response.text
                return response.json()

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
            storage.set_sidecar(paths[2], {**storage.ensure_sidecar(paths[2]), "star": 2})
            assert before["order_token"] == (await query(**sparse))["order_token"]
            by_name = await query("name")
            unrated = {"filters": {"and": [{"starsIn": {"values": [0]}}]}}
            filtered = await query("name", **unrated)
            storage.set_sidecar(paths[4], {**storage.ensure_sidecar(paths[4]), "star": 4})
            after = await query(**sparse)
            assert after["window_positions"] == [2, 3]
            assert [item["path"] for item in after["items"]] == [paths[4], paths[2]]
            assert after["generation_token"] != before["generation_token"]
            assert after["order_token"] != before["order_token"]
            assert by_name["generation_token"] == (await query("name"))["generation_token"]
            assert filtered["generation_token"] != (await query("name", **unrated))["generation_token"]

            # Malformed imports and explicitly cleared ratings are both unrated.
            storage.set_sidecar(paths[3], {**storage.ensure_sidecar(paths[3]), "star": True})
            storage.set_sidecar(paths[4], {**storage.ensure_sidecar(paths[4]), "star": None})
            cleared = await query(**unrated)
            assert [(row["path"], row["star"]) for row in cleared["items"]] == [
                (paths[3], None), (paths[4], None),
            ]
            assert cleared["generation_token"] != after["generation_token"]

    asyncio.run(check())


@pytest.mark.parametrize("kind", ["folder", "dataset", "table"])
def test_order_check_distinguishes_own_removals_from_an_unseen_peer_swap(tmp_path: Path, kind: str) -> None:
    paths = [f"/gallery/{n}.jpg" for n in range(6)]
    storage = _browse_storage(tmp_path, kind, paths)
    app = create_app_from_storage(storage)

    def rate(index: int, stars: int) -> None:
        path = paths[index]
        storage.set_sidecar(path, {**storage.ensure_sidecar(path), "star": stars})

    async def check() -> None:
        transport = httpx.ASGITransport(app=app)
        headers = {"X-Lenslet-Client-Session": "viewer-order", "X-Lenslet-Query-Revision": "1"}
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=transport, base_url="http://test", headers=headers,
        ) as client:
            async def query(**options: Any) -> dict[str, Any]:
                reply = await client.post("/folders/query", json={
                    "path": "/gallery", "recursive": True, "limit": 1,
                    "sort": {"kind": "builtin", "key": "rating", "dir": "desc"},
                    "filters": {"and": [{"starsNotIn": {"values": [1]}}]}, **options,
                })
                assert reply.status_code == 200, reply.text
                return reply.json()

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

    asyncio.run(check())


def test_table_facets_read_only_requested_fields(monkeypatch: pytest.MonkeyPatch) -> None:
    storage = TableStorage(
        [
            {
                "source": f"https://example.test/gallery/img{index}.jpg",
                "path": f"gallery/img{index}.jpg",
                "score": float(index),
                "unused": float(index + 10),
                "split": "train" if index % 2 else "test",
                "width": 8,
                "height": 6,
            }
            for index in range(6)
        ],
        options=TableStorageOptions(
            source_column="source",
            path_column="path",
            categorical_columns=("split",),
            skip_dimension_probe=True,
            allow_local=False,
        ),
    )
    read_metrics: list[str] = []
    original = storage.query_engine.iter_metric_values

    def track_metric(analysis, key):
        read_metrics.append(key)
        return original(analysis, key)

    monkeypatch.setattr(storage.query_engine, "iter_metric_values", track_metric)
    client = TestClient(create_app_from_storage(storage), headers={
        "X-Lenslet-Client-Session": "browse-query-tests",
        "X-Lenslet-Query-Revision": "1",
    })

    response = client.post(
        "/folders/facets",
        json={
            "path": "/gallery",
            "recursive": True,
            "filters": {"and": []},
            "facet_fields": {
                "metric_keys": ["score"],
                "categorical_keys": ["split"],
            },
        },
    )

    assert response.status_code == 200
    payload = response.json()
    assert read_metrics == ["score"]
    assert payload["metric_keys"] == ["score"]
    assert payload["categorical_keys"] == ["split"]
    assert set(payload["metrics"]) == {"score"}
    assert set(payload["categoricals"]) == {"split"}


def test_concurrent_table_facet_batches_keep_distinct_results() -> None:
    storage = TableStorage(
        [
            {
                "source": f"https://example.test/gallery/img{index}.jpg",
                "path": f"gallery/img{index}.jpg",
                "score": float(index),
                "unused": float(index + 10),
                "split": "train" if index % 2 else "test",
                "width": 8,
                "height": 6,
            }
            for index in range(50)
        ],
        options=TableStorageOptions(
            source_column="source",
            path_column="path",
            categorical_columns=("split",),
            skip_dimension_probe=True,
            allow_local=False,
        ),
    )
    original = storage.facet_summary_for_query_from_analysis

    def slow_facets(*args, **kwargs):
        time.sleep(0.05)
        return original(*args, **kwargs)

    storage.facet_summary_for_query_from_analysis = slow_facets
    app = create_app_from_storage(storage)
    headers = {
        "X-Lenslet-Client-Session": "facet-batch-tab",
        "X-Lenslet-Query-Revision": "1",
    }
    body = {
        "path": "/gallery",
        "recursive": True,
        "filters": {"and": []},
    }

    async def scenario() -> tuple[httpx.Response, httpx.Response]:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            responses = await asyncio.gather(
                client.post(
                    "/folders/facets",
                    json={
                        **body,
                        "facet_fields": {
                            "metric_keys": ["score"],
                            "categorical_keys": [],
                        },
                    },
                    headers=headers,
                ),
                client.post(
                    "/folders/facets",
                    json={
                        **body,
                        "facet_fields": {
                            "metric_keys": ["unused"],
                            "categorical_keys": ["split"],
                        },
                    },
                    headers=headers,
                ),
            )
        await app.state.lenslet_app_context.runtime.query_coordinator.close()
        return responses

    score_response, other_response = asyncio.run(scenario())

    assert score_response.status_code == other_response.status_code == 200
    assert score_response.json()["metric_keys"] == ["score"]
    assert score_response.json()["categorical_keys"] == []
    assert other_response.json()["metric_keys"] == ["unused"]
    assert other_response.json()["categorical_keys"] == ["split"]


def test_concurrent_tabs_share_one_filter_and_only_matching_projections() -> None:
    storage = TableStorage(
        [
            {
                "source": f"https://example.test/gallery/img{index}.jpg",
                "path": f"gallery/img{index}.jpg",
                "score": float(index),
                "width": 8,
                "height": 6,
            }
            for index in range(200)
        ],
        options=TableStorageOptions(
            source_column="source",
            path_column="path",
            skip_dimension_probe=True,
            allow_local=False,
        ),
    )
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
    headers = {
        "X-Lenslet-Client-Session": "shared-tab",
        "X-Lenslet-Query-Revision": "1",
    }

    async def scenario() -> tuple[httpx.Response, ...]:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test", headers=headers) as client:
            query, peer, ratings, facets = await asyncio.gather(
                client.post("/folders/query", json=body),
                client.post("/folders/query", json=body, headers={"X-Lenslet-Client-Session": "peer"}),
                client.post("/folders/query", json={**body, "facet_fields": {"include_ratings": True}}),
                client.post("/folders/facets", json=body),
            )
            health = await client.get("/health")
        await app.state.lenslet_app_context.runtime.query_coordinator.close()
        return query, peer, ratings, facets, health

    query, peer, ratings, facets, health = asyncio.run(scenario())

    assert query.status_code == peer.status_code == ratings.status_code == facets.status_code == 200
    assert calls == 1
    assert query.json() == peer.json()
    assert "star" not in query.json()["dependency_manifest"]["fields"]
    assert "star" in ratings.json()["dependency_manifest"]["fields"]
    assert storage._require_row_store().materialized_item_count == 40
    assert query.json()["filtered_total"] == facets.json()["total_items"] == 141
    counters = health.json()["hotpath"]["counters"]
    assert counters["analysis_active_work"] == 0
    assert counters["analysis_queued_work"] == 0


@pytest.mark.parametrize("column_bound", [False, True])
@pytest.mark.parametrize(("route", "stage"), [
    ("/folders/query", "order_table_analysis"),
    ("/folders/facets", "facet_summary_for_query_from_analysis"),
])
def test_pending_analysis_cannot_project_rows_into_a_new_image_column(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, route: str, stage: str, column_bound: bool,
) -> None:
    for name in ("first.jpg", "last.jpg"):
        _make_image(tmp_path / name)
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

    async def check() -> None:
        transport = httpx.ASGITransport(app=app)
        headers = {"Origin": "http://test", "X-Lenslet-Client-Session": "tab", "X-Lenslet-Query-Revision": "1"}
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=transport, base_url="http://test", headers=headers,
        ) as client:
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

    asyncio.run(check())


def test_new_interval_releases_worker_after_current_chart(monkeypatch: pytest.MonkeyPatch) -> None:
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

    async def check() -> None:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test",
            headers={"X-Lenslet-Client-Session": "range-test"},
        ) as client:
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

    asyncio.run(check())


@pytest.mark.parametrize(("route", "stage", "disconnect"), [
    ("/folders/query", "analyze_table_filter", False),
    ("/folders/facets", "analyze_table_filter", True),
    ("/folders/query", "build_table_query_item_payload", False),
    ("/folders/query", "build_table_query_item_payload", True),
])
def test_new_query_can_replace_abandoned_work_with_the_same_filter(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, route: str, stage: str, disconnect: bool,
) -> None:
    app = _client_for_six_row_table(tmp_path).app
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

    async def check() -> None:
        transport = httpx.ASGITransport(app=app)
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=transport, base_url="http://test", headers={"X-Lenslet-Client-Session": "tab"},
        ) as client:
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

    asyncio.run(check())


def test_analysis_ownership_headers_are_validated_together(tmp_path: Path) -> None:
    client = _client_for_six_row_table(tmp_path)
    client.headers.pop("X-Lenslet-Client-Session")
    client.headers.pop("X-Lenslet-Query-Revision")
    body = {
        "path": "/gallery",
        "recursive": True,
        "offset": 0,
        "limit": 2,
    }

    partial = client.post(
        "/folders/query",
        json=body,
        headers={"X-Lenslet-Client-Session": "tab-a"},
    )
    invalid_revision = client.post(
        "/folders/query",
        json=body,
        headers={
            "X-Lenslet-Client-Session": "tab-a",
            "X-Lenslet-Query-Revision": "01",
        },
    )
    oversized = client.post(
        "/folders/query",
        json=body,
        headers={
            "X-Lenslet-Client-Session": "a" * 129,
            "X-Lenslet-Query-Revision": "1",
        },
    )

    assert partial.status_code == invalid_revision.status_code == oversized.status_code == 400


def test_browse_query_rejects_large_metric_sort_hydration_window(tmp_path: Path) -> None:
    client = _client_for_six_row_table(tmp_path)

    response = client.post(
        "/folders/query",
        json={
            "path": "/gallery",
            "recursive": True,
            "offset": 0,
            "limit": 50_000,
            "sort": {"kind": "metric", "key": "score", "dir": "desc"},
        },
    )

    assert response.status_code == 422


def test_browse_query_metric_sort_page_stays_bounded(tmp_path: Path) -> None:
    client = _client_for_six_row_table(tmp_path)

    response = client.post(
        "/folders/query",
        json={
            "path": "/gallery",
            "recursive": True,
            "offset": 0,
            "limit": 2,
            "sort": {"kind": "metric", "key": "score", "dir": "desc"},
        },
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["limit"] == 2
    assert payload["filtered_total"] == 6
    assert [item["name"] for item in payload["items"]] == [
        "img5.jpg",
        "img4.jpg",
    ]


def test_browse_query_accepts_derived_metric_for_backend_sort_and_filter(tmp_path: Path) -> None:
    client = _client_for_six_row_table(tmp_path)
    body = {
        "path": "/gallery",
        "recursive": True,
        "offset": 0,
        "limit": 1,
        "filters": {
            "and": [
                {"metricRange": {"key": "@derived/rubric_1", "min": 8.0, "max": 20.0}},
            ],
        },
        "sort": {"kind": "metric", "key": "@derived/rubric_1", "dir": "desc"},
        "derived_metric": {
            "version": 1,
            "id": "rubric_1",
            "name": "Rubric score",
            "intercept": 0.0,
            "numericTerms": [
                {"key": "score", "weight": 1.0, "missing": "invalid", "zNormalize": True}
            ],
            "categoricalTerms": [{"key": "source_column", "value": "target", "weight": 10.0}],
        },
        "projection": {"metric_keys": ["@derived/rubric_1"], "categorical_keys": []},
    }

    response = client.post("/folders/query", json=body)

    assert response.status_code == 200
    payload = response.json()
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


def test_browse_facets_include_derived_metric_histogram(tmp_path: Path) -> None:
    client = _client_for_six_row_table(tmp_path)
    body = {
        "path": "/gallery",
        "recursive": True,
        "offset": 0,
        "limit": 1,
        "sort": {"kind": "metric", "key": "@derived/rubric_1", "dir": "desc"},
        "derived_metric": {
            "version": 1,
            "id": "rubric_1",
            "name": "Rubric score",
            "intercept": 0.0,
            "numericTerms": [
                {"key": "score", "weight": 1.0, "missing": "invalid", "zNormalize": True}
            ],
            "categoricalTerms": [{"key": "source_column", "value": "target", "weight": 10.0}],
        },
    }

    response = client.post("/folders/facets", json=body)

    assert response.status_code == 200
    payload = response.json()
    assert "@derived/rubric_1" in payload["metric_keys"]
    assert payload["metrics"]["@derived/rubric_1"]["histogram"]["count"] == 6
    assert payload["field_capabilities"]["metrics"]["@derived/rubric_1"]["source"] == "derived"


def test_browse_query_rejects_malformed_filter_ast(tmp_path: Path) -> None:
    client = _client_for_six_row_table(tmp_path)

    response = client.post(
        "/folders/query",
        json={
            "path": "/gallery",
            "filters": {
                "and": [
                    {
                        "nameContains": {"value": "img"},
                        "categoricalIn": {"key": "source_column", "values": ["target"]},
                    },
                ],
            },
        },
    )

    assert response.status_code == 422


def test_browse_query_rejects_invalid_sort_spec(tmp_path: Path) -> None:
    client = _client_for_six_row_table(tmp_path)

    response = client.post(
        "/folders/query",
        json={
            "path": "/gallery",
            "sort": {"kind": "builtin", "key": "unknown", "dir": "asc"},
        },
    )

    assert response.status_code == 422


def test_browse_query_rejects_invalid_date_filter(tmp_path: Path) -> None:
    client = _client_for_six_row_table(tmp_path)

    response = client.post(
        "/folders/query",
        json={
            "path": "/gallery",
            "filters": {"and": [{"dateRange": {"from": "not-a-date"}}]},
        },
    )

    assert response.status_code == 422


def test_browse_query_rejects_blank_categorical_key(tmp_path: Path) -> None:
    client = _client_for_six_row_table(tmp_path)

    response = client.post(
        "/folders/query",
        json={
            "path": "/gallery",
            "filters": {"and": [{"categoricalIn": {"key": " ", "values": ["target"]}}]},
        },
    )

    assert response.status_code == 422


def test_browse_query_text_search_includes_sidecar_source_fields(tmp_path: Path) -> None:
    image_path = tmp_path / "cat.jpg"
    _make_image(image_path)
    storage = MemoryStorage(str(tmp_path))
    storage.load_index("/")
    sidecar = storage.ensure_sidecar("/cat.jpg")
    sidecar["source"] = "source-token"
    sidecar["tags"] = ["Pale sky", "portrait"]
    storage.set_sidecar("/cat.jpg", sidecar)
    client = TestClient(create_app_from_storage(storage), headers={
        "X-Lenslet-Client-Session": "browse-query-tests",
        "X-Lenslet-Query-Revision": "1",
    })

    response = client.post(
        "/folders/query",
        json={
            "path": "/",
            "recursive": True,
            "offset": 0,
            "limit": 10,
            "text_query": "source-token",
        },
    )

    assert response.status_code == 200
    assert [item["path"] for item in response.json()["items"]] == ["/cat.jpg"]
    assert response.json()["items"][0]["tags"] == ["Pale sky", "portrait"]


def test_table_query_totals_and_facets_are_separate_backend_truth() -> None:
    rows = [
        {
            "source": f"https://example.test/gallery/img{index}.jpg",
            "path": f"gallery/img{index}.jpg",
            "width": 8,
            "height": 6,
            "source_column": "target" if index in {4, 5} else "other",
            "score": float(index),
        }
        for index in range(6)
    ]
    storage = TableStorage(
        rows,
        options=TableStorageOptions(
            source_column="source",
            path_column="path",
            skip_dimension_probe=True,
            allow_local=False,
        ),
    )
    row_store = storage._row_store
    assert row_store is not None
    client = TestClient(create_app_from_storage(storage), headers={
        "X-Lenslet-Client-Session": "browse-query-tests",
        "X-Lenslet-Query-Revision": "1",
    })

    query_payload = client.post(
        "/folders/query",
        json={
            "path": "/gallery",
            "recursive": True,
            "offset": 0,
            "limit": 2,
            "sort": {"kind": "builtin", "key": "name", "dir": "asc"},
        },
    ).json()
    facets_payload = client.post(
        "/folders/facets",
        json={
            "path": "/gallery",
            "recursive": True,
            "offset": 1,
            "limit": 1,
            "filters": {
                "and": [
                    {"categoricalIn": {"key": "source_column", "values": ["target"]}},
                ],
            },
            "sort": {"kind": "builtin", "key": "name", "dir": "asc"},
        },
    ).json()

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


def test_query_projection_uses_the_same_annotation_snapshot_as_membership(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    storage = TableStorage(
        [{
            "source": "https://example.test/gallery/img0.jpg",
            "path": "gallery/img0.jpg",
            "width": 8,
            "height": 6,
        }],
        options=TableStorageOptions(
            source_column="source",
            path_column="path",
            skip_dimension_probe=True,
            allow_local=False,
        ),
    )
    original_order = storage.query_engine.order

    def mutate_after_analysis(*args, **kwargs):
        ordered = original_order(*args, **kwargs)
        sidecar = storage.ensure_sidecar("/gallery/img0.jpg")
        sidecar["star"] = 5
        storage.set_sidecar("/gallery/img0.jpg", sidecar)
        return ordered

    monkeypatch.setattr(storage.query_engine, "order", mutate_after_analysis)
    client = TestClient(create_app_from_storage(storage), headers={
        "X-Lenslet-Client-Session": "browse-query-tests",
        "X-Lenslet-Query-Revision": "1",
    })

    response = client.post(
        "/folders/query",
        json={
            "path": "/gallery",
            "recursive": True,
            "offset": 0,
            "limit": 10,
            "filters": {"and": [{"starsIn": {"values": [0]}}]},
        },
    )

    assert response.status_code == 200
    assert response.json()["items"][0]["star"] is None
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
