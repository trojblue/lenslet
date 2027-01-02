import threading
import time
from collections.abc import AsyncIterator
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import lenslet.web.app.local as local_app
import lenslet.web.routes.index as server_routes_index
from lenslet.server import LocalAppOptions, create_app, create_app_from_datasets
from lenslet.storage.memory import MemoryStorage
from lenslet.storage.table import TableStorage, TableStorageOptions
from lenslet.web.context import get_app_context
from lenslet.workspace import Workspace
from tests.helpers import LOCAL_ORIGIN, local_client
from tests.web.folders import get_folder, make_photo


def _trusted_app(root: Path, *, og_preview: bool = False) -> FastAPI:
    options = LocalAppOptions(trusted_write_origins=(LOCAL_ORIGIN,), og_preview=og_preview)
    return create_app(str(root), options=options)


def _prime_cache(storage: MemoryStorage, **annotations: object) -> None:
    path = "/a/one.jpg"
    storage.get_or_build_thumbnail(path)
    storage.load_dimensions(path)
    sidecar = storage.get_sidecar_readonly(path)
    sidecar.update(annotations)
    storage.set_sidecar(path, sidecar)


def test_invalidate_subtree_drops_cache_and_rebuilds(tmp_path: Path) -> None:
    make_photo(tmp_path / "a/one.jpg")
    make_photo(tmp_path / "b/side.jpg")
    storage = MemoryStorage(str(tmp_path))
    assert len(storage.load_index("/a").items) == 1
    assert len(storage.load_index("/b").items) == 1
    _prime_cache(storage, notes="stale")
    assert storage.get_cached_thumbnail("/a/one.jpg") is not None
    assert "/a/one.jpg" in dict(storage.sidecar_items())

    make_photo(tmp_path / "a/two.jpg")
    assert len(storage.load_index("/a").items) == 1
    storage.invalidate_subtree("/a")

    assert len(storage.load_index("/a").items) == 2
    assert storage.get_cached_thumbnail("/a/one.jpg") is None
    assert "/a/one.jpg" not in dict(storage.sidecar_items())
    assert len(storage.load_index("/b").items) == 1


def test_invalidate_subtree_can_preserve_sidecar_state(tmp_path: Path) -> None:
    make_photo(tmp_path / "a/one.jpg")
    storage = MemoryStorage(str(tmp_path))
    storage.load_index("/a")
    _prime_cache(storage, notes="keep me", tags=["tagged"], star=4)

    storage.invalidate_subtree("/a", clear_sidecars=False)

    assert storage.get_cached_thumbnail("/a/one.jpg") is None
    preserved = storage.get_sidecar_readonly("/a/one.jpg")
    assert preserved["notes"] == "keep me"
    assert preserved["tags"] == ["tagged"]
    assert preserved["star"] == 4


@pytest.fixture
def shots_app(tmp_path: Path) -> FastAPI:
    make_photo(tmp_path / "shots/first.jpg")
    return _trusted_app(tmp_path)


@pytest.fixture
async def shots_client(shots_app: FastAPI) -> AsyncIterator[httpx.AsyncClient]:
    async with local_client(shots_app) as client:
        yield client


async def _refresh(client: httpx.AsyncClient, path: str = "/shots") -> None:
    response = await client.post("/refresh", params={"path": path})
    assert response.status_code == 200
    assert response.json()["ok"] is True


@pytest.mark.anyio
async def test_refresh_endpoint_reindexes_folder(
    tmp_path: Path, shots_client: httpx.AsyncClient,
) -> None:
    first = await get_folder(shots_client, "/shots")
    assert len(first["items"]) == 1
    make_photo(tmp_path / "shots/second.jpg")
    stale = await get_folder(shots_client, "/shots")
    assert len(stale["items"]) == 1

    await _refresh(shots_client)
    updated = await get_folder(shots_client, "/shots")
    assert len(updated["items"]) == 2


def test_health_and_refresh_publish_modeled_openapi_contracts(tmp_path: Path) -> None:
    make_photo(tmp_path / "sample.jpg")
    paths = create_app(str(tmp_path)).openapi()["paths"]
    for route, method, model in (
        ("/health", "get", "HealthResponse"),
        ("/refresh", "post", "RefreshResponse"),
    ):
        response = paths[route][method]["responses"]["200"]
        assert response["content"]["application/json"]["schema"]["$ref"].endswith(f"/{model}")


@pytest.mark.anyio
async def test_refresh_updates_indexing_generation_contract(
    tmp_path: Path, shots_app: FastAPI, shots_client: httpx.AsyncClient,
) -> None:
    health = (await shots_client.get("/health")).json()
    assert health["refresh"]["enabled"] is True
    before = health["indexing"]["generation"]
    publication = health["table_launch_status"]["source_publication"]
    broker = get_app_context(shots_app).runtime.broker

    make_photo(tmp_path / "shots/second.jpg")
    await _refresh(shots_client)
    assert [e["data"] for e in broker.replay(0) if e["event"] == "table-source"] == [{"state": "current"}]
    refreshed = (await shots_client.get("/health")).json()
    after = refreshed["indexing"]["generation"]
    assert isinstance(before, str) and before
    assert isinstance(after, str) and after
    assert after != before
    current = refreshed["table_launch_status"]["source_publication"]
    assert current and publication and current != publication
    for token, status in ((publication, 409), (current, 200)):
        response = await shots_client.patch(
            "/item?path=/shots/first.jpg",
            headers={"X-Lenslet-Image-Publication": token, "Idempotency-Key": "rate-after-refresh"},
            json={"base_version": 1, "set_star": 4},
        )
        assert response.status_code == status


@pytest.mark.anyio
async def test_refresh_endpoint_preserves_sidecar_annotations(
    tmp_path: Path, shots_client: httpx.AsyncClient,
) -> None:
    params = {"path": "/shots/first.jpg"}
    put = await shots_client.put(
        "/item", params=params, json={"version": 1, "tags": ["keep"], "notes": "persist", "star": 5},
    )
    assert put.status_code == 200
    assert put.json()["notes"] == "persist"

    make_photo(tmp_path / "shots/second.jpg")
    await _refresh(shots_client)
    updated = await get_folder(shots_client, "/shots")
    assert len(updated["items"]) == 2

    sidecar = await shots_client.get("/item", params=params)
    assert sidecar.status_code == 200
    payload = sidecar.json()
    assert payload["notes"] == "persist"
    assert payload["tags"] == ["keep"]
    assert payload["star"] == 5

    # A scan can miss a file while a dataset is being copied or replaced.
    # Its path must keep the same annotations and version when it returns.
    photo = tmp_path / "shots/first.jpg"
    away = photo.rename(tmp_path / "first.tmp")
    await _refresh(shots_client)
    assert (await shots_client.get("/item", params=params)).status_code == 404
    away.rename(photo)
    await _refresh(shots_client)
    restored = (await shots_client.get("/item", params=params)).json()
    for field in ("version", "notes", "tags", "star"):
        assert restored[field] == payload[field]
    stale = await shots_client.patch(
        "/item", params=params, headers={"Idempotency-Key": "before-refresh"},
        json={"base_version": 1, "set_notes": "outdated"},
    )
    assert stale.status_code == 409
    assert stale.json()["current"]["notes"] == "persist"


def test_refresh_endpoint_dataset_mode_is_noop() -> None:
    app = create_app_from_datasets({"demo": []})
    client = TestClient(app)

    health = client.get("/health")
    assert health.status_code == 200
    refresh_health = health.json().get("refresh", {})
    assert refresh_health.get("enabled") is False
    assert "static" in str(refresh_health.get("note", ""))

    resp = client.post("/refresh", params={"path": "/demo"})
    assert resp.status_code == 200
    payload = resp.json()
    assert payload["ok"] is True
    assert "static" in payload.get("note", "")


def test_refresh_swaps_health_index_og_and_views_from_current_context(
    tmp_path: Path,
    monkeypatch,
) -> None:
    root = tmp_path / "gallery-root"
    first_image = root / "shots" / "first.jpg"
    second_image = root / "shots" / "second.jpg"
    make_photo(first_image, (255, 32, 32))
    make_photo(second_image, (32, 200, 64))

    workspace_a = Workspace(root=tmp_path / "alpha" / ".lenslet", can_write=True)
    workspace_b = Workspace(root=tmp_path / "beta" / ".lenslet", can_write=True)
    workspace_a.write_views({
        "version": 1,
        "views": [{"id": "alpha-view", "name": "Alpha", "pool": {"kind": "folder", "path": "/shots"}, "view": {}}],
    })
    workspace_b.write_views({
        "version": 1,
        "views": [{"id": "beta-view", "name": "Beta", "pool": {"kind": "folder", "path": "/shots"}, "view": {}}],
    })

    storage_a = TableStorage(
        [{"path": "/shots/first.jpg", "source": str(first_image)}],
        options=TableStorageOptions(root=None, skip_dimension_probe=True),
    )
    transferred_sidecar = storage_a.get_sidecar_readonly("/shots/first.jpg")
    transferred_sidecar.update({"notes": "transferred", "version": 2})
    storage_a.set_sidecar("/shots/first.jpg", transferred_sidecar)
    storage_b = TableStorage(
        [
            {"path": "/shots/first.jpg", "source": str(first_image)},
            {"path": "/shots/second.jpg", "source": str(second_image)},
        ],
        options=TableStorageOptions(root=None, skip_dimension_probe=True),
    )
    preindex_states = [
        (storage_a, workspace_a, "sig-a"),
        (storage_b, workspace_b, "sig-b"),
    ]

    def _fake_ensure_preindex_storage(*_args, **_kwargs):
        assert preindex_states, "unexpected extra preindex rebuild"
        return preindex_states.pop(0)

    monkeypatch.setattr(local_app, "ensure_preindex_storage", _fake_ensure_preindex_storage)

    app = _trusted_app(root, og_preview=True)
    with TestClient(app, base_url=LOCAL_ORIGIN, headers={"Origin": LOCAL_ORIGIN}) as client:
        health_before = client.get("/health")
        assert health_before.status_code == 200
        health_before_payload = health_before.json()
        assert health_before_payload["mode"] == "table"
        assert health_before_payload["refresh"]["enabled"] is True
        assert health_before_payload["browse_cache"]["path"] == str(workspace_a.browse_cache_dir())
        assert health_before_payload["labels"]["log"] == str(workspace_a.labels_log_path())
        epoch_before = health_before_payload["labels"]["persistence"]["boot_epoch"]

        views_before = client.get("/views")
        assert views_before.status_code == 200
        assert views_before.json()["views"][0]["id"] == "alpha-view"

        html_before = client.get("/index.html", params={"path": "/shots"})
        assert html_before.status_code == 200
        assert "Lenslet: alpha" in html_before.text
        assert "(1 images)" in html_before.text

        og_before = client.get("/og-image", params={"path": "/shots"})
        assert og_before.status_code == 200
        sidecar_before = client.get("/item", params={"path": "/shots/first.jpg"}).json()

        original_runtime_for_workspace = local_app.runtime_for_workspace
        replacement_ready = threading.Event()
        release_replacement = threading.Event()

        def pause_before_context_swap(*args, **kwargs):
            updated_runtime = original_runtime_for_workspace(*args, **kwargs)
            replacement_ready.set()
            assert release_replacement.wait(timeout=2.0)
            return updated_runtime

        monkeypatch.setattr(local_app, "runtime_for_workspace", pause_before_context_swap)
        refresh_responses: list = []
        refresh_thread = threading.Thread(
            target=lambda: refresh_responses.append(
                client.post("/refresh", params={"path": "/shots"})
            ),
            daemon=True,
        )
        refresh_thread.start()
        assert replacement_ready.wait(timeout=1.0)
        during_swap = client.get("/sync/state")
        assert during_swap.status_code == 200
        assert during_swap.json()["boot_epoch"] == epoch_before
        mutation_started = time.monotonic()
        during_swap_mutation = client.patch(
            "/item",
            params={"path": "/shots/first.jpg"},
            headers={
                "Idempotency-Key": "refresh-transition",
                "If-Match": str(sidecar_before["version"]),
            },
            json={"base_version": sidecar_before["version"], "set_notes": "must-retry"},
        )
        assert during_swap_mutation.status_code == 503
        assert time.monotonic() - mutation_started < 0.1
        release_replacement.set()
        refresh_thread.join(timeout=2.0)
        assert refresh_responses
        refresh = refresh_responses[0]
        assert refresh.status_code == 200
        assert refresh.json()["ok"] is True

        health_after = client.get("/health")
        assert health_after.status_code == 200
        health_after_payload = health_after.json()
        assert health_after_payload["browse_cache"]["path"] == str(workspace_b.browse_cache_dir())
        assert health_after_payload["labels"]["log"] == str(workspace_b.labels_log_path())
        assert health_after_payload["labels"]["snapshot"] == str(workspace_b.labels_snapshot_path())
        assert health_after_payload["labels"]["persistence"]["boot_epoch"] != epoch_before
        assert any(
            event["event"] == "persistence"
            and event["data"]["boot_epoch"] == health_after_payload["labels"]["persistence"]["boot_epoch"]
            for event in get_app_context(app).runtime.broker.replay(0)
        )
        assert health_after_payload["indexing"]["generation"] != health_before_payload["indexing"]["generation"]
        replacement_snapshot = workspace_b.read_labels_snapshot()
        assert replacement_snapshot["items"]["/shots/first.jpg"]["notes"] == "transferred"

        views_after = client.get("/views")
        assert views_after.status_code == 200
        assert views_after.json()["views"][0]["id"] == "beta-view"

        html_after = client.get("/index.html", params={"path": "/shots"})
        assert html_after.status_code == 200
        assert "Lenslet: beta" in html_after.text
        assert "(2 images)" in html_after.text

        thumb_after = client.get("/thumb", params={"path": "/shots/first.jpg"})
        assert thumb_after.status_code == 200
        params = {"path": "/shots/first.jpg"}
        current = client.get("/item", params=params).json()
        assert current["notes"] == "transferred"
        update_after = client.put(
            "/item",
            params=params,
            json={"version": current["version"], "tags": ["beta"], "notes": "workspace-b", "star": 5},
        )
        assert update_after.status_code == 200
        context = get_app_context(app)
        context.runtime.label_writer.flush_all()

        og_after = client.get("/og-image", params={"path": "/shots"})
        assert og_after.status_code == 200
        assert og_after.content != og_before.content

    thumb_cache_b = workspace_b.thumb_cache_dir()
    assert thumb_cache_b is not None
    assert list(thumb_cache_b.rglob("*.thumb")), "expected refreshed thumb cache writes in workspace_b"
    snapshot_b = workspace_b.labels_snapshot_path()
    assert snapshot_b is not None and snapshot_b.exists()
    assert any(
        entry.get("path") == "/shots/first.jpg" and entry.get("notes") == "workspace-b"
        for entry in workspace_b.read_labels_log()
    )

    thumb_cache_a = workspace_a.thumb_cache_dir()
    if thumb_cache_a is not None:
        assert not list(thumb_cache_a.rglob("*.thumb"))
    snapshot_a = workspace_a.labels_snapshot_path()
    if snapshot_a is not None:
        assert not snapshot_a.exists()
    assert not workspace_a.read_labels_log()


def test_index_shell_is_cached_once_per_process(tmp_path: Path, monkeypatch) -> None:
    make_photo(tmp_path / "gallery" / "sample.jpg")
    server_routes_index._load_frontend_shell.cache_clear()
    app = create_app(str(tmp_path), options=LocalAppOptions(og_preview=True))

    index_path = server_routes_index.frontend_dist_path() / "index.html"
    original_read_text = Path.read_text
    calls = {"count": 0}

    def _counting_read_text(self: Path, *args, **kwargs):
        if self.resolve() == index_path.resolve():
            calls["count"] += 1
        return original_read_text(self, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", _counting_read_text)

    with TestClient(app) as client:
        first = client.get("/index.html", params={"path": "/gallery"})
        second = client.get("/index.html", params={"path": "/gallery"})

    assert first.status_code == 200
    assert second.status_code == 200
    assert calls["count"] == 1


@pytest.mark.anyio
async def test_folders_recursive_includes_descendants(tmp_path: Path) -> None:
    parent = tmp_path / "parent"
    make_photo(parent / "top.jpg")
    make_photo(parent / "child/nested.jpg")
    make_photo(parent / "child/grand/deep.jpg")

    async with local_client(_trusted_app(tmp_path), lifespan=False) as client:
        direct = await get_folder(client, "/parent")
        assert len(direct["items"]) == 1
        assert {entry["name"] for entry in direct["folders"]} == {"child"}

        recursive = await get_folder(client, "/parent", recursive="1")
        assert len(recursive["items"]) == 3
        assert {item["path"] for item in recursive["items"]} == {
            "/parent/top.jpg",
            "/parent/child/nested.jpg",
            "/parent/child/grand/deep.jpg",
        }
        assert {entry["name"] for entry in recursive["folders"]} == {"child"}


@pytest.mark.anyio
async def test_refresh_invalidates_recursive_cache_for_ancestor_scope(tmp_path: Path) -> None:
    folder = tmp_path / "gallery/child"
    make_photo(folder / "a.jpg")
    make_photo(folder / "b.jpg")
    async with local_client(_trusted_app(tmp_path), lifespan=False) as client:
        first = await get_folder(client, "/gallery", recursive="1")
        assert len(first["items"]) == 2

        make_photo(folder / "c.jpg")
        await _refresh(client, "/gallery/child")
        second = await get_folder(client, "/gallery", recursive="1")
        assert len(second["items"]) == 3
