from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
from io import BytesIO
import random
import socket
from typing import NoReturn

import httpx
import pytest
from PIL import Image
from PIL.PngImagePlugin import PngInfo

from lenslet.storage.image_media import read_dimensions_from_bytes
from lenslet.storage.source.media import MediaReadService
from lenslet.storage.source.paths import is_http_url, is_s3_uri
from lenslet.storage.source.state import SourceBackedIndexState, SourceRowIndexState
from lenslet.storage.source.probe import (
    RemoteDimensionProbeContext,
    RemoteDimensionTask,
    probe_remote_dimensions,
)
from lenslet.storage.source.probe_headers import (
    parse_content_length,
    parse_content_range,
    remote_url_has_public_address,
)
from lenslet.storage.table import TableStorage, TableStorageOptions


@dataclass
class _Item:
    width: int = 0
    height: int = 0
    size: int = 0


_JPEG_DIMENSION_HEADER = b"\xff\xd8\xff\xc0\x00\x11\x08\x00\x09\x00\x0c"


def _addrinfo(address: str):
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, 443))]


def test_remote_url_public_address_guard_accepts_public_https_host() -> None:
    assert remote_url_has_public_address(
        "https://images.example.test/path",
        resolver=lambda host, port, type: _addrinfo("93.184.216.34"),
    )


def test_remote_url_public_address_guard_rejects_private_resolution() -> None:
    assert not remote_url_has_public_address(
        "https://images.example.test/path",
        resolver=lambda host, port, type: _addrinfo("10.0.0.7"),
    )


def test_remote_url_public_address_guard_rejects_localhost_literals() -> None:
    assert not remote_url_has_public_address("http://127.0.0.1/image")
    assert not remote_url_has_public_address("http://[::1]/image")


def test_remote_url_public_address_guard_rejects_non_default_ports() -> None:
    assert not remote_url_has_public_address(
        "https://images.example.test:8443/path",
        resolver=lambda host, port, type: _addrinfo("93.184.216.34"),
    )


def test_remote_url_public_address_guard_rejects_credentials() -> None:
    assert not remote_url_has_public_address(
        "https://user:password@images.example.test/path",
        resolver=lambda host, port, type: _addrinfo("93.184.216.34"),
    )


def test_parse_content_headers_ignore_invalid_totals() -> None:
    assert parse_content_range("bytes 0-99/1234") == 1234
    assert parse_content_range("bytes 0-99/*") is None
    assert parse_content_range("not-a-range") is None
    assert parse_content_length("2048") == 2048
    assert parse_content_length("unknown") is None


@pytest.mark.parametrize("source", ["https://images.example.test/encoded-key", "s3://images/encoded-key"])
@pytest.mark.parametrize("ranged", [True, False])
def test_probe_finishes_exact_range_but_stops_if_ignored(
    source: str, ranged: bool, monkeypatch: pytest.MonkeyPatch,
) -> None:
    class Body(httpx.SyncByteStream):
        consumed = False
        closed = False

        def __iter__(self) -> Iterator[bytes]:
            yield _JPEG_DIMENSION_HEADER
            yield bytes(64 - len(_JPEG_DIMENSION_HEADER))
            if not ranged:
                pytest.fail("read past the header when the server ignored Range")
            self.consumed = True

        def close(self) -> None:
            self.closed = True

    body = Body()
    url = "https://images.example.test/encoded-key"
    monkeypatch.setattr(MediaReadService, "get_presigned_url", lambda self, source: url)

    def respond(request: httpx.Request) -> httpx.Response:
        assert request.url == url
        assert request.headers["range"] == "bytes=0-63"
        assert request.headers["accept"].startswith("image/")
        assert request.headers["user-agent"] == "lenslet-image-fetch/1.0"
        assert request.headers["accept-encoding"] == "identity"
        headers = {"Content-Length": "321"}
        if ranged:
            headers = {"Content-Length": "64", "Content-Range": "bytes 0-63/321"}
        return httpx.Response(206 if ranged else 200, stream=body, headers=headers)

    service = MediaReadService(64, str, is_s3_uri, is_http_url, read_dimensions_from_bytes)
    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        service._clients.http = client
        assert service.remote_header_info(source, "encoded-key") == ((12, 9), 321)
    assert body.closed and body.consumed is ranged


@pytest.mark.parametrize("format_name", ["JPEG", "PNG"])
def test_probe_range_and_download_request_the_same_untransformed_photo(format_name: str) -> None:
    photo = Image.new("RGB", (53, 31), "blue")
    original, reduced = BytesIO(), BytesIO()
    photo.save(original, format_name)
    photo.resize((24, 14)).save(reduced, "WEBP")
    source = f"https://images.example.test/photo.{format_name.lower()}"
    agents: set[str] = set()

    def respond(request: httpx.Request) -> httpx.Response:
        agents.add(request.headers["user-agent"])
        assert request.headers["accept-encoding"] == "identity"
        # Model a CDN that serves a smaller WebP to browsers.
        accept = request.headers["accept"]
        transform = "image/avif" in accept or "image/webp" in accept or (
            "no-transform" not in request.headers.get("cache-control", "")
        )
        raw = reduced.getvalue() if transform else original.getvalue()
        if "range" not in request.headers:
            return httpx.Response(200, content=raw)
        start, end = map(int, request.headers["range"].removeprefix("bytes=").split("-"))
        end = min(end, len(raw) - 1)
        return httpx.Response(
            206, content=raw[start:end + 1], headers={"Content-Range": f"bytes {start}-{end}/{len(raw)}"},
        )

    service = MediaReadService(65_536, str, is_s3_uri, is_http_url, read_dimensions_from_bytes)
    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        service._clients.http = client
        expected = original.getvalue()
        assert service.remote_header_info(source, "photo") == (photo.size, len(expected))
        part = service.open_remote_stream("/photo", source, range_header="bytes=13-27")
        assert part and part.status_code == 206
        assert part.headers["content-range"] == f"bytes 13-27/{len(expected)}"
        assert b"".join(part.iter_bytes()) == expected[13:28]
        assert service.read_bytes("/photo", source) == expected
        assert len(agents) == 1


def _probe_photos(photos: list[bytes], suffix: str, expected: tuple[int, int] | None) -> list[int]:
    ranges: list[int] = []

    def respond(request: httpx.Request) -> httpx.Response:
        size = int(request.headers["range"].split("-")[1]) + 1
        ranges.append(size)
        prefix = raw[:size]
        return httpx.Response(
            206, content=prefix, headers={"Content-Range": f"bytes 0-{len(prefix) - 1}/{len(raw)}"},
        )

    service = MediaReadService(65_536, str, is_s3_uri, is_http_url, read_dimensions_from_bytes)
    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        service._clients.http = client
        for i, raw in enumerate(photos):
            url = f"https://images.example.test/{i}.{suffix}?version=1"
            assert service.remote_header_info(url, "alias.jpg") == (expected, len(raw))
    return ranges


@pytest.mark.parametrize(
    ("format_name", "suffix", "size"),
    [
        ("JPEG", "JPG", 16_384),
        ("PNG", "png", 8192),
        ("VP8 ", "webp", 30),
        ("VP8L", "webp", 30),
        ("VP8X", "webp", 30),
    ],
)
def test_short_probes_match_display_orientation(format_name: str, suffix: str, size: int) -> None:
    photo = Image.frombytes("RGB", (233, 149), random.Random(1).randbytes(233 * 149 * 3))
    output = BytesIO()
    exif = Image.Exif()
    exif[274] = 6
    if suffix == "webp":
        exif[270] = "x" * 31_000
        photo.save(
            output, "WEBP", lossless=format_name == "VP8L",
            exif=exif if format_name == "VP8X" else b"",
        )
        assert output.getvalue()[12:16] == format_name.encode()
        expected = photo.size  # Matches the WebP display and thumbnail orientation.
    else:
        photo.save(output, format_name, quality=92, exif=exif)
        expected = photo.size[::-1]
    assert len(output.getvalue()) > size
    assert _probe_photos([output.getvalue()], suffix, expected) == [size]


@pytest.mark.parametrize("suffix", ["jpeg", "png"])
@pytest.mark.parametrize("blocks", [1, 4])
def test_probe_adapts_to_late_orientation_without_guessing_beyond_the_limit(
    suffix: str, blocks: int,
) -> None:
    exif = Image.Exif()
    exif[274] = 6
    photo = Image.new("RGB", (73, 51))
    output = BytesIO()
    if suffix == "jpeg":
        photo.save(output, "JPEG", exif=exif)
        data = output.getvalue()
        start = data.index(b"\xff\xe1")
        end = start + 2 + int.from_bytes(data[start + 2:start + 4], "big")
        scan = data.index(b"\xff\xda")
        comment = b"\xff\xfe" + (20_002).to_bytes(2, "big") + bytes(20_000)
        # The first range contains the frame dimensions but misses the rotation.
        raw = data[:start] + data[end:scan] + comment * blocks + data[start:end] + data[scan:]
        initial = 16_384
    else:
        metadata = PngInfo()
        metadata.add_text("notes", "x" * (20_000 * blocks))
        photo.save(output, "PNG", pnginfo=metadata, exif=exif)
        raw = output.getvalue()
        initial = 8192
    assert read_dimensions_from_bytes(raw, suffix) == (51, 73)
    if len(raw) > 65_536:
        assert _probe_photos([raw], suffix, None) == [initial, 65_536]
        return
    ordinary = BytesIO()
    photo.save(ordinary, suffix.upper(), exif=exif)
    photos = [raw, raw, ordinary.getvalue(), ordinary.getvalue()]
    assert _probe_photos(photos, suffix, (51, 73)) == [initial, 65_536, 65_536, 65_536, initial]


def test_probe_remote_dimensions_credits_each_alias_and_preserves_query_identity() -> None:
    paths = ["/cat.jpg", "/cat-2.jpg", "/cat-3.jpg"]
    source = "https://images.example.test/cat.jpg"
    index_state = SourceBackedIndexState(items={path: _Item() for path in paths})
    row_state = SourceRowIndexState(
        row_dimensions=[None] * len(paths), path_to_row={path: i for i, path in enumerate(paths)},
    )
    progress: list[tuple[int, int, str]] = []
    calls: list[str] = []

    def read(task: RemoteDimensionTask) -> tuple[tuple[int, int], int]:
        calls.append(task.source)
        return ((12, 9), 123) if task.source == source else ((9, 6), 84)

    context = RemoteDimensionProbeContext(
        effective_remote_workers=lambda total: 1,
        get_header_info=read,
        progress=lambda done, total, label: progress.append((done, total, label)),
    )

    probe_remote_dimensions(
        context,
        index_state,
        row_state,
        [
            RemoteDimensionTask(paths[0], source, "cat.jpg"),
            RemoteDimensionTask(paths[1], source + "?size=small", "cat.jpg"),
            RemoteDimensionTask(paths[2], source, "other.jpg"),
        ],
    )

    assert calls == [source, source + "?size=small"]
    assert [index_state.items[p] for p in paths] == [_Item(12, 9, 123), _Item(9, 6, 84), _Item(12, 9, 123)]
    assert [index_state.dimensions[p] for p in paths] == row_state.row_dimensions
    assert row_state.row_dimensions == [(12, 9), (9, 6), (12, 9)]
    assert progress[0] == (1, 3, "remote headers")
    assert progress[-1] == (3, 3, "remote headers")


def test_probe_remote_dimensions_surfaces_failed_s3_probe() -> None:
    progress: list[tuple[int, int, str]] = []

    attempted_paths: list[str] = []

    def fail_s3_probe(task: RemoteDimensionTask) -> NoReturn:
        attempted_paths.append(task.path)
        raise RuntimeError("no credentials")

    context = RemoteDimensionProbeContext(
        effective_remote_workers=lambda total: 1,
        get_header_info=fail_s3_probe,
        progress=lambda done, total, label: progress.append((done, total, label)),
    )
    index_state = SourceBackedIndexState()

    with pytest.raises(RuntimeError, match="no credentials"):
        probe_remote_dimensions(
            context,
            index_state,
            None,
            [
                RemoteDimensionTask("/cat.jpg", "s3://bucket/cat.jpg", "cat.jpg"),
                RemoteDimensionTask("/dog.jpg", "s3://bucket/dog.jpg", "dog.jpg"),
            ],
        )
    assert attempted_paths == ["/cat.jpg"]
    assert not progress


@pytest.mark.parametrize("probe", [True, False])
def test_negative_and_nonfinite_sizes_follow_the_remote_probe_policy(
    probe: bool, monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = "https://images.example.test/cat.jpg"
    reads: list[str] = []

    def measure(
        _self: MediaReadService, url: str, name: str, *, path: str | None = None,
    ) -> tuple[tuple[int, int], int]:
        reads.append(url)
        return (16, 12), 123

    monkeypatch.setattr(MediaReadService, "remote_header_info", measure)
    storage = TableStorage(
        [{"source": source, "width": v, "height": 12} for v in (-1, float("nan"), float("inf"))],
        options=TableStorageOptions(source_column="source", probe_remote_dimensions=probe),
    )
    assert reads == ([source] if probe else [])
    assert storage.row_dimensions() == [(16, 12) if probe else (0, 12)] * 3


def test_table_header_sharing_is_scoped_to_a_single_column_build(monkeypatch: pytest.MonkeyPatch) -> None:
    source = "https://images.example.test/cat.jpg"
    alternate = "s3://images/portrait.jpg"
    calls: list[str] = []
    shape = (12, 9)

    def probe(
        _self: MediaReadService, url: str, _name: str, *, path: str | None = None,
    ) -> tuple[tuple[int, int], int]:
        calls.append(url)
        return (shape, 123) if url == source else ((6, 9), 84)

    monkeypatch.setattr(MediaReadService, "remote_header_info", probe)
    storage = TableStorage(
        [
            {"path": "cat.jpg", "source": source, "alternate": alternate},
            {"path": "cat.jpg", "source": source, "alternate": source},
        ],
        options=TableStorageOptions(source_column="source", path_column="path"),
    )

    def metadata(view: TableStorage) -> dict[str, tuple[int, int, int]]:
        return {i.path: (i.width, i.height, i.size) for i in view.items_in_scope("/")}

    original = storage.query_snapshot()
    assert calls == [source]
    assert metadata(storage) == {"cat.jpg": (12, 9, 123), "cat-2.jpg": (12, 9, 123)}
    shape = (18, 16)
    storage.switch_source_column("alternate")
    assert calls == [source, alternate, source]
    assert metadata(storage) == {"cat.jpg": (6, 9, 84), "cat-2.jpg": (18, 16, 123)}
    assert metadata(original) == {"cat.jpg": (12, 9, 123), "cat-2.jpg": (12, 9, 123)}
    storage.switch_source_column("source")
    assert calls[-1] == source and len(calls) == 4
    assert metadata(storage) == {"cat.jpg": (18, 16, 123), "cat-2.jpg": (18, 16, 123)}
