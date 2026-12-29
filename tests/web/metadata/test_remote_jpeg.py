"""A bounded Inspector read cannot stand in for an original or a later image."""

from __future__ import annotations

import asyncio
from concurrent.futures import Future, ThreadPoolExecutor
from io import BytesIO
import random
from threading import Event

import httpx
import pytest
from PIL import Image

from lenslet.media_errors import RemoteMediaReadError
from lenslet.server import TableAppOptions, create_app_from_table
from lenslet.storage.source import media
from lenslet.storage.source.media import HTTP_STREAM_MAX_BYTES, MediaReadService, RemoteImage
from lenslet.storage.table import TableStorage, TableStorageOptions
from lenslet.web.browse import build_image_metadata
from lenslet.web.context import get_app_context
from lenslet.web.metadata import read_jpeg_info

_URL = "https://fixtures.test/picture.jpg?version=1"
_LIMIT = 16 * 1024
_RANGE = f"bytes=0-{_LIMIT - 1}"


def _photo(description: str, *, fmt: str = "JPEG") -> bytes:
    image = Image.frombytes("RGB", (192, 128), random.Random(10).randbytes(192 * 128 * 3))
    exif = Image.Exif()
    exif[270] = description
    exif[274] = 6
    data = BytesIO()
    image.save(data, fmt, exif=exif, xmp=b"<x>sample</x>", quality=95)
    assert data.tell() > _LIMIT
    return data.getvalue()


def _table() -> TableStorage:
    return TableStorage(
        [{"path": path, "source": _URL} for path in ("a.jpg", "alias.jpg")],
        options=TableStorageOptions(source_column="source", path_column="path", skip_dimension_probe=True),
    )


def _partial(data: bytes, **headers: str) -> httpx.Response:
    return httpx.Response(206, content=data[:_LIMIT], headers={
        "Content-Range": f"bytes 0-{_LIMIT - 1}/{len(data)}", **headers,
    })


@pytest.mark.parametrize("source", [_URL, "s3://fixtures/picture.jpg"])
def test_inspector_uses_fresh_jpeg_headers_only_and_renders_always_receive_pixels(
    monkeypatch: pytest.MonkeyPatch, source: str,
) -> None:
    clock = [10.0]
    monkeypatch.setattr(media, "monotonic", lambda: clock[0])
    monkeypatch.setattr(MediaReadService, "get_presigned_url", lambda self, key: _URL)
    app = create_app_from_table(
        [{"path": path, "source": source} for path in ("a.jpg", "alias.jpg")],
        options=TableAppOptions(source_column="source", path_column="path", skip_dimension_probe=True),
    )
    storage = get_app_context(app).storage
    policies = iter(["public, max-age=2", "private", "no-store", "no-cache", "public"])
    reads: list[str | None] = []

    def fetch(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == _URL and request.headers["accept-encoding"] == "identity"
        reads.append(request.headers.get("range"))
        if reads[-1] is None:
            return httpx.Response(200, content=_photo("display"))
        policy = next(policies)
        return _partial(_photo(policy), **{"Cache-Control": policy})

    async def check() -> None:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test",
        ) as client:
            for i, label in enumerate(["public, max-age=2"] * 2 + ["private", "no-store", "no-cache", "public"]):
                clock[0] = 10.0 + i
                path = "/a.jpg" if i % 2 else "/alias.jpg"
                response = await client.get("/metadata", params={"path": path})
                assert response.headers["cache-control"] == "no-store"
                assert response.json()["meta"] == read_jpeg_info(BytesIO(_photo(label)))
            assert reads == [_RANGE] * 5
            response = await client.get("/preview", params={"path": "/alias.jpg"})
            assert response.status_code == 200
            assert reads == [_RANGE] * 5 + [None]
            assert build_image_metadata(storage, "/a.jpg").meta["exif"]["ImageDescription"] == "display"

    with httpx.Client(transport=httpx.MockTransport(fetch)) as client:
        storage._media_reads._clients.http = client
        asyncio.run(check())


@pytest.mark.parametrize("case", [
    "ignored", "refused", "wrong offset", "missing total", "truncated", "oversent", "encoded",
    "late comment", "late exif", "webp",
])
def test_unusable_prefix_reads_one_complete_original(case: str) -> None:
    table = _table()
    photo = _photo("complete", fmt="WEBP" if case == "webp" else "JPEG")
    if case in ("late comment", "late exif"):
        # Dimensions and EXIF can be known well before the last metadata segment.
        comment = b"x" * _LIMIT
        segment = b"\xff\xfe" + (len(comment) + 2).to_bytes(2, "big") + comment
        if case == "late exif":
            start = photo.index(b"Exif\x00\x00") - 4
            end = start + 2 + int.from_bytes(photo[start + 2:start + 4], "big")
            segment += photo[start:end]
            photo = photo[:start] + photo[end:]
        scan = photo.index(b"\xff\xda")
        photo = photo[:scan] + segment + photo[scan:]
        assert read_jpeg_info(BytesIO(photo))["exif"]["ImageDescription"] == "complete"
    reads: list[str | None] = []

    def fetch(request: httpx.Request) -> httpx.Response:
        reads.append(request.headers.get("range"))
        if reads[-1] is None or case == "ignored":
            return httpx.Response(200, content=photo)
        if case == "refused":
            return httpx.Response(416)
        if case in ("late comment", "late exif", "webp"):
            return _partial(photo)
        headers = {
            "Content-Range": f"bytes 0-{_LIMIT - 1}/{len(photo)}",
            "Content-Length": str(_LIMIT),
        }
        size = _LIMIT
        if case == "wrong offset":
            headers["Content-Range"] = f"bytes 1-{_LIMIT}/{len(photo)}"
        if case == "missing total":
            headers["Content-Range"] = f"bytes 0-{_LIMIT - 1}/*"
        if case == "truncated":
            size -= 1
        if case == "oversent":
            size += 1
        if case == "encoded":
            headers["Content-Encoding"] = "gzip"
        return httpx.Response(206, stream=httpx.ByteStream(_photo("partial")[:size]), headers=headers)

    with httpx.Client(transport=httpx.MockTransport(fetch)) as client:
        table._media_reads._clients.http = client
        assert build_image_metadata(table, "/a.jpg").meta == read_jpeg_info(BytesIO(photo))
        assert reads == ([_RANGE] if case == "ignored" else [_RANGE, None])


def test_range_cannot_bypass_the_original_limit_or_leave_a_cancelled_read() -> None:
    table = _table()
    oversized = httpx.Response(
        206, stream=httpx.ByteStream(b"unexpected"),
        headers={"Content-Range": f"bytes 0-{_LIMIT - 1}/{HTTP_STREAM_MAX_BYTES + 1}"},
    )
    replies = iter([oversized, None, _partial(_photo("retry"))])

    def fetch(request: httpx.Request) -> httpx.Response:
        response = next(replies)
        if response is None:
            raise asyncio.CancelledError
        return response

    with httpx.Client(transport=httpx.MockTransport(fetch)) as client:
        service = table._media_reads
        service._clients.http = client
        with pytest.raises(RemoteMediaReadError, match="too_large"):
            table.read_remote_metadata("/a.jpg", "jpeg")
        assert oversized.is_closed and not oversized.is_stream_consumed
        with pytest.raises(asyncio.CancelledError):
            build_image_metadata(table, "/a.jpg")
        assert not service._reads and not service._headers
        assert build_image_metadata(table, "/a.jpg").meta["exif"]["ImageDescription"] == "retry"


def test_ignored_range_does_not_read_another_body_when_the_preview_overtakes_it() -> None:
    table = _table()
    started, release = Event(), Event()
    ignored = httpx.Response(200, stream=httpx.ByteStream(_photo("ignored")))

    def fetch(request: httpx.Request) -> httpx.Response:
        if request.headers.get("range"):
            started.set()
            assert release.wait(3)
            return ignored
        return httpx.Response(200, content=_photo("display"), headers={"Cache-Control": "no-store"})

    with httpx.Client(transport=httpx.MockTransport(fetch)) as client, ThreadPoolExecutor(1) as pool:
        table._media_reads._clients.http = client
        meta = pool.submit(build_image_metadata, table, "/a.jpg")
        try:
            assert started.wait(3)
            assert table.get_or_build_thumbnail("/alias.jpg")
        finally:
            release.set()
        assert meta.result(timeout=3).meta["exif"]["ImageDescription"] == "display"
        assert ignored.is_closed and not ignored.is_stream_consumed
        assert not table._media_reads._reads and not table._media_reads._headers


@pytest.mark.parametrize("metadata_first", [True, False])
def test_overlapping_inspector_joins_active_thumbnail_but_never_delays_it(
    metadata_first: bool, monkeypatch: pytest.MonkeyPatch,
) -> None:
    table = _table()
    started, release = Event(), Event()
    reads: list[str | None] = []

    class Transfer(Future[RemoteImage]):
        def result(self, timeout: float | None = None) -> RemoteImage:
            release.set()
            return super().result(timeout=3)

    def fetch(request: httpx.Request) -> httpx.Response:
        reads.append(request.headers.get("range"))
        if len(reads) == 1:
            started.set()
            assert release.wait(3)
        if request.headers.get("range"):
            return _partial(_photo("old header"))
        return httpx.Response(200, content=_photo("display"), headers={"Cache-Control": "no-store"})

    monkeypatch.setattr(media, "Future", Transfer)
    with httpx.Client(transport=httpx.MockTransport(fetch)) as client, ThreadPoolExecutor(1) as pool:
        table._media_reads._clients.http = client
        if metadata_first:
            meta = pool.submit(build_image_metadata, table, "/a.jpg")
            try:
                assert started.wait(3)
                assert table.get_or_build_thumbnail("/alias.jpg")
            finally:
                release.set()
            assert meta.result(timeout=3).meta["exif"]["ImageDescription"] == "old header"
            assert reads == [_RANGE, None]
        else:
            thumb = pool.submit(table.get_or_build_thumbnail, "/alias.jpg")
            assert started.wait(3)
            assert build_image_metadata(table, "/a.jpg").meta["exif"]["ImageDescription"] == "display"
            assert thumb.result(timeout=3)
            assert reads == [None]
        assert not table._media_reads._reads and table.cached_image_header("/a.jpg") is None
