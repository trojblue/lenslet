from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from io import BytesIO
from pathlib import Path
from threading import Event
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from PIL import Image

from lenslet.server import TableAppOptions, create_app_from_storage, create_app_from_table
from lenslet.storage.image_media import make_webp_thumbnail
from lenslet.storage.memory import MemoryStorage
from lenslet.storage.source.media import MediaReadService
from lenslet.storage.thumbnail_cache import COMPACT_THUMBNAIL, REMOTE_IDENTITY_PREFIX, ReducedImage
from lenslet.web.context import get_app_context
from lenslet.workspace import Workspace


@asynccontextmanager
async def _client(app: FastAPI) -> AsyncIterator[httpx.AsyncClient]:
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test",
    ) as client:
        yield client


def _hold_first_decode(monkeypatch: pytest.MonkeyPatch, module: str) -> tuple[Event, Event]:
    started, release = Event(), Event()

    def render(*args: Any, **kwargs: Any) -> tuple[bytes, tuple[int, int] | None]:
        result = make_webp_thumbnail(*args, **kwargs)
        if not started.is_set():
            started.set()
            assert release.wait(10)
        return result

    monkeypatch.setattr("lenslet.web.app.shared.thumb_worker_count", lambda: 2)
    monkeypatch.setattr(f"lenslet.storage.{module}.make_webp_thumbnail", render)
    return started, release


@pytest.mark.parametrize("size,quality", [(384, 70), (448, 70), (384, 90), (256, 80)])
def test_small_request_preserves_configured_profile_and_regular_thumbnail(
    tmp_path: Path, size: int, quality: int,
) -> None:
    source = tmp_path / "image.jpg"
    tags = Image.Exif()
    tags[274] = 6
    Image.new("RGB", (960, 640), "orange").save(source, exif=tags)
    storage = MemoryStorage(str(tmp_path), thumb_size=size, thumb_quality=quality)
    compact = (size, quality) == (384, 70)
    params = {"path": "/image.jpg", "compact": "1"}
    regular, _ = make_webp_thumbnail(source.read_bytes(), thumb_size=size, thumb_quality=quality)
    small, _ = make_webp_thumbnail(source.read_bytes(), thumb_size=256, thumb_quality=80)

    async def check() -> None:
        async with _client(create_app_from_storage(storage)) as client:
            first = await client.get("/thumb", params=params)
            assert first.content == (small if compact else regular)
            assert first.headers["X-Lenslet-Image-Dimensions"] == "640x960"
            assert first.headers.get("X-Lenslet-Thumbnail") == ("compact" if compact else None)
            validator = {"If-None-Match": first.headers["etag"]}
            assert (await client.get("/thumb", params=params, headers=validator)).status_code == 304
            assert storage.get_cached_thumbnail("/image.jpg") == (None if compact else regular)
            full = await client.get("/thumb", params={"path": "/image.jpg"})
            assert full.content == regular
            assert "X-Lenslet-Thumbnail" not in full.headers
            assert storage.get_cached_thumbnail("/image.jpg") == regular
            again = await client.get("/thumb", params=params)
            assert again.content == regular
            assert "X-Lenslet-Thumbnail" not in again.headers
            source.unlink()
            Image.new("RGB", (500, 700), "blue").save(source)
            changed = await client.get("/thumb", params=params, headers=validator)
            assert changed.headers["X-Lenslet-Image-Dimensions"] == "500x700"
            assert changed.content != first.content

    asyncio.run(check())


@pytest.mark.parametrize("compact", [False, True])
def test_refresh_detaches_old_work_and_its_measurements(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, compact: bool,
) -> None:
    started, release = _hold_first_decode(monkeypatch, "memory.media")
    source = tmp_path / "image.jpg"
    Image.new("RGB", (640, 960), "red").save(source)
    storage = MemoryStorage(str(tmp_path))
    params = {"path": "/image.jpg", "compact": compact}

    async def check() -> None:
        async with _client(create_app_from_storage(storage)) as client:
            prior = asyncio.create_task(client.get("/thumb", params=params))
            try:
                assert await asyncio.to_thread(started.wait, 3)
                replacement = tmp_path / "next.jpg"
                Image.new("RGB", (1200, 720), "blue").save(replacement)
                replacement.replace(source)
                storage.invalidate_subtree("/")
                current = await asyncio.wait_for(client.get("/thumb", params=params), 3)
            finally:
                release.set()
                previous = await prior
            assert previous.headers["X-Lenslet-Image-Dimensions"] == "640x960"
            assert current.headers["X-Lenslet-Image-Dimensions"] == "1200x720"
            assert storage.get_dimensions("/image.jpg") == (1200, 720)
            assert (await client.get("/thumb", params=params)).content == current.content

    asyncio.run(check())


@pytest.mark.parametrize("no_store", [False, True])
def test_compact_table_aliases_keep_measurements_and_origin_cache_policy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, no_store: bool,
) -> None:
    data = BytesIO()
    Image.new("RGBA", (800, 600), (12, 34, 56, 128)).save(data, "PNG")
    url = "https://example.test/frame.png"
    source = url if no_store else "s3://test/frame.png"
    reads: list[str] = []
    started, release = _hold_first_decode(monkeypatch, "source.backed")

    def fetch(request: httpx.Request) -> httpx.Response:
        reads.append(request.url.path)
        headers = {"Cache-Control": "no-store"} if no_store else {}
        return httpx.Response(200, stream=httpx.ByteStream(data.getvalue()), headers=headers)

    async def check() -> None:
        app = create_app_from_table(
            [{"path": path, "source": source} for path in ("a.png", "b.png")],
            options=TableAppOptions(
                source_column="source", path_column="path", skip_dimension_probe=True,
                workspace=Workspace.for_dataset(str(tmp_path), can_write=True),
            ),
        )
        context = get_app_context(app)
        cache = context.runtime.thumb_cache
        assert cache is not None
        persisted = Event()
        save = cache.set

        def store(key: str, image: ReducedImage) -> bool:
            saved = save(key, image)
            if key == COMPACT_THUMBNAIL.key(REMOTE_IDENTITY_PREFIX + source) and saved:
                persisted.set()
            return saved

        monkeypatch.setattr(cache, "set", store)
        async with _client(app) as client:
            first = asyncio.create_task(client.get("/thumb", params={"path": "/a.png", "compact": 1}))
            try:
                assert await asyncio.to_thread(started.wait, 3)
                regular = await asyncio.wait_for(client.get("/thumb", params={"path": "/b.png"}), 3)
            finally:
                release.set()
                small = await first
            assert small.headers["X-Lenslet-Thumbnail"] == "compact"
            assert "X-Lenslet-Thumbnail" not in regular.headers
            for name, result, size in (("a.png", small, (341, 256)), ("b.png", regular, (512, 384))):
                assert result.headers["cache-control"] == ("no-store" if no_store else "private, no-cache")
                assert ("etag" in result.headers) == (not no_store)
                assert context.storage.get_dimensions(f"/{name}") == (800, 600)
                with Image.open(BytesIO(result.content)) as image:
                    assert image.size == size
                    assert image.getpixel((100, 100))[3] == 128
            assert reads == ["/frame.png"] * (2 if no_store else 1)
            if not no_store:
                assert await asyncio.to_thread(persisted.wait, 3)
        key = COMPACT_THUMBNAIL.key(REMOTE_IDENTITY_PREFIX + source)
        assert key is not None
        assert (cache.get(key) is None) == no_store

    with httpx.Client(transport=httpx.MockTransport(fetch)) as upstream:
        monkeypatch.setattr(MediaReadService, "_ensure_http_client", lambda self: upstream)
        monkeypatch.setattr(MediaReadService, "get_presigned_url", lambda self, uri: url)
        asyncio.run(check())
