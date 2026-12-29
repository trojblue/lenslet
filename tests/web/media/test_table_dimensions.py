from __future__ import annotations

import asyncio
import os
from collections.abc import AsyncIterator
from contextlib import ExitStack, asynccontextmanager
from io import BytesIO
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from PIL import Image

from lenslet.server import TableAppOptions, create_app_from_table
from lenslet.storage.image_media import read_dimensions_fast
from lenslet.storage.source.media import MediaReadService, RemoteImage
from lenslet.storage.thumbnail_cache import ReducedImage
from lenslet.web.context import get_app_context
from lenslet.workspace import Workspace


@asynccontextmanager
async def _client(app: FastAPI) -> AsyncIterator[httpx.AsyncClient]:
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://test",
        headers={"Origin": "http://test", "X-Lenslet-Client-Session": "dimensions", "X-Lenslet-Query-Revision": "1"},
    ) as client:
        yield client


def _table(root: Path, *rows: dict[str, Any], use_base_dir: bool = True) -> FastAPI:
    return create_app_from_table(
        list(rows),
        options=TableAppOptions(
            trusted_write_origins=("http://test",),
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
    photo = ReducedImage(data.getvalue(), (640, 960), (tmp_path / "photo.jpg").stat().st_size)
    assert key and cache.set(key, photo)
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
            assert context.storage.get_cached_thumbnail(path) == data.getvalue()
            assert _size((await client.get("/item/detail", params=params)).json()) == (640, 960)
            assert len(reads) == (0 if first_request == "/thumb" else 1)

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


@pytest.mark.parametrize("compact", [False, True])
def test_warm_remote_thumbnail_and_item_details_do_not_fetch_the_original(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, compact: bool,
) -> None:
    def forbidden(*args: Any, **kwargs: Any) -> None:
        pytest.fail("requested image data on a warm remote hit")

    monkeypatch.setattr(MediaReadService, "read_bytes", forbidden)
    monkeypatch.setattr(MediaReadService, "read_remote_image", forbidden)
    monkeypatch.setattr(MediaReadService, "remote_header_info", forbidden)
    monkeypatch.setattr("lenslet.storage.table.dimension_cache.read_dimensions_fast", forbidden)
    app = _table(tmp_path, {"path": "frame.jpg", "source": "https://example.test/remote.jpg"})
    context = get_app_context(app)
    cache = context.runtime.thumb_cache
    assert cache is not None
    key = context.storage.thumbnail_cache_key("/frame.jpg")
    data = BytesIO()
    Image.new("RGB", (64, 96), "blue").save(data, format="WEBP")
    assert key and cache.set(key, ReducedImage(data.getvalue()))

    async def check() -> None:
        async with _client(app) as client:
            params = {"path": "/frame.jpg"}
            response = await client.get("/thumb", params={**params, "compact": compact})
            assert response.content == data.getvalue()
            assert "X-Lenslet-Thumbnail" not in response.headers
            assert "X-Lenslet-Image-Dimensions" not in response.headers
            assert context.storage.get_cached_thumbnail("/frame.jpg") == response.content
            assert _size((await client.get("/item/detail", params=params)).json()) == (0, 0)

    asyncio.run(check())


@pytest.mark.parametrize("cacheable", [True, False])
def test_remote_thumbnail_aliases_share_work_and_respect_no_store(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, cacheable: bool,
) -> None:
    _photo(tmp_path / "photo.jpg")
    raw = (tmp_path / "photo.jpg").read_bytes()
    source = "s3://photos/one.jpg" if cacheable else "https://example.test/one.jpg"
    paths = [f"/row-{i}.jpg" for i in range(6)]
    app = _table(tmp_path, *({"path": name, "source": source} for name in paths))
    reads: list[str] = []

    def fetch(
        _self: MediaReadService, path: str, uri: str, *, lifetime: ExitStack | None = None,
    ) -> RemoteImage:
        assert uri == source
        reads.append(path)
        return RemoteImage(raw, cacheable)

    monkeypatch.setattr(MediaReadService, "read_remote_image", fetch)

    async def check() -> None:
        async with _client(app) as client:
            results = await asyncio.gather(*(client.get("/thumb", params={"path": path}) for path in paths))
            for result in results:
                assert result.status_code == 200
                assert result.headers["X-Lenslet-Image-Dimensions"] == "640x960"
                assert result.headers["cache-control"] == ("private, no-cache" if cacheable else "no-store")
                assert ("etag" in result.headers) == cacheable
            assert [_size(row) for row in await _query(client)] == [(640, 960)] * len(paths)
            first_reads = len(reads)
            if cacheable:
                assert first_reads == 1
            replay = await client.get("/thumb", params={"path": paths[0]})
            assert replay.content == results[0].content
            assert len(reads) == first_reads + (0 if cacheable else 1)
            if not cacheable:
                context = get_app_context(app)
                assert context.storage.get_cached_thumbnail(paths[0]) is None
                key = context.storage.thumbnail_cache_key(paths[0])
                assert key and context.runtime.thumb_cache.get(key) is None

    asyncio.run(check())


def test_failed_thumbnail_can_recover_from_another_row_for_the_same_source(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = "https://example.test/one.jpg"
    app = _table(tmp_path, *({"path": name, "source": source} for name in ("a.jpg", "b.jpg")))
    _photo(tmp_path / "photo.jpg")
    replies = iter((b"truncated", (tmp_path / "photo.jpg").read_bytes()))

    def fetch(
        _self: MediaReadService, _path: str, _uri: str, *, lifetime: ExitStack | None = None,
    ) -> RemoteImage:
        return RemoteImage(next(replies), cacheable=True)

    monkeypatch.setattr(MediaReadService, "read_remote_image", fetch)

    async def check() -> None:
        async with _client(app) as client:
            failed = await client.get("/thumb", params={"path": "/a.jpg"})
            assert failed.status_code == 422
            retry = await client.get("/thumb", params={"path": "/b.jpg"})
            assert retry.status_code == 200
            recovered = await client.get("/thumb", params={"path": "/a.jpg"})
            assert recovered.content == retry.content
            assert recovered.headers["X-Lenslet-Image-Dimensions"] == "640x960"

    asyncio.run(check())


@pytest.mark.parametrize("writable", [False, True])
def test_oriented_thumbnail_measurements_follow_workspace_cache_policy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, writable: bool,
) -> None:
    original = tmp_path / "original.jpg"
    _photo(original)
    workspace = Workspace.for_dataset(str(tmp_path / "state"), can_write=writable)

    def gallery() -> FastAPI:
        return create_app_from_table(
            [{"path": "row.jpg", "source": original.name}],
            options=TableAppOptions(
                base_dir=str(tmp_path), source_column="source", path_column="path",
                skip_dimension_probe=True, workspace=workspace,
            ),
        )

    async def check() -> None:
        app = gallery()
        context = get_app_context(app)
        cache = context.runtime.thumb_cache
        params = {"path": "/row.jpg"}
        async with _client(app) as client:
            initial = await client.get("/thumb", params=params)
            assert initial.headers["X-Lenslet-Image-Dimensions"] == "640x960"
            if not writable:
                assert cache is None
                assert context.storage.get_cached_thumbnail("/row.jpg") == initial.content
                assert not (tmp_path / "state").exists()
                return
            key = context.storage.thumbnail_cache_key("/row.jpg")
            assert cache and key

            async def wait_for_persistence() -> None:
                while context.runtime.thumb_queue.stats()["inflight"]:
                    await asyncio.sleep(0.005)

            await asyncio.wait_for(wait_for_persistence(), timeout=2)
            assert cache.get(key) == ReducedImage(initial.content, (640, 960), original.stat().st_size)

        def forbidden(*_args: Any, **_kwargs: Any) -> None:
            pytest.fail("warm disk hit reopened the original")

        monkeypatch.setattr("lenslet.storage.table.dimension_cache.read_dimensions_fast", forbidden)
        monkeypatch.setattr("lenslet.storage.source.backed.make_webp_thumbnail", forbidden)
        async with _client(gallery()) as client:
            warm = await client.get("/thumb", params=params)
            assert warm.headers["etag"] == initial.headers["etag"]
            assert warm.content == initial.content
            assert _size((await client.get("/item/detail", params=params)).json()) == (640, 960)

    asyncio.run(check())
