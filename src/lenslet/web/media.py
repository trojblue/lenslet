"""Media and thumbnail response helpers for Lenslet."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import stat
from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal

from fastapi import HTTPException, Request, Response
from fastapi.responses import FileResponse, StreamingResponse

from ..media_errors import (
    MediaDecodeError,
    MediaError,
    MediaReadError,
    RemoteMediaNotFoundError,
    RemoteMediaReadError,
)
from ..storage.base import MediaStorage
from ..storage.image_media import local_image_identity
from .cache.thumbs import ThumbCache
from .thumbs import MAX_THUMBNAIL_WORKERS, ThumbnailBusy, ThumbnailScheduler

if TYPE_CHECKING:
    from .hotpath import HotpathTelemetry


logger = logging.getLogger(__name__)

_REMOTE_PERMISSION_DETAILS = {
    "AccessDenied": "S3 access denied (AccessDenied); check IAM permissions and the bucket policy.",
    "InvalidAccessKeyId": (
        "S3 authentication failed (InvalidAccessKeyId); "
        "the configured AWS access key ID is not recognized."
    ),
    "SignatureDoesNotMatch": (
        "S3 authentication failed (SignatureDoesNotMatch); check the configured AWS secret and region."
    ),
}


class _ClientDisconnected(Exception):
    pass


@dataclass(frozen=True, slots=True)
class _ThumbnailWorkResult:
    content: bytes
    source: Literal["memory", "disk", "generated"]
    persist_key: str | None = None


def thumb_worker_count() -> int:
    cpu = os.cpu_count() or 2
    return max(1, min(MAX_THUMBNAIL_WORKERS, cpu))


_FAST_PATH_FALLBACK_ERRORS = (OSError, ValueError)
_MEDIA_RESPONSE_ERRORS = (FileNotFoundError, MediaError)
_MEDIA_CACHE_CONTROL = "private, no-cache"
_SAFE_STREAM_HEADERS = (
    "content-length",
    "content-range",
    "accept-ranges",
    "cache-control",
    "etag",
    "last-modified",
)


def _media_headers(identity: bytes, dimensions: tuple[int, int] | None = None) -> dict[str, str]:
    digest = hashlib.sha256(identity)
    headers = {"cache-control": _MEDIA_CACHE_CONTROL}
    if dimensions and min(dimensions) > 0:
        # Distinct originals can produce identical reduced WebP bytes.
        size = f"{dimensions[0]}x{dimensions[1]}"
        headers["X-Lenslet-Image-Dimensions"] = size
        digest.update(size.encode())
    headers["etag"] = f'"{digest.hexdigest()}"'
    return headers


def _get_cached_thumbnail(storage: MediaStorage, path: str) -> bytes | None:
    get_cached = getattr(storage, "get_cached_thumbnail", None)
    if get_cached is None:
        return None
    try:
        return get_cached(path)
    except _FAST_PATH_FALLBACK_ERRORS:
        return None


async def _await_thumbnail(
    request: Request,
    future,
) -> _ThumbnailWorkResult:
    wrapped = asyncio.wrap_future(future)
    while True:
        done, _ = await asyncio.wait({wrapped}, timeout=0.05)
        if done:
            try:
                return wrapped.result()
            except asyncio.CancelledError as exc:
                raise _ClientDisconnected() from exc
        if await request.is_disconnected():
            raise _ClientDisconnected()


def _thumb_cache_key(storage: MediaStorage, path: str) -> str | None:
    cache_key = getattr(storage, "thumbnail_cache_key", None)
    if cache_key is None:
        return None
    try:
        return cache_key(path)
    except _FAST_PATH_FALLBACK_ERRORS:
        return None


def _read_disk_thumbnail(thumb_cache: ThumbCache, cache_key: str) -> bytes | None:
    try:
        return thumb_cache.get(cache_key)
    except Exception as exc:
        logger.warning("thumbnail cache read failed; regenerating: %s", exc)
        return None


def _resolve_thumbnail(
    storage: MediaStorage,
    path: str,
    thumb_cache: ThumbCache | None,
) -> _ThumbnailWorkResult:
    cached = _get_cached_thumbnail(storage, path)
    if cached is not None:
        return _ThumbnailWorkResult(content=cached, source="memory")

    cache_key = _thumb_cache_key(storage, path) if thumb_cache is not None else None
    if thumb_cache is not None and cache_key:
        cached_disk = _read_disk_thumbnail(thumb_cache, cache_key)
        if cached_disk is not None:
            inspect = getattr(storage, "inspect_local_dimensions", None)
            if inspect is not None:
                inspect(path)
            return _ThumbnailWorkResult(content=cached_disk, source="disk")

    content = storage.get_or_build_thumbnail(path)
    return _ThumbnailWorkResult(
        content=content,
        source="generated",
        persist_key=cache_key,
    )


def _persist_thumbnail(thumb_cache: ThumbCache, cache_key: str, content: bytes) -> None:
    try:
        persisted = thumb_cache.set(cache_key, content)
    except Exception as exc:
        logger.warning("thumbnail cache persistence failed: %s", exc)
        return
    if not persisted:
        logger.warning("thumbnail cache persistence failed")


def _thumbnail_busy() -> HTTPException:
    return HTTPException(503, "thumbnail_busy", headers={"Retry-After": "1"})


def media_failure_to_http_error(exc: Exception) -> HTTPException:
    if isinstance(exc, RemoteMediaNotFoundError):
        return HTTPException(404, "remote source not found")
    if isinstance(exc, FileNotFoundError):
        return HTTPException(404, "file not found")
    if isinstance(exc, MediaDecodeError):
        return HTTPException(422, "failed to decode source image")
    if isinstance(exc, RemoteMediaReadError):
        if exc.category == "permission":
            detail = _REMOTE_PERMISSION_DETAILS.get(exc.error_code, "remote source access denied")
            return HTTPException(403, detail)
        if exc.category == "timeout":
            return HTTPException(504, "remote source timed out")
        return HTTPException(502, "failed to read remote source")
    if isinstance(exc, MediaReadError):
        return HTTPException(500, "failed to read source image")
    return HTTPException(500, "failed to generate thumbnail")


def _existing_local_file(source: str) -> tuple[str, os.stat_result] | None:
    source_path = os.path.abspath(os.path.expanduser(source))
    try:
        stat_result = os.stat(source_path)
    except OSError:
        return None
    if not stat.S_ISREG(stat_result.st_mode):
        return None
    return source_path, stat_result


def _resolve_local_file_path(
    storage: MediaStorage,
    path: str,
) -> tuple[str, os.stat_result] | None:
    resolver = getattr(storage, "resolve_local_file_path", None)
    if resolver is None:
        return None
    try:
        source = resolver(path)
    except _FAST_PATH_FALLBACK_ERRORS:
        return None
    if source is None:
        return None
    return _existing_local_file(source)


def _remote_stream_response(
    storage: MediaStorage,
    path: str,
    request: Request | None,
) -> Response | None:
    opener = getattr(storage, "open_remote_media_stream", None)
    if opener is None:
        return None
    try:
        stream = opener(
            path,
            range_header=request.headers.get("range") if request is not None else None,
        )
    except _MEDIA_RESPONSE_ERRORS as exc:
        raise media_failure_to_http_error(exc) from exc
    except _FAST_PATH_FALLBACK_ERRORS as exc:
        read_error = MediaReadError.from_exception(path, exc)
        raise media_failure_to_http_error(read_error) from exc
    if stream is None:
        return None

    upstream_headers = getattr(stream, "headers", {}) or {}
    headers = {
        key: value
        for key in _SAFE_STREAM_HEADERS
        for value in (upstream_headers.get(key),)
        if value is not None
    }
    if "accept-ranges" not in headers:
        headers["accept-ranges"] = "bytes"
    # An upstream max-age applies to its own URL. The same Lenslet path can
    # resolve to a different original after an image-column switch.
    if "no-store" not in headers.get("cache-control", "").lower():
        headers["cache-control"] = _MEDIA_CACHE_CONTROL
    media_type = upstream_headers.get("content-type") or storage.guess_mime(path)
    status_code = 206 if getattr(stream, "status_code", 200) == 206 else 200
    return StreamingResponse(
        stream.iter_bytes(),
        status_code=status_code,
        media_type=media_type,
        headers=headers,
    )


async def thumb_response_async(
    storage: MediaStorage,
    path: str,
    request: Request,
    queue: ThumbnailScheduler,
    thumb_cache: ThumbCache | None = None,
    hotpath_metrics: HotpathTelemetry | None = None,
) -> Response:
    # Separate table snapshots of one column share its generation object.
    # Other backends use one live storage instance for the gallery.
    generation = getattr(storage, "source_generation", None)
    work_key = (generation if generation is not None else id(storage), path)
    try:
        future = queue.submit(
            work_key,
            lambda: _resolve_thumbnail(storage, path, thumb_cache),
        )
    except ThumbnailBusy as exc:
        if hotpath_metrics is not None:
            hotpath_metrics.increment("thumbnail_busy_total")
        raise _thumbnail_busy() from exc
    try:
        result = await _await_thumbnail(request, future)
    except _ClientDisconnected:
        cancel_state = queue.cancel(work_key, future)
        if hotpath_metrics is not None:
            hotpath_metrics.increment("thumb_disconnect_cancel_total")
            if cancel_state in ("queued", "inflight"):
                hotpath_metrics.increment(f"thumb_disconnect_cancel_{cancel_state}_total")
        return Response(status_code=204)
    except _MEDIA_RESPONSE_ERRORS as exc:
        raise media_failure_to_http_error(exc) from exc
    except _FAST_PATH_FALLBACK_ERRORS as exc:
        read_error = MediaReadError.from_exception(path, exc)
        raise media_failure_to_http_error(read_error) from exc

    if hotpath_metrics is not None:
        hotpath_metrics.increment(f"thumbnail_{result.source}_total")
    if (
        thumb_cache is not None
        and result.persist_key
        and generation is getattr(storage, "source_generation", None)
    ):
        persist_key = result.persist_key
        accepted = queue.submit_background(
            ("persist", persist_key),
            lambda: _persist_thumbnail(thumb_cache, persist_key, result.content),
        )
        if not accepted:
            logger.warning("thumbnail cache persistence skipped: coordinator busy")
            if hotpath_metrics is not None:
                hotpath_metrics.increment("thumbnail_cache_persist_skipped_total")
    get_dimensions = getattr(storage, "get_dimensions", None)
    dimensions = get_dimensions(path) if get_dimensions is not None else None
    return Response(content=result.content, media_type="image/webp", headers=_media_headers(result.content, dimensions))


FilePrefetchContext = Literal["viewer", "compare"]


def _file_prefetch_context(request: Request | None) -> FilePrefetchContext | None:
    if request is None:
        return None
    raw = (request.headers.get("x-lenslet-prefetch") or "").strip().lower()
    if raw == "viewer":
        return "viewer"
    if raw == "compare":
        return "compare"
    return None


def file_response(
    storage: MediaStorage,
    path: str,
    request: Request | None = None,
    hotpath_metrics: HotpathTelemetry | None = None,
) -> Response:
    prefetch_context = _file_prefetch_context(request)
    if prefetch_context is not None and hotpath_metrics is not None:
        hotpath_metrics.increment(f"file_prefetch_{prefetch_context}_total")

    media_type = storage.guess_mime(path)
    local_hit = _resolve_local_file_path(storage, path)
    if local_hit is not None:
        local_path, stat_result = local_hit
        inspect = getattr(storage, "inspect_local_dimensions", None)
        if inspect is not None:
            inspect(path, local_hit)
        identity = local_image_identity(local_path, stat_result)
        if hotpath_metrics is not None:
            hotpath_metrics.increment("file_response_local_stream_total")
        return FileResponse(
            path=local_path, media_type=media_type, stat_result=stat_result,
            headers=_media_headers(identity.encode()),
        )
    remote_stream = _remote_stream_response(storage, path, request)
    if remote_stream is not None:
        if hotpath_metrics is not None:
            hotpath_metrics.increment("file_response_remote_stream_total")
        return remote_stream
    if hotpath_metrics is not None:
        hotpath_metrics.increment("file_response_fallback_bytes_total")
    try:
        data = storage.read_bytes(path)
    except _MEDIA_RESPONSE_ERRORS as exc:
        raise media_failure_to_http_error(exc) from exc
    except _FAST_PATH_FALLBACK_ERRORS as exc:
        read_error = MediaReadError.from_exception(path, exc)
        raise media_failure_to_http_error(read_error) from exc
    return Response(content=data, media_type=media_type, headers={"cache-control": _MEDIA_CACHE_CONTROL})
