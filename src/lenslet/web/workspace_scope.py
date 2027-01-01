"""Keep requests from an open tab bound to the collection it loaded."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

from starlette.requests import Request
from starlette.responses import Response
from starlette.types import ASGIApp, Receive, Scope, Send

from ..storage.base import BrowseGenerationStorage
from ..workspace import Workspace
from .responses import error_response


def opaque_workspace_id(seed: str) -> str:
    return hashlib.sha256(seed.encode("utf-8")).hexdigest()[:24]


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


class WorkspaceScopeMiddleware:
    """Optional precondition for Lenslet clients, independent of write authorization."""

    def __init__(self, app: ASGIApp, workspace_id: str) -> None:
        self.app = app
        self.workspace_id = workspace_id

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http":
            request = Request(scope)
            expected = request.headers.get("x-lenslet-workspace")
            # Images, EventSource, downloads and sendBeacon cannot set custom headers.
            resource = request.query_params.get("lenslet_workspace")
            if (expected is not None and expected != self.workspace_id) or (
                resource is not None and resource != self.workspace_id
            ):
                response = _workspace_changed(request)
                await response(scope, receive, send)
                return
        await self.app(scope, receive, send)


def _workspace_changed(request: Request) -> Response:
    if request.url.path == "/events" and request.method == "GET":
        # EventSource does not expose HTTP error bodies or status codes.
        return Response("event: workspace-changed\ndata: {}\n\n", media_type="text/event-stream")
    return error_response(409, "workspace_changed", "A different workspace is open on this server.")
