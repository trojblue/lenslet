"""Shared browse-app assembly for Lenslet server modes."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

from fastapi import FastAPI, Request

from ..browse import ToItemFn
from ..cache.browse import RecursiveBrowseCache
from ..context import AppContext, RequestContextMiddleware, get_app_context, get_app_runtime, set_app_context
from ..frontend import mount_frontend
from ..hotpath import install_hotpath_timing_middleware
from ..runtime import AppRuntime
from ...embeddings.index import EmbeddingManager
from ...indexing_status import IndexingLifecycle
from .options import StorageMode
from .shared import build_record_update
from ..presence_runtime import install_presence_prune_loop
from ..routes.common import register_common_api_routes
from ..routes.embeddings import register_embedding_routes
from ..routes.index import register_index_routes
from ..routes.og import og_cache_from_workspace, register_og_routes
from ..routes.presence import register_presence_routes
from ..routes.views import register_views_routes
from ...storage.base import BrowseAppStorage
from ...workspace import Workspace
from ..models import HealthResponse


@dataclass(frozen=True, slots=True)
class BrowseAppContextInputs:
    storage: BrowseAppStorage
    workspace: Workspace
    runtime: AppRuntime
    indexing: IndexingLifecycle
    storage_mode: StorageMode
    storage_origin: str | None
    og_preview: bool


def finalize_browse_app(
    app: FastAPI,
    context: BrowseAppContextInputs,
    *,
    to_item: ToItemFn,
    health_payload: Callable[[Request, AppContext], HealthResponse],
    register_refresh: Callable[[FastAPI], None],
    embedding_manager: EmbeddingManager | None = None,
    include_index_routes: bool = True,
) -> FastAPI:
    set_app_context(app, build_runtime_context(context))
    install_presence_prune_loop(
        app,
        context.runtime.presence_prune_interval,
        lambda: get_app_runtime(app),
    )
    _attach_request_context(app)
    install_hotpath_timing_middleware(app, context.runtime.hotpath_metrics)

    @app.get("/health", response_model=HealthResponse, response_model_exclude_none=True)
    def health(request: Request) -> HealthResponse:
        return health_payload(request, get_app_context(app))

    register_refresh(app)
    register_common_api_routes(app, to_item, record_update=build_record_update(app))
    register_presence_routes(app)
    register_embedding_routes(app, embedding_manager, to_item)
    if include_index_routes:
        register_og_routes(app, enabled=context.og_preview)
        register_index_routes(app, og_preview=context.og_preview)
    register_views_routes(app)
    mount_frontend(app)
    return app


def build_runtime_context(context: BrowseAppContextInputs) -> AppContext:
    return AppContext(
        storage=context.storage,
        workspace=context.workspace,
        runtime=context.runtime,
        recursive_browse_cache=RecursiveBrowseCache(cache_dir=context.workspace.browse_cache_dir()),
        og_cache=og_cache_from_workspace(context.workspace, enabled=context.og_preview),
        storage_mode=context.storage_mode,
        storage_origin=context.storage_origin,
        indexing=context.indexing,
    )


def _attach_request_context(app: FastAPI) -> None:
    app.add_middleware(RequestContextMiddleware)
