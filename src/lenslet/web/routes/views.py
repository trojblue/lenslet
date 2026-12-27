"""Views route registration for Lenslet."""

from __future__ import annotations

import re
from urllib.parse import unquote

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from pydantic import ValidationError

from ...workspace import Workspace
from ..context import AppContext, get_request_context
from ..models import SavedViewPayload, ViewsPayload
from ..permissions import deny_if_mutation_forbidden
from ..responses import error_response, error_response_models

ViewsRouteResponse = ViewsPayload | JSONResponse

# Ordinary URLs and note text can be shared. Block explicit credentials.
_CREDENTIAL = re.compile(
    r"//[^/\s?#@]+@|(?:^|[\s?&#])(?:[a-z0-9_-]+[-_])?"
    r"(?:access_?token|token|signature|credential|password|secret|api[_-]?key|sig|vector_b64)=[^\s&#]+",
    re.IGNORECASE,
)


def _contains_credentials(value: object) -> bool:
    if isinstance(value, str):
        return bool(_CREDENTIAL.search(value) or ("%" in value and _CREDENTIAL.search(unquote(value))))
    if isinstance(value, dict):
        return any(_contains_credentials(key) or _contains_credentials(item) for key, item in value.items())
    return isinstance(value, list) and any(_contains_credentials(item) for item in value)


def _validate_share(
    request: Request, context: AppContext, body: SavedViewPayload | ViewsPayload,
) -> JSONResponse | None:
    if denied := deny_if_mutation_forbidden(request, writes_enabled=context.workspace.can_write):
        return denied
    if _contains_credentials(body.model_dump(exclude_none=True)):
        return error_response(400, "view_credentials", "Remove credentials before sharing this folder.")
    return None


def _write_views(context: AppContext, saved: ViewsPayload) -> ViewsPayload:
    context.workspace.write_views(saved.model_dump(exclude_none=True))
    # Never broadcast a name, search or filter through the replay buffer.
    context.runtime.broker.publish("views-updated", {"state": "current"})
    return saved


def _read_views(workspace: Workspace) -> ViewsRouteResponse:
    result = workspace.load_views_result()
    if result.status in {"missing", "ok"}:
        try:
            return ViewsPayload.model_validate(result.value)
        except ValidationError:
            pass
    return error_response(500, "views_unreadable", "workspace views are unreadable")


def register_views_routes(app: FastAPI) -> None:
    @app.get(
        "/views", response_model=ViewsPayload, response_model_exclude_none=True,
        responses=error_response_models(500),
    )
    def get_views(request: Request) -> ViewsRouteResponse:
        return _read_views(get_request_context(request).workspace)

    @app.post(
        "/views", response_model=ViewsPayload, response_model_exclude_none=True,
        responses=error_response_models(400, 403, 409, 500),
    )
    def create_view(body: SavedViewPayload, request: Request) -> ViewsRouteResponse:
        context = get_request_context(request)
        if denied := _validate_share(request, context, body):
            return denied
        with context.workspace.views_write_lock():
            saved = _read_views(context.workspace)
            if isinstance(saved, JSONResponse):
                return saved
            name = body.name.strip().casefold()
            for view in saved.views:
                if view == body:
                    return saved  # A retry after losing a successful response.
                if view.id == body.id or view.name.strip().casefold() == name:
                    return error_response(409, "view_conflict", "smart folder already exists")
            saved.views.append(body)
            return _write_views(context, saved)

    @app.put(
        "/views", response_model=ViewsPayload, response_model_exclude_none=True,
        responses=error_response_models(400, 403),
    )
    def put_views(body: ViewsPayload, request: Request) -> ViewsRouteResponse:
        context = get_request_context(request)
        if denied := _validate_share(request, context, body):
            return denied
        with context.workspace.views_write_lock():
            return _write_views(context, body)
