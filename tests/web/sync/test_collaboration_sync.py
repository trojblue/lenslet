import asyncio
import threading
import time
from dataclasses import replace
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from httpx import AsyncClient, ASGITransport, Response
from PIL import Image
from pytest import MonkeyPatch

from lenslet.server import (
    BrowseAppOptions, LocalAppOptions, TableAppOptions, create_app, create_app_from_datasets, create_app_from_table,
)
from lenslet.web.app.shared import runtime_for_workspace
from lenslet.web.auth import (
    MutationPolicy,
    READ_ONLY_MUTATION_POLICY,
    mutation_denial_payload,
    trusted_local_mutation_policy,
    trusted_write_origins_for_host,
)
from lenslet.web.context import get_app_context, get_app_runtime, set_app_context
from lenslet.web.lifecycle import register_lifecycle_handlers
from lenslet.web.models import SidecarPatch
import lenslet.web.routes.items as item_routes
from lenslet.workspace import Workspace

LOCAL_ORIGIN = "http://localhost:7070"


def _trusted_policy() -> MutationPolicy:
    return trusted_local_mutation_policy(trusted_write_origins_for_host("127.0.0.1", 7070))


def _origin_headers(extra: dict[str, str] | None = None) -> dict[str, str]:
    headers = {"Origin": LOCAL_ORIGIN}
    if extra:
        headers.update(extra)
    return headers


def _trusted_app(root: Path):
    return create_app(str(root), options=LocalAppOptions(trusted_write_origins=(LOCAL_ORIGIN,)))


def _make_image(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (8, 6), color=(20, 40, 60)).save(path, format="JPEG")


def test_patch_requires_idempotency_and_base_version(tmp_path: Path) -> None:
    image_path = tmp_path / "sample.jpg"
    _make_image(image_path)

    app = _trusted_app(tmp_path)

    async def _run(path: str) -> None:
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url=LOCAL_ORIGIN) as client:
            resp = await client.patch(
                "/item",
                params={"path": path},
                headers=_origin_headers(),
                json={"base_version": 1},
            )
            assert resp.status_code == 400

            resp = await client.patch(
                "/item",
                params={"path": path},
                headers=_origin_headers({"Idempotency-Key": "idem-test"}),
                json={},
            )
            assert resp.status_code == 400
            body = resp.json()
            assert body.get("error") == "missing_base_version"

    asyncio.run(_run("/sample.jpg"))


def test_item_mutations_publish_modeled_openapi_contracts(tmp_path: Path) -> None:
    _make_image(tmp_path / "sample.jpg")
    schema = _trusted_app(tmp_path).openapi()

    put_responses = schema["paths"]["/item"]["put"]["responses"]
    patch_responses = schema["paths"]["/item"]["patch"]["responses"]

    assert put_responses["200"]["content"]["application/json"]["schema"]["$ref"].endswith("/Sidecar")
    assert patch_responses["200"]["content"]["application/json"]["schema"]["$ref"].endswith(
        "/SidecarMutationResponse",
    )
    assert patch_responses["409"]["content"]["application/json"]["schema"]["$ref"].endswith(
        "/SidecarConflictResponse",
    )
    assert put_responses["409"] == patch_responses["409"]
    assert put_responses["403"]["content"]["application/json"]["schema"]["$ref"].endswith("/ErrorResponse")
    assert patch_responses["500"]["content"]["application/json"]["schema"]["$ref"].endswith("/ErrorResponse")


def test_read_only_workspace_rejects_item_mutations(tmp_path: Path) -> None:
    image_path = tmp_path / "sample.jpg"
    _make_image(image_path)

    for app, path in (
        (create_app_from_datasets({"demo": [str(image_path)]}), "/demo/sample.jpg"),
        (
            create_app_from_table(
                [{"path": "/gallery/sample.jpg", "source": str(image_path)}],
            ),
            "/gallery/sample.jpg",
        ),
    ):
        client = TestClient(app)
        put_response = client.put(
            "/item",
            params={"path": path},
            json={"tags": [], "notes": "blocked", "star": 1},
        )
        assert put_response.status_code == 403
        assert put_response.json() == mutation_denial_payload(READ_ONLY_MUTATION_POLICY)

        patch_response = client.patch(
            "/item",
            params={"path": path},
            headers={"Idempotency-Key": "readonly"},
            json={"base_version": 1, "set_notes": "blocked"},
        )
        assert patch_response.status_code == 403
        assert patch_response.json() == mutation_denial_payload(READ_ONLY_MUTATION_POLICY)


def test_read_only_workspace_rejects_view_mutations(tmp_path: Path) -> None:
    image_path = tmp_path / "sample.jpg"
    _make_image(image_path)

    payload = {
        "version": 1,
        "views": [
            {
                "id": "demo",
                "name": "Demo",
                "pool": {"kind": "folder", "path": "/"},
                "view": {"filters": {"and": []}, "sort": {"kind": "builtin", "key": "added", "dir": "desc"}},
            }
        ],
    }

    for app in (
        create_app_from_datasets({"demo": [str(image_path)]}),
        create_app_from_table([{"path": "/gallery/sample.jpg", "source": str(image_path)}]),
    ):
        client = TestClient(app)
        response = client.put("/views", json=payload)
        assert response.status_code == 403
        assert response.json() == mutation_denial_payload(READ_ONLY_MUTATION_POLICY)


def test_patch_idempotency_and_conflict(tmp_path: Path) -> None:
    image_path = tmp_path / "sample.jpg"
    _make_image(image_path)
    app = _trusted_app(tmp_path)

    async def _run() -> None:
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url=LOCAL_ORIGIN) as client:
            base = await client.get("/item", params={"path": "/sample.jpg"})
            assert base.status_code == 200
            base_version = base.json().get("version", 1)

            headers = _origin_headers({"Idempotency-Key": "idem-1", "If-Match": str(base_version)})
            body = {"base_version": base_version, "set_notes": "hello"}
            first = await client.patch("/item", params={"path": "/sample.jpg"}, headers=headers, json=body)
            assert first.status_code == 200
            first_payload = first.json()
            assert first_payload["mutation_id"] == "idem-1"
            assert first_payload["sidecar"]["notes"] == "hello"
            assert first_payload["persistence"] == "pending"
            assert first_payload["accepted_event"]["boot_epoch"]
            assert (
                first_payload["accepted_event"]["event_id"]
                > first_payload["durable_watermark"]["event_id"]
            )

            sync_state = await client.get("/sync/state")
            assert sync_state.status_code == 200
            assert sync_state.json()["boot_epoch"] == first_payload["accepted_event"]["boot_epoch"]
            assert sync_state.json()["pending_count"] == 1

            second = await client.patch("/item", params={"path": "/sample.jpg"}, headers=headers, json=body)
            assert second.status_code == 200
            assert second.json() == first_payload

            latest = await client.get("/item", params={"path": "/sample.jpg"})
            assert latest.status_code == 200
            assert latest.json()["version"] == base_version + 1
            window = await client.post(
                "/folders/query",
                headers={"X-Lenslet-Client-Session": "reviewer", "X-Lenslet-Query-Revision": "1"},
                json={"path": "/", "recursive": True, "limit": 1},
            )
            assert window.status_code == 200, window.text
            row = window.json()["items"][0]
            assert (row["path"], row["notes"], row["version"]) == ("/sample.jpg", "hello", base_version + 1)

            conflict_headers = _origin_headers({"Idempotency-Key": "idem-2", "If-Match": str(base_version)})
            conflict_body = {"base_version": base_version, "set_star": 3}
            conflict = await client.patch(
                "/item",
                params={"path": "/sample.jpg"},
                headers=conflict_headers,
                json=conflict_body,
            )
            assert conflict.status_code == 409
            payload = conflict.json()
            assert payload.get("error") == "version_conflict"
            assert payload["current"]["version"] == base_version + 1

    asyncio.run(_run())


def test_conditional_replacement_preserves_a_peers_newer_annotations(tmp_path: Path) -> None:
    _make_image(tmp_path / "sample.jpg")
    app = _trusted_app(tmp_path)

    async def run() -> None:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url=LOCAL_ORIGIN, headers=_origin_headers(),
        ) as client:
            url = "/item?path=/sample.jpg"
            original = (await client.get(url)).json()
            stale = original["version"]
            saved = await client.patch(
                url,
                headers={"Idempotency-Key": "peer"},
                json={"base_version": stale, "set_notes": "peer", "add_tags": ["reviewed"]},
            )
            current = saved.json()["sidecar"]
            for headers, body in [
                ({"If-Match": str(stale)}, {"star": 4}),
                ({}, {**original, "star": 4}),
            ]:
                conflict = await client.put(url, headers=headers, json=body)
                assert conflict.status_code == 409
                assert conflict.json() == {"error": "version_conflict", "current": current}
            assert (await client.get(url)).json() == current
            assert get_app_runtime(app).label_writer.status()["pending_count"] == 1
            mismatch = await client.put(url, headers={"If-Match": str(stale)}, json=current)
            assert mismatch.status_code == 400
            updated = await client.put(url, json={**current, "star": 4})
            assert updated.status_code == 200
            assert updated.json()["star"] == 4
            assert updated.json()["tags"] == ["reviewed"]
            assert updated.json()["notes"] == "peer"

    asyncio.run(run())


def test_noop_patch_never_claims_pending_sidecar_is_saved(tmp_path: Path) -> None:
    _make_image(tmp_path / "sample.jpg")
    app = _trusted_app(tmp_path)
    client = TestClient(app, base_url=LOCAL_ORIGIN)
    base_version = client.get("/item", params={"path": "/sample.jpg"}).json()["version"]
    first = client.patch(
        "/item",
        params={"path": "/sample.jpg"},
        headers=_origin_headers({"Idempotency-Key": "idem-change", "If-Match": str(base_version)}),
        json={"base_version": base_version, "set_notes": "pending"},
    )
    assert first.status_code == 200

    def repeat() -> Response:
        return client.patch(
            "/item",
            params={"path": "/sample.jpg"},
            headers=_origin_headers(
                {"Idempotency-Key": "idem-noop-pending", "If-Match": str(base_version + 1)}
            ),
            json={"set_notes": "pending", "set_tags": ["temporary"], "remove_tags": ["temporary"]},
        )

    noop = repeat()
    assert noop.status_code == 200
    assert noop.json().get("accepted_event") is None
    assert noop.json()["persistence"] == "pending"
    assert noop.json()["sidecar"]["version"] == base_version + 1

    get_app_runtime(app).label_writer.flush_all()
    replay = repeat().json()
    assert replay["persistence"] == "saved"
    assert replay["sidecar"] == noop.json()["sidecar"]
    saved_noop = client.patch(
        "/item",
        params={"path": "/sample.jpg"},
        headers=_origin_headers(
            {"Idempotency-Key": "idem-noop-saved", "If-Match": str(base_version + 1)}
        ),
        json={"base_version": base_version + 1, "set_notes": "pending"},
    )
    assert saved_noop.status_code == 200
    assert saved_noop.json()["persistence"] == "saved"


def test_overlapping_retries_share_one_patch_result(tmp_path: Path, monkeypatch: MonkeyPatch) -> None:
    _make_image(tmp_path / "sample.jpg")
    app = _trusted_app(tmp_path)
    ready = threading.Barrier(2)
    resolve = item_routes._resolve_item_version

    def overlap(body: SidecarPatch, header: str | None) -> tuple[int | None, item_routes.VersionError | None]:
        result = resolve(body, header)
        ready.wait(timeout=5)
        return result

    async def run() -> None:
        async with AsyncClient(transport=ASGITransport(app=app), base_url=LOCAL_ORIGIN) as client:
            url = "/item?path=/sample.jpg"
            headers = _origin_headers({"Idempotency-Key": "overlap"})
            version = (await client.get(url)).json()["version"]
            body = {"base_version": version, "set_notes": "one edit", "set_star": 4}
            with monkeypatch.context() as patch:
                patch.setattr(item_routes, "_resolve_item_version", overlap)
                first, retry = await asyncio.gather(
                    client.patch(url, headers=headers, json=body),
                    client.patch(
                        url,
                        headers={**headers, "If-Match": str(version)},
                        json={"set_star": 4, "set_notes": "one edit"},
                    ),
                )
            assert first.status_code == retry.status_code == 200
            assert first.json() == retry.json()
            assert (await client.patch(url, headers=headers, json=body)).json() == first.json()
            assert (await client.get(url)).json()["version"] == version + 1
            assert get_app_runtime(app).label_writer.status()["pending_count"] == 1

    asyncio.run(run())


def test_delayed_response_cannot_overwrite_durable_idempotency_result(
    tmp_path: Path,
    monkeypatch,
) -> None:
    _make_image(tmp_path / "sample.jpg")
    app = _trusted_app(tmp_path)
    with TestClient(app, base_url=LOCAL_ORIGIN) as client:
        runtime = get_app_runtime(app)
        original_publish = runtime.broker.publish_reserved
        publication_waiting = threading.Event()
        release_publication = threading.Event()

        def delayed_publish(event_id, event, data) -> None:
            if event == "item-updated":
                publication_waiting.set()
                assert release_publication.wait(timeout=2.0)
            original_publish(event_id, event, data)

        monkeypatch.setattr(runtime.broker, "publish_reserved", delayed_publish)
        base_version = client.get("/item", params={"path": "/sample.jpg"}).json()["version"]
        headers = _origin_headers(
            {"Idempotency-Key": "idem-delayed-response", "If-Match": str(base_version)}
        )
        body = {"base_version": base_version, "set_notes": "durable-before-response"}
        response: list = []
        thread = threading.Thread(
            target=lambda: response.append(
                client.patch("/item", params={"path": "/sample.jpg"}, headers=headers, json=body)
            ),
            daemon=True,
        )
        thread.start()
        assert publication_waiting.wait(timeout=1.0)
        deadline = time.monotonic() + 2.0
        while runtime.label_writer.status()["state"] != "saved" and time.monotonic() < deadline:
            time.sleep(0.01)
        assert runtime.label_writer.status()["state"] == "saved"
        release_publication.set()
        thread.join(timeout=1.0)
        assert response and response[0].json()["persistence"] == "pending"

        replay = client.patch(
            "/item",
            params={"path": "/sample.jpg"},
            headers=headers,
            json=body,
        )
        assert replay.status_code == 200
        assert replay.json()["persistence"] == "saved"
        assert replay.json()["durable_watermark"] == replay.json()["accepted_event"]


def test_mutation_waiting_across_context_swap_is_rejected(tmp_path: Path, monkeypatch) -> None:
    _make_image(tmp_path / "sample.jpg")
    app = _trusted_app(tmp_path)
    context = get_app_context(app)
    client = TestClient(app, base_url=LOCAL_ORIGIN)
    base_version = client.get("/item", params={"path": "/sample.jpg"}).json()["version"]
    bound = threading.Event()
    original_get_request_context = item_routes.get_request_context

    def signal_bound(request):
        request_context = original_get_request_context(request)
        bound.set()
        return request_context

    monkeypatch.setattr(item_routes, "get_request_context", signal_bound)
    response: list = []
    context.runtime.sidecar_lock.acquire()
    try:
        thread = threading.Thread(
            target=lambda: response.append(
                client.patch(
                    "/item",
                    params={"path": "/sample.jpg"},
                    headers=_origin_headers(
                        {"Idempotency-Key": "idem-stale-context", "If-Match": str(base_version)}
                    ),
                    json={"base_version": base_version, "set_notes": "must-not-commit"},
                )
            ),
            daemon=True,
        )
        thread.start()
        assert bound.wait(timeout=1.0)
        set_app_context(app, replace(context))
    finally:
        context.runtime.sidecar_lock.release()
    thread.join(timeout=1.0)

    assert response and response[0].status_code == 503
    assert response[0].json()["error"] == "application_context_changed"
    assert context.storage.get_sidecar_readonly("/sample.jpg")["notes"] == ""


def test_sse_replay_last_event_id(tmp_path: Path) -> None:
    image_path = tmp_path / "sample.jpg"
    _make_image(image_path)
    app = _trusted_app(tmp_path)

    async def _run() -> None:
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url=LOCAL_ORIGIN) as client:
            base = await client.get("/item", params={"path": "/sample.jpg"})
            base_version = base.json().get("version", 1)

            await client.patch(
                "/item",
                params={"path": "/sample.jpg"},
                headers=_origin_headers({"Idempotency-Key": "idem-a", "If-Match": str(base_version)}),
                json={"base_version": base_version, "set_notes": "first"},
            )

            broker = get_app_runtime(app).broker
            replay = broker.replay(0)
            assert replay
            event1_id = replay[-1].get("id")
            assert replay[-1].get("event") == "item-updated"
            assert replay[-1]["data"]["mutation_id"] == "idem-a"
            assert replay[-1]["data"]["changed_fields"] == ["notes"]
            assert isinstance(event1_id, int)

            base2 = await client.get("/item", params={"path": "/sample.jpg"})
            base_version2 = base2.json().get("version", 1)
            await client.patch(
                "/item",
                params={"path": "/sample.jpg"},
                headers=_origin_headers({"Idempotency-Key": "idem-b", "If-Match": str(base_version2)}),
                json={"base_version": base_version2, "set_notes": "second"},
            )

            replay2 = broker.replay(event1_id)
            assert replay2
            assert replay2[-1].get("event") == "item-updated"
            assert replay2[-1].get("id") > event1_id

    asyncio.run(_run())


def test_pending_put_and_patch_recover_with_and_without_shutdown_snapshot(tmp_path: Path) -> None:
    normal, interrupted = tmp_path / "normal", tmp_path / "interrupted"
    for root in (normal, interrupted):
        _make_image(root / "sample.jpg")

    async def run() -> None:
        app = _trusted_app(normal)
        runtime = get_app_runtime(app)
        runtime.label_writer._background = False
        url = "/item?path=/sample.jpg"
        headers = {"Idempotency-Key": "idem-persist"}
        body = {"base_version": 2, "add_tags": ["keep"], "set_star": 4}
        async with app.router.lifespan_context(app), AsyncClient(
            transport=ASGITransport(app=app), base_url=LOCAL_ORIGIN, headers=_origin_headers(),
        ) as client:
            assert (await client.put(url, json={"notes": "persisted"})).status_code == 200
            log = normal / ".lenslet" / "labels.log.jsonl"
            assert log.is_file()
            result = (await client.patch(url, headers=headers, json=body)).json()
            assert result["persistence"] == "pending"
            state = (await client.get("/sync/state")).json()
            assert state["pending_count"] == 2
            assert state["durable_watermark"]["event_id"] == 0
            assert state["restored_watermarks"] == []
            # Preserve exactly the bytes present at reply time. The normal
            # app will force a final sync and snapshot when its lifespan ends.
            crash_log = interrupted / ".lenslet" / log.name
            crash_log.parent.mkdir()
            crash_log.write_bytes(log.read_bytes())

        assert (normal / ".lenslet" / "labels.snapshot.json").is_file()
        for root in (normal, interrupted):
            reopened = _trusted_app(root)
            async with reopened.router.lifespan_context(reopened), AsyncClient(
                transport=ASGITransport(app=reopened), base_url=LOCAL_ORIGIN, headers=_origin_headers(),
            ) as client:
                state = await client.get("/sync/state")
                assert state.headers["Cache-Control"] == "no-store"
                assert state.json()["restored_watermarks"] == [result["accepted_event"]]
                viewer = await client.get("/sync/state", headers={"Origin": "https://viewer.invalid"})
                assert viewer.json()["restored_watermarks"] == []
                health = (await client.get("/health")).json()
                assert "restored_watermarks" not in health["labels"]["persistence"]
                item = (await client.get(url)).json()
                assert item["notes"] == "persisted"
                assert item["star"] == 4
                assert item["tags"] == ["keep"]
                retry = (await client.patch(url, headers=headers, json=body)).json()
                assert retry["accepted_event"] == result["accepted_event"]
                assert retry["persistence"] == "saved"
                assert retry["sidecar"]["version"] == item["version"] == 3
                assert len(get_app_context(reopened).workspace.read_labels_log()) == 2

    asyncio.run(run())


def test_failed_setup_or_workspace_switch_does_not_keep_the_writer_lock(
    tmp_path: Path, monkeypatch: MonkeyPatch,
) -> None:
    _make_image(tmp_path / "sample.jpg")
    options = LocalAppOptions(
        browse=BrowseAppOptions(thumb_cache_mib=-1), trusted_write_origins=(LOCAL_ORIGIN,),
    )
    with pytest.raises(ValueError, match="Thumbnail disk budget"):
        create_app(str(tmp_path), options=options)

    app = _trusted_app(tmp_path)
    context = get_app_context(app)
    replacement = Workspace(root=tmp_path / "another", can_write=True)
    with TestClient(app, base_url=LOCAL_ORIGIN):
        with pytest.raises(ValueError, match="Thumbnail disk budget"):
            runtime_for_workspace(
                app, context.runtime, replacement, context.storage, thumb_cache_mib=-1,
            )

        def fail_start(_writer: object) -> None:
            raise RuntimeError("worker unavailable")

        monkeypatch.setattr(type(context.runtime.label_writer), "start", fail_start)
        with pytest.raises(RuntimeError, match="worker unavailable"):
            runtime_for_workspace(
                app, context.runtime, replacement, context.storage, thumb_cache_mib=0,
            )
        with replacement.acquire_labels_lock() as handle:
            assert not handle.closed


@pytest.mark.parametrize("table", [False, True], ids=["directory", "parquet"])
def test_only_one_server_writes_annotations_and_readers_cannot_revert_them(tmp_path: Path, table: bool) -> None:
    image = tmp_path / "sample.jpg"
    _make_image(image)

    def launch(*, editable: bool) -> FastAPI:
        origins = (LOCAL_ORIGIN,) if editable else ()
        if table:
            return create_app_from_table(
                [{"path": "/sample.jpg", "source": str(image)}],
                options=TableAppOptions(
                    workspace=Workspace.for_parquet(tmp_path / "photos.parquet", can_write=True),
                    trusted_write_origins=origins,
                ),
            )
        return create_app(str(tmp_path), options=LocalAppOptions(trusted_write_origins=origins))

    async def run() -> None:
        app = launch(editable=True)
        url = "/item?path=/sample.jpg"
        async with app.router.lifespan_context(app), AsyncClient(
            transport=ASGITransport(app=app), base_url=LOCAL_ORIGIN, headers=_origin_headers(),
        ) as client:
            assert (await client.put(url, json={"notes": "first"})).is_success
            get_app_runtime(app).label_writer.flush_all()
            with pytest.raises(RuntimeError, match="Another Lenslet server"):
                launch(editable=True)

            reader = launch(editable=False)
            async with reader.router.lifespan_context(reader):
                assert get_app_runtime(reader).label_writer.status()["state"] == "disabled"
                assert (await client.put(url, json={"notes": "second"})).is_success
                get_app_runtime(app).label_writer.flush_all()
            snapshot = get_app_context(app).workspace.read_labels_snapshot()
            assert snapshot["items"]["/sample.jpg"]["notes"] == "second"

        reopened = launch(editable=True)
        async with reopened.router.lifespan_context(reopened), AsyncClient(
            transport=ASGITransport(app=reopened), base_url=LOCAL_ORIGIN,
        ) as client:
            assert (await client.get(url)).json()["notes"] == "second"

    asyncio.run(run())


def test_durable_idempotency_survives_restart_with_new_boot_epoch(tmp_path: Path) -> None:
    _make_image(tmp_path / "sample.jpg")
    _make_image(tmp_path / "other.jpg")
    app = _trusted_app(tmp_path)
    client = TestClient(app, base_url=LOCAL_ORIGIN)
    base_version = client.get("/item", params={"path": "/sample.jpg"}).json()["version"]
    headers = _origin_headers(
        {"Idempotency-Key": "idem-restart", "If-Match": str(base_version)}
    )
    body = {"base_version": base_version, "set_notes": "durable"}
    first = client.patch("/item", params={"path": "/sample.jpg"}, headers=headers, json=body)
    assert first.status_code == 200
    first_payload = first.json()
    first_epoch = first_payload["accepted_event"]["boot_epoch"]

    def reject_other_edits(active: TestClient) -> None:
        for path, version, patch in [
            ("/other.jpg", base_version, {"set_notes": "durable"}),
            ("/sample.jpg", base_version + 1, {"set_notes": "durable"}),
            ("/sample.jpg", base_version, {"set_notes": "replacement"}),
            ("/sample.jpg", base_version, {"set_notes": "durable", "set_star": None}),
        ]:
            response = active.patch(
                "/item",
                params={"path": path},
                json=patch,
                headers={**headers, "If-Match": str(version)},
            )
            assert response.status_code == 400
            assert response.json()["error"] == "idempotency_key_reused"
            assert "durable" not in response.text
        assert active.get("/item", params={"path": "/other.jpg"}).json()["notes"] == ""

    reject_other_edits(client)
    get_app_runtime(app).label_writer.flush_all()
    reject_other_edits(client)
    same_process_replay = client.patch(
        "/item",
        params={"path": "/sample.jpg"},
        headers=headers,
        json=body,
    )
    assert same_process_replay.json()["persistence"] == "saved"
    durable_log = get_app_context(app).workspace.read_labels_log()
    get_app_runtime(app).label_writer.close()

    restarted = _trusted_app(tmp_path)
    restarted_client = TestClient(restarted, base_url=LOCAL_ORIGIN)
    state = restarted_client.get("/sync/state")
    assert state.status_code == 200
    assert state.json()["boot_epoch"] != first_epoch
    reject_other_edits(restarted_client)
    replay = restarted_client.patch(
        "/item",
        params={"path": "/sample.jpg"},
        headers=headers,
        json=body,
    )
    assert replay.status_code == 200
    assert replay.json()["mutation_id"] == "idem-restart"
    assert replay.json()["sidecar"]["notes"] == "durable"
    assert replay.json()["persistence"] == "saved"
    assert replay.json()["durable_watermark"] == replay.json()["accepted_event"]
    assert get_app_context(restarted).workspace.read_labels_log() == durable_log
    get_app_runtime(restarted).label_writer.close()


@pytest.mark.parametrize("worker_fails", [False, True])
def test_graceful_shutdown_forces_pending_labels(tmp_path: Path, worker_fails: bool) -> None:
    _make_image(tmp_path / "sample.jpg")
    app = _trusted_app(tmp_path)

    async def fail_shutdown() -> None:
        raise RuntimeError("worker failed to stop")

    async def run() -> None:
        async with app.router.lifespan_context(app), AsyncClient(
            transport=ASGITransport(app=app), base_url=LOCAL_ORIGIN, headers=_origin_headers(),
        ) as client:
            url = "/item?path=/sample.jpg"
            version = (await client.get(url)).json()["version"]
            response = await client.patch(
                url, headers={"Idempotency-Key": "idem-shutdown", "If-Match": str(version)},
                json={"base_version": version, "set_notes": "shutdown"},
            )
            assert response.status_code == 200
            assert response.json()["persistence"] == "pending"
            if worker_fails:
                register_lifecycle_handlers(app, shutdown=fail_shutdown)

    if worker_fails:
        with pytest.raises(RuntimeError, match="worker failed to stop"):
            asyncio.run(run())
    else:
        asyncio.run(run())
    workspace = get_app_context(app).workspace
    assert workspace.read_labels_log()[0]["mutation_id"] == "idem-shutdown"
    assert workspace.read_labels_snapshot()["last_event_id"] > 0


def test_blocked_writer_does_not_hold_mutation_or_broker_paths(
    tmp_path: Path,
    monkeypatch,
) -> None:
    _make_image(tmp_path / "sample.jpg")
    app = _trusted_app(tmp_path)
    context = get_app_context(app)
    client = TestClient(app, base_url=LOCAL_ORIGIN)
    base_version = client.get("/item", params={"path": "/sample.jpg"}).json()["version"]
    first = client.patch(
        "/item",
        params={"path": "/sample.jpg"},
        headers=_origin_headers({"Idempotency-Key": "idem-slow-a", "If-Match": str(base_version)}),
        json={"base_version": base_version, "set_notes": "first"},
    )
    assert first.status_code == 200

    log = context.runtime.label_writer._log
    original_sync = log.sync
    writer_started = threading.Event()
    release_writer = threading.Event()

    def blocked_sync() -> None:
        writer_started.set()
        assert release_writer.wait(timeout=2.0)
        original_sync()

    monkeypatch.setattr(log, "sync", blocked_sync)
    flush_thread = threading.Thread(
        target=lambda: context.runtime.label_writer.flush_due(force=True),
        daemon=True,
    )
    flush_thread.start()
    assert writer_started.wait(timeout=1.0)

    started_at = time.monotonic()
    second = client.patch(
        "/item",
        params={"path": "/sample.jpg"},
        headers=_origin_headers(
            {"Idempotency-Key": "idem-slow-b", "If-Match": str(base_version + 1)}
        ),
        json={"base_version": base_version + 1, "set_star": 3},
    )
    elapsed = time.monotonic() - started_at
    assert second.status_code == 200
    assert elapsed < 0.1
    assert context.runtime.broker.register() is not None
    assert len(context.runtime.broker.replay(0)) >= 2

    assert [entry["mutation_id"] for entry in context.workspace.read_labels_log()] == [
        "idem-slow-a", "idem-slow-b",
    ]

    release_writer.set()
    flush_thread.join(timeout=2.0)
    context.runtime.label_writer.close()
    assert len(context.workspace.read_labels_log()) == 2


def test_stalled_append_bounds_the_reply_and_retains_the_edit(
    tmp_path: Path, monkeypatch: MonkeyPatch,
) -> None:
    _make_image(tmp_path / "sample.jpg")
    app = _trusted_app(tmp_path)
    runtime = get_app_runtime(app)
    writer = runtime.label_writer
    writer._io_margin_seconds = 0.1
    entered, release = threading.Event(), threading.Event()
    append = writer._log.append

    def stall(entries: list[tuple[dict, bytes]]) -> None:
        entered.set()
        assert release.wait(timeout=2.0)
        append(entries)

    monkeypatch.setattr(writer._log, "append", stall)

    async def run() -> None:
        url = "/item?path=/sample.jpg"
        headers = {"Idempotency-Key": "stalled"}
        body = {"base_version": 1, "set_notes": "retain"}
        async with app.router.lifespan_context(app), AsyncClient(
            transport=ASGITransport(app=app), base_url=LOCAL_ORIGIN, headers=_origin_headers(),
        ) as client:
            try:
                request = asyncio.create_task(client.patch(url, headers=headers, json=body))
                assert await asyncio.to_thread(entered.wait, 1.0)
                assert not runtime.sidecar_lock.locked()
                assert (await client.get(url)).json()["notes"] == "retain"
                response = await asyncio.wait_for(request, timeout=1.0)
                assert response.status_code == 503
                state = writer.status()
                assert state["state"] == "failed"
                assert state["deadline_breach_total"] == state["pending_count"] == 1
                assert state["durable_watermark"]["event_id"] == 0
            finally:
                release.set()
            await asyncio.to_thread(writer.flush_all)
            retry = await client.patch(url, headers=headers, json=body)
            assert retry.json()["persistence"] == "saved"
            assert retry.json()["sidecar"]["version"] == 2
            assert len(get_app_context(app).workspace.read_labels_log()) == 1

    asyncio.run(run())


def test_label_log_append_failure_surfaces_failure_and_rejects_followup(
    tmp_path: Path,
    monkeypatch,
) -> None:
    image_path = tmp_path / "sample.jpg"
    _make_image(image_path)
    app = _trusted_app(tmp_path)
    context = get_app_context(app)

    writer = context.runtime.label_writer
    append = writer._log.append

    def fail_append(_entries: list[tuple[dict, bytes]]) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(writer._log, "append", fail_append)
    client = TestClient(app, base_url=LOCAL_ORIGIN)
    base = client.get("/item", params={"path": "/sample.jpg"})
    assert base.status_code == 200
    base_payload = base.json()
    base_version = base_payload["version"]

    response = client.patch(
        "/item",
        params={"path": "/sample.jpg"},
        headers=_origin_headers({"Idempotency-Key": "idem-log-failure", "If-Match": str(base_version)}),
        json={"base_version": base_version, "set_notes": "retain on failure"},
    )

    assert response.status_code == 503
    assert response.json()["error"] == "label_persistence_unavailable"
    assert context.runtime.label_writer.flush_due(force=True) is False
    status = context.runtime.label_writer.status()
    assert status["state"] == "failed"
    assert status["pending_count"] == 1
    latest = client.get("/item", params={"path": "/sample.jpg"})
    assert latest.status_code == 200
    assert latest.json()["version"] == base_version + 1
    assert latest.json()["notes"] == "retain on failure"
    followup = client.patch(
        "/item",
        params={"path": "/sample.jpg"},
        headers=_origin_headers(
            {"Idempotency-Key": "idem-log-failure-2", "If-Match": str(base_version + 1)}
        ),
        json={"base_version": base_version + 1, "set_notes": "blocked"},
    )
    assert followup.status_code == 503
    assert followup.json()["error"] == "label_persistence_unavailable"
    failed_noop = client.patch(
        "/item",
        params={"path": "/sample.jpg"},
        headers=_origin_headers(
            {"Idempotency-Key": "idem-log-failure-noop", "If-Match": str(base_version + 1)}
        ),
        json={"base_version": base_version + 1, "set_notes": "retain on failure"},
    )
    assert failed_noop.status_code == 503
    assert failed_noop.json()["error"] == "label_persistence_unavailable"

    monkeypatch.setattr(writer._log, "append", append)
    assert writer.flush_due(force=True)
    replay = client.patch(
        "/item",
        params={"path": "/sample.jpg"},
        headers=_origin_headers({"Idempotency-Key": "idem-log-failure"}),
        json={"base_version": base_version, "set_notes": "retain on failure"},
    )
    assert replay.status_code == 200
    assert replay.json()["persistence"] == "saved"
    assert replay.json()["sidecar"]["version"] == base_version + 1
    writer.close()
    assert len(context.workspace.read_labels_log()) == 1


def test_label_log_fsync_failure_keeps_pending_watermark(
    tmp_path: Path,
    monkeypatch,
) -> None:
    image_path = tmp_path / "sample.jpg"
    _make_image(image_path)
    app = _trusted_app(tmp_path)
    client = TestClient(app, base_url=LOCAL_ORIGIN)
    base = client.get("/item", params={"path": "/sample.jpg"})
    assert base.status_code == 200
    base_payload = base.json()
    base_version = base_payload["version"]

    def fail_fsync(_fd: int) -> None:
        raise OSError("disk refused sync")

    monkeypatch.setattr("lenslet.workspace.os.fsync", fail_fsync)

    response = client.patch(
        "/item",
        params={"path": "/sample.jpg"},
        headers=_origin_headers({"Idempotency-Key": "idem-fsync-failure", "If-Match": str(base_version)}),
        json={"base_version": base_version, "set_notes": "should not commit"},
    )

    assert response.status_code == 200
    runtime = get_app_runtime(app)
    accepted_event = response.json()["accepted_event"]
    assert runtime.label_writer.flush_due(force=True) is False
    status = runtime.label_writer.status()
    assert status["state"] == "failed"
    assert status["durable_watermark"]["event_id"] < accepted_event["event_id"]
    latest = client.get("/item", params={"path": "/sample.jpg"})
    assert latest.status_code == 200
    assert latest.json()["version"] == base_version + 1
    assert latest.json()["notes"] == "should not commit"


def test_spoofed_write_headers_do_not_control_updated_by(tmp_path: Path) -> None:
    image_path = tmp_path / "sample.jpg"
    _make_image(image_path)
    app = _trusted_app(tmp_path)
    client = TestClient(app, base_url=LOCAL_ORIGIN)

    base = client.get("/item", params={"path": "/sample.jpg"})
    assert base.status_code == 200
    base_version = base.json()["version"]

    response = client.patch(
        "/item",
        params={"path": "/sample.jpg"},
        headers={
            "Origin": LOCAL_ORIGIN,
            "Idempotency-Key": "idem-spoof",
            "If-Match": str(base_version),
            "x-client-id": "spoofed-client",
            "x-updated-by": "spoofed-user",
        },
        json={"base_version": base_version, "set_notes": "server-owned"},
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["mutation_id"] == "idem-spoof"
    assert payload["sidecar"]["updated_by"].startswith("session:")
    assert payload["sidecar"]["updated_by"] != "spoofed-user"
    assert payload["sidecar"]["updated_by"] != "spoofed-client"


def test_non_local_origin_rejects_mutations_before_write_flow(tmp_path: Path) -> None:
    image_path = tmp_path / "sample.jpg"
    _make_image(image_path)
    app = _trusted_app(tmp_path)
    remote_client = TestClient(app, base_url="https://public.trycloudflare.com")

    health = remote_client.get("/health")
    assert health.status_code == 200
    assert health.json()["can_write"] is False

    patch_response = remote_client.patch(
        "/item",
        params={"path": "/sample.jpg"},
        headers={"Host": "localhost:7070"},
        json={"base_version": 1, "set_notes": "blocked"},
    )
    assert patch_response.status_code == 403
    assert patch_response.json() == mutation_denial_payload(_trusted_policy())

    view_response = remote_client.put(
        "/views",
        json={"version": 1, "views": []},
    )
    assert view_response.status_code == 403
    assert view_response.json() == mutation_denial_payload(_trusted_policy())
