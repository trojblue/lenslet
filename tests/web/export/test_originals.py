"""Endpoint coverage for the gallery's multi-image Download action."""

from __future__ import annotations

import asyncio
import gzip
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from io import BytesIO
from pathlib import Path
from tempfile import SpooledTemporaryFile
from threading import Event
from zipfile import ZipFile

import httpx
import pytest
from fastapi import FastAPI, Request
from PIL import Image

from lenslet.server import TableAppOptions, create_app_from_table
from lenslet.storage.memory import MemoryStorage
from lenslet.storage.source.media import MediaReadService, RemoteMediaStream
from lenslet.storage.table import TableStorage
from lenslet.web.app.factory import create_app_from_storage
from lenslet.web.export import originals

URL = "/file/archive"


@asynccontextmanager
async def _client(app: FastAPI) -> AsyncIterator[httpx.AsyncClient]:
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test",
    ) as client:
        yield client


def _make_photo(path: Path, color: str) -> bytes:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (10, 8), color=color).save(path, format="PNG")
    return path.read_bytes()


def _assert_zip(response: httpx.Response, expected: list[tuple[str, bytes]]) -> None:
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/zip"
    assert response.headers["content-disposition"] == 'attachment; filename="lenslet-originals.zip"'
    assert int(response.headers["content-length"]) == len(response.content)
    assert "no-store" in response.headers["cache-control"]
    with ZipFile(BytesIO(response.content)) as archive:
        assert [(entry.filename, archive.read(entry)) for entry in archive.infolist()] == expected
        assert not archive.comment


def test_archive_keeps_logical_paths_order_and_bytes_without_source_metadata(tmp_path: Path) -> None:
    red = _make_photo(tmp_path / "private-red.png", "red")
    blue = _make_photo(tmp_path / "private-blue.png", "blue")
    long = "研究" * 65
    names = [
        "B/同名.png", "A/同名.png", "A/CON.png", "a/case.png", "A/q?.png", "A/q*.png",
        "A/café.png", "A/cafe\u0301.png", f"{long}1.png", f"{long}2.png", "10% #1.png",
    ]
    rows = [
        {"path": name, "source": "private-red.png" if i % 2 else "private-blue.png"}
        for i, name in enumerate(names)
    ]
    app = create_app_from_table(rows, options=TableAppOptions(
        base_dir=str(tmp_path), source_column="source", path_column="path",
    ))
    portable = [
        "B/同名.png", "A/同名.png", "A/_CON.png", "a-2/case.png", "A/q_.png", "A/q_-2.png",
        "A/café.png", "A/cafe\u0301-2.png", f"{long[:83]}.png", f"{long[:83]}-2.png", "10% #1.png",
    ]

    async def check() -> None:
        async with _client(app) as client:
            assert (await client.get("/health")).json()["can_write"] is False
            # Request a different order from the rows in the source table.
            order = [10, *range(10)]
            archive = await client.post(URL, json={"paths": [f"/{names[i]}" for i in order]})
            _assert_zip(archive, [(portable[i], red if i % 2 else blue) for i in order])
            assert b"private-" not in archive.content and str(tmp_path).encode() not in archive.content

    asyncio.run(check())


def test_spool_is_discarded_on_error_size_limit_and_disconnect(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    red = _make_photo(tmp_path / "A" / "p.png", "red")
    blue = _make_photo(tmp_path / "B" / "p.png", "blue")
    app = create_app_from_storage(MemoryStorage(str(tmp_path)))
    paths = ["/B/p.png", "/A/p.png"]
    spools: list[SpooledTemporaryFile[bytes]] = []

    def spool(*, max_size: int) -> SpooledTemporaryFile[bytes]:
        output = SpooledTemporaryFile(max_size=max_size)
        spools.append(output)
        return output

    monkeypatch.setattr(originals, "_SPOOL_BYTES", 1)
    monkeypatch.setattr(originals, "SpooledTemporaryFile", spool)

    async def disconnected(_request: Request) -> bool:
        return True

    async def check() -> None:
        async with _client(app) as client:
            _assert_zip(await client.post(URL, json={"paths": paths}), [("B/p.png", blue), ("A/p.png", red)])
            assert spools[-1]._rolled
            for invalid in (
                "../p.png", "/A/../B/p.png", "/./p.png", "//A/p.png", "/C:/p.png",
                "/A\\p.png", "/x\0.png", "https://example.test/p.png", paths[0],
            ):
                res = await client.post(URL, json={"paths": [paths[0], invalid]})
                assert res.status_code == 400
            assert (await client.post(URL, json={"paths": paths[:1]})).status_code == 400
            assert (await client.post(URL, json={"paths": paths * 32_768})).status_code == 413
            missing = await client.post(URL, json={"paths": [*paths, "/missing.png"]})
            assert missing.status_code == 404 and missing.json() == {"detail": {"position": 3}}
            assert spools[-1]._rolled
            monkeypatch.setattr(originals, "ZIP64_LIMIT", len(red) + len(blue))
            assert (await client.post(URL, json={"paths": paths})).status_code == 413
            monkeypatch.setattr(Request, "is_disconnected", disconnected)
            assert (await client.post(URL, json={"paths": paths})).status_code == 499
            assert all(output.closed for output in spools)

    asyncio.run(check())


def test_remote_transfer_decoding_and_incomplete_originals(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = "https://example.test/private.png?signature=private-token"
    paths = ["/1.png", "/2.png"]
    app = create_app_from_table(
        [{"path": path, "source": source} for path in paths],
        options=TableAppOptions(source_column="source", path_column="path", skip_dimension_probe=True),
    )
    original = b"an original, including its embedded metadata" * 7
    wire = gzip.compress(original)
    mode = "ok"
    responses: list[httpx.Response] = []

    def mock_stream(
        _self: MediaReadService, url: str, *, range_header: str | None = None,
    ) -> httpx.Response:
        assert url == source and range_header is None
        payload = wire
        status = 200
        headers = {"Content-Encoding": "gzip", "Content-Length": str(len(wire))}
        if len(responses) % 2 == 1:
            if mode == "partial":
                status = 206
            if mode == "truncated":
                payload, headers = original[:-1], {"Content-Length": str(len(original))}
            if mode == "short-wire":
                headers["Content-Length"] = str(len(wire) + 1)
            if mode == "forbidden":
                status = 403
        response = httpx.Response(
            status, headers=headers, stream=httpx.ByteStream(payload), request=httpx.Request("GET", url),
        )
        responses.append(response)
        return response

    monkeypatch.setattr(MediaReadService, "_http_stream", mock_stream)

    async def check() -> None:
        nonlocal mode
        async with _client(app) as client:
            res = await client.post(URL, json={"paths": paths})
            _assert_zip(res, [("1.png", original), ("2.png", original)])
            assert b"private" not in res.content
            for mode, expected in (("partial", 502), ("truncated", 502), ("short-wire", 502), ("forbidden", 403)):
                res = await client.post(URL, json={"paths": paths})
                assert res.status_code == expected
                assert b"private" not in res.content and b"PK" not in res.content
            assert len(responses) == 10 and all(r.is_closed for r in responses)

    asyncio.run(check())


def test_remote_stream_limit_rejects_known_and_unannounced_oversized_sources(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = "https://example.test/private.jpg?signature=private-token"
    paths = ["/a.jpg", "/b.jpg"]
    app = create_app_from_table(
        [{"path": path, "source": source} for path in paths],
        options=TableAppOptions(source_column="source", path_column="path", skip_dimension_probe=True),
    )
    responses: list[httpx.Response] = []
    known = True

    def open_stream(_storage: TableStorage, path: str) -> RemoteMediaStream:
        data = b"1234" if path == paths[0] else b"12345"
        headers = {"Content-Length": str(len(data))} if known else {}
        response = httpx.Response(200, headers=headers, stream=httpx.ByteStream(data))
        responses.append(response)
        return RemoteMediaStream(path, source, response, max_bytes=4)

    monkeypatch.setattr(TableStorage, "open_remote_media_stream", open_stream)

    async def check() -> None:
        nonlocal known
        async with _client(app) as client:
            for known in (True, False):
                res = await client.post(URL, json={"paths": paths})
                assert res.status_code == 413
                assert res.json() == {"detail": {"position": 2, "limit_bytes": 4}}
                assert responses[-1].is_stream_consumed is not known
                assert all(r.is_closed for r in responses)

    asyncio.run(check())


def test_column_change_discards_archive_even_before_client_receives_update(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    red = _make_photo(tmp_path / "red.png", "red")
    blue = _make_photo(tmp_path / "blue.png", "blue")
    app = create_app_from_table([
        {"path": "a.png", "source": "red.png", "alternate": "blue.png"},
        {"path": "b.png", "source": "blue.png", "alternate": "red.png"},
    ], options=TableAppOptions(
        base_dir=str(tmp_path), source_column="source", path_column="path", trusted_write_origins=("http://test",),
    ))
    started, release = Event(), Event()
    resolve = TableStorage.resolve_local_file_path

    def hold(storage: TableStorage, path: str) -> str | None:
        if not started.is_set():
            started.set()
            assert release.wait(10)
        return resolve(storage, path)

    monkeypatch.setattr(TableStorage, "resolve_local_file_path", hold)

    async def check() -> None:
        async with _client(app) as client:
            client.headers["Origin"] = "http://test"
            payload = {"paths": ["/a.png", "/b.png"]}
            wrong = await client.post(URL, json=payload, headers={"X-Lenslet-Workspace": "other"})
            assert wrong.status_code == 409 and wrong.json()["error"] == "workspace_changed"
            column = (await client.get("/table/source-columns")).json()["source_column_id"]
            headers = {"X-Lenslet-Image-Column": column}
            pending = asyncio.create_task(client.post(URL, json=payload, headers=headers))
            try:
                assert await asyncio.to_thread(started.wait, 5)
                new = await client.post("/table/source-column", json={"source_column": "alternate"})
                new.raise_for_status()
            finally:
                release.set()
            for res in (await pending, await client.post(URL, json=payload, headers=headers)):
                assert res.status_code == 409 and res.json() == {"detail": "image_column_changed"}
            headers["X-Lenslet-Image-Column"] = new.json()["source_column_id"]
            _assert_zip(await client.post(URL, json=payload, headers=headers), [("a.png", blue), ("b.png", red)])

    asyncio.run(check())
