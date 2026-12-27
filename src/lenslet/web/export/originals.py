"""Download a complete, ordered selection without exposing source locations."""

from __future__ import annotations

import os
import re
import stat
import unicodedata
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from functools import partial
from pathlib import PurePosixPath
from tempfile import SpooledTemporaryFile
from time import monotonic
from typing import BinaryIO
from zipfile import ZIP_FILECOUNT_LIMIT, ZIP64_LIMIT, LargeZipFile, ZipFile

from anyio import from_thread
from fastapi import HTTPException, Request
from fastapi.responses import StreamingResponse

from ...media_errors import MediaError, RemoteMediaReadError
from ...storage.base import MediaStorage
from ..browse import ensure_image, read_storage_from_request, storage_from_request
from ..media import media_failure_to_http_error
from ..models import StrictModel
from ..paths import canonical_item_path

_CHUNK_BYTES = 256 * 1024
_SPOOL_BYTES = 8 * 1024 * 1024
_INVALID = re.compile(r'[<>:"|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]')
_DEVICE = re.compile(r"^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)", re.I)


class OriginalsRequest(StrictModel):
    paths: list[str]


def archive_spool() -> Iterator[BinaryIO]:
    # A request-scoped dependency owns the spool through the final response
    # chunk and closes it even on validation, read, or downstream send errors.
    with SpooledTemporaryFile(max_size=_SPOOL_BYTES) as output:
        yield output


def _portable_name(raw: str, index: int) -> str:
    name = _INVALID.sub("_", raw).rstrip(". ") or "_"
    if _DEVICE.match(name):
        name = "_" + name
    # Preserve the extension and a possible collision suffix when shortening
    # a logical table name to fit an ordinary filesystem component.
    extension = PurePosixPath(name).suffix
    if len(extension.encode()) > 32:
        extension = ""
    suffix = (f"-{index}" if index > 1 else "") + extension
    stem = name.removesuffix(extension).encode()[:255 - len(suffix.encode())]
    return (stem.decode(errors="ignore") + suffix).rstrip(". ") or "_"


class _MemberNames:
    """Keep gallery folders distinct even on case-insensitive filesystems."""

    def __init__(self) -> None:
        self._directories: dict[tuple[str, str], str] = {}
        self._used: dict[str, int] = {}

    def _claim(self, parent: str, part: str) -> str:
        name = parent + _portable_name(part, 1)
        key = base = unicodedata.normalize("NFC", name.casefold())
        index = self._used.get(base, 1)
        while key in self._used:
            index += 1
            name = parent + _portable_name(part, index)
            key = unicodedata.normalize("NFC", name.casefold())
        self._used[base] = index
        self._used[key] = 1
        return name

    def claim(self, path: str) -> str:
        *folders, filename = path[1:].split("/")
        parent = ""
        for part in folders:
            key = (parent, part)
            if key not in self._directories:
                self._directories[key] = self._claim(parent, part) + "/"
            parent = self._directories[key]
        return self._claim(parent, filename)


def _validate_paths(paths: list[str]) -> None:
    if len(paths) > ZIP_FILECOUNT_LIMIT:
        raise HTTPException(413, "too many images for one ZIP")
    if len(paths) < 2 or len(set(paths)) != len(paths):
        raise HTTPException(400, "select distinct images")
    for path in paths:
        if (
            path != canonical_item_path(path) or path == "/" or len(path) > 4096
            or "\0" in path or re.match(r"^/[a-zA-Z]:/", path)
            or any(part in (".", "..") for part in path.split("/"))
        ):
            raise HTTPException(400, "invalid gallery path")


@contextmanager
def _original(storage: MediaStorage, path: str, position: int) -> Iterator[tuple[Iterator[bytes], int | None]]:
    ensure_image(storage, path)
    resolve = getattr(storage, "resolve_local_file_path", None)
    local = resolve(path) if resolve else None
    if local is not None:
        info = os.stat(local)
        if not stat.S_ISREG(info.st_mode):
            raise FileNotFoundError(path)
        with open(local, "rb") as source:
            yield iter(partial(source.read, _CHUNK_BYTES), b""), info.st_size
        return

    opener = getattr(storage, "open_remote_media_stream", None)
    stream = opener(path) if opener else None
    if stream is None:
        data = storage.read_bytes(path)
        yield iter((data,)), len(data)
        return
    import httpx

    try:
        with closing(stream):
            if stream.status_code != 200 or "content-range" in stream.headers:
                raise HTTPException(502, "incomplete original")
            # httpx iter_bytes removes HTTP compression. Check the wire
            # length against bytes received before decoding in that case.
            size = stream.headers.get("content-length")
            encoded = stream.headers.get("content-encoding", "identity").lower() != "identity"
            expected = int(size) if size is not None and not encoded else None
            limit = {"position": position, "limit_bytes": stream.max_bytes}
            if expected is not None and expected > stream.max_bytes:
                raise HTTPException(413, limit)
            try:
                yield stream.iter_bytes(), expected
            except RemoteMediaReadError as exc:
                if exc.category != "too_large":
                    raise
                raise HTTPException(413, limit) from exc
            if encoded and size is not None and stream.response.num_bytes_downloaded != int(size):
                raise HTTPException(502, "incomplete original")
    except httpx.HTTPError as exc:
        raise HTTPException(502, "failed to read remote original") from exc


def _copy_original(
    chunks: Iterator[bytes], expected: int | None, archive: ZipFile, name: str,
    output: BinaryIO, check: Callable[[], None],
) -> None:
    if expected is not None and output.tell() + expected > ZIP64_LIMIT:
        raise LargeZipFile()
    with archive.open(name, "w") as entry:
        size = 0
        for chunk in chunks:
            check()
            if output.tell() + len(chunk) > ZIP64_LIMIT:
                raise LargeZipFile()
            size += entry.write(chunk)
        if not size or (expected is not None and size != expected):
            raise HTTPException(502, "incomplete original")


def _write_archive(
    output: BinaryIO,
    storage: MediaStorage,
    paths: list[str],
    check: Callable[[], None],
) -> None:
    names = _MemberNames()
    # Originals are normally compressed already. ZIP_STORED also lets us
    # enforce a browser-sized limit as we copy, before the next disk write.
    with ZipFile(output, "w", allowZip64=False) as archive:
        for position, path in enumerate(paths, start=1):
            check()
            try:
                with _original(storage, path, position) as (chunks, expected):
                    _copy_original(chunks, expected, archive, names.claim(path), output, check)
            except (FileNotFoundError, HTTPException) as exc:
                if isinstance(exc, HTTPException) and exc.status_code != 404:
                    raise
                # The numbered gallery badge identifies the source to remove
                # without including a path or signed URL in an error response.
                raise HTTPException(404, {"position": position}) from exc
    if output.tell() > ZIP64_LIMIT:
        raise LargeZipFile()


def originals_response(request: Request, paths: list[str], output: BinaryIO) -> StreamingResponse:
    storage = read_storage_from_request(request)
    live = storage_from_request(request)
    generation = getattr(storage, "source_generation", None)
    _validate_paths(paths)
    next_poll = 0.0

    def check() -> None:
        nonlocal next_poll
        if getattr(live, "source_generation", None) is not generation:
            raise HTTPException(409, "image_column_changed")
        # This synchronous route runs in a worker. Avoid a thread handoff
        # per chunk while still stopping a dismissed archive during a read.
        if monotonic() >= next_poll:
            if from_thread.run(request.is_disconnected):
                raise HTTPException(499, "download cancelled")
            next_poll = monotonic() + 0.1

    try:
        _write_archive(output, storage, paths, check)
        check()
        size = output.tell()
        output.seek(0)
    except LargeZipFile as exc:
        raise HTTPException(413, "ZIP must be under 2 GiB") from exc
    except MediaError as exc:
        raise media_failure_to_http_error(exc) from exc
    except (OSError, ValueError) as exc:
        raise HTTPException(500, "failed to prepare ZIP") from exc

    return StreamingResponse(
        iter(partial(output.read, _CHUNK_BYTES), b""),
        media_type="application/zip",
        headers={
            "Content-Disposition": 'attachment; filename="lenslet-originals.zip"',
            "Cache-Control": "private, no-store",
            # Keep the completed length so interrupted transfers are detectable.
            "Content-Encoding": "identity",
            "Content-Length": str(size),
        },
    )
