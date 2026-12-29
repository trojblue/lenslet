"""Inspector reads share the original's header without sharing paths or pixels."""

from __future__ import annotations

import asyncio
from io import BufferedReader, BytesIO
from pathlib import Path
import random
import struct
import zlib

import httpx
import pytest
from PIL import Image, PngImagePlugin

from lenslet.server import TableAppOptions, create_app_from_table
from lenslet.storage.memory import MemoryStorage
from lenslet.storage.source import media
from lenslet.storage.source.media import MediaReadService
from lenslet.storage.table import TableStorage, TableStorageOptions
from lenslet.web.browse import build_image_metadata
from lenslet.web.metadata import read_jpeg_info, read_png_info, read_webp_info


def _original(ext: str, *, text: str = "late prompt") -> bytes:
    image = Image.new("RGB", (75, 40), "green")
    output = BytesIO()
    if ext == "png":
        info = PngImagePlugin.PngInfo()
        info.add_text("Software", "Renderer")
        info.add_text("parameters", "original settings", zip=True)
        info.add_itxt("qfty_meta", '{"model": "sample"}', lang="en", zip=True)
        image.save(output, "PNG", pnginfo=info)
        # tEXt after IDAT is legal and invisible to Image.open().info.
        data = output.getvalue()
        value = b"tEXtprompt\0" + text.encode()
        chunk = struct.pack(">I", len(value) - 4) + value + struct.pack(">I", zlib.crc32(value))
        return data[:-12] + chunk + data[-12:]
    exif = Image.Exif()
    exif[274] = 6
    exif[270] = "original description"
    exif[37510] = b"ASCII\0\0\0original settings"
    image.save(output, "JPEG" if ext == "jpg" else "WEBP", exif=exif, xmp=b"<x>original</x>")
    return output.getvalue()


@pytest.mark.parametrize(("ext", "route"), [("jpg", "thumb"), ("png", "preview"), ("webp", "thumb")])
def test_inspector_reuses_only_the_current_remote_header(
    ext: str, route: str, monkeypatch: pytest.MonkeyPatch,
) -> None:
    original = _original(ext)
    reader = {"jpg": read_jpeg_info, "png": read_png_info, "webp": read_webp_info}[ext]
    expected = reader(BytesIO(original))
    assert expected["quick_fields"]["parameters"] == "original settings"
    if ext == "png":
        assert expected["quick_view_defaults"] == {"prompt": "late prompt", "model": "sample", "lora": ""}
    else:
        assert expected["exif"]["Orientation"] == 6
    upstream = f"https://fixture.test/private.{ext}?signature=secret"
    source = f"s3://fixture/private.{ext}" if ext == "webp" else upstream
    rows = [
        {"name": f"{alias}.{ext}", "source": source, "other": source}
        for alias in ("one", "two")
    ]
    app = create_app_from_table(rows, options=TableAppOptions(
        source_column="source", path_column="name", skip_dimension_probe=True, show_source=False,
        trusted_write_origins=("http://test",),
    ))
    reads = []

    def fetch(request: httpx.Request) -> httpx.Response:
        reads.append(str(request.url))
        return httpx.Response(200, content=original)

    async def check() -> None:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test", headers={"Origin": "http://test"},
        ) as client:
            first = {"path": f"/one.{ext}"}
            second = {"path": f"/two.{ext}"}
            rendered = await client.get(f"/{route}", params=first)
            assert rendered.status_code == 200 and b"original settings" not in rendered.content
            result = await client.get("/metadata", params=second)
            assert result.status_code == 200 and "secret" not in result.text and "private." not in result.text
            assert result.json()["meta"] == expected and result.json()["path"] == second["path"]
            assert reads == [upstream]
            # A different column may map both logical paths to the same URL.
            switch = await client.post("/table/source-column", json={"source_column": "other"})
            switch.raise_for_status()
            assert (await client.get("/metadata", params=first)).json()["meta"] == expected
            # A disk thumbnail or a direct Inspector visit can leave metadata
            # as the first full read. A second alias can reuse its header too.
            repeated = await client.get("/metadata", params=second)
            assert repeated.json() == result.json()
            assert reads == [upstream, upstream]
            assert (await client.get("/file", params=second)).content == original

    with httpx.Client(transport=httpx.MockTransport(fetch)) as client:
        monkeypatch.setattr(MediaReadService, "_ensure_http_client", lambda self: client)
        monkeypatch.setattr(MediaReadService, "get_presigned_url", lambda self, uri: upstream)
        asyncio.run(check())


def test_metadata_forbids_browser_storage_and_respects_restricted_originals(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app = create_app_from_table(
        [{"name": "photo.png", "source": "https://fixture.test/photo.png"}],
        options=TableAppOptions(source_column="source", path_column="name", skip_dimension_probe=True),
    )
    replies = iter([("first", "private, no-store"), ("second", "no-cache"), ("third", "max-age=30")])

    def fetch(request: httpx.Request) -> httpx.Response:
        text, policy = next(replies)
        return httpx.Response(200, content=_original("png", text=text), headers={"Cache-Control": policy})

    async def check() -> None:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test",
        ) as client:
            for prompt in ("first", "second", "third", "third"):
                result = await client.get("/metadata", params={"path": "/photo.png"})
                assert result.headers.get("cache-control") == "no-store"
                assert result.json()["meta"]["quick_fields"]["prompt"] == prompt

    with httpx.Client(transport=httpx.MockTransport(fetch)) as client:
        monkeypatch.setattr(MediaReadService, "_ensure_http_client", lambda self: client)
        asyncio.run(check())


def test_large_or_uncacheable_headers_and_expired_entries_fall_back_to_a_real_read(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = "https://fixture.test/photo.png?revision=1"
    other = source.replace("revision=1", "revision=2")
    table = TableStorage(
        [{"path": "a.png", "source": source}, {"path": "b.png", "source": other}],
        options=TableStorageOptions(path_column="path", source_column="source", skip_dimension_probe=True),
    )
    reads = []
    clock = [1.0]
    monkeypatch.setattr(media, "monotonic", lambda: clock[0])
    large = "x" * 70_000
    replies = iter([
        ("first", "public, max-age=10"), (large, "public"), (large, "public"),
        ("second", "public"), ("private", "no-store"), ("fresh", "no-store"),
    ])

    def fetch(request: httpx.Request) -> httpx.Response:
        reads.append(str(request.url))
        text, policy = next(replies)
        return httpx.Response(200, content=_original("png", text=text), headers={"Cache-Control": policy})

    with httpx.Client(transport=httpx.MockTransport(fetch)) as client:
        table._media_reads._clients.http = client
        table.get_or_build_thumbnail("/a.png")
        assert build_image_metadata(table, "/a.png").meta["quick_fields"]["prompt"] == "first"
        assert table.cached_image_header("/b.png") is None
        table.get_or_build_thumbnail("/b.png")
        assert table.cached_image_header("/b.png") is None
        assert build_image_metadata(table, "/b.png").meta["quick_fields"]["prompt"] == large
        clock[0] += 11
        assert build_image_metadata(table, "/a.png").meta["quick_fields"]["prompt"] == "second"
        newer = table.read_remote_image("/a.png")
        assert newer and not newer.cacheable and newer.capture is None
        assert build_image_metadata(table, "/a.png").meta["quick_fields"]["prompt"] == "fresh"
    assert reads == [source, other, other, source, source, source]


def test_late_render_cannot_publish_over_a_newer_non_reusable_transfer() -> None:
    url = "https://fixture.test/a.jpg"
    table = TableStorage(
        [{"path": "a.jpg", "source": url}],
        options=TableStorageOptions(path_column="path", source_column="source", skip_dimension_probe=True),
    )
    policies = iter(("public", "no-store", "no-cache", "max-age=0"))
    original = _original("jpg")

    def fetch(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=original, headers={"Cache-Control": next(policies)})

    with httpx.Client(transport=httpx.MockTransport(fetch)) as client:
        table._media_reads._clients.http = client
        earlier = table.read_remote_image("/a.jpg")
        assert earlier and earlier.capture
        for _ in range(3):
            newer = table.read_remote_image("/a.jpg")
            assert newer and newer.capture is None
        with BytesIO(earlier.data) as stream, Image.open(stream) as image:
            earlier.capture.remember(image, stream)
        assert earlier.capture.header is not None
        assert table.cached_image_header("/a.jpg") is None


def test_local_inspector_seeks_past_pixels_and_keeps_source_paths_private(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    class CountReads(BytesIO):
        total = 0

        def read(self, size: int = -1) -> bytes:
            data = super().read(size)
            self.total += len(data)
            return data

        def readinto(self, target: bytearray) -> int:
            count = super().readinto(target)
            self.total += count
            return count

    image = Image.frombytes("L", (1024, 768), random.Random(9102).randbytes(1024 * 768))
    for ext, fmt, reader in [("png", "PNG", read_png_info), ("jpg", "JPEG", read_jpeg_info)]:
        file = tmp_path / f"large.{ext}"
        image.save(file, fmt)
        stream = CountReads(file.read_bytes())
        assert reader(stream) == reader(file)
        assert stream.total < 8 * 1024 < file.stat().st_size
        if ext == "png":
            # With large filesystem blocks, do not reread the first block
            # after traversing the file to find trailing PNG text.
            raw = CountReads(file.read_bytes())
            with BufferedReader(raw, buffer_size=256 * 1024) as buffered:
                assert reader(buffered) == reader(file)
            assert 0 < raw.total <= file.stat().st_size
    storage = MemoryStorage(str(tmp_path))
    monkeypatch.setattr(storage, "read_bytes", lambda path: pytest.fail(f"loaded all of {path}"))
    assert build_image_metadata(storage, "/large.jpg").format == "jpeg"
    assert build_image_metadata(storage, "/large.png").format == "png"
    (tmp_path / "large.jpg").write_bytes(b"damaged header")
    error = build_image_metadata(storage, "/large.jpg").meta["pil_info"]["_error"]
    assert "cannot identify image file" in error
    assert str(tmp_path) not in error and "large.jpg" not in error
