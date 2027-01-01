"""Mutable per-app runtime context for refresh-sensitive routes."""

from __future__ import annotations

from dataclasses import dataclass, replace

from fastapi import FastAPI, Request
from starlette.types import ASGIApp, Receive, Scope, Send

from .cache.browse import RecursiveBrowseCache
from ..indexing_status import IndexingLifecycle
from .app.options import StorageMode
from .cache.og import OgImageCache
from ..storage.base import BrowseAppStorage
from ..workspace import Workspace
from .runtime import AppRuntime

_CONTEXT_ATTR = "lenslet_app_context"


@dataclass
class AppContext:
    storage: BrowseAppStorage
    workspace: Workspace
    runtime: AppRuntime
    recursive_browse_cache: RecursiveBrowseCache | None
    og_cache: OgImageCache | None
    storage_mode: StorageMode
    storage_origin: str | None
    indexing: IndexingLifecycle

    def close_browse_cache(self) -> None:
        if self.recursive_browse_cache is not None:
            self.recursive_browse_cache.close()


class RequestContextMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        state = scope.setdefault("state", {})
        state[_CONTEXT_ATTR] = get_app_context(scope["app"])
        try:
            await self.app(scope, receive, send)
        finally:
            # Keep-alive connections can retain the last completed request.
            state.pop(_CONTEXT_ATTR, None)


def set_app_context(app: FastAPI, context: AppContext) -> AppContext:
    setattr(app.state, _CONTEXT_ATTR, context)
    return context


def get_app_context(app: FastAPI) -> AppContext:
    context = getattr(app.state, _CONTEXT_ATTR, None)
    if context is None:
        raise RuntimeError("lenslet app context is not initialized")
    return context


def get_app_runtime(app: FastAPI) -> AppRuntime:
    return get_app_context(app).runtime


def replace_app_runtime(app: FastAPI, runtime: AppRuntime) -> AppContext:
    current = get_app_context(app)
    updated = replace(current, runtime=runtime)
    return set_app_context(app, updated)


def get_request_context(request: Request, *, detach: bool = False) -> AppContext:
    state = request.scope.get("state", {})
    context = state.pop(_CONTEXT_ATTR, None) if detach else state.get(_CONTEXT_ATTR)
    return context if context is not None else get_app_context(request.app)
