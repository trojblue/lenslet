import hashlib
import logging
import os
from collections.abc import AsyncIterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from dataclasses import replace
from io import BytesIO
from pathlib import Path
from typing import Any
from unittest.mock import Mock

import httpx
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from PIL import Image

import lenslet.web.app.local as local_app
from lenslet.media_errors import RemoteMediaReadError
from lenslet.server import (
    LocalAppOptions,
    TableAppOptions,
    create_app,
    create_app_from_storage,
    create_app_from_table,
)
from lenslet.storage.source.media import MediaReadService
from lenslet.storage.table import TableStorage, load_parquet_table
from lenslet.storage.table.launch import (
    ParquetRowFieldProvider,
    TableLaunchRequest,
    prepare_table_launch,
)
from lenslet.storage.table.launch_sources import detect_source_column
from lenslet.web.context import get_app_context
from tests.helpers import LOCAL_ORIGIN, app_client, local_client, make_image, query_headers
from tests.storage.table.fixtures import gallery_request, table_storage

QUERY_HEADERS = query_headers("parquet-ingestion-tests")


def _write_parquet(path: Path, data: dict[str, Any]) -> None:
    pq.write_table(pa.table(data), path)


def _write_gallery(root: Path, columns: dict[str, Any]) -> Path:
    for name in columns["path"]:
        make_image(root / name)
    source = root / "items.parquet"
    _write_parquet(source, columns)
    return source


@asynccontextmanager
async def _gallery_client(
    root: Path, columns: dict[str, Any], *, headers: dict[str, str] | None = None,
) -> AsyncIterator[httpx.AsyncClient]:
    _write_gallery(root, columns)
    async with app_client(create_app(str(root)), headers=headers, lifespan=False) as client:
        yield client


async def _get(
    client: httpx.AsyncClient, endpoint: str, path: str = "/", **params: str,
) -> dict[str, Any]:
    response = await client.get(endpoint, params={"path": path, **params})
    assert response.status_code == 200, response.text
    return response.json()


def _file_hash(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_file_reads_omit_parent_partitions_while_dataset_reads_include_them(tmp_path: Path) -> None:
    partition = tmp_path / "split=train"
    partition.mkdir()
    shard = partition / "items.parquet"
    _write_parquet(shard, {"source": ["a.jpg"]})
    assert load_parquet_table(str(shard)).to_pydict() == {"source": ["a.jpg"]}
    assert load_parquet_table(str(tmp_path)).to_pydict() == {"source": ["a.jpg"], "split": ["train"]}


@pytest.mark.anyio
async def test_parquet_items_and_metrics_inline(tmp_path: Path) -> None:
    root = tmp_path / "path=training"
    columns = {"path": ["a.jpg", "b.jpg"], "clip_aesthetic": [0.75, 0.12]}
    async with _gallery_client(root, columns) as client:
        health = await client.get("/health")
        assert health.status_code == 200
        assert health.json()["mode"] == "table"
        assert health.json().get("refresh", {}).get("enabled") is False
        payload = await _get(client, "/folders")

    assert len(payload["items"]) == 2
    assert payload["metric_keys"] == ["clip_aesthetic"]
    metrics = [item.get("metrics") for item in payload["items"]]
    assert any(m and "clip_aesthetic" in m for m in metrics)
    assert all("__index_level_0__" not in (item_metrics or {}) for item_metrics in metrics)


@pytest.mark.anyio
async def test_parquet_folder_payload_exposes_sorted_metric_keys(tmp_path: Path) -> None:
    columns = {
        "path": ["gallery/a.jpg", "gallery/b.jpg"],
        "quality_score": [0.8, 0.3],
        "clip_aesthetic": [0.4, 0.2],
        "__index_level_0__": [11, 12],
    }
    async with _gallery_client(tmp_path, columns) as client:
        for params in ({}, {"recursive": "1"}):
            payload = await _get(client, "/folders", "/gallery", **params)
            assert payload["metric_keys"] == ["clip_aesthetic", "quality_score"]
            for item in payload["items"]:
                assert "__index_level_0__" not in (item.get("metrics") or {})


@pytest.mark.anyio
async def test_parquet_q_formula_columns_are_metrics_not_table_fields(tmp_path: Path) -> None:
    columns = {
        "path": ["a.jpg", "b.jpg"],
        "q1": [0.75, 0.25],
        "q2": [0.10, None],
        "q3": [1, 0],
        "dataset_from": ["gt", "synthetic"],
        "image_id": [101, 102],
    }
    async with _gallery_client(tmp_path, columns) as client:
        payload = await _get(client, "/folders")
        item_payload = await _get(client, "/item", "/a.jpg")

    assert payload["metric_keys"] == ["image_id", "q1", "q2", "q3"]
    assert payload["categorical_keys"] == ["dataset_from"]
    assert payload["items"][0]["metrics"] == {
        "q1": 0.75,
        "q2": 0.1,
        "q3": 1.0,
        "image_id": 101.0,
    }
    assert payload["items"][1]["metrics"] == {
        "q1": 0.25,
        "q3": 0.0,
        "image_id": 102.0,
    }
    assert payload["items"][0]["categoricals"] == {"dataset_from": "gt"}

    assert item_payload["table_fields"] == {"dataset_from": "gt"}


@pytest.mark.anyio
async def test_parquet_numeric_scalar_columns_are_metrics_without_name_whitelist(
    tmp_path: Path,
) -> None:
    columns = {
        "path": ["a.jpg", "b.jpg"],
        "width": [8, 8],
        "height": [6, 6],
        "fresh_value": [7.0, 4.0],
        "manual_pick": [0.25, 0.75],
        "anatomy_pose": [3, 2],
        "row_number": [1, 2],
        "majority_label_count": [2, 1],
        "no_problem_count": [2, 1],
        "minor_problem_count": [2, 0],
        "major_problem_count": [1, 0],
        "skipCount": [1, 0],
        "is_selected": [True, False],
        "string_number": ["0.5", "0.6"],
    }
    async with _gallery_client(tmp_path, columns) as client:
        payload = await _get(client, "/folders")
        fields = await _get(client, "/folders/fields")
        item_payload = await _get(client, "/item", "/a.jpg")

    assert payload["metric_keys"] == [
        "anatomy_pose",
        "fresh_value",
        "major_problem_count",
        "majority_label_count",
        "manual_pick",
        "minor_problem_count",
        "no_problem_count",
        "row_number",
        "skipCount",
    ]
    assert fields["metric_keys"] == payload["metric_keys"]
    assert fields["field_capabilities"]["filterable_metrics"] == payload["metric_keys"]
    assert fields["field_capabilities"]["numeric_formula_inputs"] == payload["metric_keys"]
    assert "width" not in payload["metric_keys"]
    assert "height" not in payload["metric_keys"]
    assert payload["items"][0]["metrics"] == {
        "fresh_value": 7.0,
        "manual_pick": 0.25,
        "anatomy_pose": 3.0,
        "row_number": 1.0,
        "majority_label_count": 2.0,
        "no_problem_count": 2.0,
        "minor_problem_count": 2.0,
        "major_problem_count": 1.0,
        "skipCount": 1.0,
    }

    assert "fresh_value" not in item_payload["table_fields"]
    assert "row_number" not in item_payload["table_fields"]
    assert item_payload["table_fields"]["is_selected"] is True
    assert item_payload["table_fields"]["string_number"] == "0.5"


@pytest.mark.anyio
async def test_parquet_string_q_columns_remain_visible_table_fields(tmp_path: Path) -> None:
    columns = {
        "path": ["a.jpg"],
        "q1": ["0.75"],
    }
    async with _gallery_client(tmp_path, columns) as client:
        payload = await _get(client, "/folders")
        item_payload = await _get(client, "/item", "/a.jpg")

    assert payload["metric_keys"] == []

    assert item_payload["table_fields"] == {"q1": "0.75"}


@pytest.mark.anyio
@pytest.mark.parametrize("projected", [False, True])
async def test_large_identifiers_stay_exact_across_table_projections(
    tmp_path: Path, projected: bool,
) -> None:
    limit = 2**53 - 1
    columns = {
        "path": ["a.jpg", "b.jpg"],
        "safe": [-limit, limit],
        "example_id": [3, limit + 2],
        "seed": pa.array([None, 2**64 - 1], type=pa.uint64()),
        "metrics": [{"score": 0.25, "original": "1"}, {"score": 0.75, "original": str(-limit - 2)}],
    }
    if projected:
        columns["label"] = ["blue", "green"]
    async with _gallery_client(tmp_path, columns) as client:
        folder = await _get(client, "/folders")
        assert folder["metric_keys"] == ["safe", "score"]
        for path, safe, score in (("/a.jpg", -limit, 0.25), ("/b.jpg", limit, 0.75)):
            detail = await _get(client, "/item/detail", path)
            assert detail["metrics"] == {"safe": safe, "score": score}
            fields = (await _get(client, "/item", path))["table_fields"]
            assert fields["example_id"] == ("3" if path == "/a.jpg" else str(limit + 2))
            assert fields["metrics"]["original"] == ("1" if path == "/a.jpg" else str(-limit - 2))
            if path == "/b.jpg":
                assert fields["seed"] == str(2**64 - 1)
                if projected:
                    assert fields["label"] == "green"


@pytest.mark.anyio
async def test_item_route_skips_optional_table_fields_when_row_provider_fails(
    tmp_path: Path, caplog: pytest.LogCaptureFixture,
) -> None:
    image = tmp_path / "a.jpg"
    make_image(image)

    def row_provider(_row_idx: int) -> dict:
        raise OSError("Unexpected end of stream")

    storage = table_storage(
        [{"source": str(image), "path": "a.jpg"}],
        row_field_provider=row_provider,
        table_field_columns=("label",),
    )
    async with app_client(create_app_from_storage(storage), lifespan=False) as client:
        with caplog.at_level(logging.WARNING, logger="lenslet.storage.table.storage"):
            payload = await _get(client, "/item", "/a.jpg")

    assert payload["table_fields"] is None
    assert "table field enrichment skipped after row provider failure" in caplog.text


def test_parquet_row_field_provider_memoizes_failed_optional_row_group(
    tmp_path: Path, caplog: pytest.LogCaptureFixture,
) -> None:
    parquet_path = tmp_path / "items.parquet"
    _write_parquet(parquet_path, {"path": ["a.jpg"], "label": ["kept"]})
    provider = ParquetRowFieldProvider(parquet_path, ("label",))

    failing = Mock(spec=pq.ParquetFile)
    failing.read_row_group.side_effect = OSError("Unexpected end of stream")
    provider._parquet_file = failing

    with caplog.at_level(logging.WARNING, logger="lenslet.storage.table.launch"):
        assert provider(0) == {}
        assert provider(0) == {}

    assert failing.read_row_group.call_count == 1
    assert "table field enrichment skipped for parquet row group 0" in caplog.text


def _counting_provider(root: Path, count: int) -> tuple[ParquetRowFieldProvider, list[int]]:
    source = root / "items.parquet"
    table = pa.table({
        "path": [f"item-{index}.jpg" for index in range(count)],
        "label": [f"value-{index}" for index in range(count)],
    })
    pq.write_table(table, source, row_group_size=2)
    provider = ParquetRowFieldProvider(source, ("label",))
    calls: list[int] = []
    file = provider._parquet_file

    class CountingFile:
        def read_row_group(self, row_group: int, *, columns: list[str]) -> pa.Table:
            calls.append(row_group)
            return file.read_row_group(row_group, columns=columns)

    provider._parquet_file = CountingFile()
    return provider, calls


def test_parquet_row_field_provider_bounds_four_group_lru(tmp_path: Path) -> None:
    provider, calls = _counting_provider(tmp_path, count=10)
    for row_idx in (0, 2, 4, 6, 0, 2, 4, 6):
        assert provider(row_idx) == {"label": f"value-{row_idx}"}
    assert calls == [0, 1, 2, 3]
    assert tuple(provider._row_group_cache) == (0, 1, 2, 3)

    assert provider(8) == {"label": "value-8"}
    assert tuple(provider._row_group_cache) == (1, 2, 3, 4)
    assert provider(2) == {"label": "value-2"}
    assert provider(0) == {"label": "value-0"}
    assert calls == [0, 1, 2, 3, 4, 0]
    assert len(provider._row_group_cache) == 4


def test_parquet_row_field_provider_serializes_concurrent_group_loads(tmp_path: Path) -> None:
    provider, calls = _counting_provider(tmp_path, count=8)
    row_indices = (0, 2, 4, 6) * 8

    with ThreadPoolExecutor(max_workers=8) as executor:
        values = list(executor.map(provider, row_indices))

    assert values == [{"label": f"value-{row_idx}"} for row_idx in row_indices]
    assert sorted(calls) == [0, 1, 2, 3]
    assert len(provider._row_group_cache) == 4


@pytest.mark.anyio
async def test_parquet_metric_keys_include_schema_backed_q_columns_for_null_only_folder(
    tmp_path: Path,
) -> None:
    source = _write_gallery(tmp_path, {"path": ["nulls/a.jpg", "finite/b.jpg"], "q1": [None, 0.5]})
    request = replace(gallery_request(source, tmp_path), source_column="path", path_column=None)
    storage = prepare_table_launch(request).storage
    assert storage.metric_keys() == ["q1"]

    async with app_client(create_app_from_storage(storage), lifespan=False) as client:
        payload = await _get(client, "/folders", "/nulls")

    assert payload["metric_keys"] == ["q1"]
    assert payload["items"][0]["metrics"] == {}


@pytest.mark.anyio
async def test_parquet_item_payload_exposes_non_metric_row_fields(tmp_path: Path) -> None:
    columns = {
        "path": ["a.jpg"],
        "quality_score": [0.75],
        "image_id": [123],
        "score_reasoning": ["high detail and consistent composition"],
        "__index_level_0__": [7],
    }
    async with _gallery_client(tmp_path, columns) as client:
        folder_payload = await _get(client, "/folders")
        payload = await _get(client, "/item", "/a.jpg")

    assert folder_payload["metric_keys"] == ["image_id", "quality_score"]
    assert folder_payload["items"][0]["metrics"] == {
        "quality_score": 0.75,
        "image_id": 123.0,
    }
    assert payload["table_fields"] == {
        "score_reasoning": "high detail and consistent composition",
    }


@pytest.mark.anyio
async def test_parquet_folder_payload_exposes_low_cardinality_string_categoricals(
    tmp_path: Path,
) -> None:
    columns = {
        "path": ["a.jpg", "b.jpg"],
        "l0p_style_family": ["anime", "photographic"],
    }
    async with _gallery_client(tmp_path, columns) as client:
        payload = await _get(client, "/folders")
        item_payload = await _get(client, "/item", "/a.jpg")

    assert payload["metric_keys"] == []
    assert payload["categorical_keys"] == ["l0p_style_family"]
    assert payload["items"][0]["metrics"] == {}
    assert payload["items"][0]["metric_labels"] is None
    assert payload["items"][0]["categoricals"] == {"l0p_style_family": "anime"}
    assert payload["items"][1]["metrics"] == {}
    assert payload["items"][1]["metric_labels"] is None
    assert payload["items"][1]["categoricals"] == {"l0p_style_family": "photographic"}

    assert item_payload["table_fields"] == {"l0p_style_family": "anime"}


@pytest.mark.anyio
async def test_parquet_boolean_columns_are_filterable_categoricals(tmp_path: Path) -> None:
    columns = {"path": ["a.jpg", "b.jpg", "c.jpg"], "prev_rated_1star": [True, False, None]}
    async with _gallery_client(tmp_path, columns, headers=QUERY_HEADERS) as client:
        folder = await _get(client, "/folders")
        assert folder["categorical_keys"] == ["prev_rated_1star"]
        assert folder["items"][0]["categoricals"] == {"prev_rated_1star": "true"}
        assert folder["items"][1]["categoricals"] == {"prev_rated_1star": "false"}
        assert folder["items"][2]["categoricals"] is None

        facets = await _get(client, "/folders/facets", recursive="1")
        assert facets["categoricals"]["prev_rated_1star"]["values"] == [
            {"value": "false", "population_count": 1},
            {"value": "true", "population_count": 1},
        ]

        clause = {"categoricalIn": {"key": "prev_rated_1star", "values": ["false"]}}
        filtered = await client.post("/folders/query", json={
            "path": "/",
            "recursive": True,
            "filters": {"and": [clause]},
            "projection": {"metric_keys": [], "categorical_keys": ["prev_rated_1star"]},
        })
    assert filtered.status_code == 200
    payload = filtered.json()
    assert [item["name"] for item in payload["items"]] == ["b.jpg"]
    fields = payload["field_capabilities"]["categoricals"]
    assert fields["prev_rated_1star"]["categorical_input"] is True


@pytest.mark.anyio
async def test_parquet_facets_include_categorical_values_outside_first_page(tmp_path: Path) -> None:
    columns = {
        "path": ["a.jpg", "b.jpg", "c.jpg", "d.jpg"],
        "original_source": ["ptv03", "gt", "synthetic", "rapidata"],
        "quality_score": [0.1, 0.2, 0.7, 0.9],
    }
    async with _gallery_client(tmp_path, columns, headers=QUERY_HEADERS) as client:
        page = await _get(client, "/folders", recursive="1", offset="0", limit="2")
        sources = [item["categoricals"]["original_source"] for item in page["items"]]
        assert sources == ["ptv03", "gt"]
        facets = await _get(client, "/folders/facets", recursive="1")

    values = facets["categoricals"]["original_source"]["values"]
    assert {entry["value"] for entry in values} == {"ptv03", "gt", "synthetic", "rapidata"}
    assert facets["metrics"]["quality_score"]["histogram"]["count"] == 4


@pytest.mark.anyio
async def test_table_app_payload_infers_low_cardinality_string_categoricals() -> None:
    rows = [
        {
            "image": "https://example.test/images/a.jpg",
            "path": "a.jpg",
            "width": 8,
            "height": 6,
            "categorical": "anime",
            "reviewed": True,
            "image_id": "id-a",
            "prompt": "a long prompt should stay a table field",
        },
        {
            "image": "https://example.test/images/b.jpg",
            "path": "b.jpg",
            "width": 8,
            "height": 6,
            "categorical": "photographic",
            "reviewed": False,
            "image_id": "id-b",
            "prompt": "another long prompt should stay a table field",
        },
    ]

    app = create_app_from_table(
        rows,
        options=TableAppOptions(
            source_column="image",
            path_column="path",
            skip_dimension_probe=True,
            allow_local=False,
        ),
    )
    async with app_client(app, lifespan=False) as client:
        payload = await _get(client, "/folders")

    assert payload["metric_keys"] == []
    assert payload["categorical_keys"] == ["categorical", "reviewed"]
    assert payload["items"][0]["categoricals"] == {
        "categorical": "anime",
        "reviewed": "true",
    }
    assert payload["items"][1]["categoricals"] == {
        "categorical": "photographic",
        "reviewed": "false",
    }


@pytest.mark.anyio
async def test_parquet_folder_payload_rejects_sixty_value_string_categoricals(
    tmp_path: Path,
) -> None:
    columns = {
        "path": [f"img_{index:02d}.jpg" for index in range(60)],
        "review_bucket": [f"value_{index:02d}" for index in range(60)],
    }
    async with _gallery_client(tmp_path, columns) as client:
        payload = await _get(client, "/folders")

    assert payload["categorical_keys"] == []
    assert all(item.get("categoricals") is None for item in payload["items"])


@pytest.mark.anyio
async def test_table_recursive_large_listing_requires_bounded_window() -> None:
    rows = [
        {
            "source": f"https://example.com/gallery/img_{idx:05d}.jpg",
            "path": f"gallery/img_{idx:05d}.jpg",
            "width": 8,
            "height": 6,
            "size": idx + 1,
            "mtime": 1_700_000_000 + idx,
            "quality_score": float(idx) / 10_000.0,
        }
        for idx in range(10_001)
    ]

    storage = table_storage(rows, allow_local=False)
    async with app_client(create_app_from_storage(storage), lifespan=False) as client:
        resp = await client.get("/folders", params={"path": "/gallery", "recursive": "1"})
        assert resp.status_code == 413
        assert "safety limit" in resp.json()["detail"]
        payload = await _get(
            client, "/folders", "/gallery", recursive="1", offset="100", limit="20",
        )

    assert payload["total_items"] == 10_001
    assert payload["offset"] == 100
    assert payload["limit"] == 20
    assert len(payload["items"]) == 20
    assert payload["metric_keys"] == ["quality_score"]
    assert payload["items"][0]["path"] == "/gallery/img_00100.jpg"
    assert payload["items"][-1]["path"] == "/gallery/img_00119.jpg"


@pytest.mark.anyio
async def test_table_direct_count_only_does_not_materialize_folder_items() -> None:
    rows = [
        {
            "source": f"https://example.com/gallery/img_{idx:04d}.jpg",
            "path": f"gallery/img_{idx:04d}.jpg",
            "width": 8,
            "height": 6,
        }
        for idx in range(25)
    ]
    storage = table_storage(rows, allow_local=False)
    row_store = storage._row_store
    assert row_store is not None

    async with app_client(create_app_from_storage(storage), lifespan=False) as client:
        payload = await _get(client, "/folders", "/gallery", count_only="1")
    assert payload["items"] == []
    assert payload["total_items"] == 25
    assert row_store.materialized_item_count == 0


@pytest.mark.anyio
@pytest.mark.parametrize("no_write", [True, False], ids=["no-write", "persist"])
async def test_parquet_views_round_trip(tmp_path: Path, no_write: bool) -> None:
    _write_gallery(tmp_path, {"image_id": [1], "path": ["only.jpg"]})
    options = LocalAppOptions(trusted_write_origins=(LOCAL_ORIGIN,), no_write=no_write)
    app = create_app(str(tmp_path), options=options)
    view = {
        "id": "demo",
        "name": "Demo",
        "pool": {"kind": "folder", "path": "/"},
        "view": {
            "filters": {"and": []},
            "sort": {"kind": "builtin", "key": "added", "dir": "desc"},
        },
    }
    async with local_client(app, lifespan=False) as client:
        if no_write:
            initial = await client.get("/views")
            assert initial.status_code == 200
            assert initial.json()["views"] == []
        wrote = await client.put("/views", json={"version": 1, "views": [view]})
        assert wrote.status_code == 200
        if no_write:
            assert not (tmp_path / ".lenslet").exists()
        else:
            assert (tmp_path / ".lenslet" / "views.json").exists()
        saved = await client.get("/views")
        assert saved.status_code == 200
        assert saved.json()["views"] == [view]


@pytest.mark.anyio
async def test_standalone_parquet_auto_detects_safe_absolute_source_root(tmp_path: Path) -> None:
    outputs = tmp_path / "outputs"
    dataset = tmp_path / "dataset"
    outputs.mkdir(parents=True, exist_ok=True)

    img_a = dataset / "a.jpg"
    img_b = dataset / "b.jpg"
    make_image(img_a)
    make_image(img_b)

    parquet_path = outputs / "items.parquet"
    _write_parquet(parquet_path, {
        "path": [str(img_a), str(img_b)],
        "quality_score": [0.9, 0.4],
    })

    launch_result = prepare_table_launch(
        TableLaunchRequest(
            parquet_path=parquet_path,
            base_dir=None,
            source_column=None,
            cache_dimensions=False,
            skip_dimension_probe=True,
            auto_detect_root=True,
        )
    )
    storage = launch_result.storage

    assert storage.root == str(dataset)
    assert storage.total_items() == 2

    async with app_client(create_app_from_storage(storage), lifespan=False) as client:
        health = await client.get("/health")
    assert health.status_code == 200
    assert health.json()["total_images"] == 2


def test_prepare_table_launch_honors_explicit_logical_path_column(tmp_path: Path) -> None:
    img_a = tmp_path / "images" / "a.jpg"
    img_b = tmp_path / "images" / "b.jpg"
    make_image(img_a)
    make_image(img_b)

    parquet_path = tmp_path / "items.parquet"
    _write_parquet(
        parquet_path,
        {
            "image_uri": [str(img_a), str(img_b)],
            "display_path": ["logical/alpha.jpg", "logical/nested/beta.jpg"],
        },
    )

    request = replace(
        gallery_request(parquet_path), source_column="image_uri", path_column="display_path",
    )
    launch_result = prepare_table_launch(request)

    assert [item.path for item in launch_result.storage.items_in_scope("/")] == [
        "logical/alpha.jpg",
        "logical/nested/beta.jpg",
    ]
    assert launch_result.storage.path_for_row_index(0) == "logical/alpha.jpg"
    assert launch_result.storage.path_for_row_index(1) == "logical/nested/beta.jpg"


def test_create_app_uses_retained_cache_dimensions_launch_result(tmp_path: Path) -> None:
    image_path = tmp_path / "images" / "a.jpg"
    make_image(image_path)
    parquet_path = tmp_path / "items.parquet"
    _write_parquet(
        parquet_path,
        {
            "source": ["images/a.jpg"],
            "path": ["gallery/a.jpg"],
        },
    )

    request = replace(gallery_request(parquet_path, tmp_path), cache_dimensions=True)
    launch_result = prepare_table_launch(request)
    app = local_app.create_local_app(str(tmp_path), options=LocalAppOptions(), table_launch=launch_result)

    context = get_app_context(app)
    cached_table = pq.read_table(parquet_path)

    assert context.storage is launch_result.storage
    assert context.storage_mode == "table"
    assert context.storage_origin == "parquet"
    assert cached_table["width"].to_pylist() == [8]
    assert cached_table["height"].to_pylist() == [6]


def test_prepare_table_launch_uses_workspace_dimension_cache_without_source_write(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    image_path = tmp_path / " images" / "a.jpg"
    make_image(image_path)
    parquet_path = tmp_path / "items.parquet"
    _write_parquet(
        parquet_path,
        {
            "source": [" images/a.jpg"],
            "path": [" gallery/a.jpg"],
        },
    )
    source_hash = _file_hash(parquet_path)
    dimension_cache_dir = tmp_path / "items.parquet.cache" / "dimensions"

    request = replace(
        gallery_request(parquet_path, tmp_path), dimension_cache_dir=dimension_cache_dir,
    )
    launch_result = prepare_table_launch(request)

    assert _file_hash(parquet_path) == source_hash
    assert "width" not in pq.read_table(parquet_path).schema.names
    assert launch_result.storage.row_dimensions() == [(8, 6)]
    assert {notice.kind for notice in launch_result.notices} >= {
        "dimension_cache_requires_probe",
        "workspace_dimensions_cached",
    }
    assert list(dimension_cache_dir.rglob("*.json"))

    monkeypatch.setattr(
        "lenslet.storage.table.row_scan.read_dimensions_fast",
        lambda path: pytest.fail(f"unexpected dimension probe for {path}"),
    )

    cached_launch = prepare_table_launch(request)

    assert cached_launch.storage.row_dimensions() == [(8, 6)]
    assert _file_hash(parquet_path) == source_hash


def test_workspace_dimensions_follow_replaced_and_new_local_images(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from lenslet.storage.image_media import read_dimensions_fast

    # Keep the replaced middle row outside the browse signature's sample.
    monkeypatch.setattr(TableStorage, "BROWSE_SIGNATURE_SAMPLE_SIZE", 1)
    image = tmp_path / "change.jpg"
    make_image(tmp_path / "base.jpg")
    table = tmp_path / "items.parquet"
    _write_parquet(table, {"source": ["base.jpg", "change.jpg", "new.jpg"]})
    request = replace(
        gallery_request(table, tmp_path),
        path_column=None,
        dimension_cache_dir=tmp_path / "workspace",
    )

    def replace_image(orientation: int) -> None:
        temp = tmp_path / "replacement.jpg"
        tags = Image.Exif()
        tags[274] = orientation
        Image.new("RGB", (101, 54), "red").save(temp, exif=tags)
        os.utime(temp, (1_700_000_000, 1_700_000_000))
        temp.replace(image)

    replace_image(1)
    original = image.stat()
    first = prepare_table_launch(request).storage
    assert first.row_dimensions() == [(8, 6), (101, 54), None]
    old_thumb = first.get_or_build_thumbnail("/change.jpg")
    replace_image(6)
    assert image.stat().st_size == original.st_size
    assert image.stat().st_mtime_ns == original.st_mtime_ns
    assert first.get_or_build_thumbnail("/change.jpg") != old_thumb
    make_image(tmp_path / "new.jpg")
    probes: list[str] = []

    def probe(path: str) -> tuple[int, int] | None:
        probes.append(Path(path).name)
        return read_dimensions_fast(path)

    monkeypatch.setattr("lenslet.storage.table.row_scan.read_dimensions_fast", probe)
    second = prepare_table_launch(request).storage
    assert second.row_dimensions() == [(8, 6), (54, 101), (8, 6)]
    assert sorted(probes) == ["change.jpg", "new.jpg"]
    with Image.open(BytesIO(second.get_or_build_thumbnail("/change.jpg"))) as thumb:
        assert thumb.size == second.get_dimensions("/change.jpg") == (54, 101)
    probes.clear()
    assert prepare_table_launch(request).storage.row_dimensions() == second.row_dimensions()
    assert not probes
    replace_image(1)
    restored = prepare_table_launch(request).storage
    assert probes == ["change.jpg"]
    assert restored.browse_cache_signature() != second.browse_cache_signature()


def test_workspace_dimension_cache_is_namespaced_by_source_column(tmp_path: Path) -> None:
    make_image(tmp_path / "images" / "a.jpg")
    make_image(tmp_path / "images" / "b.jpg", (5, 4), (60, 40, 20))
    parquet_path = tmp_path / "items.parquet"
    _write_parquet(parquet_path, {
        "source_a": ["images/a.jpg"],
        "source_b": ["images/b.jpg"],
        "path": ["gallery/item.jpg"],
    })
    dimension_cache_dir = tmp_path / "items.parquet.cache" / "dimensions"
    request = replace(
        gallery_request(parquet_path, tmp_path), dimension_cache_dir=dimension_cache_dir,
    )
    first = prepare_table_launch(replace(request, source_column="source_a"))
    second = prepare_table_launch(replace(request, source_column="source_b"))

    assert first.storage.row_dimensions() == [(8, 6)]
    assert second.storage.row_dimensions() == [(5, 4)]
    assert len(list(dimension_cache_dir.rglob("*.json"))) == 2


@pytest.mark.parametrize(
    ("cache", "probe", "measure_startup", "measure_switch"),
    [
        ("workspace", False, False, False),
        ("workspace", True, True, True),
        ("source", False, True, False),
    ],
)
def test_table_launch_cache_honors_remote_probe_policy_across_column_switches(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    cache: str,
    probe: bool,
    measure_startup: bool,
    measure_switch: bool,
) -> None:
    make_image(tmp_path / "local.jpg")
    parquet_path = tmp_path / "items.parquet"
    http = "https://images.example.test/cat.jpg"
    s3 = "s3://images/dog.jpg"
    alternate = "https://images.example.test/portrait.jpg"
    _write_parquet(parquet_path, {
        "path": ["a.jpg", "b.jpg", "c.jpg"],
        "source": ["local.jpg", http, s3],
        "alternate": [alternate] * 3,
    })
    reads: list[str] = []

    def measure(
        _self: MediaReadService, source: str, _name: str, *, path: str | None = None,
    ) -> tuple[tuple[int, int], int]:
        reads.append(source)
        return ((9, 12) if source == alternate else (18, 16)), 123

    monkeypatch.setattr(MediaReadService, "remote_header_info", measure)
    request = replace(
        gallery_request(parquet_path, tmp_path),
        cache_dimensions=cache == "source",
        dimension_cache_dir=tmp_path / "dimensions" if cache == "workspace" else None,
        skip_dimension_probe=not probe,
    )
    storage = prepare_table_launch(request).storage
    assert reads == ([http, s3] if measure_startup else [])
    assert storage.row_dimensions() == [(8, 6)] + [(18, 16) if measure_startup else (0, 0)] * 2
    reads.clear()
    storage.switch_source_column("alternate")
    assert reads == ([alternate] if measure_switch else [])
    assert storage.row_dimensions() == [(9, 12) if measure_switch else (0, 0)] * 3
    assert storage.load_dimensions("/a.jpg") == (9, 12)
    assert reads == [alternate]


def test_prepare_table_launch_caches_extensionless_remote_dimensions(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source_url = "https://images.example.test/r2/encoded-image-key"
    parquet_path = tmp_path / "items.parquet"
    _write_parquet(parquet_path, {"url": [source_url]})

    monkeypatch.setattr(TableStorage, "_source_header_is_image", lambda self, source: True)
    monkeypatch.setattr(
        MediaReadService,
        "remote_header_info",
        lambda self, url, name, *, path=None: ((21, 13), 456),
    )

    launch_result = prepare_table_launch(
        TableLaunchRequest(
            parquet_path=parquet_path,
            base_dir=None,
            source_column=None,
            cache_dimensions=True,
            skip_dimension_probe=True,
        )
    )

    cached_table = pq.read_table(parquet_path)
    assert launch_result.storage.table_source_column_state().current == "url"
    assert launch_result.storage.row_dimensions() == [(21, 13)]
    assert cached_table["width"].to_pylist() == [21]
    assert cached_table["height"].to_pylist() == [13]
    assert launch_result.storage.table_launch_status().source_refresh is not None
    assert launch_result.storage.table_launch_status().source_refresh.state == "current"
    assert {notice.kind for notice in launch_result.notices} >= {
        "dimension_cache_requires_probe",
        "dimensions_cached",
    }


def test_parquet_source_detection_ignores_nested_leaf_field_names(tmp_path: Path) -> None:
    root = tmp_path
    img_a = root / "dataset" / "a.jpg"
    img_b = root / "dataset" / "b.jpg"
    make_image(img_a)
    make_image(img_b)

    themes_type = pa.list_(pa.field("element", pa.string()))
    table = pa.table(
        {
            "themes": pa.array([["portrait"], ["landscape"]], type=themes_type),
            "path": pa.array([str(img_a), str(img_b)]),
        }
    )
    parquet_path = root / "items.parquet"
    pq.write_table(table, parquet_path)

    assert detect_source_column(str(parquet_path), str(root)) == "path"


def test_explicit_remote_source_column_does_not_report_default_root_as_auto_detected(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    parquet_path = tmp_path / "items.parquet"
    _write_parquet(
        parquet_path,
        {
            "s3key": [
                "https://example.test/images/a.jpg",
                "https://example.test/images/b.jpg",
            ],
        },
    )

    launch_result = prepare_table_launch(
        TableLaunchRequest(
            parquet_path=parquet_path,
            base_dir=None,
            source_column="s3key",
            cache_dimensions=False,
            skip_dimension_probe=True,
            auto_detect_root=True,
        )
    )

    assert all(notice.kind != "auto_detected_root" for notice in launch_result.notices)
    assert "Auto-detected local source root" not in capsys.readouterr().out


def test_table_launch_fails_on_first_s3_authentication_probe(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    parquet_path = tmp_path / "items.parquet"
    sources = ["s3://bucket/a.jpg", "s3://bucket/b.jpg"]
    _write_parquet(parquet_path, {"s3_uri": sources})
    attempted_sources: list[str] = []

    def fail_authentication(
        _self: MediaReadService,
        source: str,
        _name: str,
        *,
        path: str | None = None,
    ) -> tuple[tuple[int, int] | None, int | None]:
        attempted_sources.append(source)
        raise RemoteMediaReadError(
            path or source,
            source,
            "permission",
            "InvalidAccessKeyId",
            error_code="InvalidAccessKeyId",
        )

    monkeypatch.setattr(MediaReadService, "remote_header_info", fail_authentication)

    with pytest.raises(RemoteMediaReadError, match="InvalidAccessKeyId"):
        prepare_table_launch(
            TableLaunchRequest(
                parquet_path=parquet_path,
                base_dir=None,
                source_column="s3_uri",
                cache_dimensions=False,
                skip_dimension_probe=False,
            )
        )

    assert attempted_sources == [sources[0]]
