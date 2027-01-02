import asyncio
import threading
import time
from collections.abc import AsyncIterator
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
from httpx import AsyncClient, Response
from pytest import MonkeyPatch

import lenslet.web.routes.items as item_routes
from lenslet.server import (
    BrowseAppOptions,
    LocalAppOptions,
    TableAppOptions,
    create_app,
    create_app_from_datasets,
    create_app_from_table,
)
from lenslet.web.app.shared import runtime_for_workspace
from lenslet.web.auth import (
    READ_ONLY_MUTATION_POLICY,
    SESSION_COOKIE_NAME,
    MutationPolicy,
    mutation_denial_payload,
    trusted_local_mutation_policy,
    trusted_write_origins_for_host,
)
from lenslet.web.context import get_app_context, get_app_runtime, set_app_context
from lenslet.web.lifecycle import register_lifecycle_handlers
from lenslet.web.models import Sidecar, SidecarPatch
from lenslet.workspace import Workspace
from tests.helpers import LOCAL_ORIGIN, app_client, local_client, make_image, query_headers

ITEM_URL = "/item?path=/sample.jpg"


def _trusted_policy() -> MutationPolicy:
    return trusted_local_mutation_policy(trusted_write_origins_for_host("127.0.0.1", 7070))


def _mutation_headers(key: str, version: int | None = None) -> dict[str, str]:
    headers = {"Origin": LOCAL_ORIGIN, "Idempotency-Key": key}
    if version is not None:
        headers["If-Match"] = str(version)
    return headers


def _trusted_app(root: Path) -> FastAPI:
    return create_app(str(root), options=LocalAppOptions(trusted_write_origins=(LOCAL_ORIGIN,)))


@pytest.fixture
def sample_app(tmp_path: Path) -> FastAPI:
    make_image(tmp_path / "sample.jpg")
    return _trusted_app(tmp_path)


@pytest.fixture
async def edit_client(sample_app: FastAPI) -> AsyncIterator[AsyncClient]:
    # accept() can start the sync worker even before lifespan startup.
    get_app_runtime(sample_app).label_writer._background = False
    async with local_client(sample_app) as client:
        yield client


async def _patch(
    client: AsyncClient, key: str, version: int, *, status: int = 200, **edits: Any,
) -> dict[str, Any]:
    response = await client.patch(
        ITEM_URL, headers=_mutation_headers(key, version), json={"base_version": version, **edits},
    )
    assert response.status_code == status, response.text
    return response.json()


@pytest.mark.anyio
async def test_patch_requires_idempotency_and_base_version(edit_client: AsyncClient) -> None:
    response = await edit_client.patch(
        ITEM_URL, headers={"Origin": LOCAL_ORIGIN}, json={"base_version": 1},
    )
    assert response.status_code == 400
    response = await edit_client.patch(ITEM_URL, headers=_mutation_headers("idem-test"), json={})
    assert response.status_code == 400
    assert response.json().get("error") == "missing_base_version"


def test_item_mutations_publish_modeled_openapi_contracts(sample_app: FastAPI) -> None:
    item = sample_app.openapi()["paths"]["/item"]
    for method, status, model in (
        ("put", "200", "Sidecar"),
        ("patch", "200", "SidecarMutationResponse"),
        ("patch", "409", "SidecarConflictResponse"),
        ("put", "403", "ErrorResponse"),
        ("patch", "500", "ErrorResponse"),
    ):
        content = item[method]["responses"][status]["content"]
        assert content["application/json"]["schema"]["$ref"].endswith(f"/{model}")
    assert item["put"]["responses"]["409"] == item["patch"]["responses"]["409"]
    schema = item["put"]["requestBody"]["content"]["application/json"]["schema"]
    assert set(schema["required"]) == {"star", "notes", "tags"}


@pytest.fixture(params=["dataset", "table"])
def read_only_workspace(tmp_path: Path, request: pytest.FixtureRequest) -> tuple[FastAPI, str]:
    image = tmp_path / "sample.jpg"
    make_image(image)
    if request.param == "dataset":
        return create_app_from_datasets({"demo": [str(image)]}), "/demo/sample.jpg"
    path = "/gallery/sample.jpg"
    return create_app_from_table([{"path": path, "source": str(image)}]), path


@pytest.mark.anyio
async def test_read_only_workspace_rejects_item_mutations(
    read_only_workspace: tuple[FastAPI, str],
) -> None:
    app, path = read_only_workspace
    async with app_client(app, base_url="http://testserver", lifespan=False) as client:
        put = await client.put(
            "/item", params={"path": path}, json={"tags": [], "notes": "blocked", "star": 1},
        )
        patch = await client.patch(
            "/item", params={"path": path}, headers={"Idempotency-Key": "readonly"},
            json={"base_version": 1, "set_notes": "blocked"},
        )
    for response in (put, patch):
        assert response.status_code == 403
        assert response.json() == mutation_denial_payload(READ_ONLY_MUTATION_POLICY)


@pytest.mark.anyio
async def test_read_only_workspace_rejects_view_mutations(
    read_only_workspace: tuple[FastAPI, str],
) -> None:
    app, _ = read_only_workspace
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

    async with app_client(app, base_url="http://testserver", lifespan=False) as client:
        response = await client.put("/views", json=payload)
        assert response.status_code == 403
        assert response.json() == mutation_denial_payload(READ_ONLY_MUTATION_POLICY)


@pytest.mark.anyio
@pytest.mark.parametrize("failure", ["encode", "store"])
async def test_rejected_write_does_not_block_the_next_review_event(
    sample_app: FastAPI, edit_client: AsyncClient, monkeypatch: MonkeyPatch, failure: str,
) -> None:
    context = get_app_context(sample_app)
    before = (await edit_client.get(ITEM_URL)).json()

    def fail(*args: object) -> None:
        raise ValueError("cannot prepare the annotation")

    with monkeypatch.context() as patch:
        if failure == "encode":
            patch.setattr("lenslet.web.sync.persistence.encode_label_event", fail)
        else:
            patch.setattr(type(context.storage), "set_sidecar", fail)
        with pytest.raises(ValueError, match="cannot prepare"):
            await _patch(edit_client, "recover", before["version"], set_notes="one note")

    assert context.runtime.label_writer.status()["pending_count"] == 0
    assert (await edit_client.get(ITEM_URL)).json() == before
    result = await _patch(edit_client, "recover", before["version"], set_notes="one note")
    updates = [e for e in context.runtime.broker.replay(0) if e["event"] == "item-updated"]
    assert len(updates) == 1
    assert updates[0]["id"] == result["accepted_event"]["event_id"]
    event = updates[0]["data"]
    assert event["mutation_id"] == "recover" and event["changed_fields"] == ["notes"]
    assert event["updated_by"] == result["sidecar"]["updated_by"]
    assert event["version"] == before["version"] + 1 and event["notes"] == "one note"


@pytest.mark.anyio
async def test_patch_idempotency_and_conflict(edit_client: AsyncClient) -> None:
    base = await edit_client.get(ITEM_URL)
    assert base.status_code == 200
    version = base.json().get("version", 1)
    first = await _patch(edit_client, "idem-1", version, set_notes="hello")
    assert first["mutation_id"] == "idem-1"
    assert first["sidecar"]["notes"] == "hello"
    assert first["persistence"] == "pending"
    assert first["accepted_event"]["boot_epoch"]
    assert first["accepted_event"]["event_id"] > first["durable_watermark"]["event_id"]

    sync_state = await edit_client.get("/sync/state")
    assert sync_state.status_code == 200
    assert sync_state.json()["boot_epoch"] == first["accepted_event"]["boot_epoch"]
    assert sync_state.json()["pending_count"] == 1

    second = await _patch(edit_client, "idem-1", version, set_notes="hello")
    assert second == first
    latest = await edit_client.get(ITEM_URL)
    assert latest.status_code == 200
    assert latest.json()["version"] == version + 1
    window = await edit_client.post(
        "/folders/query", headers=query_headers("reviewer"),
        json={"path": "/", "recursive": True, "limit": 1},
    )
    assert window.status_code == 200, window.text
    row = window.json()["items"][0]
    assert (row["path"], row["notes"], row["version"]) == ("/sample.jpg", "hello", version + 1)

    conflict = await _patch(edit_client, "idem-2", version, status=409, set_star=3)
    assert conflict.get("error") == "version_conflict"
    assert conflict["current"]["version"] == version + 1


@pytest.mark.anyio
async def test_conditional_replacement_preserves_a_peers_newer_annotations(
    sample_app: FastAPI, edit_client: AsyncClient,
) -> None:
    original = (await edit_client.get(ITEM_URL)).json()
    stale = original["version"]
    saved = await edit_client.patch(
        ITEM_URL,
        headers={"Idempotency-Key": "peer"},
        json={"base_version": stale, "set_notes": "peer", "add_tags": ["reviewed"]},
    )
    current = saved.json()["sidecar"]
    for headers, body in [
        ({"If-Match": str(stale)}, {"star": 4}),
        ({}, {**original, "star": 4}),
    ]:
        conflict = await edit_client.put(ITEM_URL, headers=headers, json=body)
        assert conflict.status_code == 409
        assert conflict.json() == {"error": "version_conflict", "current": current}
    assert Sidecar.model_validate((await edit_client.get(ITEM_URL)).json()).model_dump() == current
    assert get_app_runtime(sample_app).label_writer.status()["pending_count"] == 1
    mismatch = await edit_client.put(ITEM_URL, headers={"If-Match": str(stale)}, json=current)
    assert mismatch.status_code == 400
    # Sending just a rating, even with the latest version, must never
    # silently reset the peer's fields to the request model's defaults.
    complete = {"star": 4, "notes": "", "tags": []}
    for body in ({"star": 4}, complete):
        invalid = await edit_client.put(ITEM_URL, json=body)
        assert invalid.status_code == 400
        assert invalid.json()["error"] == "missing_version"
    for field in complete:
        partial = {k: v for k, v in complete.items() if k != field}
        invalid = await edit_client.put(
            ITEM_URL, headers={"If-Match": str(current["version"])}, json=partial,
        )
        assert invalid.status_code == 400
        assert invalid.json()["error"] == "incomplete_replacement"
    assert Sidecar.model_validate((await edit_client.get(ITEM_URL)).json()).model_dump() == current
    assert get_app_runtime(sample_app).label_writer.status()["pending_count"] == 1
    updated = await edit_client.put(ITEM_URL, json={**current, "star": 4})
    assert updated.status_code == 200
    assert updated.json()["star"] == 4
    assert updated.json()["tags"] == ["reviewed"]
    assert updated.json()["notes"] == "peer"
    # An explicit, versioned reset is a valid full replacement.
    reset = await edit_client.put(
        ITEM_URL, headers={"If-Match": str(updated.json()["version"])},
        json={"star": None, "notes": "", "tags": []},
    )
    assert reset.status_code == 200
    assert reset.json()["notes"] == "" and reset.json()["tags"] == [] and reset.json()["star"] is None


@pytest.mark.anyio
async def test_noop_patch_never_claims_pending_sidecar_is_saved(
    sample_app: FastAPI, edit_client: AsyncClient,
) -> None:
    version = (await edit_client.get(ITEM_URL)).json()["version"]
    await _patch(edit_client, "idem-change", version, set_notes="pending")

    async def repeat() -> Response:
        return await edit_client.patch(
            ITEM_URL, headers=_mutation_headers("idem-noop-pending", version + 1),
            json={"set_notes": "pending", "set_tags": ["temporary"], "remove_tags": ["temporary"]},
        )

    response = await repeat()
    assert response.status_code == 200
    noop = response.json()
    assert noop.get("accepted_event") is None
    assert noop["persistence"] == "pending"
    assert noop["sidecar"]["version"] == version + 1

    get_app_runtime(sample_app).label_writer.flush_all()
    replay = (await repeat()).json()
    assert replay["persistence"] == "saved"
    assert replay["sidecar"] == noop["sidecar"]
    saved_noop = await _patch(edit_client, "idem-noop-saved", version + 1, set_notes="pending")
    assert saved_noop["persistence"] == "saved"


@pytest.mark.anyio
async def test_two_reviewers_can_retry_disjoint_edits_and_reopen_the_result(tmp_path: Path) -> None:
    make_image(tmp_path / "sample.jpg")
    app = _trusted_app(tmp_path)
    edits = (
        {"before": {"notes": ""}, "set_notes": "Check the crop"},
        {"before": {"star": None}, "set_star": 4},
    )
    async with local_client(app) as first, local_client(app, lifespan=False) as second:
        clients = (first, second)
        replies = await asyncio.gather(*(
            client.patch(
                ITEM_URL, headers=_mutation_headers(f"edit-{i}", 1), json=edits[i],
            )
            for i, client in enumerate(clients)
        ))
        assert sorted(r.status_code for r in replies) == [200, 409]
        stale = next(i for i, reply in enumerate(replies) if reply.status_code == 409)
        current = replies[stale].json()["current"]
        assert current == replies[1 - stale].json()["sidecar"]
        actors = [f"session:{client.cookies[SESSION_COOKIE_NAME][:8]}" for client in clients]
        assert actors[0] != actors[1]
        assert current["updated_by"] == actors[1 - stale]
        result = await _patch(clients[stale], "retry", current["version"], **edits[stale])
        final = result["sidecar"]
        assert (final["version"], final["notes"], final["star"]) == (3, "Check the crop", 4)
        assert final["updated_by"] == actors[stale]
        # Fetching a fresh revision alone cannot authorize overwriting a changed field.
        conflict = await _patch(first, "other-note", 3, status=409, before={"notes": ""}, set_notes="Replace")
        assert conflict["current"] == final

    async with local_client(_trusted_app(tmp_path)) as reopened:
        assert Sidecar.model_validate((await reopened.get(ITEM_URL)).json()).model_dump() == final
        replay = await _patch(reopened, "retry", current["version"], **edits[stale])
        assert replay["sidecar"] == final
        assert replay["accepted_event"] == result["accepted_event"]
        assert replay["persistence"] == "saved"


@pytest.mark.anyio
async def test_overlapping_retries_share_one_patch_result(
    sample_app: FastAPI, edit_client: AsyncClient, monkeypatch: MonkeyPatch,
) -> None:
    ready = threading.Barrier(2)
    resolve = item_routes._resolve_item_version

    def overlap(body: SidecarPatch, header: str | None) -> int | JSONResponse:
        result = resolve(body, header)
        ready.wait(timeout=5)
        return result

    headers = _mutation_headers("overlap")
    version = (await edit_client.get(ITEM_URL)).json()["version"]
    body = {"base_version": version, "set_notes": "one edit", "set_star": 4}
    with monkeypatch.context() as patch:
        patch.setattr(item_routes, "_resolve_item_version", overlap)
        first, retry = await asyncio.gather(
            edit_client.patch(ITEM_URL, headers=headers, json=body),
            edit_client.patch(
                ITEM_URL,
                headers={**headers, "If-Match": str(version)},
                json={"set_star": 4, "set_notes": "one edit"},
            ),
        )
    assert first.status_code == retry.status_code == 200
    assert first.json() == retry.json()
    assert (await edit_client.patch(ITEM_URL, headers=headers, json=body)).json() == first.json()
    assert (await edit_client.get(ITEM_URL)).json()["version"] == version + 1
    assert get_app_runtime(sample_app).label_writer.status()["pending_count"] == 1


def test_delayed_response_cannot_overwrite_durable_idempotency_result(
    sample_app: FastAPI,
    monkeypatch,
) -> None:
    with TestClient(sample_app, base_url=LOCAL_ORIGIN) as client:
        runtime = get_app_runtime(sample_app)
        original_publish = runtime.broker.publish_reserved
        publication_waiting = threading.Event()
        release_publication = threading.Event()

        def delayed_publish(event_id, event, data) -> None:
            if event == "item-updated":
                publication_waiting.set()
                assert release_publication.wait(timeout=2.0)
            original_publish(event_id, event, data)

        monkeypatch.setattr(runtime.broker, "publish_reserved", delayed_publish)
        base_version = client.get(ITEM_URL).json()["version"]
        headers = _mutation_headers("idem-delayed-response", base_version)
        body = {"base_version": base_version, "set_notes": "durable-before-response"}
        response: list = []
        thread = threading.Thread(
            target=lambda: response.append(
                client.patch(ITEM_URL, headers=headers, json=body)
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

        replay = client.patch(ITEM_URL, headers=headers, json=body)
        assert replay.status_code == 200
        assert replay.json()["persistence"] == "saved"
        assert replay.json()["durable_watermark"] == replay.json()["accepted_event"]


def test_mutation_waiting_across_context_swap_is_rejected(sample_app: FastAPI, monkeypatch) -> None:
    context = get_app_context(sample_app)
    client = TestClient(sample_app, base_url=LOCAL_ORIGIN)
    base_version = client.get(ITEM_URL).json()["version"]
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
                    ITEM_URL,
                    headers=_mutation_headers("idem-stale-context", base_version),
                    json={"base_version": base_version, "set_notes": "must-not-commit"},
                )
            ),
            daemon=True,
        )
        thread.start()
        assert bound.wait(timeout=1.0)
        set_app_context(sample_app, replace(context))
    finally:
        context.runtime.sidecar_lock.release()
    thread.join(timeout=1.0)

    assert response and response[0].status_code == 503
    assert response[0].json()["error"] == "application_context_changed"
    assert context.storage.get_sidecar_readonly("/sample.jpg")["notes"] == ""


@pytest.mark.anyio
async def test_sse_replay_last_event_id(sample_app: FastAPI, edit_client: AsyncClient) -> None:
    base = await edit_client.get(ITEM_URL)
    await _patch(edit_client, "idem-a", base.json().get("version", 1), set_notes="first")

    broker = get_app_runtime(sample_app).broker
    replay = broker.replay(0)
    assert replay
    event_id = replay[-1].get("id")
    assert replay[-1].get("event") == "item-updated"
    assert replay[-1]["data"]["mutation_id"] == "idem-a"
    assert replay[-1]["data"]["changed_fields"] == ["notes"]
    assert isinstance(event_id, int)

    latest = await edit_client.get(ITEM_URL)
    await _patch(edit_client, "idem-b", latest.json().get("version", 1), set_notes="second")
    updates = broker.replay(event_id)
    assert updates
    assert updates[-1].get("event") == "item-updated"
    assert updates[-1].get("id") > event_id


@pytest.mark.anyio
async def test_pending_put_and_patch_recover_with_and_without_shutdown_snapshot(tmp_path: Path) -> None:
    normal, interrupted = tmp_path / "normal", tmp_path / "interrupted"
    for root in (normal, interrupted):
        make_image(root / "sample.jpg")

    app = _trusted_app(normal)
    runtime = get_app_runtime(app)
    runtime.label_writer._background = False
    headers = {"Idempotency-Key": "idem-persist"}
    body = {"base_version": 2, "add_tags": ["keep"], "set_star": 4}
    async with local_client(app) as client:
        replacement = await client.put(
            ITEM_URL, json={"version": 1, "star": None, "tags": [], "notes": "persisted"},
        )
        assert replacement.status_code == 200
        log = normal / ".lenslet" / "labels.log.jsonl"
        assert log.is_file()
        result = (await client.patch(ITEM_URL, headers=headers, json=body)).json()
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
        async with local_client(reopened) as client:
            state = await client.get("/sync/state")
            assert state.headers["Cache-Control"] == "no-store"
            assert state.json()["restored_watermarks"] == [result["accepted_event"]]
            viewer = await client.get("/sync/state", headers={"Origin": "https://viewer.invalid"})
            assert viewer.json()["restored_watermarks"] == []
            health = (await client.get("/health")).json()
            assert "restored_watermarks" not in health["labels"]["persistence"]
            item = (await client.get(ITEM_URL)).json()
            assert item["notes"] == "persisted"
            assert item["star"] == 4
            assert item["tags"] == ["keep"]
            retry = (await client.patch(ITEM_URL, headers=headers, json=body)).json()
            assert retry["accepted_event"] == result["accepted_event"]
            assert retry["persistence"] == "saved"
            assert retry["sidecar"]["version"] == item["version"] == 3
            assert len(get_app_context(reopened).workspace.read_labels_log()) == 2


def test_failed_setup_or_workspace_switch_does_not_keep_the_writer_lock(
    tmp_path: Path, monkeypatch: MonkeyPatch,
) -> None:
    make_image(tmp_path / "sample.jpg")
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
                context.runtime, replacement, context.storage, thumb_cache_mib=-1,
            )

        def fail_start(_writer: object) -> None:
            raise RuntimeError("worker unavailable")

        monkeypatch.setattr(type(context.runtime.label_writer), "start", fail_start)
        with pytest.raises(RuntimeError, match="worker unavailable"):
            runtime_for_workspace(
                context.runtime, replacement, context.storage, thumb_cache_mib=0,
            )
        with replacement.acquire_labels_lock() as handle:
            assert not handle.closed


@pytest.mark.anyio
async def test_annotation_receipts_never_read_or_persist_table_fields(tmp_path: Path, monkeypatch: MonkeyPatch) -> None:
    image = tmp_path / "sample.jpg"
    make_image(image)
    workspace = Workspace.for_parquet(tmp_path / "photos.parquet", can_write=True)
    app = create_app_from_table(
        [{"path": "/sample.jpg", "source": str(image), "caption": "source caption"}],
        options=TableAppOptions(workspace=workspace, trusted_write_origins=(LOCAL_ORIGIN,)),
    )
    async with local_client(app) as client:
        storage = get_app_context(app).storage
        with monkeypatch.context() as patch:
            def unexpected_read(_: str) -> None:
                pytest.fail("read table during edit")

            patch.setattr(storage, "sidecar_enrichment_for_path", unexpected_read)
            patch.setattr(storage, "get_dimensions", unexpected_read)
            first = await _patch(client, "write", 1, set_star=4)
            assert (await _patch(client, "noop", 2, set_star=4))["sidecar"] == first["sidecar"]
            assert (await _patch(client, "stale", 1, status=409, set_notes="new"))["current"] == first["sidecar"]
            second = await client.put(ITEM_URL, json={"version": 2, "star": 2, "tags": [], "notes": "done"})
            assert "table_fields" not in second.raise_for_status().json()
            get_app_runtime(app).label_writer.flush_all()
            assert (await _patch(client, "write", 1, set_star=4))["sidecar"] == first["sidecar"]
        read = (await client.get(ITEM_URL)).raise_for_status().json()
        assert read["table_fields"] == {"caption": "source caption"}
        assert read["star"] == 2
        assert {"exif", "hash", "original_position", "table_fields"}.isdisjoint(first["sidecar"])
        assert "source caption" not in str(workspace.read_labels_snapshot())


@pytest.mark.parametrize("table", [False, True], ids=["directory", "parquet"])
@pytest.mark.anyio
async def test_only_one_server_writes_annotations_and_readers_cannot_revert_them(
    tmp_path: Path, table: bool,
) -> None:
    image = tmp_path / "sample.jpg"
    make_image(image)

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

    app = launch(editable=True)
    async with local_client(app) as client:
        replacement = await client.put(
            ITEM_URL, json={"version": 1, "star": None, "tags": [], "notes": "first"},
        )
        assert replacement.status_code == 200
        get_app_runtime(app).label_writer.flush_all()
        with pytest.raises(RuntimeError, match="Another Lenslet server"):
            launch(editable=True)

        reader = launch(editable=False)
        async with reader.router.lifespan_context(reader):
            assert get_app_runtime(reader).label_writer.status()["state"] == "disabled"
            replacement = await client.put(
                ITEM_URL, json={"version": 2, "star": None, "tags": [], "notes": "second"},
            )
            assert replacement.status_code == 200
            get_app_runtime(app).label_writer.flush_all()
        snapshot = get_app_context(app).workspace.read_labels_snapshot()
        assert snapshot["items"]["/sample.jpg"]["notes"] == "second"

    reopened = launch(editable=True)
    async with app_client(reopened, base_url=LOCAL_ORIGIN) as client:
        assert (await client.get(ITEM_URL)).json()["notes"] == "second"


def test_durable_idempotency_survives_restart_with_new_boot_epoch(tmp_path: Path) -> None:
    make_image(tmp_path / "sample.jpg")
    make_image(tmp_path / "other.jpg")
    app = _trusted_app(tmp_path)
    client = TestClient(app, base_url=LOCAL_ORIGIN)
    base_version = client.get(ITEM_URL).json()["version"]
    headers = _mutation_headers("idem-restart", base_version)
    body = {"base_version": base_version, "set_notes": "durable"}
    first = client.patch(ITEM_URL, headers=headers, json=body)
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
    same_process_replay = client.patch(ITEM_URL, headers=headers, json=body)
    assert same_process_replay.json()["persistence"] == "saved"
    durable_log = get_app_context(app).workspace.read_labels_log()
    get_app_runtime(app).label_writer.close()

    restarted = _trusted_app(tmp_path)
    restarted_client = TestClient(restarted, base_url=LOCAL_ORIGIN)
    state = restarted_client.get("/sync/state")
    assert state.status_code == 200
    assert state.json()["boot_epoch"] != first_epoch
    reject_other_edits(restarted_client)
    replay = restarted_client.patch(ITEM_URL, headers=headers, json=body)
    assert replay.status_code == 200
    assert replay.json()["mutation_id"] == "idem-restart"
    assert replay.json()["sidecar"]["notes"] == "durable"
    assert replay.json()["persistence"] == "saved"
    assert replay.json()["durable_watermark"] == replay.json()["accepted_event"]
    assert get_app_context(restarted).workspace.read_labels_log() == durable_log
    get_app_runtime(restarted).label_writer.close()


@pytest.mark.parametrize("worker_fails", [False, True])
@pytest.mark.anyio
async def test_graceful_shutdown_forces_pending_labels(sample_app: FastAPI, worker_fails: bool) -> None:
    async def fail_shutdown() -> None:
        raise RuntimeError("worker failed to stop")

    async def run() -> None:
        async with local_client(sample_app) as client:
            version = (await client.get(ITEM_URL)).json()["version"]
            response = await client.patch(
                ITEM_URL, headers={"Idempotency-Key": "idem-shutdown", "If-Match": str(version)},
                json={"base_version": version, "set_notes": "shutdown"},
            )
            assert response.status_code == 200
            assert response.json()["persistence"] == "pending"
            if worker_fails:
                register_lifecycle_handlers(sample_app, shutdown=fail_shutdown)

    if worker_fails:
        with pytest.raises(RuntimeError, match="worker failed to stop"):
            await run()
    else:
        await run()
    workspace = get_app_context(sample_app).workspace
    assert workspace.read_labels_log()[0]["mutation_id"] == "idem-shutdown"
    assert workspace.read_labels_snapshot()["last_event_id"] > 0


def test_blocked_writer_does_not_hold_mutation_or_broker_paths(
    sample_app: FastAPI,
    monkeypatch,
) -> None:
    context = get_app_context(sample_app)
    context.runtime.label_writer._background = False
    client = TestClient(sample_app, base_url=LOCAL_ORIGIN)
    base_version = client.get(ITEM_URL).json()["version"]
    first = client.patch(
        ITEM_URL,
        headers=_mutation_headers("idem-slow-a", base_version),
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
        ITEM_URL,
        headers=_mutation_headers("idem-slow-b", base_version + 1),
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


@pytest.mark.anyio
async def test_stalled_append_bounds_the_reply_and_retains_the_edit(
    sample_app: FastAPI, monkeypatch: MonkeyPatch,
) -> None:
    runtime = get_app_runtime(sample_app)
    writer = runtime.label_writer
    writer._io_margin_seconds = 0.1
    entered, release = threading.Event(), threading.Event()
    append = writer._log.append

    def stall(entries: list[bytes]) -> None:
        entered.set()
        assert release.wait(timeout=2.0)
        append(entries)

    monkeypatch.setattr(writer._log, "append", stall)

    headers = {"Idempotency-Key": "stalled"}
    body = {"base_version": 1, "set_notes": "retain"}
    async with local_client(sample_app) as client:
        try:
            request = asyncio.create_task(client.patch(ITEM_URL, headers=headers, json=body))
            assert await asyncio.to_thread(entered.wait, 1.0)
            assert not runtime.sidecar_lock.locked()
            assert (await client.get(ITEM_URL)).json()["notes"] == "retain"
            response = await asyncio.wait_for(request, timeout=1.0)
            assert response.status_code == 503
            state = writer.status()
            assert state["state"] == "failed"
            assert state["deadline_breach_total"] == state["pending_count"] == 1
            assert state["durable_watermark"]["event_id"] == 0
        finally:
            release.set()
        await asyncio.to_thread(writer.flush_all)
        retry = await client.patch(ITEM_URL, headers=headers, json=body)
        assert retry.json()["persistence"] == "saved"
        assert retry.json()["sidecar"]["version"] == 2
        assert len(get_app_context(sample_app).workspace.read_labels_log()) == 1


@pytest.mark.anyio
async def test_label_log_append_failure_surfaces_failure_and_rejects_followup(
    sample_app: FastAPI, edit_client: AsyncClient, monkeypatch: MonkeyPatch,
) -> None:
    context = get_app_context(sample_app)
    writer = context.runtime.label_writer
    append = writer._log.append

    def fail_append(_entries: list[bytes]) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(writer._log, "append", fail_append)
    base = await edit_client.get(ITEM_URL)
    assert base.status_code == 200
    version = base.json()["version"]
    key = "idem-log-failure"
    note = "retain on failure"

    response = await _patch(edit_client, key, version, status=503, set_notes=note)
    assert response["error"] == "label_persistence_unavailable"
    assert writer.flush_due(force=True) is False
    status = writer.status()
    assert status["state"] == "failed"
    assert status["pending_count"] == 1
    latest = await edit_client.get(ITEM_URL)
    assert latest.status_code == 200
    assert latest.json()["version"] == version + 1
    assert latest.json()["notes"] == note

    for suffix, text in (("-2", "blocked"), ("-noop", note)):
        failed = await _patch(edit_client, key + suffix, version + 1, status=503, set_notes=text)
        assert failed["error"] == "label_persistence_unavailable"

    monkeypatch.setattr(writer._log, "append", append)
    assert writer.flush_due(force=True)
    replay = await edit_client.patch(
        ITEM_URL, headers=_mutation_headers(key), json={"base_version": version, "set_notes": note},
    )
    assert replay.status_code == 200
    assert replay.json()["persistence"] == "saved"
    assert replay.json()["sidecar"]["version"] == version + 1
    writer.close()
    assert len(context.workspace.read_labels_log()) == 1


@pytest.mark.anyio
async def test_label_log_fsync_failure_keeps_pending_watermark(
    sample_app: FastAPI, edit_client: AsyncClient, monkeypatch: MonkeyPatch,
) -> None:
    base = await edit_client.get(ITEM_URL)
    assert base.status_code == 200
    version = base.json()["version"]

    def fail_fsync(_fd: int) -> None:
        raise OSError("disk refused sync")

    monkeypatch.setattr("lenslet.workspace.os.fsync", fail_fsync)
    response = await _patch(edit_client, "idem-fsync-failure", version, set_notes="should not commit")

    writer = get_app_runtime(sample_app).label_writer
    assert writer.flush_due(force=True) is False
    status = writer.status()
    assert status["state"] == "failed"
    assert status["durable_watermark"]["event_id"] < response["accepted_event"]["event_id"]
    latest = await edit_client.get(ITEM_URL)
    assert latest.status_code == 200
    assert latest.json()["version"] == version + 1
    assert latest.json()["notes"] == "should not commit"


@pytest.mark.anyio
async def test_spoofed_write_headers_do_not_control_updated_by(edit_client: AsyncClient) -> None:
    base = await edit_client.get(ITEM_URL)
    assert base.status_code == 200
    version = base.json()["version"]
    response = await edit_client.patch(
        ITEM_URL,
        headers={
            **_mutation_headers("idem-spoof", version),
            "x-client-id": "spoofed-client",
            "x-updated-by": "spoofed-user",
        },
        json={"base_version": version, "set_notes": "server-owned"},
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["mutation_id"] == "idem-spoof"
    assert payload["sidecar"]["updated_by"].startswith("session:")
    assert payload["sidecar"]["updated_by"] != "spoofed-user"
    assert payload["sidecar"]["updated_by"] != "spoofed-client"


@pytest.mark.anyio
async def test_non_local_origin_rejects_mutations_before_write_flow(sample_app: FastAPI) -> None:
    public = "https://public.trycloudflare.com"
    async with app_client(sample_app, base_url=public, lifespan=False) as client:
        health = await client.get("/health")
        assert health.status_code == 200
        assert health.json()["can_write"] is False

        patch = await client.patch(
            ITEM_URL, headers={"Host": "localhost:7070"},
            json={"base_version": 1, "set_notes": "blocked"},
        )
        view = await client.put("/views", json={"version": 1, "views": []})
        for response in (patch, view):
            assert response.status_code == 403
            assert response.json() == mutation_denial_payload(_trusted_policy())
