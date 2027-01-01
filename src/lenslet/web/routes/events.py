from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator

from fastapi import FastAPI, Request, Response
from fastapi.responses import StreamingResponse

from ..auth import request_can_mutate
from ..context import get_request_context
from ..models import SyncStatePayload
from ..request_headers import last_event_id_from_request
from ..sync.events import format_sse


def register_event_routes(app: FastAPI) -> None:
    @app.get("/sync/state", response_model=SyncStatePayload)
    def sync_state(request: Request, response: Response) -> SyncStatePayload:
        context = get_request_context(request)
        writer = context.runtime.label_writer
        writable = request_can_mutate(request, writes_enabled=context.workspace.can_write)
        response.headers["Cache-Control"] = "no-store"
        return SyncStatePayload.model_validate({
            **writer.status(),
            "restored_watermarks": writer.restored_watermarks if writable else (),
        })

    @app.get("/events")
    async def events(request: Request) -> StreamingResponse:
        # Only the broker lives across refreshes. Keeping a request snapshot
        # for the lifetime of the stream would pin an entire retired index.
        broker = get_request_context(request, detach=True).runtime.broker
        broker.ensure_loop()
        queue = broker.register()
        last_event_id = last_event_id_from_request(request)

        async def event_stream() -> AsyncIterator[str]:
            try:
                replayed_through = None
                for record in broker.replay(last_event_id, epoch=request.query_params.get("epoch")):
                    replayed_through = record["id"]
                    yield format_sse(record)
                if replayed_through is None:
                    # Browsers can wait for the first body bytes before onopen.
                    # Let idle clients reconcile immediately without an event.
                    yield ": connected\n\n"
                while True:
                    if await request.is_disconnected():
                        break
                    try:
                        record = await asyncio.wait_for(queue.get(), timeout=15)
                    except asyncio.TimeoutError:
                        yield ": ping\n\n"
                        continue
                    if record is None:
                        break
                    # A change between queue registration and replay can be in both.
                    if replayed_through is None or record["id"] > replayed_through:
                        yield format_sse(record)
            finally:
                broker.unregister(queue)

        response = StreamingResponse(event_stream(), media_type="text/event-stream")
        response.headers["Cache-Control"] = "no-cache"
        response.headers["Connection"] = "keep-alive"
        return response
