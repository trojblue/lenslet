"""Generic storage-backed browse app mode."""

from __future__ import annotations

import gc
from dataclasses import dataclass
from functools import partial

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from ...storage.base import BrowseAppStorage
from ...storage.dataset.storage import DatasetStorage
from ...storage.memory.storage import MemoryStorage
from ...storage.table.storage import TableStorage
from ...workspace import Workspace
from ..browse import build_browse_item
from ..context import AppContext, get_request_context
from ..models import ErrorResponse, HealthResponse, RefreshResponse
from ..permissions import deny_if_mutation_forbidden
from ..paths import canonical_path
from .builder import BrowseAppContextInputs, finalize_browse_app
from .health import REFRESH_NOTE_DATASET_STATIC, REFRESH_NOTE_TABLE_STATIC, build_health_payload
from .options import StorageAppOptions, StorageMode, StorageRefreshMode
from .shared import (
    build_embedding_manager,
    create_browse_app,
    mutation_policy_for_workspace,
    ready_indexing,
    refresh_subtree,
    register_static_refresh_route,
)


@dataclass(frozen=True, slots=True)
class StorageAppIdentity:
    mode: StorageMode
    origin: str | None
    refresh: StorageRefreshMode
    static_refresh_note: str | None


def create_storage_app(
    storage: BrowseAppStorage,
    *,
    options: StorageAppOptions | None = None,
) -> FastAPI:
    """Create a browse app around an already-built storage backend."""
    options = options or StorageAppOptions()
    show_source = options.show_source
    if isinstance(storage, (TableStorage, DatasetStorage)):
        if not show_source:
            storage = storage.with_hidden_sources()
        show_source = storage.show_source
    workspace = options.workspace or Workspace.for_dataset(None, can_write=False)
    # Reject incompatible refresh options before claiming the workspace writer.
    identity = resolve_storage_app_identity(storage, options)
    app, runtime = create_browse_app(
        storage,
        workspace,
        options.browse,
        description="Lightweight image gallery server (browse mode)",
        mutation_policy=mutation_policy_for_workspace(
            workspace,
            trusted_write_origins=options.trusted_write_origins,
            allow_remote_writes=options.allow_remote_writes,
        ),
    )
    indexing = ready_indexing(options.browse)
    launch_session = options.launch_session

    def health_payload(request: Request, context: AppContext) -> HealthResponse:
        return build_health_payload(
            request,
            context,
            total_images=context.storage.total_items(),
            launch_session=launch_session,
            refresh_mode=identity.refresh,
            static_refresh_note=identity.static_refresh_note,
        )

    app = finalize_browse_app(
        app,
        BrowseAppContextInputs(
            storage=storage,
            workspace=workspace,
            runtime=runtime,
            indexing=indexing,
            storage_mode=identity.mode,
            storage_origin=identity.origin,
            og_preview=options.og_preview,
        ),
        to_item=partial(build_browse_item, show_source=show_source),
        health_payload=health_payload,
        register_refresh=(
            register_subtree_refresh_route
            if identity.refresh == "subtree"
            else partial(register_static_refresh_route, note=identity.static_refresh_note)
        ),
        embedding_manager=build_embedding_manager(
            options.embedding_table_path, storage, workspace, options.embedding,
        ),
    )
    # Scan long-lived table columns at startup, before the first edit would
    # otherwise trigger a young collection on the request path.
    if isinstance(storage, TableStorage) and storage.total_items() >= 100_000 and gc.isenabled():
        gc.collect(1)
    return app


def infer_storage_mode(storage: BrowseAppStorage) -> StorageMode:
    if isinstance(storage, TableStorage):
        return "table"
    if isinstance(storage, MemoryStorage):
        return "memory"
    if isinstance(storage, DatasetStorage):
        return "dataset"
    return "storage"


def static_refresh_note_for_mode(mode: StorageMode) -> str:
    if mode == "dataset":
        return REFRESH_NOTE_DATASET_STATIC
    if mode == "table":
        return REFRESH_NOTE_TABLE_STATIC
    return "storage mode is static"


def storage_refresh_mode(
    storage: BrowseAppStorage,
    mode: StorageMode,
    configured: StorageRefreshMode | None,
) -> StorageRefreshMode:
    supports_subtree_refresh = callable(getattr(storage, "refresh_subtree", None))
    if configured == "subtree" and not supports_subtree_refresh:
        raise ValueError("storage refresh='subtree' requires refresh_subtree support")
    if configured is not None:
        return configured
    if mode == "memory" and supports_subtree_refresh:
        return "subtree"
    return "static"


def resolve_storage_app_identity(
    storage: BrowseAppStorage,
    options: StorageAppOptions,
) -> StorageAppIdentity:
    mode = options.storage_mode or infer_storage_mode(storage)
    refresh = storage_refresh_mode(storage, mode, options.refresh)
    return StorageAppIdentity(
        mode=mode,
        origin=options.storage_origin if options.storage_origin is not None else mode,
        refresh=refresh,
        static_refresh_note=static_refresh_note_for_mode(mode) if refresh == "static" else None,
    )


def register_subtree_refresh_route(app: FastAPI) -> None:
    @app.post(
        "/refresh",
        response_model=RefreshResponse,
        response_model_exclude_none=True,
        responses={403: {"model": ErrorResponse}},
    )
    def refresh(request: Request, path: str = "/") -> RefreshResponse | JSONResponse:
        context = get_request_context(request)
        if denied := deny_if_mutation_forbidden(request, writes_enabled=context.workspace.can_write):
            return denied
        return refresh_subtree(context, canonical_path(path))
