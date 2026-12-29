from __future__ import annotations

import asyncio
from collections.abc import Iterator
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import ExitStack
import gzip
from threading import Event

import httpx
import pytest

from lenslet.media_errors import RemoteMediaNotFoundError, RemoteMediaReadError
from lenslet.storage.image_media import read_dimensions_from_bytes
from lenslet.storage.source import media
from lenslet.storage.source.media import MediaReadService, RemoteImage, RemoteMediaStream
from lenslet.storage.source.paths import is_http_url, is_s3_uri
from lenslet.storage.table import TableStorage, TableStorageOptions


_URL = "https://images.example.test/cat.jpg?version=1"


@pytest.mark.parametrize("policy", ["public", "max-age=60", "no-store"])
def test_only_unrestricted_reads_stay_available_until_the_last_decoder_closes(policy: str) -> None:
    service = MediaReadService(64, str, is_s3_uri, is_http_url, read_dimensions_from_bytes)
    reads: list[str] = []

    def respond(request: httpx.Request) -> httpx.Response:
        reads.append(str(request.url))
        return httpx.Response(200, content=str(len(reads)).encode(), headers={"Cache-Control": policy})

    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        service._clients.http = client
        with ExitStack() as decoder:
            with ExitStack() as first:
                initial = service.read_remote_image("/first.jpg", _URL, lifetime=first)
                second = service.read_remote_image("/second.jpg", _URL, lifetime=decoder)
            # Another render arrives after the original owner has returned.
            third = service.read_remote_image("/third.jpg", _URL)
            assert initial and second and third
            if policy == "public":
                assert initial.data is second.data is third.data
                assert reads == [_URL]
            else:
                assert [initial.data, second.data, third.data] == [b"1", b"2", b"3"]
        assert not service._reads
        service.read_remote_image("/again.jpg", _URL)
        assert len(reads) == (2 if policy == "public" else 4)


def test_column_switch_shares_connections_but_never_an_inflight_original() -> None:
    first_started = Event()
    next_started = Event()

    def respond(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == _URL
        if not first_started.is_set():
            first_started.set()
            assert next_started.wait(3)
            return httpx.Response(200, content=b"old")
        next_started.set()
        return httpx.Response(200, content=b"new")

    table = TableStorage(
        [{"path": "cat.jpg", "source": _URL, "alternate": _URL}],
        options=TableStorageOptions(source_column="source", path_column="path", skip_dimension_probe=True),
    )
    with httpx.Client(transport=httpx.MockTransport(respond)) as client, ThreadPoolExecutor(1) as pool:
        table._media_reads._clients.http = client
        previous = table.query_snapshot()
        pending = pool.submit(previous.read_bytes, "/cat.jpg")
        assert first_started.wait(3)
        table.switch_source_column("alternate")
        assert table._media_reads._ensure_http_client() is client
        assert table.read_bytes("/cat.jpg") == b"new"
        assert pending.result(timeout=3) == b"old"


@pytest.mark.parametrize(("source", "status"), [(_URL, 200), (_URL, 404), ("s3://images/cat.jpg", 403)])
def test_overlapping_reads_share_only_the_exact_source_until_completion(
    monkeypatch: pytest.MonkeyPatch, source: str, status: int,
) -> None:
    started = Event()
    joined = Event()
    requests: list[str] = []
    signed: list[str] = []

    class Transfer(Future[RemoteImage]):
        def result(self, timeout: float | None = None) -> RemoteImage:
            joined.set()
            return super().result(timeout=3)

    def sign(_self: MediaReadService, key: str) -> str:
        signed.append(key)
        return _URL

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(str(request.url))
        if len(requests) > 1:
            return httpx.Response(200, content=b"updated")
        started.set()
        assert joined.wait(3)
        body = b"<Error><Code>AccessDenied</Code></Error>" if status == 403 else b"original"
        return httpx.Response(status, stream=httpx.ByteStream(body), headers={"Cache-Control": "private, No-Store"})

    monkeypatch.setattr(media, "Future", Transfer)
    monkeypatch.setattr(MediaReadService, "get_presigned_url", sign)
    service = MediaReadService(64, str, is_s3_uri, is_http_url, read_dimensions_from_bytes)
    with httpx.Client(transport=httpx.MockTransport(respond)) as client, ThreadPoolExecutor(1) as pool:
        service._clients.http = client
        first = pool.submit(service.read_bytes, "/first.jpg", source)
        assert started.wait(3)
        # The slow download must not block a different object on the same host.
        other = _URL.replace("version=1", "version=2")
        assert service.read_bytes("/other.jpg", other) == b"updated"
        if status == 200:
            alias = service.read_remote_image("/alias.jpg", source)
            assert alias == RemoteImage(b"original", cacheable=False)
            assert alias.data is first.result(timeout=3)
        else:
            error = RemoteMediaNotFoundError if status == 404 else RemoteMediaReadError
            with pytest.raises(error) as alias_error:
                service.read_remote_image("/alias.jpg", source)
            with pytest.raises(error) as first_error:
                first.result(timeout=3)
            assert first_error.value.path == "/first.jpg"
            assert alias_error.value.path == "/alias.jpg"
            assert alias_error.value.reason == first_error.value.reason
            if status == 403:
                assert alias_error.value.error_code == "AccessDenied"
        assert requests == [_URL, other]
        assert signed == ([source] if is_s3_uri(source) else [])
        assert service.read_remote_image("/first.jpg", source) == RemoteImage(b"updated", cacheable=True)
        assert requests == [_URL, other, _URL]


@pytest.mark.parametrize("cancel", [True, False])
def test_interrupted_transfer_releases_connection_and_allows_retry(cancel: bool) -> None:
    class Interrupted(httpx.SyncByteStream):
        closed = False

        def __iter__(self) -> Iterator[bytes]:
            yield b"partial"
            if cancel:
                raise asyncio.CancelledError()
            raise httpx.ReadTimeout("slow transfer")

        def close(self) -> None:
            self.closed = True

    body = Interrupted()

    def respond(request: httpx.Request) -> httpx.Response:
        if body.closed:
            return httpx.Response(200, content=b"complete")
        return httpx.Response(200, stream=body)

    service = MediaReadService(64, str, is_s3_uri, is_http_url, read_dimensions_from_bytes)
    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        service._clients.http = client
        with pytest.raises(asyncio.CancelledError if cancel else RemoteMediaReadError) as error:
            service.read_bytes("/cat.jpg", _URL)
        if not cancel:
            assert error.value.category == "timeout"
        assert body.closed
        assert service.read_bytes("/cat.jpg", _URL) == b"complete"


@pytest.mark.parametrize(
    ("status", "headers", "limit", "category"),
    [
        (206, {}, 8, "incomplete"),
        (200, {"Content-Range": "bytes 0-4/8"}, 8, "incomplete"),
        (200, {"Content-Length": "6"}, 8, "incomplete"),
        (200, {"Content-Length": "9"}, 8, "too_large"),
        (200, {}, 4, "too_large"),
    ],
)
def test_partial_and_oversized_images_are_never_published(
    status: int, headers: dict[str, str], limit: int, category: str,
) -> None:
    response = httpx.Response(status, stream=httpx.ByteStream(b"12345"), headers=headers)
    stream = RemoteMediaStream("/cat.jpg", _URL, response, max_bytes=limit)
    with pytest.raises(RemoteMediaReadError) as error:
        stream.read_image()
    assert error.value.category == category and response.is_closed
    if status == 206 or headers.get("Content-Length") == "9":
        assert response.num_bytes_downloaded == 0


@pytest.mark.parametrize("status", [206, 200, 204])
def test_full_download_rejects_cached_ranges_and_empty_responses_before_streaming(status: int) -> None:
    response = httpx.Response(
        status, stream=httpx.ByteStream(b"" if status == 204 else b"first"),
        headers={} if status == 204 else {"Content-Range": "bytes 0-4/100"},
    )
    service = MediaReadService(64, str, is_s3_uri, is_http_url, read_dimensions_from_bytes)
    with httpx.Client(transport=httpx.MockTransport(lambda request: response)) as client:
        service._clients.http = client
        with pytest.raises(RemoteMediaReadError, match="incomplete"):
            service.open_remote_stream("/cat.jpg", _URL)
        assert response.is_closed and response.num_bytes_downloaded == 0


def test_compressed_response_checks_wire_length_and_bounds_decoded_bytes() -> None:
    original = b"data" * 100
    wire = gzip.compress(original)

    def fetch(length: int, limit: int) -> RemoteImage:
        response = httpx.Response(
            200, stream=httpx.ByteStream(wire),
            headers={"Content-Length": str(length), "Content-Encoding": "gzip"},
        )
        return RemoteMediaStream("/cat.jpg", _URL, response, max_bytes=limit).read_image()

    assert fetch(len(wire), len(original)).data == original
    with pytest.raises(RemoteMediaReadError, match="incomplete"):
        fetch(len(wire) + 1, len(original))
    with pytest.raises(RemoteMediaReadError, match="too_large"):
        fetch(len(wire), len(original) - 1)
