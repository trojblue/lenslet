"""Display-sized copies for the viewer, isolated from original downloads."""

from __future__ import annotations

import os
from contextlib import ExitStack
from io import BytesIO
from typing import TYPE_CHECKING, BinaryIO, NamedTuple

from fastapi import Request, Response

from ..media_errors import MediaDecodeError
from ..storage.base import MediaStorage
from ..storage.image_media import local_image_identity, make_preview, preview_dimensions
from ..storage.thumbnail_cache import ReducedImage, ThumbnailMemoryCache
from .media import (
    media_cache_key,
    media_generation,
    media_headers,
    resolve_local_file_path,
    run_media_work,
)
from .thumbs import ThumbnailScheduler

if TYPE_CHECKING:
    from ..storage.image_header import HeaderCapture
    from .hotpath import HotpathTelemetry

_LocalFile = tuple[str, os.stat_result]
_PreviewResult = tuple[ReducedImage, dict[str, str]]


class _PreviewVersion(NamedTuple):
    generation: object
    edge: int


def _encode(
    path: str, source: BinaryIO, size: int, edge: int, *,
    cacheable: bool = True, capture: HeaderCapture | None = None, expires_at: float | None = None,
) -> ReducedImage:
    try:
        data, mime, dimensions = make_preview(source, source_size=size, edge=edge, capture=capture)
    except Exception as exc:
        raise MediaDecodeError.from_exception(path, exc) from exc
    return ReducedImage(data, dimensions, size, mime=mime, cacheable=cacheable, expires_at=expires_at)


def _generate(
    storage: MediaStorage, path: str, local: _LocalFile | None, edge: int,
) -> ReducedImage:
    if local is not None:
        # Pillow can read from the file directly, without a full-size bytes copy.
        with open(local[0], "rb") as source:
            return _encode(path, source, local[1].st_size, edge)
    read_remote = getattr(storage, "read_remote_image", None)
    # A second size can reuse an unrestricted transfer during the first
    # encode. Release the original as soon as that worker is done.
    with ExitStack() as lifetime:
        remote = read_remote(path, lifetime=lifetime) if read_remote else None
        data = remote.data if remote is not None else storage.read_bytes(path)
        source = lifetime.enter_context(BytesIO(data))
        return _encode(
            path, source, len(data), edge, cacheable=remote is None or remote.cacheable,
            capture=remote.capture if remote is not None else None,
            expires_at=remote.expires_at if remote is not None else None,
        )


class PreviewService:
    """Keep large decodes off the event loop and out of the gallery's thumbnail queue."""

    def __init__(self) -> None:
        # Start lazily. A comparison can request both images together.
        self._queue = ThumbnailScheduler[_PreviewResult](
            max_workers=2, max_queue_size=16, name="lenslet-preview",
        )
        self._cache = ThumbnailMemoryCache(max_bytes=32 * 1024 * 1024, max_entries=128)

    def close(self) -> None:
        self._queue.close()
        self._cache.clear()

    def _resolve(
        self, storage: MediaStorage, path: str, version: _PreviewVersion,
    ) -> _PreviewResult:
        local = resolve_local_file_path(storage, path, require_regular=True)
        identity = local_image_identity(*local) if local else media_cache_key(storage, path)
        key = (version, identity) if identity else None
        image = self._cache.get_or_create(
            key, lambda: _generate(storage, path, local, version.edge),
        )
        # Several table rows can share a source. Each needs the original's
        # dimensions even when another row already generated this preview.
        remember = getattr(storage, "remember_image_dimensions", None)
        if remember and image.dimensions and image.source_size is not None:
            remember(path, image.dimensions, size=image.source_size, local_file=local)
        # Hash the encoded bytes once for all waiters, off the event loop.
        headers = media_headers(image.data, image.dimensions, cacheable=image.persistable)
        # A remote preview can spare another source read if it covers the
        # configured thumbnail's short edge. Report its decoded pixel cost.
        profile = getattr(storage, "thumbnail_profile", None)
        if not local and profile and image.dimensions and image.persistable:
            width, height = preview_dimensions(image.dimensions, version.edge)
            if min(width, height) >= min(profile.size, *image.dimensions):
                headers["X-Lenslet-Thumbnail-Preview-Pixels"] = str(width * height)
        return image, headers

    async def response(
        self, storage: MediaStorage, path: str, request: Request, metrics: HotpathTelemetry,
        *, edge: int,
    ) -> Response:
        # Both the path queue and the source cache must distinguish sizes.
        version = _PreviewVersion(media_generation(storage), edge)
        result = await run_media_work(
            request, self._queue, version, path, lambda: self._resolve(storage, path, version),
            kind="preview", metrics=metrics,
        )
        if result is None:
            return Response(status_code=204)
        image, headers = result
        return Response(content=image.data, media_type=image.mime, headers=headers)
