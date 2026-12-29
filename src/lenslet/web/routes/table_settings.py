from __future__ import annotations

from threading import Lock

from fastapi import FastAPI, HTTPException, Request

from ...media_errors import RemoteMediaReadError
from ...storage.table.storage import TableStorage
from ..auth import request_can_switch_table_source
from ..context import get_request_context
from ..media import media_failure_to_http_error
from ..models import TableSourceColumnSwitchRequest, TableSourceColumnsPayload


def register_table_settings_routes(app: FastAPI) -> None:
    # Serialize competing changes and their resulting picker state.
    column_lock = Lock()

    @app.get("/table/source-columns", response_model=TableSourceColumnsPayload)
    def get_table_source_columns(request: Request) -> TableSourceColumnsPayload:
        storage = get_request_context(request).storage
        if not isinstance(storage, TableStorage):
            return TableSourceColumnsPayload(enabled=False)
        with column_lock:
            return TableSourceColumnsPayload.model_validate(storage.table_source_column_state(), from_attributes=True)

    @app.post("/table/source-column", response_model=TableSourceColumnsPayload)
    def switch_table_source_column(
        payload: TableSourceColumnSwitchRequest,
        request: Request,
    ) -> TableSourceColumnsPayload:
        context = get_request_context(request)
        storage = context.storage
        if not isinstance(storage, TableStorage):
            raise HTTPException(404, "table source switching is only available in table mode")
        if not request_can_switch_table_source(request, writes_enabled=context.workspace.can_write):
            raise HTTPException(403, "Only the gallery owner or an editor can change the image column.")
        with column_lock:
            previous = storage.browse_cache_signature()
            try:
                state = storage.switch_source_column(payload.source_column)
            except RemoteMediaReadError as exc:
                if exc.category == "permission":
                    raise HTTPException(403, "Access denied. Check permissions or choose another column.") from exc
                raise media_failure_to_http_error(exc) from exc
            except ValueError as exc:
                raise HTTPException(400, str(exc)) from exc
            if storage.browse_cache_signature() != previous:
                if context.recursive_browse_cache is not None:
                    context.recursive_browse_cache.invalidate_path("/")
                context.runtime.broker.publish("table-source", {"state": "current"})
        return TableSourceColumnsPayload.model_validate(state, from_attributes=True)
