from __future__ import annotations

import asyncio
import gc
import socket
from pathlib import Path
from weakref import ref

import httpx
import pytest
import uvicorn
from fastapi import Request

from lenslet.server import LocalAppOptions, create_app, create_app_from_datasets
from lenslet.web.context import get_app_context
from lenslet.web.serve import _BrowseServer
from lenslet.web.sync.events import EventBroker
from tests.helpers import LOCAL_ORIGIN, app_client, make_image


def test_replay_distinguishes_missing_history_from_unused_event_ids() -> None:
    broker = EventBroker(buffer_size=2)
    broker.set_next_id(30)
    first = broker.publish("views-updated", {"state": "current"})
    broker.cancel_reserved(broker.reserve())
    second = broker.publish("views-updated", {"state": "current"})
    assert [item["id"] for item in broker.replay(0)] == [first, second]

    third = broker.publish("views-updated", {"state": "current"})
    assert [item["id"] for item in broker.replay(first)] == [second, third]
    sync = [{"id": third, "event": "sync-required", "data": {"epoch": broker.epoch}}]
    assert broker.replay(first - 1) == sync
    assert broker.replay(third, epoch="previous-server") == sync
    assert broker.replay(third, epoch=broker.epoch) == []


@pytest.mark.anyio
async def test_slow_stream_reconnects_instead_of_silently_losing_edits() -> None:
    broker = EventBroker()
    broker.ensure_loop()
    slow = broker.register()
    count = slow.maxsize + 1
    for _ in range(count):
        broker.publish("views-updated", {"state": "current"})
    await asyncio.sleep(0)
    assert slow.get_nowait() is None
    assert broker.diagnostics()["connected_sse_clients"] == 0
    assert [record["id"] for record in broker.replay(0)] == list(range(1, count + 1))


@pytest.mark.anyio
async def test_idle_event_stream_connects_before_waiting_for_updates(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app = create_app_from_datasets({"demo": []})
    broker = get_app_context(app).runtime.broker

    async def disconnect_before_wait(_request: Request) -> bool:
        return True

    # End the streaming response at the first poll so ASGITransport can
    # return just the initial bytes, without waiting for a ping or a change.
    monkeypatch.setattr(Request, "is_disconnected", disconnect_before_wait)

    async with app_client(app) as client:
        idle = await client.get("/events")
        assert idle.status_code == 200
        assert idle.text == ": connected\n\n"
        event_id = broker.publish("table-source", {"state": "current"})
        replay = await client.get("/events", params={"last_event_id": event_id - 1})
        assert replay.text == f'event: table-source\nid: {event_id}\ndata: {{"state":"current"}}\n\n'
        resumed = await client.get("/events", headers={"Last-Event-ID": str(event_id)})
        assert resumed.text == idle.text
        assert broker.diagnostics()["connected_sse_clients"] == 0


@pytest.mark.anyio
async def test_refresh_and_shutdown_with_an_open_gallery_tab(tmp_path: Path) -> None:
    """An event stream outlives the index. Closing the client first can also hide a shutdown deadlock."""
    make_image(tmp_path / "first.jpg")
    app = create_app(str(tmp_path), options=LocalAppOptions(trusted_write_origins=(LOCAL_ORIGIN,)))
    broker = get_app_context(app).runtime.broker
    old_index = ref(get_app_context(app).storage)
    cache = get_app_context(app).recursive_browse_cache
    assert cache is not None

    async def check() -> None:
        server = _BrowseServer(uvicorn.Config(app, log_config=None, ws="none"))
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            url = f"http://127.0.0.1:{sock.getsockname()[1]}"
            serving = asyncio.create_task(server.serve(sockets=[sock]))
            try:
                while not server.started and not serving.done():
                    await asyncio.sleep(0.01)
                async with httpx.AsyncClient(base_url=url, trust_env=False) as client:
                    async with client.stream("GET", "/events") as response:
                        lines = response.aiter_lines()
                        assert await anext(lines) == ": connected"
                        assert broker.diagnostics()["connected_sse_clients"] == 1
                        make_image(tmp_path / "second.jpg")
                        (await client.post("/refresh", headers={"Origin": LOCAL_ORIGIN})).raise_for_status()
                        assert await anext(lines) == ""
                        assert await anext(lines) == "event: table-source"
                        assert (await anext(lines)).startswith("id: ")
                        assert (await anext(lines)).startswith("data: ")
                        gc.collect()
                        assert old_index() is None
                        assert get_app_context(app).recursive_browse_cache is cache
                        assert cache.save("/", "scan", "fresh", [], defer_persist=True)[1] == "queued"
                        server.should_exit = True
                        await asyncio.wait_for(asyncio.shield(serving), timeout=3)
                        assert [line async for line in lines] == [""]
            finally:
                server.should_exit = True
                await serving
        assert broker.diagnostics()["connected_sse_clients"] == 0

    await asyncio.wait_for(check(), timeout=10)
    assert cache.save("/", "scan", "late", [], defer_persist=True)[1] == "skipped"
