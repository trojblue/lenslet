from __future__ import annotations

import asyncio
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from io import BytesIO
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from PIL import Image

from lenslet.server import TableAppOptions, create_app_from_table
from lenslet.storage.image_media import read_dimensions_fast
from lenslet.storage.source.media import MediaReadService
from lenslet.web.context import get_app_context
from lenslet.workspace import Workspace


@asynccontextmanager
async def _client(app: FastAPI) -> AsyncIterator[httpx.AsyncClient]:
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://test",
        headers={"X-Lenslet-Client-Session": "dimensions", "X-Lenslet-Query-Revision": "1"},
    ) as client:
        yield client


def _table(root: Path, *rows: dict[str, Any], use_base_dir: bool = True) -> FastAPI:
    return create_app_from_table(
        list(rows),
        options=TableAppOptions(
            base_dir=str(root) if use_base_dir else None,
            path_column="path", source_column="source", skip_dimension_probe=True,
            workspace=Workspace.for_dataset(str(root / "state"), can_write=True),
        ),
    )


def _photo(path: Path, orientation: int = 6) -> None:
    tags = Image.Exif()
    tags[274] = orientation
    Image.new("RGB", (960, 640), "red").save(path, format="JPEG", exif=tags)
    os.utime(path, (1_700_000_000, 1_700_000_000))


def _size(item: dict[str, Any]) -> tuple[int, int]:
    return item["width"], item["height"]


async def _query(client: httpx.AsyncClient, **fields: Any) -> list[dict[str, Any]]:
    response = await client.post("/folders/query", json={"path": "/", "recursive": True, "limit": 20, **fields})
    return response.raise_for_status().json()["items"]


def test_table_reuses_measured_photos_across_aliases_and_reactivation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    Image.new("RGB", (20, 40), "blue").save(tmp_path / "base.png")
    _photo(tmp_path / "alternate.jpg")
    original = {"source": "base.png", "width": 20, "height": 40, "alternate": "alternate.jpg"}
    app = _table(tmp_path, {"path": "a.jpg", **original}, {"path": "b.jpg", **original})
    monkeypatch.setattr(
        "lenslet.storage.table.dimension_cache.read_dimensions_fast",
        lambda _: pytest.fail("re-read a photo measured during thumbnail generation"),
    )

    async def check() -> None:
        async with _client(app) as client:
            async def switch(column: str) -> list[tuple[int, int]]:
                response = await client.post("/table/source-column", json={"source_column": column})
                response.raise_for_status()
                return [_size(item) for item in await _query(client)]

            assert await switch("alternate") == [(0, 0)] * 2
            params = {"path": "/a.jpg"}
            response = await client.get("/thumb", params=params)
            assert response.headers["X-Lenslet-Image-Dimensions"] == "640x960"
            with Image.open(BytesIO(response.content)) as thumb:
                assert thumb.size == (384, 576)
            assert _size((await client.get("/item/detail", params=params)).json()) == (640, 960)
            assert await switch("source") == [(20, 40)] * 2
            assert await switch("alternate") == [(640, 960)] * 2
            cached = await client.get("/thumb", params=params, headers={"If-None-Match": response.headers["etag"]})
            assert cached.status_code == 304

    asyncio.run(check())


@pytest.mark.parametrize("first_request", ["/thumb", "/file", "/item/detail"])
def test_warm_table_inspection_updates_existing_queries_and_recursive_snapshots(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, first_request: str,
) -> None:
    _photo(tmp_path / "photo.jpg")
    monkeypatch.chdir(tmp_path)
    app = _table(tmp_path, {"path": "row.jpg", "source": "./photo.jpg"}, use_base_dir=False)
    context = get_app_context(app)
    cache = context.runtime.thumb_cache
    assert cache is not None
    path = "/row.jpg"
    key = context.storage.thumbnail_cache_key(path)
    data = BytesIO()
    Image.new("RGB", (384, 576), "red").save(data, format="WEBP")
    assert key and cache.set(key, data.getvalue())
    reads: list[str] = []

    def probe(source: str) -> tuple[int, int] | None:
        reads.append(source)
        return read_dimensions_fast(source)

    monkeypatch.setattr("lenslet.storage.table.dimension_cache.read_dimensions_fast", probe)
    monkeypatch.setattr(MediaReadService, "read_bytes", lambda *args: pytest.fail("fetched a whole file"))

    async def check() -> None:
        async with _client(app) as client:
            async def recursive_size() -> tuple[int, int]:
                rows = (await client.get("/folders", params={"recursive": "1"})).json()["items"]
                return _size(rows[0])

            filters = {"and": [{"widthCompare": {"op": ">=", "value": 640}}]}
            assert await recursive_size() == _size((await _query(client))[0]) == (0, 0)
            assert await _query(client, filters=filters) == []
            assert not reads
            params = {"path": path}
            result = await client.get(first_request, params=params)
            result.raise_for_status()
            assert await recursive_size() == _size((await _query(client, filters=filters))[0]) == (640, 960)
            thumb = await client.get("/thumb", params=params)
            assert thumb.content == data.getvalue()
            assert thumb.headers["X-Lenslet-Image-Dimensions"] == "640x960"
            assert _size((await client.get("/item/detail", params=params)).json()) == (640, 960)
            assert len(reads) == 1

    asyncio.run(check())


def test_inspected_image_identity_includes_atomic_replacement_with_same_timestamp_and_size(tmp_path: Path) -> None:
    path = tmp_path / "photo.jpg"
    _photo(path)
    app = _table(tmp_path, {"path": "frame.jpg", "source": "photo.jpg", "width": 960, "height": 640})

    async def check() -> None:
        async with _client(app) as client:
            params = {"path": "/frame.jpg"}
            assert _size((await client.get("/item/detail", params=params)).json()) == (640, 960)
            replacement = tmp_path / "new.jpg"
            _photo(replacement, orientation=1)
            assert path.stat().st_size == replacement.stat().st_size
            replacement.replace(path)
            assert _size((await client.get("/item/detail", params=params)).json()) == (960, 640)
            assert _size((await _query(client))[0]) == (960, 640)

    asyncio.run(check())


def test_identical_reduced_photos_revalidate_when_native_dimensions_change(tmp_path: Path) -> None:
    for scale in (1, 2):
        Image.new("RGB", (512 * scale, 512 * scale), "green").save(tmp_path / f"{scale}.png")
    app = _table(tmp_path, {"path": "frame.png", "source": "1.png", "alternate": "2.png"})

    async def check() -> None:
        async with _client(app) as client:
            params = {"path": "/frame.png"}
            first = await client.get("/thumb", params=params)
            assert first.headers["X-Lenslet-Image-Dimensions"] == "512x512"
            switch = await client.post("/table/source-column", json={"source_column": "alternate"})
            switch.raise_for_status()
            second = await client.get("/thumb", params=params, headers={"If-None-Match": first.headers["etag"]})
            assert second.status_code == 200 and second.content == first.content
            assert second.headers["X-Lenslet-Image-Dimensions"] == "1024x1024"
            assert second.headers["etag"] != first.headers["etag"]

    asyncio.run(check())


def test_warm_remote_thumbnail_and_item_details_do_not_fetch_the_original(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    def forbidden(*args: Any, **kwargs: Any) -> None:
        pytest.fail("requested image data on a warm remote hit")

    monkeypatch.setattr(MediaReadService, "read_bytes", forbidden)
    monkeypatch.setattr(MediaReadService, "remote_header_info", forbidden)
    monkeypatch.setattr("lenslet.storage.table.dimension_cache.read_dimensions_fast", forbidden)
    app = _table(tmp_path, {"path": "frame.jpg", "source": "https://example.test/remote.jpg"})
    context = get_app_context(app)
    cache = context.runtime.thumb_cache
    assert cache is not None
    key = context.storage.thumbnail_cache_key("/frame.jpg")
    data = BytesIO()
    Image.new("RGB", (64, 96), "blue").save(data, format="WEBP")
    assert key and cache.set(key, data.getvalue())

    async def check() -> None:
        async with _client(app) as client:
            params = {"path": "/frame.jpg"}
            response = await client.get("/thumb", params=params)
            assert response.content == data.getvalue()
            assert "X-Lenslet-Image-Dimensions" not in response.headers
            assert _size((await client.get("/item/detail", params=params)).json()) == (0, 0)

    asyncio.run(check())
