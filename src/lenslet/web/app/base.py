"""Shared FastAPI bootstrap for Lenslet app entrypoints."""

from __future__ import annotations

import json
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse

from ...storage.base import BrowseGenerationStorage
from ...storage.table.source_refresh import TableSourceChangedError
from ...workspace import Workspace
from ..auth import install_request_identity_middleware
from ..lifecycle import initialize_lifecycle_state, lenslet_lifespan
from ..workspace_scope import WorkspaceScopeMiddleware, opaque_workspace_id


def browse_workspace_id(source: str | Path | BrowseGenerationStorage, workspace: Workspace) -> str:
    """Pin the collection and its annotation store together at launch."""
    views = workspace.views_path
    state = str(views.resolve()) if views is not None else None
    if isinstance(source, (str, Path)):
        # A directory can refresh or change its indexing backend in place.
        seed = ["folder", str(Path(source).resolve()), state]
    else:
        # Replacing a table can give a logical path a different image even
        # when the sidecar is unchanged. A live column switch stays in scope.
        root = getattr(source, "root", None)
        seed = [
            type(source).__name__, str(Path(root).resolve()) if root else None,
            source.browse_cache_signature(), state,
        ]
    return opaque_workspace_id(json.dumps(seed))


def create_api_app(*, description: str, workspace_id: str) -> FastAPI:
    app = FastAPI(
        title="Lenslet",
        description=description,
        lifespan=lenslet_lifespan,
    )
    initialize_lifecycle_state(app)
    app.state.workspace_id = workspace_id

    @app.exception_handler(TableSourceChangedError)
    async def _table_source_changed(_request: Request, exc: TableSourceChangedError) -> JSONResponse:
        return JSONResponse(
            status_code=409,
            content={"error": "table_source_changed", "message": str(exc)},
        )

    # Starlette compresses on the event loop. Maximum compression on wide
    # gallery pages delays other tabs for little reduction in transfer size.
    app.add_middleware(GZipMiddleware, minimum_size=1000, compresslevel=6)
    install_request_identity_middleware(app)
    app.add_middleware(WorkspaceScopeMiddleware, workspace_id=workspace_id)
    return app
