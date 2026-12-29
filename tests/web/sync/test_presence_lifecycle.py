import asyncio
import json
import threading
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from fastapi import FastAPI
from httpx import AsyncClient

from lenslet.server import BrowseAppOptions, LocalAppOptions, create_app, create_app_from_datasets
from lenslet.web.auth import (
    READ_ONLY_MUTATION_POLICY,
    MutationPolicy,
    mutation_denial_payload,
    trusted_local_mutation_policy,
    trusted_write_origins_for_host,
)
from lenslet.web.context import get_app_runtime, replace_app_runtime
from lenslet.web.presence_runtime import run_presence_prune_cycle
from lenslet.web.runtime import AppRuntime
from lenslet.web.sync.events import EventBroker
from lenslet.web.sync.presence import (
    PresenceCount,
    PresenceLeaseError,
    PresenceMetrics,
    PresenceScopeError,
    PresenceTracker,
)
from tests.helpers import LOCAL_ORIGIN, app_client, local_client, make_image


def _trusted_policy() -> MutationPolicy:
    return trusted_local_mutation_policy(trusted_write_origins_for_host("127.0.0.1", 7070))


def _latest_presence_for_gallery(records: list[dict], gallery_id: str) -> dict | None:
    for record in reversed(records):
        data = record.get("data") or {}
        if record.get("event") == "presence" and data.get("gallery_id") == gallery_id:
            return data
    return None


class _FakeClock:
    def __init__(self, start: float = 1_000.0) -> None:
        self.current = start

    def monotonic(self) -> float:
        return self.current

    def advance(self, delta: float) -> None:
        self.current += delta


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> _FakeClock:
    # Control lease expiry without freezing asyncio's own monotonic clock.
    clock = _FakeClock()
    monkeypatch.setattr("lenslet.web.sync.presence.time", clock)
    return clock


async def _presence(
    client: AsyncClient, action: str, *, status: int = 200, **body: str,
) -> dict[str, Any]:
    response = await client.post(f"/presence/{action}", json=body)
    assert response.status_code == status, response.text
    return response.json()


def _build_test_app(
    root: Path,
    *,
    presence_view_ttl: float = 1.0,
    presence_edit_ttl: float = 1.0,
    presence_prune_interval: float = 0.2,
) -> FastAPI:
    make_image(root / "sample.jpg")
    return create_app(
        str(root),
        options=LocalAppOptions(
            browse=BrowseAppOptions(
                presence_view_ttl=presence_view_ttl,
                presence_edit_ttl=presence_edit_ttl,
                presence_prune_interval=presence_prune_interval,
            ),
            trusted_write_origins=(LOCAL_ORIGIN,),
        ),
    )


def test_presence_tracker_invariants_and_idempotence() -> None:
    tracker = PresenceTracker(view_ttl=30.0, edit_ttl=30.0)

    lease_1, counts = tracker.join("/animals", "client-a")
    assert lease_1
    assert any(c.gallery_id == "/animals" and c.viewing == 1 and c.editing == 0 for c in counts)

    same_lease, counts = tracker.join("/animals", "client-a", lease_id=lease_1)
    assert same_lease == lease_1
    assert any(c.gallery_id == "/animals" and c.viewing == 1 and c.editing == 0 for c in counts)

    counts = tracker.move("/animals", "/animals/cats", "client-a", lease_1)
    assert any(c.gallery_id == "/animals" and c.viewing == 0 for c in counts)
    assert any(c.gallery_id == "/animals/cats" and c.viewing == 1 for c in counts)

    replay_counts = tracker.move("/animals", "/animals/cats", "client-a", lease_1)
    assert any(c.gallery_id == "/animals/cats" and c.viewing == 1 for c in replay_counts)

    removed, leave_counts = tracker.leave("/animals/cats", "client-a", lease_1)
    assert removed is True
    assert any(c.gallery_id == "/animals/cats" and c.viewing == 0 for c in leave_counts)

    removed_again, leave_counts_again = tracker.leave("/animals/cats", "client-a", lease_1)
    assert removed_again is False
    assert any(c.gallery_id == "/animals/cats" and c.viewing == 0 for c in leave_counts_again)

    state = tracker.debug_state()
    assert not state["leases"]

    lease_2, _ = tracker.join("/dogs", "client-b")
    with pytest.raises(PresenceLeaseError):
        tracker.move("/dogs", "/cats", "client-b", lease_1)
    with pytest.raises(PresenceScopeError):
        tracker.move("/wrong", "/cats", "client-b", lease_2)


def _fresh_runtime(app: FastAPI, ttl: float) -> AppRuntime:
    return replace(
        get_app_runtime(app),
        broker=EventBroker(buffer_size=8),
        presence=PresenceTracker(view_ttl=ttl, edit_ttl=ttl),
        presence_metrics=PresenceMetrics(),
    )


@pytest.mark.anyio
async def test_presence_routes_use_current_runtime_after_context_swap(tmp_path: Path) -> None:
    app = _build_test_app(tmp_path, presence_view_ttl=30.0, presence_edit_ttl=30.0)
    old_broker = get_app_runtime(app).broker
    new_runtime = _fresh_runtime(app, ttl=30)
    replace_app_runtime(app, new_runtime)

    async with local_client(app, lifespan=False) as client:
        response = await client.post("/presence/join", json={"gallery_id": "/sample.jpg"})
        assert response.status_code == 200

    assert old_broker.replay(0) == []
    records = new_runtime.broker.replay(0)
    assert _latest_presence_for_gallery(records, "/sample.jpg") == {
        "gallery_id": "/sample.jpg",
        "viewing": 1,
        "editing": 0,
    }


@pytest.mark.anyio
async def test_presence_prune_loop_uses_current_runtime_after_context_swap(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, clock: _FakeClock,
) -> None:
    app = _build_test_app(
        tmp_path,
        presence_view_ttl=0.08,
        presence_edit_ttl=0.08,
        presence_prune_interval=0.01,
    )
    old_broker = get_app_runtime(app).broker
    new_runtime = _fresh_runtime(app, ttl=0.08)
    seen = asyncio.Event()
    expired = asyncio.Event()
    snapshot = new_runtime.presence.snapshot_counts

    def observe_counts() -> dict[str, PresenceCount]:
        counts = snapshot()
        if "/after-swap" in counts:
            seen.set()
        elif seen.is_set():
            expired.set()
        return counts

    monkeypatch.setattr(new_runtime.presence, "snapshot_counts", observe_counts)
    async with local_client(app) as client:
        replace_app_runtime(app, new_runtime)

        response = await client.post("/presence/join", json={"gallery_id": "/after-swap"})
        assert response.status_code == 200

        await asyncio.wait_for(seen.wait(), timeout=1)
        assert _latest_presence_for_gallery(new_runtime.broker.replay(0), "/after-swap") == {
            "gallery_id": "/after-swap",
            "viewing": 1,
            "editing": 0,
        }

        clock.advance(0.1)
        await asyncio.wait_for(expired.wait(), timeout=1)

    assert old_broker.replay(0) == []
    assert _latest_presence_for_gallery(new_runtime.broker.replay(0), "/after-swap") == {
        "gallery_id": "/after-swap",
        "viewing": 0,
        "editing": 0,
    }


def test_event_broker_replay_latest_event_returns_empty_without_replay_miss() -> None:
    broker = EventBroker(buffer_size=8)
    assert broker.replay(0) == []

    first_id = broker.publish("presence", {"gallery_id": "/room", "viewing": 1, "editing": 0})
    second_id = broker.publish("presence", {"gallery_id": "/room", "viewing": 0, "editing": 0})
    assert first_id < second_id

    miss_before = broker.diagnostics()["replay_miss_total"]
    assert broker.replay(second_id) == []
    assert broker.diagnostics()["replay_miss_total"] == miss_before

    replay = broker.replay(first_id)
    assert len(replay) == 1
    assert replay[0].get("id") == second_id


@pytest.mark.anyio
async def test_presence_lifecycle_routes(tmp_path: Path) -> None:
    async with local_client(_build_test_app(tmp_path)) as client:
        join = await _presence(client, "join", gallery_id="/animals")
        lease = join["lease_id"]
        assert join["gallery_id"] == "/animals"
        assert join["viewing"] == 1
        assert join["editing"] == 0

        retry = await _presence(client, "join", gallery_id="/animals", lease_id=lease)
        assert retry["lease_id"] == lease
        assert retry["client_id"] == join["client_id"]
        assert retry["viewing"] == 1

        moved = await _presence(
            client, "move", from_gallery_id="/animals", to_gallery_id="/animals/cats", lease_id=lease,
        )
        assert moved["from_scope"]["gallery_id"] == "/animals"
        assert moved["from_scope"]["viewing"] == 0
        assert moved["to_scope"]["gallery_id"] == "/animals/cats"
        assert moved["to_scope"]["viewing"] == 1

        bad_move = await _presence(
            client, "move", status=409, from_gallery_id="/animals/cats",
            to_gallery_id="/animals/dogs", lease_id="bad-lease",
        )
        assert bad_move["error"] == "invalid_lease"
        bad_leave = await _presence(
            client, "leave", status=409, gallery_id="/animals/cats", lease_id="bad-lease",
        )
        assert bad_leave["error"] == "invalid_lease"

        leave = await _presence(client, "leave", gallery_id="/animals/cats", lease_id=lease)
        assert leave["removed"] is True
        assert leave["viewing"] == 0
        again = await _presence(client, "leave", gallery_id="/animals/cats", lease_id=lease)
        assert again["removed"] is False


@pytest.mark.anyio
async def test_tabs_share_one_viewer_per_folder_but_move_and_leave_independently(
    tmp_path: Path,
) -> None:
    app = _build_test_app(tmp_path, presence_view_ttl=30)

    async with local_client(app) as client:
        first = await _presence(client, "join", gallery_id="/one")
        second = await _presence(client, "join", gallery_id="/one")
        assert first["client_id"] == second["client_id"]
        assert first["lease_id"] != second["lease_id"]
        assert first["viewing"] == second["viewing"] == 1

        moved = await _presence(
            client, "move", from_gallery_id="/one", to_gallery_id="/two", lease_id=second["lease_id"],
        )
        assert moved["from_scope"]["viewing"] == moved["to_scope"]["viewing"] == 1
        for gallery, tab in (("/one", first), ("/two", second)):
            renewed = await _presence(client, "join", gallery_id=gallery, lease_id=tab["lease_id"])
            assert renewed["lease_id"] == tab["lease_id"]
            assert renewed["viewing"] == 1

        runtime = get_app_runtime(app)
        assert runtime.presence.diagnostics()["active_clients"] == 1
        assert runtime.presence.diagnostics()["active_scopes"] == 2
        for gallery, tab in (("/two", second), ("/one", first)):
            leave = await _presence(client, "leave", gallery_id=gallery, lease_id=tab["lease_id"])
            assert leave["viewing"] == 0
            assert _latest_presence_for_gallery(runtime.broker.replay(0), gallery)["viewing"] == 0
        assert runtime.presence.snapshot_counts() == {}
        assert runtime.presence_metrics.snapshot()["invalid_lease_total"] == 0


def test_expired_or_foreign_leases_cannot_remove_another_tab(clock: _FakeClock) -> None:
    tracker = PresenceTracker(view_ttl=10, edit_ttl=5)
    stale, _ = tracker.join("/one", "a")
    active, _ = tracker.join("/one", "a")
    tracker.touch_edit("/one", "a", stale)
    tracker.touch_edit("/one", "a", active)
    assert tracker.snapshot_counts()["/one"].editing == 1
    clock.advance(7)
    tracker.join("/one", "a", active)
    other, _ = tracker.join("/one", "b")
    clock.advance(4)
    current = tracker.snapshot_counts()["/one"]
    assert current.viewing == 2 and current.editing == 0
    assert tracker.diagnostics()["stale_pruned_total"] == 1
    for client_id, invalid in (("a", stale), ("a", other), ("b", active)):
        with pytest.raises(PresenceLeaseError):
            tracker.join("/one", client_id, invalid)
        with pytest.raises(PresenceLeaseError):
            tracker.leave("/one", client_id, invalid)
    assert tracker.snapshot_counts()["/one"].viewing == 2
    tracker.leave("/one", "b", other)
    assert tracker.snapshot_counts()["/one"].viewing == 1
    clock.advance(7)
    assert tracker.snapshot_counts() == {}


@pytest.mark.parametrize("moved", [False, True])
@pytest.mark.anyio
async def test_page_exit_during_gallery_move(tmp_path: Path, moved: bool) -> None:
    app = _build_test_app(tmp_path)

    async with local_client(app) as client:
        join = await _presence(client, "join", gallery_id="/one")
        lease = join["lease_id"]
        move = {"from_gallery_id": "/one", "to_gallery_id": "/two", "lease_id": lease}
        if moved:
            await _presence(client, "move", **move)

        leave = {"gallery_id": "/one", "pending_gallery_id": "/two", "lease_id": lease}
        unrelated = {**leave, "gallery_id": "/other", "pending_gallery_id": "/third"}
        rejected = await _presence(client, "leave", status=409, **unrelated)
        assert rejected["error"] == "scope_mismatch"
        response = await _presence(client, "leave", **leave)
        assert response["removed"] is True
        if not moved:
            late = await _presence(client, "move", status=409, **move)
            assert late["error"] == "invalid_lease"
        assert get_app_runtime(app).presence.snapshot_counts() == {}


def _json_response_schema_ref(operation: dict, status_code: str) -> str:
    return operation["responses"][status_code]["content"]["application/json"]["schema"]["$ref"]


def test_presence_routes_publish_modeled_openapi_contracts(tmp_path: Path) -> None:
    paths = _build_test_app(tmp_path).openapi()["paths"]
    for action, model in (
        ("join", "PresenceSessionResponse"),
        ("move", "PresenceMoveResponse"),
        ("leave", "PresenceLeaveResponse"),
    ):
        operation = paths[f"/presence/{action}"]["post"]
        assert _json_response_schema_ref(operation, "200") == f"#/components/schemas/{model}"
        assert _json_response_schema_ref(operation, "403") == "#/components/schemas/ErrorResponse"
        conflicts = json.dumps(operation["responses"]["409"])
        assert "PresenceInvalidLeaseResponse" in conflicts
        if action != "join":
            assert "PresenceScopeMismatchResponse" in conflicts


@pytest.mark.anyio
async def test_presence_mutations_follow_read_only_workspace_policy(tmp_path: Path) -> None:
    app = create_app_from_datasets({"demo": [str(tmp_path / "sample.jpg")]})
    async with local_client(app) as client:
        for action, body in (
            ("join", {"gallery_id": "/animals"}),
            ("move", {
                "from_gallery_id": "/animals", "to_gallery_id": "/animals/cats", "lease_id": "lease",
            }),
            ("leave", {"gallery_id": "/animals", "lease_id": "lease"}),
        ):
            denial = await _presence(client, action, status=403, **body)
            assert denial == mutation_denial_payload(READ_ONLY_MUTATION_POLICY)


@pytest.mark.anyio
async def test_presence_mutations_follow_origin_policy(tmp_path: Path) -> None:
    app = _build_test_app(tmp_path)
    async with app_client(app, base_url="https://public.trycloudflare.com") as client:
        join = await client.post(
            "/presence/join",
            headers={"Host": "localhost:7070"},
            json={"gallery_id": "/animals"},
        )

    assert join.status_code == 403
    assert join.json() == mutation_denial_payload(_trusted_policy())


@pytest.fixture
def short_lease_app(tmp_path: Path) -> FastAPI:
    return _build_test_app(
        tmp_path, presence_view_ttl=0.2, presence_edit_ttl=0.2, presence_prune_interval=0.1,
    )


def _prune_after(app: FastAPI, clock: _FakeClock, seconds: float) -> list[dict]:
    runtime = get_app_runtime(app)
    previous = runtime.presence.snapshot_counts()
    clock.advance(seconds)
    run_presence_prune_cycle(runtime.presence, runtime.broker, previous)
    return runtime.broker.replay(0)


@pytest.mark.anyio
async def test_presence_prune_loop_cleans_idle_sessions(
    short_lease_app: FastAPI, clock: _FakeClock,
) -> None:
    async with local_client(short_lease_app) as client:
        join = await _presence(client, "join", gallery_id="/idle")
        replay = _prune_after(short_lease_app, clock, 0.45)
        idle = _latest_presence_for_gallery(replay, "/idle")
        assert idle is not None
        assert idle["viewing"] == 0
        assert idle["editing"] == 0
        leave = await _presence(client, "leave", gallery_id="/idle", lease_id=join["lease_id"])
        assert leave["removed"] is False


def test_presence_tracker_race_move_leave_touch_is_consistent() -> None:
    tracker = PresenceTracker(view_ttl=30.0, edit_ttl=30.0)
    client_id = "race-client"
    initial_scope = "/race/a"
    alt_scope = "/race/b"
    lease_id, _ = tracker.join(initial_scope, client_id)

    lease_lock = threading.Lock()
    shared_lease = {"value": lease_id}
    start = threading.Barrier(3)
    failures: list[Exception] = []

    def read_lease() -> str:
        with lease_lock:
            return shared_lease["value"]

    def write_lease(next_lease: str) -> None:
        with lease_lock:
            shared_lease["value"] = next_lease

    def mover() -> None:
        current = initial_scope
        start.wait()
        for _ in range(160):
            lease = read_lease()
            target = alt_scope if current == initial_scope else initial_scope
            try:
                tracker.move(current, target, client_id, lease)
                current = target
            except PresenceLeaseError:
                next_lease, _ = tracker.join(current, client_id)
                write_lease(next_lease)
            except PresenceScopeError as exc:
                current = exc.actual_gallery_id
            except Exception as exc:  # pragma: no cover - defensive guard in race test
                failures.append(exc)
                return

    def toucher_and_leaver() -> None:
        current = initial_scope
        start.wait()
        for i in range(160):
            lease = read_lease()
            try:
                if i % 11 == 0:
                    removed, _ = tracker.leave(current, client_id, lease)
                    if removed:
                        next_lease, _ = tracker.join(current, client_id)
                        write_lease(next_lease)
                elif i % 2 == 0:
                    _, _ = tracker.touch_view(current, client_id, lease_id=lease)
                else:
                    _, _ = tracker.touch_edit(current, client_id, lease_id=lease)
            except PresenceLeaseError:
                next_lease, _ = tracker.join(current, client_id)
                write_lease(next_lease)
            except PresenceScopeError as exc:
                current = exc.actual_gallery_id
            except Exception as exc:  # pragma: no cover - defensive guard in race test
                failures.append(exc)
                return

    t1 = threading.Thread(target=mover, daemon=True)
    t2 = threading.Thread(target=toucher_and_leaver, daemon=True)
    t1.start()
    t2.start()
    start.wait()
    t1.join()
    t2.join()

    assert not failures

    snapshot = tracker.snapshot_counts()
    for count in snapshot.values():
        assert count.viewing >= 0
        assert count.editing >= 0

    leases = tracker.debug_state()["leases"]
    assert all(session["client_id"] == client_id for session in leases.values())
    assert set(snapshot) == {session["gallery_id"] for session in leases.values()}
    assert all(count.viewing == 1 and count.editing <= 1 for count in snapshot.values())
    for lease, session in leases.items():
        removed, _ = tracker.leave(session["gallery_id"], client_id, lease)
        assert removed
    assert not tracker.snapshot_counts()


@pytest.mark.anyio
async def test_presence_diagnostics_counters(tmp_path: Path) -> None:
    app = _build_test_app(tmp_path)
    async with local_client(app) as client:
        join = await _presence(client, "join", gallery_id="/diag")
        bad_move = await _presence(
            client, "move", status=409, from_gallery_id="/diag",
            to_gallery_id="/diag/sub", lease_id="bad-lease",
        )
        assert bad_move["error"] == "invalid_lease"

        broker = get_app_runtime(app).broker
        for i in range(620):
            broker.publish("item-updated", {"path": f"/bulk/{i}.jpg", "version": i + 1})
        _ = broker.replay(1)

        diag = await client.get("/presence/diagnostics")
        assert diag.status_code == 200
        payload = diag.json()
        assert payload["active_clients"] >= 1
        assert payload["active_scopes"] >= 1
        assert payload["invalid_lease_total"] >= 1
        assert payload["replay_miss_total"] >= 1
        assert payload["replay_buffer_capacity"] >= payload["replay_buffer_size"] >= 1

        health = await client.get("/health")
        assert health.status_code == 200
        health_presence = health.json().get("presence", {})
        assert health_presence.get("invalid_lease_total", 0) >= 1
        assert health_presence.get("replay_miss_total", 0) >= 1
        assert "lifecycle_v2_enabled" not in health_presence

        await _presence(client, "leave", gallery_id="/diag", lease_id=join["lease_id"])


@pytest.mark.anyio
async def test_presence_multi_client_refresh_move_reconnect_convergence(
    short_lease_app: FastAPI, clock: _FakeClock,
) -> None:
    async with (
        local_client(short_lease_app) as client,
        local_client(short_lease_app, lifespan=False) as peer,
    ):
        first = await _presence(client, "join", gallery_id="/room")
        second = await _presence(peer, "join", gallery_id="/room")
        assert second["client_id"] != first["client_id"]
        assert second["viewing"] == 2

        refresh = await _presence(client, "join", gallery_id="/room")
        assert refresh["client_id"] == first["client_id"]
        assert refresh["lease_id"] != first["lease_id"]
        assert refresh["viewing"] == 2

        lease = second["lease_id"]
        move = await _presence(
            peer, "move", from_gallery_id="/room", to_gallery_id="/room/sub", lease_id=lease,
        )
        assert move["from_scope"]["viewing"] == 1
        assert move["to_scope"]["viewing"] == 1

        reconnect = await _presence(peer, "join", gallery_id="/room/sub", lease_id=lease)
        assert reconnect["viewing"] == 1
        leave = await _presence(peer, "leave", gallery_id="/room/sub", lease_id=lease)
        assert leave["removed"] is True
        assert leave["viewing"] == 0

        replay = _prune_after(short_lease_app, clock, 0.55)
        for gallery in ("/room", "/room/sub"):
            presence = _latest_presence_for_gallery(replay, gallery)
            assert presence is not None
            assert presence["viewing"] == 0

        diagnostics = await client.get("/presence/diagnostics")
        assert diagnostics.status_code == 200
        assert diagnostics.json()["active_clients"] == 0
        assert diagnostics.json()["stale_pruned_total"] >= 1
