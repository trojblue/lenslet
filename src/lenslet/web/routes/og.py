"""OG route registration and dataset metadata helpers for Lenslet."""

from __future__ import annotations

import logging
from pathlib import Path
from urllib.parse import urlparse

from fastapi import FastAPI, HTTPException, Request, Response

from ...media_errors import MediaError
from ...storage.base import MediaStorage, TotalItemsStorage
from ...storage.thumbnail_cache import REMOTE_IDENTITY_PREFIX
from ...workspace import Workspace
from .. import og
from ..browse import read_storage_from_request
from ..cache.og import OgImageCache
from ..context import get_request_context
from ..generation import build_browse_generation_token
from ..media import media_failure_to_http_error

logger = logging.getLogger(__name__)
OG_PREVIEW_FAILURE_DETAIL = "failed to build og preview"


def _og_cache_key(style: str, signature: str, path: str) -> str:
    safe_path = og.normalize_path(path)
    return f"og:{style}:{signature}:{safe_path}"


def _preview_sample(
    storage: MediaStorage, path: str, sample_key: str, cache: OgImageCache | None,
) -> tuple[tuple[str, ...], str | None]:
    def collect() -> list[str]:
        return og.sample_paths(storage, path, og.OG_IMAGES_X * og.OG_IMAGES_Y)

    if cache is None:
        return tuple(collect()), None
    # A photo can be replaced without changing its path, size or timestamp.
    # Revalidate only the sampled sources, using the same identities as /thumb.
    paths = cache.sample_paths(sample_key, collect)
    identities = tuple(storage.thumbnail_cache_key(entry) for entry in paths)
    # A remote tile can expire independently of its URL or its gallery row.
    if any(not key or key.startswith(REMOTE_IDENTITY_PREFIX) for key in identities):
        return paths, None
    return paths, repr((sample_key, identities))


def _og_path_from_request(path: str | None, request: Request | None) -> str:
    if path:
        return og.normalize_path(path)
    fragment = None
    if request is not None:
        referer = request.headers.get("referer")
        if referer:
            fragment = urlparse(referer).fragment or None
    return og.normalize_path(fragment)


def dataset_label(current_workspace: Workspace) -> str:
    if current_workspace.views_override is not None:
        name = current_workspace.views_override.name
        if name.endswith(".lenslet.json"):
            name = name[: -len(".lenslet.json")]
        label = Path(name).stem
        return label or "dataset"
    if current_workspace.root is not None:
        label = current_workspace.root.parent.name
        return label or "dataset"
    return "dataset"


def dataset_count(current_storage: TotalItemsStorage) -> int | None:
    try:
        return current_storage.total_items()
    except Exception as exc:
        logger.warning("dataset count unavailable: %s", exc)
        return None


def og_cache_from_workspace(workspace: Workspace, enabled: bool) -> OgImageCache | None:
    if not enabled or not workspace.can_write:
        return None
    cache_dir = workspace.og_cache_dir()
    if cache_dir is None:
        return None
    return OgImageCache(cache_dir)


def register_og_routes(app: FastAPI, enabled: bool) -> None:
    def _og_http_exception(exc: Exception) -> HTTPException:
        if isinstance(exc, (FileNotFoundError, MediaError)):
            return media_failure_to_http_error(exc)
        return HTTPException(500, OG_PREVIEW_FAILURE_DETAIL)

    @app.get("/og-image", include_in_schema=False, name="og_image")
    def og_image(request: Request, style: str = og.OG_STYLE, path: str | None = None) -> Response:
        context = get_request_context(request)
        og_cache = context.og_cache
        label = dataset_label(context.workspace)
        if not enabled:
            return Response(content=og.fallback_og_image(label), media_type="image/png")
        try:
            style_key = og.resolve_style(style)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        sample_path = _og_path_from_request(path, request)
        current_storage = read_storage_from_request(request)
        signature = build_browse_generation_token(current_storage)
        sample_key = _og_cache_key(style_key, signature, sample_path)
        try:
            sample_paths, cache_key = _preview_sample(current_storage, sample_path, sample_key, og_cache)
        except og.OgDataUnavailableError as exc:
            logger.warning("og browse data unavailable for %s: %s", exc.path, exc.reason)
            raise HTTPException(500, OG_PREVIEW_FAILURE_DETAIL) from exc
        if og_cache is not None and cache_key is not None:
            cached = og_cache.get(cache_key)
            if cached is not None:
                return Response(content=cached, media_type="image/png")

        tiles: list[list[list[tuple[int, int, int]]]] = []
        first_failure: Exception | None = None
        for sample_path_entry in sample_paths:
            try:
                thumb = current_storage.get_or_build_thumbnail(sample_path_entry)
            except FileNotFoundError as exc:
                if first_failure is None:
                    first_failure = exc
                logger.warning("og thumbnail source missing for %s", sample_path_entry)
                continue
            except MediaError as exc:
                if first_failure is None:
                    first_failure = exc
                logger.warning("og thumbnail generation failed for %s: %s", sample_path_entry, exc.reason)
                continue
            grid = og.pixel_tile_grid(thumb, og.OG_PIXELS_PER_IMAGE)
            if grid is not None:
                tiles.append(grid)

        if not tiles:
            if sample_paths:
                if first_failure is not None:
                    raise _og_http_exception(first_failure) from first_failure
                raise HTTPException(500, OG_PREVIEW_FAILURE_DETAIL)
            data = og.fallback_og_image(label)
        else:
            data = og.render_pixel_mosaic(
                tiles=tiles,
                width=og.OG_IMAGE_WIDTH,
                height=og.OG_IMAGE_HEIGHT,
                images_x=og.OG_IMAGES_X,
                images_y=og.OG_IMAGES_Y,
                pixels_per_image=og.OG_PIXELS_PER_IMAGE,
                gap=og.OG_TILE_GAP,
            )

        if (
            og_cache is not None
            and cache_key is not None
            and len(tiles) == len(sample_paths)
            and signature == build_browse_generation_token(context.storage)
        ):
            og_cache.set(cache_key, data)
        headers = {"cache-control": "no-store"} if cache_key is None else None
        return Response(content=data, media_type="image/png", headers=headers)
