"""Media and thumbnail response helpers for Lenslet."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import stat
from collections.abc import Callable
from functools import partial
from typing import TYPE_CHECKING, Literal, TypeVar

from anyio import CancelScope, to_thread
from fastapi import HTTPException, Request, Response
from fastapi.responses import FileResponse, StreamingResponse
from starlette.types import Receive, Scope, Send

from ..media_errors import (
    MediaDecodeError,
    MediaError,
    MediaReadError,
    RemoteMediaNotFoundError,
    RemoteMediaReadError,
)
from ..storage.base import MediaStorage
from ..storage.image_media import local_image_identity
from ..storage.source.cache_policy import remote_cache_lifetime
from ..storage.thumbnail_cache import (
    COMPACT_THUMBNAIL, DEFAULT_THUMBNAIL, ReducedImage, ThumbnailProfile, ThumbnailResult,
)
from .cache.thumbs import ThumbCache
from .thumbs import MAX_EXTRA_JPEG_WORKERS, MAX_THUMBNAIL_WORKERS, ThumbnailBusy, ThumbnailScheduler

if TYPE_CHECKING:
    from ..storage.source.media import RemoteMediaStream
    from .hotpath import HotpathTelemetry


logger = logging.getLogger(__name__)
T = TypeVar("T")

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


def _thumbnail_cpu_count() -> int:
    if hasattr(os, "process_cpu_count"):
        return os.process_cpu_count() or 2
    if hasattr(os, "sched_getaffinity"):
        try:
            return len(os.sched_getaffinity(0))
        except OSError:
            pass
    return os.cpu_count() or 2


def thumb_worker_count() -> int:
    return max(1, min(MAX_THUMBNAIL_WORKERS, _thumbnail_cpu_count()))


def extra_jpeg_worker_count() -> int:
    cpu = _thumbnail_cpu_count()
    if cpu < 6:
        return 0
    return 1 if cpu < 8 else MAX_EXTRA_JPEG_WORKERS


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


def media_headers(
    identity: bytes, dimensions: tuple[int, int] | None = None, *, cacheable: bool = True, compact: bool = False,
) -> dict[str, str]:
    headers = {"cache-control": _MEDIA_CACHE_CONTROL if cacheable else "no-store"}
    if compact:
        headers["X-Lenslet-Thumbnail"] = "compact"
    size = ""
    if dimensions and min(dimensions) > 0:
        # Distinct originals can produce identical reduced image bytes.
        size = f"{dimensions[0]}x{dimensions[1]}"
        headers["X-Lenslet-Image-Dimensions"] = size
    if cacheable:
        digest = hashlib.sha256(identity)
        digest.update(size.encode())
        if compact:
            digest.update(b":compact")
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


def media_generation(storage: MediaStorage) -> object:
    # Table snapshots of one image column share a generation object.
    # A refreshed directory can reuse both the storage and the exact path.
    generation = getattr(storage, "source_generation", None)
    if generation is not None:
        return generation
    revision = getattr(storage, "browse_generation", None)
    return (id(storage), revision()) if revision else id(storage)


def media_cache_key(storage: MediaStorage, path: str) -> str | None:
    cache_key = getattr(storage, "thumbnail_cache_key", None)
    if cache_key is None:
        return None
    try:
        return cache_key(path)
    except _FAST_PATH_FALLBACK_ERRORS:
        return None


def _read_disk_thumbnail(thumb_cache: ThumbCache, cache_key: str) -> ReducedImage | None:
    try:
        return thumb_cache.get(cache_key)
    except Exception as exc:
        logger.warning("thumbnail cache read failed; regenerating: %s", exc)
        return None


def _resolve_thumbnail(
    storage: MediaStorage,
    path: str,
    thumb_cache: ThumbCache | None,
    profile: ThumbnailProfile | None,
) -> ThumbnailResult:
    resolve = getattr(storage, "resolve_thumbnail", None)
    if resolve is not None:
        read_disk = partial(_read_disk_thumbnail, thumb_cache) if thumb_cache is not None else None
        return resolve(path, read_disk, profile=profile) if profile else resolve(path, read_disk)

    cached = _get_cached_thumbnail(storage, path)
    if cached is not None:
        return ThumbnailResult(ReducedImage(cached), source="memory")

    cache_key = media_cache_key(storage, path) if thumb_cache is not None else None
    if thumb_cache is not None and cache_key:
        cached_disk = _read_disk_thumbnail(thumb_cache, cache_key)
        if cached_disk is not None:
            return ThumbnailResult(cached_disk, source="disk")

    content = storage.get_or_build_thumbnail(path)
    dimensions = getattr(storage, "get_dimensions", None)
    image = ReducedImage(content, dimensions(path) if dimensions else None)
    return ThumbnailResult(image, source="generated", persist_key=cache_key)


def _persist_thumbnail(thumb_cache: ThumbCache, cache_key: str, image: ReducedImage) -> None:
    try:
        persisted = thumb_cache.set(cache_key, image)
    except Exception as exc:
        logger.warning("thumbnail cache persistence failed: %s", exc)
        return
    if not persisted:
        logger.warning("thumbnail cache persistence failed")


def _remote_size_error() -> HTTPException:
    from ..storage.source.media import HTTP_STREAM_MAX_BYTES

    limit = HTTP_STREAM_MAX_BYTES // (1024 * 1024)
    return HTTPException(413, f"remote image exceeds the {limit} MiB download limit")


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
        if exc.category == "too_large":
            return _remote_size_error()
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


def resolve_local_file_path(
    storage: MediaStorage,
    path: str,
    *,
    require_regular: bool = False,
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
    local = _existing_local_file(source)
    if require_regular and local is None:
        # Don't retry a directory or a named pipe through read_bytes().
        raise FileNotFoundError(path)
    return local


class _RemoteFileResponse(StreamingResponse):
    def __init__(
        self, stream: RemoteMediaStream, *, status_code: int, media_type: str, headers: dict[str, str],
    ) -> None:
        super().__init__(stream.iter_bytes(), status_code=status_code, media_type=media_type, headers=headers)
        self._stream = stream

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        # The upstream is open before the first send. A client disconnect
        # can leave the body iterator unstarted or suspended between chunks.
        try:
            await super().__call__(scope, receive, send)
        finally:
            with CancelScope(shield=True):
                await to_thread.run_sync(self._stream.close)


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
    # Reject a known oversize before sending 200 and a truncated original.
    if getattr(stream, "declared_too_large", False):
        stream.close()
        raise _remote_size_error()

    upstream_headers = getattr(stream, "headers", {}) or {}
    headers = {
        key: value
        for key in _SAFE_STREAM_HEADERS
        for value in (upstream_headers.get(key),)
        if value is not None
    }
    # HTTPX iter_bytes() decodes any upstream compression. The wire length
    # no longer describes the bytes sent to the browser in that case.
    if upstream_headers.get("content-encoding", "identity").lower() != "identity":
        headers.pop("content-length", None)
    if "accept-ranges" not in headers:
        headers["accept-ranges"] = "bytes"
    # The browser's in-page blob cache has no origin expiry clock.
    headers["cache-control"] = _MEDIA_CACHE_CONTROL if remote_cache_lifetime(upstream_headers) is None else "no-store"
    media_type = upstream_headers.get("content-type") or storage.guess_mime(path)
    status_code = 206 if getattr(stream, "status_code", 200) == 206 else 200
    return _RemoteFileResponse(
        stream,
        status_code=status_code,
        media_type=media_type,
        headers=headers,
    )


async def run_media_work(
    request: Request,
    queue: ThumbnailScheduler[T],
    generation: object,
    path: str,
    build: Callable[[], T],
    *,
    kind: Literal["thumbnail", "preview"],
    metrics: HotpathTelemetry | None = None,
    focused: bool = False,
) -> T | None:
    """Join one generation's work and release only this requester on disconnect."""
    work_key = (generation, path)
    try:
        future = queue.submit(work_key, build, focused=focused)
    except ThumbnailBusy as exc:
        if metrics is not None:
            metrics.increment(f"{kind}_busy_total")
        raise HTTPException(503, f"{kind}_busy", headers={"Retry-After": "1"}) from exc

    wrapped = asyncio.wrap_future(future)
    try:
        while True:
            done, _ = await asyncio.wait({wrapped}, timeout=0.05)
            if done and not wrapped.cancelled():
                return wrapped.result()
            if done or await request.is_disconnected():
                break
    except asyncio.CancelledError:
        queue.cancel(work_key, future)
        raise
    except _MEDIA_RESPONSE_ERRORS as exc:
        raise media_failure_to_http_error(exc) from exc
    except _FAST_PATH_FALLBACK_ERRORS as exc:
        read_error = MediaReadError.from_exception(path, exc)
        raise media_failure_to_http_error(read_error) from exc

    state = queue.cancel(work_key, future)
    if metrics is not None:
        prefix = "thumb" if kind == "thumbnail" else "preview"
        metrics.increment(f"{prefix}_disconnect_cancel_total")
        if state in ("queued", "inflight"):
            metrics.increment(f"{prefix}_disconnect_cancel_{state}_total")
    return None


async def thumb_response_async(
    storage: MediaStorage,
    path: str,
    request: Request,
    queue: ThumbnailScheduler,
    thumb_cache: ThumbCache | None = None,
    hotpath_metrics: HotpathTelemetry | None = None,
    *,
    focused: bool = False,
    compact: bool = False,
) -> Response:
    generation = media_generation(storage)
    # A grid size hint must never override an operator's encoding settings.
    profile = None
    if compact and getattr(storage, "thumbnail_profile", None) == DEFAULT_THUMBNAIL:
        profile = COMPACT_THUMBNAIL
    work_generation = (generation, profile) if profile else generation
    result = await run_media_work(
        request, queue, work_generation, path, lambda: _resolve_thumbnail(storage, path, thumb_cache, profile),
        kind="thumbnail", metrics=hotpath_metrics, focused=focused,
    )
    if result is None:
        return Response(status_code=204)
    if hotpath_metrics is not None:
        hotpath_metrics.increment(f"thumbnail_{result.source}_total")
    if (
        thumb_cache is not None
        and result.persist_key
        and generation == media_generation(storage)
    ):
        persist_key = result.persist_key
        accepted = queue.submit_background(
            ("persist", persist_key),
            lambda: _persist_thumbnail(thumb_cache, persist_key, result.image),
        )
        if not accepted:
            logger.warning("thumbnail cache persistence skipped: coordinator busy")
            if hotpath_metrics is not None:
                hotpath_metrics.increment("thumbnail_cache_persist_skipped_total")
    image = result.image
    dimensions = image.dimensions
    if dimensions is None:
        get_dimensions = getattr(storage, "get_dimensions", None)
        dimensions = get_dimensions(path) if get_dimensions is not None else None
    headers = media_headers(image.data, dimensions, cacheable=image.persistable, compact=result.compact)
    return Response(content=image.data, media_type=image.mime, headers=headers)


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
    local_hit = resolve_local_file_path(storage, path)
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
            headers=media_headers(identity.encode()),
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
