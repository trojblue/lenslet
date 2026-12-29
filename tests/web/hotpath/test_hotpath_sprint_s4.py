from __future__ import annotations

from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import FastAPI
from httpx import Response

from lenslet.server import (
    TableAppOptions,
    create_app,
    create_app_from_datasets,
    create_app_from_storage,
    create_app_from_table,
)
from lenslet.storage.dataset import DatasetStorage
from lenslet.storage.table import TableStorage, TableStorageOptions
from lenslet.web.hotpath import HotpathTelemetry
from lenslet.web.media import thumb_response_async
from lenslet.web.thumbs import ThumbnailScheduler
from tests.helpers import app_client, make_image
from tests.web.thumbnail_helpers import ThumbnailRequest

pytestmark = pytest.mark.anyio


def _seed_gallery(root: Path) -> list[Path]:
    paths = [root / "gallery" / name for name in ("a.jpg", "b.jpg", "sub/c.jpg")]
    for path in paths:
        make_image(path, (10, 8), (48, 96, 144))
    return paths


@pytest.fixture(params=["memory", "table", "dataset"])
def gallery(tmp_path: Path, request: pytest.FixtureRequest) -> tuple[FastAPI, str]:
    paths = _seed_gallery(tmp_path)
    if request.param == "dataset":
        return create_app_from_datasets({"demo": [str(path) for path in paths]}), "/demo"
    if request.param == "table":
        rows = [
            {"path": "/" + path.relative_to(tmp_path).as_posix(), "source": str(path)}
            for path in paths
        ]
        return create_app_from_table(rows, options=TableAppOptions(base_dir=None)), "/gallery"
    return create_app(str(tmp_path)), "/gallery"


def _assert_local_file_stream_response(response: Response) -> None:
    assert response.status_code == 200
    assert response.headers.get("accept-ranges") == "bytes"
    assert response.headers.get("content-type", "").startswith("image/jpeg")
    assert response.content


async def test_recursive_full_response_across_app_modes(
    gallery: tuple[FastAPI, str],
) -> None:
    app, folder_path = gallery

    async with app_client(app) as client:
        resp = await client.get("/folders", params={"path": folder_path, "recursive": "1"})

    assert resp.status_code == 200

    payload = resp.json()
    assert len(payload["items"]) == 3
    assert payload["total_items"] is None

    paths = [item["path"] for item in payload["items"]]
    assert paths == sorted(paths)


async def test_folder_paths_route_returns_canonical_paths_across_app_modes(
    gallery: tuple[FastAPI, str],
) -> None:
    app, folder_path = gallery

    async with app_client(app) as client:
        response = await client.get("/folders/paths")

    assert response.status_code == 200
    assert response.json() == {
        "paths": ["/", folder_path, f"{folder_path}/sub"],
    }


async def test_file_route_streams_local_files_and_tracks_prefetch_counters(
    gallery: tuple[FastAPI, str],
) -> None:
    app, folder_path = gallery
    file_path = f"{folder_path}/a.jpg"
    async with app_client(app) as client:
        first = await client.get("/file", params={"path": file_path})
        second = await client.get(
            "/file",
            params={"path": file_path},
            headers={"x-lenslet-prefetch": "viewer"},
        )
        health = await client.get("/health")

    assert health.status_code == 200
    _assert_local_file_stream_response(first)
    _assert_local_file_stream_response(second)

    counters = health.json()["hotpath"]["counters"]
    assert counters["file_response_local_stream_total"] >= 2
    assert counters["file_prefetch_viewer_total"] >= 1
    assert counters.get("file_response_fallback_bytes_total", 0) == 0


@pytest.mark.parametrize("kind", ["table", "table-url", "dataset"])
async def test_remote_file_route_falls_back_to_read_bytes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str,
) -> None:
    if kind == "dataset":
        photo = _seed_gallery(tmp_path)[0]
        app = create_app_from_datasets({"demo": [str(photo)]})
        monkeypatch.setattr(DatasetStorage, "get_source_path", lambda self, path: "s3://bucket/a.jpg")
        owner = DatasetStorage
        expected_path = "/demo/a.jpg"
        content = b"dataset-remote"
    else:
        if kind == "table-url":
            url = "https://img.metanomaly.co/r2/encoded-image-key"
            row = {"s3key": url, "path": url}
            expected_path = "/img.metanomaly.co/r2/encoded-image-key"
        else:
            _seed_gallery(tmp_path)
            expected_path = "/gallery/a.jpg"
            row = {"path": expected_path, "source": "s3://bucket/a.jpg"}
        rows = [{**row, "width": 16, "height": 12}]
        owner = TableStorage(rows, options=TableStorageOptions(root=None))
        app = create_app_from_storage(owner)
        content = b"table-remote"

    read = Mock(return_value=content)
    monkeypatch.setattr(owner, "read_bytes", read)
    monkeypatch.setattr(owner, "open_remote_media_stream", Mock(return_value=None))
    async with app_client(app) as client:
        if kind == "table-url":
            folder = await client.get("/folders", params={"path": "/img.metanomaly.co/r2"})
            item_path = folder.json()["items"][0]["path"]
            assert item_path == expected_path
        else:
            item_path = expected_path
        response = await client.get("/file", params={"path": item_path})
        health = await client.get("/health")

    assert response.status_code == 200
    assert response.content == content
    assert response.headers.get("accept-ranges") is None
    read.assert_called_once_with(expected_path)
    counters = health.json()["hotpath"]["counters"]
    assert counters["file_response_fallback_bytes_total"] >= 1


async def test_table_mode_og_shell_path_skips_subtree_count(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _seed_gallery(tmp_path)
    rows = [{"path": "/gallery/a.jpg", "source": str(tmp_path / "gallery" / "a.jpg")}]
    app = create_app_from_table(
        rows,
        options=TableAppOptions(base_dir=None, og_preview=True),
    )

    def _fail_subtree_count(*_args, **_kwargs):
        raise AssertionError("subtree_image_count must not be called by /index.html")

    monkeypatch.setattr("lenslet.server.og.subtree_image_count", _fail_subtree_count)

    async with app_client(app) as client:
        response = await client.get("/index.html", params={"path": "/gallery"})

    assert response.status_code == 200
    assert '<meta property="og:title"' in response.text
    assert '<meta property="og:image"' in response.text


async def test_thumb_success_does_not_increment_disconnect_cancellation_metrics() -> None:
    with closing(ThumbnailScheduler(max_workers=1)) as queue:
        metrics = HotpathTelemetry()
        storage = SimpleNamespace(get_or_build_thumbnail=lambda _: b"thumb")
        response = await thumb_response_async(
            storage, "/ok.jpg", ThumbnailRequest(), queue, hotpath_metrics=metrics,
        )
        assert response.status_code == 200
        counters = metrics.snapshot().counters
        assert counters.get("thumb_disconnect_cancel_total", 0) == 0
        assert counters.get("thumb_disconnect_cancel_queued_total", 0) == 0
        assert counters.get("thumb_disconnect_cancel_inflight_total", 0) == 0
        assert queue.stats()["inflight"] == 0
