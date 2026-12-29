from __future__ import annotations

import asyncio
import os
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient
from PIL import Image

from lenslet.server import LocalAppOptions, StorageAppOptions, TableAppOptions, create_app, create_app_from_table
from lenslet.storage.memory import MemoryStorage
from lenslet.web import og
from lenslet.web.app.factory import create_app_from_storage
from lenslet.workspace import Workspace


def _make_image(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (8, 8), color=(32, 96, 160)).save(path, format="JPEG")


def test_og_preview_composites_thumbnail_alpha_on_the_mosaic_background() -> None:
    image = Image.new("RGBA", (32, 32))
    for i, alpha in enumerate((0, 1, 128, 255)):
        image.paste((255, 0, 0, alpha), (8 * i, 0, 8 * (i + 1), 32))
    encoded = BytesIO()
    image.save(encoded, format="PNG")
    pixels = og.pixel_tile_grid(encoded.getvalue(), 4)
    assert pixels is not None
    assert pixels[0] == [(18, 22, 26), (19, 22, 26), (137, 11, 13), (255, 0, 0)]


def test_cached_og_preview_follows_the_folder_and_active_image_column(tmp_path: Path) -> None:
    for color in ("red", "blue"):
        Image.new("RGB", (32, 24), color).save(tmp_path / f"{color}.png")
    app = create_app_from_table(
        [
            {"path": "Album/photo.png", "original": "red.png", "alternate": "blue.png"},
            {"path": "Album /photo.png", "original": "blue.png", "alternate": "red.png"},
        ],
        options=TableAppOptions(
            trusted_write_origins=("http://test",),
            base_dir=str(tmp_path),
            workspace=Workspace.for_dataset(str(tmp_path), True),
            source_column="original",
            path_column="path",
            og_preview=True,
        ),
    )

    async def check() -> None:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test", headers={"Origin": "http://test"},
        ) as client:
            for column, channel in (("original", 0), ("alternate", 2), ("original", 0)):
                switch = await client.post("/table/source-column", json={"source_column": column})
                switch.raise_for_status()
                for path, expected in (("/Album", channel), ("/Album ", 2 - channel)):
                    response = await client.get("/og-image", params={"path": path})
                    response.raise_for_status()
                    with Image.open(BytesIO(response.content)) as mosaic:
                        assert mosaic.getchannel(expected).getextrema()[1] > 200
                        assert mosaic.getchannel(2 - expected).getextrema()[1] < 50

    asyncio.run(check())


def test_cached_og_preview_revalidates_sampled_files_without_rescanning(tmp_path: Path) -> None:
    source = tmp_path / "photo.png"
    replacement = tmp_path / "next.png"
    Image.new("RGB", (32, 24), "red").save(source, compress_level=0)
    before = source.stat()
    app = create_app(str(tmp_path), options=LocalAppOptions(og_preview=True))

    async def check() -> None:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test",
        ) as client:
            first = await client.get("/og-image")
            first.raise_for_status()

            assert (await client.get("/og-image")).content == first.content

            Image.new("RGB", (32, 24), "blue").save(replacement, compress_level=0)
            os.utime(replacement, ns=(before.st_atime_ns, before.st_mtime_ns))
            os.replace(replacement, source)
            assert source.stat().st_size == before.st_size
            changed = await client.get("/og-image")
            changed.raise_for_status()
            with Image.open(BytesIO(changed.content)) as mosaic:
                assert mosaic.getchannel("B").getextrema()[1] > 200
                assert mosaic.getchannel("R").getextrema()[1] < 50

    with (
        patch.object(og, "sample_paths", wraps=og.sample_paths) as sample,
        patch.object(og, "render_pixel_mosaic", wraps=og.render_pixel_mosaic) as render,
    ):
        asyncio.run(check())
    assert sample.call_count == 1
    assert render.call_count == 2


def test_og_route_rejects_unknown_style(tmp_path: Path) -> None:
    _make_image(tmp_path / "gallery" / "a.jpg")

    app = create_app(str(tmp_path), options=LocalAppOptions(og_preview=True))
    with TestClient(app) as client:
        response = client.get("/og-image", params={"style": "unknown-style"})

    assert response.status_code == 400
    assert "unsupported style" in response.json()["detail"]


def test_og_route_returns_fallback_image_for_empty_dataset(tmp_path: Path) -> None:
    app = create_app(str(tmp_path), options=LocalAppOptions(og_preview=True))

    with TestClient(app) as client:
        response = client.get("/og-image")

    assert response.status_code == 200
    assert response.headers["content-type"] == "image/png"


def test_og_route_returns_500_when_index_lookup_fails(
    tmp_path: Path,
    monkeypatch,
) -> None:
    _make_image(tmp_path / "gallery" / "a.jpg")
    storage = MemoryStorage(str(tmp_path))

    def _raise(_path: str):
        raise RuntimeError("index offline")

    monkeypatch.setattr(storage, "load_index", _raise)

    with TestClient(create_app_from_storage(storage, options=StorageAppOptions(og_preview=True))) as client:
        response = client.get("/og-image", params={"path": "/gallery"})

    assert response.status_code == 500
    assert response.json()["detail"] == "failed to build og preview"
