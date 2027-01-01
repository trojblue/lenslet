"""Shared FastAPI bootstrap for Lenslet app entrypoints."""

from __future__ import annotations

from fastapi import FastAPI, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse

from ...storage.table.source_refresh import TableSourceChangedError
from ..auth import RequestIdentityMiddleware
from ..lifecycle import initialize_lifecycle_state, lenslet_lifespan
from ..workspace_scope import WorkspaceScopeMiddleware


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
    app.add_middleware(RequestIdentityMiddleware)
    app.add_middleware(WorkspaceScopeMiddleware, workspace_id=workspace_id)
    return app
