from __future__ import annotations

import asyncio
import gzip
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from io import BytesIO
from pathlib import Path
from threading import Event
from typing import BinaryIO

import httpx
import pytest
from fastapi import FastAPI
from PIL import Image, ImageChops, ImageCms, features
from PIL.PngImagePlugin import PngInfo

from lenslet.server import TableAppOptions, create_app_from_storage, create_app_from_table
from lenslet.storage.image_header import HeaderCapture
from lenslet.storage.image_media import ImageMime, _resize_preview, make_preview
from lenslet.storage.memory import MemoryStorage
from lenslet.storage.source.media import MediaReadService
from lenslet.web.context import get_app_context


@asynccontextmanager
async def _client(app: FastAPI) -> AsyncIterator[httpx.AsyncClient]:
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test",
    ) as client:
        yield client


def _hold_first_preview(monkeypatch: pytest.MonkeyPatch) -> tuple[Event, Event, list[int]]:
    started, release = Event(), Event()
    renders: list[int] = []

    def render(
        stream: BinaryIO, *, source_size: int, edge: int, capture: HeaderCapture | None = None,
    ) -> tuple[bytes, ImageMime, tuple[int, int]]:
        renders.append(edge)
        if len(renders) == 1:
            started.set()
            assert release.wait(10)
        return make_preview(stream, source_size=source_size, edge=edge, capture=capture)

    monkeypatch.setattr("lenslet.web.preview.make_preview", render)
    return started, release, renders


def test_preview_resizes_and_orients_without_source_metadata_or_download_changes(tmp_path: Path) -> None:
    photo = Image.new("RGB", (3072, 1536), "red")
    photo.paste("blue", (1536, 0, 3072, 1536))
    tags = Image.Exif()
    tags[274] = 6
    tags[270] = "private-camera-location"
    source = tmp_path / "photo.jpg"
    photo.save(source, quality=99, subsampling=0, exif=tags, comment=b"private-camera-comment")
    (tmp_path / "folder.jpg").mkdir()
    original = source.read_bytes()
    app = create_app_from_storage(MemoryStorage(str(tmp_path)))

    async def check() -> None:
        async with _client(app) as client:
            params = {"path": "/photo.jpg"}
            result = await client.get("/preview", params=params)
            validator = {"If-None-Match": result.headers["etag"]}
            explicit = await client.get(
                "/preview", params={**params, "edge": 2048}, headers=validator,
            )
            assert explicit.status_code == 304
            small_params = {**params, "edge": 1280}
            small = await client.get("/preview", params=small_params, headers=validator)
            for edge, image in ((2048, result), (1280, small)):
                assert image.status_code == 200
                assert image.headers["content-type"] == "image/jpeg"
                assert image.headers["X-Lenslet-Image-Dimensions"] == "1536x3072"
                assert b"private-camera" not in image.content
                with Image.open(BytesIO(image.content)) as decoded:
                    assert decoded.size == (edge // 2, edge)
                    x = edge // 4
                    assert decoded.getpixel((x, x)) == pytest.approx((255, 0, 0), abs=3)
                    assert decoded.getpixel((x, 3 * x)) == pytest.approx((0, 0, 255), abs=3)
            assert len(small.content) < len(result.content) < len(original)
            assert small.headers["etag"] != result.headers["etag"]
            small_validator = {"If-None-Match": small.headers["etag"]}
            cached = await client.get("/preview", params=small_params, headers=small_validator)
            assert cached.status_code == 304
            standard = await client.get("/preview", params=params, headers=small_validator)
            assert standard.content == result.content
            download = await client.get("/file", params=params)
            assert download.content == original
            part = await client.get("/file", params=params, headers={"Range": "bytes=0-8191"})
            assert part.status_code == 206 and part.content == original[:8192]
            thumbnail = await client.get("/thumb", params=params)
            assert thumbnail.headers["content-type"] == "image/webp"
            for media in (result, small, download, part, thumbnail):
                assert media.headers["content-encoding"] == "identity"
                assert int(media.headers["content-length"]) == len(media.content)
            assert (await client.get("/preview", params={"path": "../outside.jpg"})).status_code == 400
            assert (await client.get("/preview", params={"path": "/missing.jpg"})).status_code == 404
            assert (await client.get("/preview", params={"path": "/folder.jpg"})).status_code == 404

    asyncio.run(check())
    assert source.read_bytes() == original


def test_preview_rejects_unsupported_or_ambiguous_edges_before_reading(tmp_path: Path) -> None:
    app = create_app_from_storage(MemoryStorage(str(tmp_path)))

    async def check() -> None:
        async with _client(app) as client:
            for edge in ("", "0", "1280.0", "01280", "1536", "4096", "1280&edge=2048"):
                result = await client.get(f"/preview?path=/missing.jpg&edge={edge}")
                assert result.status_code == 422

    asyncio.run(check())


@pytest.mark.parametrize(
    "policy,origin_reads,browser_policy",
    [
        ("public, immutable", 1, "private, no-cache"),
        ("public, max-age=3600", 2, "no-store"),
        ("no-store", 4, "no-store"),
    ],
)
def test_remote_previews_respect_cache_policy_and_never_forward_source_urls(
    monkeypatch: pytest.MonkeyPatch, policy: str, origin_reads: int, browser_policy: str,
) -> None:
    source = "https://example.test/photo.png?signature=private-token"
    raw = BytesIO()
    Image.new("RGBA", (2560, 640), (24, 180, 64, 128)).save(raw, "PNG")
    compressed = gzip.compress(raw.getvalue())
    requested: list[str] = []
    started, release, renders = _hold_first_preview(monkeypatch)

    def fetch(request: httpx.Request) -> httpx.Response:
        requested.append(request.url.path)
        if request.url.path == "/denied.png":
            return httpx.Response(403, text="private-token")
        headers = {
            "Cache-Control": policy,
            "Content-Encoding": "gzip",
            "Content-Length": str(len(compressed)),
        }
        return httpx.Response(200, stream=httpx.ByteStream(compressed), headers=headers)

    async def check() -> None:
        uri = "s3://private-token/photo.png" if policy == "no-store" else source
        app = create_app_from_table(
            [
                {"path": "a.jpg", "source": uri},
                {"path": "alias.jpg", "source": uri},
                {"path": "b.jpg", "source": source.replace("photo.png", "denied.png")},
            ],
            options=TableAppOptions(
                source_column="source", path_column="path", show_source=False, skip_dimension_probe=True,
            ),
        )
        async with _client(app) as client:
            params = {"path": "/a.jpg"}
            first = asyncio.create_task(client.get("/preview", params={**params, "edge": 1280}))
            try:
                assert await asyncio.to_thread(started.wait, 3)
                # A different edge of the same path must make progress independently.
                standard = await asyncio.wait_for(client.get("/preview", params=params), 3)
            finally:
                release.set()
                small = await first
            for edge, result in ((1280, small), (2048, standard)):
                assert result.status_code == 200
                assert result.content != raw.getvalue()
                assert "private-token" not in str(result.headers)
                assert result.headers["X-Lenslet-Image-Dimensions"] == "2560x640"
                assert result.headers["cache-control"] == browser_policy
                assert ("etag" in result.headers) == (browser_policy != "no-store")
                with Image.open(BytesIO(result.content)) as decoded:
                    assert decoded.size == (edge, edge // 4)
                    assert decoded.getpixel((20, 20))[3] == 128
                alias = await client.get("/preview", params={"path": "/alias.jpg", "edge": edge})
                assert alias.content == result.content
                assert alias.headers["cache-control"] == browser_policy
            assert get_app_context(app).storage.get_dimensions("/alias.jpg") == (2560, 640)
            assert renders == [1280, 2048] * (2 if policy == "no-store" else 1)
            assert requested == ["/photo.png"] * origin_reads
            original = await client.get("/file", params={"path": "/a.jpg"})
            assert original.content == raw.getvalue()
            assert "content-length" not in original.headers
            denied = await client.get("/preview", params={"path": "/b.jpg"})
            assert denied.status_code == 403
            assert denied.json() == {"detail": "remote source access denied"}

    with httpx.Client(transport=httpx.MockTransport(fetch)) as upstream:
        monkeypatch.setattr(MediaReadService, "_ensure_http_client", lambda self: upstream)
        monkeypatch.setattr(MediaReadService, "get_presigned_url", lambda self, uri: source)
        asyncio.run(check())


def test_preview_preserves_transparency_and_color_without_upscaling() -> None:
    photo = Image.new("RGBA", (48, 24), (222, 53, 77, 128))
    photo.paste((222, 53, 77, 0), (0, 0, 12, 24))
    profile = b""
    expected = (222, 53, 77, 128)
    if features.check_module("littlecms2"):
        rgb = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
        profile = rgb.replace(b"rXYZ", b"temp").replace(b"bXYZ", b"rXYZ").replace(b"temp", b"bXYZ")
        expected = (77, 53, 222, 128)
    source = BytesIO()
    photo.save(source, format="PNG", icc_profile=profile)
    content, mime, dimensions = make_preview(source, source_size=source.tell())
    assert mime == "image/webp"
    with Image.open(BytesIO(content)) as decoded:
        assert dimensions == decoded.size == (48, 24)
        assert decoded.getpixel((6, 12))[3] == 0
        assert decoded.getpixel((36, 12)) == pytest.approx(expected, abs=4)
        assert "icc_profile" not in decoded.info


@pytest.mark.parametrize("alpha", [0, 255])
def test_compact_png_keeps_single_pixel_colored_lines(alpha: int) -> None:
    graphic = Image.new("RGBA", (1560, 240), (0, 0, 0, alpha))
    for x in range(0, graphic.width, 12):
        graphic.paste("red", (x, 0, x + 1, 240))
        graphic.paste("blue", (x + 1, 0, x + 2, 240))
    source = BytesIO()
    graphic.save(source, format="PNG")
    size = source.tell()
    content, mime, _ = make_preview(source, source_size=size)
    assert mime == "image/webp" and len(content) < size
    assert make_preview(source, source_size=size, edge=1280) == (content, mime, graphic.size)
    with Image.open(BytesIO(content)) as decoded:
        assert decoded.convert("RGBA").tobytes() == graphic.tobytes()


def test_small_preview_keeps_the_standard_png_lossless_threshold() -> None:
    chart = Image.new("RGB", (2560, 128), "white")
    for x in range(0, chart.width, 10):
        chart.paste("red", (x, 0, x + 2, chart.height))
        chart.paste("blue", (x + 2, 0, x + 4, chart.height))
    info = PngInfo()
    info.add_text("prompt", "x" * 30_000)
    source = BytesIO()
    chart.save(source, format="PNG", pnginfo=info)
    size = source.tell()
    assert 1280 * 64 < size * 4 <= 2048 * 102
    content, mime, dimensions = make_preview(source, source_size=size, edge=1280)
    assert dimensions == chart.size and mime == "image/webp"
    with Image.open(BytesIO(content)) as decoded:
        assert decoded.size == (1280, 64)
        assert decoded.tobytes() == chart.resize(decoded.size, Image.Resampling.LANCZOS).tobytes()


def test_parallel_resize_matches_lanczos_across_odd_sized_bands(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(os, "cpu_count", lambda: 6)
    rows = Image.frombytes("L", (1, 3001), bytes((y * 53) % 256 for y in range(3001)))
    photo = rows.resize((3003, 3001), Image.Resampling.NEAREST).convert("RGB")
    target = (2048, 2047)
    box = (0.0, 0.0, 3002.5, 3000.5)
    expected = photo.resize(target, Image.Resampling.LANCZOS, box=box)
    actual = _resize_preview(photo, target, box)
    extrema = ImageChops.difference(expected, actual).getextrema()
    assert all(maximum <= 1 for _, maximum in extrema)


def test_corrupt_source_can_recover_and_replacement_invalidates_preview(tmp_path: Path) -> None:
    source = tmp_path / "photo.png"
    source.write_bytes(b"private source contents")
    app = create_app_from_storage(MemoryStorage(str(tmp_path)))

    async def check() -> None:
        async with _client(app) as client:
            params = {"path": "/photo.png"}
            broken = await client.get("/preview", params=params)
            assert broken.status_code == 422
            assert broken.json() == {"detail": "failed to decode source image"}
            Image.new("RGB", (50, 20), "red").save(source, compress_level=0)
            os.utime(source, (1_700_000_000, 1_700_000_000))
            red = await client.get("/preview", params=params)
            headers = {"If-None-Match": red.headers["etag"]}
            replacement = tmp_path / "new.png"
            Image.new("RGB", (50, 20), "blue").save(replacement, compress_level=0)
            os.utime(replacement, (1_700_000_000, 1_700_000_000))
            assert replacement.stat().st_size == source.stat().st_size
            replacement.replace(source)
            blue = await client.get("/preview", params=params, headers=headers)
            assert blue.status_code == 200 and blue.content != red.content
            with Image.open(BytesIO(blue.content)) as decoded:
                assert decoded.getpixel((5, 5))[2] > 240

    asyncio.run(check())


@pytest.mark.parametrize("edge", [1280, 2048])
def test_delayed_preview_cannot_replace_a_new_table_column(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, edge: int,
) -> None:
    Image.new("RGB", (60, 30), "red").save(tmp_path / "secret-red.png")
    Image.new("RGB", (40, 80), "blue").save(tmp_path / "secret-blue.png")
    app = create_app_from_table(
        [{"path": "row.jpg", "source": "secret-red.png", "alternate": "secret-blue.png"}],
        options=TableAppOptions(
            trusted_write_origins=("http://test",),
            base_dir=str(tmp_path), source_column="source", path_column="path",
            show_source=False, skip_dimension_probe=True,
        ),
    )
    started, release, renders = _hold_first_preview(monkeypatch)

    async def check() -> None:
        async with _client(app) as client:
            client.headers["Origin"] = "http://test"
            params = {"path": "/row.jpg", "edge": edge}
            first = asyncio.create_task(client.get("/preview", params=params))
            try:
                assert await asyncio.to_thread(started.wait, 3)
                switch = await client.post("/table/source-column", json={"source_column": "alternate"})
                switch.raise_for_status()
                current = await asyncio.wait_for(client.get("/preview", params=params), timeout=3)
            finally:
                release.set()
                previous = await first
            assert previous.headers["X-Lenslet-Image-Dimensions"] == "60x30"
            assert current.headers["X-Lenslet-Image-Dimensions"] == "40x80"
            assert "secret" not in str(current.headers)
            assert get_app_context(app).storage.get_dimensions("/row.jpg") == (40, 80)
            assert (await client.get("/preview", params=params)).content == current.content
            assert renders == [edge, edge]

    asyncio.run(check())
