from __future__ import annotations

import re
import threading
import time
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import lenslet.web.app.local as local_app
from lenslet.indexing_status import IndexingListener
from lenslet.server import (
    BrowseAppOptions,
    LocalAppOptions,
    TableAppOptions,
    create_app,
    create_app_from_datasets,
    create_app_from_table,
)
from lenslet.storage.local import LocalStorage
from lenslet.web.models import (
    MAX_EXPORT_COMPARISON_PATHS_V2,
    MAX_EXPORT_COMPARISON_PATHS_V2_GIF,
)
from lenslet.workspace import Workspace
from tests.helpers import app_client, make_image


def _make_image(path: Path) -> None:
    make_image(path, (12, 9), (24, 96, 148))


def _wait_for_indexing_state(
    client: TestClient,
    target: str,
    *,
    timeout: float = 2.0,
) -> dict:
    deadline = time.monotonic() + timeout
    last_payload: dict = {}
    while time.monotonic() < deadline:
        payload = client.get("/health").json().get("indexing", {})
        last_payload = payload
        if payload.get("state") == target:
            return payload
        time.sleep(0.02)
    raise AssertionError(f"timed out waiting for indexing state={target}; last={last_payload!r}")


def _create_memory_app(
    root_path: Path, monkeypatch: pytest.MonkeyPatch, *,
    indexing_listener: IndexingListener | None = None,
) -> FastAPI:
    def disable_preindex(
        _root: str, workspace: Workspace, *, thumb_size: int, thumb_quality: int,
        skip_dimension_probe: bool, preindex_signature: str | None = None,
    ) -> tuple[None, Workspace, str | None]:
        return None, workspace, preindex_signature

    monkeypatch.setattr(local_app, "ensure_preindex_storage", disable_preindex)
    options = BrowseAppOptions(indexing_listener=indexing_listener)
    return create_app(str(root_path), options=LocalAppOptions(browse=options))


def test_memory_health_reports_running_then_ready_indexing_state(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _make_image(tmp_path / "gallery" / "a.jpg")
    _make_image(tmp_path / "gallery" / "b.jpg")

    original_list_dir = LocalStorage.list_dir
    started = threading.Event()
    release = threading.Event()

    def _blocked_list_dir(self: LocalStorage, path: str):
        started.set()
        if not release.wait(timeout=2.0):
            raise RuntimeError("test timeout waiting to release index build")
        return original_list_dir(self, path)

    monkeypatch.setattr(LocalStorage, "list_dir", _blocked_list_dir)

    app = _create_memory_app(tmp_path, monkeypatch)
    with TestClient(app) as client:
        assert started.wait(timeout=1.0)
        running = client.get("/health").json()["indexing"]
        assert running["state"] == "running"
        assert running["scope"] == "/"
        assert running.get("generation")
        assert running.get("started_at")
        assert "finished_at" not in running

        release.set()
        ready = _wait_for_indexing_state(client, "ready")
        assert ready["scope"] == "/"
        assert ready.get("generation") == running.get("generation")
        assert ready.get("started_at")
        assert ready.get("finished_at")
        assert "error" not in ready


def _fail_directory_read(_storage: LocalStorage, _path: str) -> None:
    raise RuntimeError("forced warm index failure")


@pytest.mark.parametrize("target", ["ready", "error"])
def test_memory_indexing_listener_receives_running_then_terminal_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, target: str,
) -> None:
    if target == "error":
        _make_image(tmp_path / "broken.jpg")
        monkeypatch.setattr(LocalStorage, "list_dir", _fail_directory_read)
    else:
        _make_image(tmp_path / "gallery" / "a.jpg")
        _make_image(tmp_path / "gallery" / "b.jpg")

    events: list[dict] = []
    app = _create_memory_app(tmp_path, monkeypatch, indexing_listener=events.append)
    with TestClient(app) as client:
        _wait_for_indexing_state(client, target)

    states = [event.get("state") for event in events]
    assert "running" in states
    assert target in states
    assert states.index("running") < states.index(target)


@pytest.mark.parametrize("failure", ["directory", "item"])
def test_memory_health_reports_indexing_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str,
) -> None:
    if failure == "directory":
        monkeypatch.setattr(LocalStorage, "list_dir", _fail_directory_read)
    else:
        _make_image(tmp_path / "good.jpg")
        resolve = LocalStorage.resolve_path

        def fail_item(storage: LocalStorage, path: str) -> str:
            if path.endswith("/broken.jpg"):
                raise OSError("forced item failure")
            return resolve(storage, path)

        monkeypatch.setattr(LocalStorage, "resolve_path", fail_item)
    _make_image(tmp_path / "broken.jpg")
    app = _create_memory_app(tmp_path, monkeypatch)
    with TestClient(app) as client:
        errored = _wait_for_indexing_state(client, "error")

    assert errored["scope"] == "/"
    assert errored.get("generation")
    assert errored.get("error") == "failed to build index"
    assert errored.get("started_at")
    assert errored.get("finished_at")


def _gallery_app(root: Path, mode: str, *, base_dir: bool = False) -> FastAPI:
    image = root / "gallery" / "a.jpg"
    if mode == "memory":
        return create_app(str(root))
    if mode == "dataset":
        return create_app_from_datasets({"demo": [str(image)]})
    options = TableAppOptions(base_dir=str(root)) if base_dir else None
    return create_app_from_table([{"path": "/gallery/a.jpg", "source": str(image)}], options=options)


@pytest.mark.parametrize("mode", ["table", "dataset"])
def test_static_modes_health_report_ready_indexing_state(tmp_path: Path, mode: str) -> None:
    _make_image(tmp_path / "gallery" / "a.jpg")
    app = _gallery_app(tmp_path, mode)

    with TestClient(app) as client:
        health = client.get("/health")

    assert health.status_code == 200
    indexing = health.json().get("indexing", {})
    assert indexing["state"] == "ready"
    assert indexing["scope"] == "/"
    assert indexing.get("generation")
    assert indexing.get("started_at")
    assert indexing.get("finished_at")


def test_health_reports_compare_export_capability_contract(tmp_path: Path) -> None:
    _make_image(tmp_path / "gallery" / "a.jpg")
    app = create_app(str(tmp_path))

    with TestClient(app) as client:
        health = client.get("/health")

    assert health.status_code == 200
    compare_export = health.json().get("compare_export", {})
    assert compare_export.get("supported_versions") == [2]
    assert compare_export.get("max_paths_v2") == MAX_EXPORT_COMPARISON_PATHS_V2
    assert compare_export.get("max_paths_v2_gif") == MAX_EXPORT_COMPARISON_PATHS_V2_GIF


@pytest.mark.parametrize("mode", ["memory", "table", "dataset"])
def test_browse_modes_health_report_deterministic_workspace_id(tmp_path: Path, mode: str) -> None:
    _make_image(tmp_path / "memory" / "a.jpg")
    _make_image(tmp_path / "table" / "gallery" / "a.jpg")
    _make_image(tmp_path / "dataset" / "gallery" / "a.jpg")
    app = _gallery_app(tmp_path / mode, mode, base_dir=True)

    with TestClient(app) as client:
        first = client.get("/health")
        second = client.get("/health")

    assert first.status_code == 200
    assert second.status_code == 200
    workspace_id = first.json().get("workspace_id")
    assert isinstance(workspace_id, str)
    assert re.fullmatch(r"[0-9a-f]{24}", workspace_id) is not None
    assert workspace_id == second.json().get("workspace_id")


def test_table_workspace_id_differs_for_distinct_tables_with_same_base_dir(tmp_path: Path) -> None:
    base_dir = tmp_path / "table"
    source_a = base_dir / "gallery" / "a.jpg"
    source_b = base_dir / "gallery" / "b.jpg"
    _make_image(source_a)
    _make_image(source_b)

    app_a = create_app_from_table(
        [{"path": "/gallery/a.jpg", "source": str(source_a)}],
        options=TableAppOptions(base_dir=str(base_dir)),
    )
    app_b = create_app_from_table(
        [{"path": "/gallery/b.jpg", "source": str(source_b)}],
        options=TableAppOptions(base_dir=str(base_dir)),
    )

    with TestClient(app_a) as client_a:
        workspace_id_a = client_a.get("/health").json()["workspace_id"]
    with TestClient(app_b) as client_b:
        workspace_id_b = client_b.get("/health").json()["workspace_id"]

    assert workspace_id_a != workspace_id_b


@pytest.mark.anyio
async def test_browser_scope_rejects_stale_requests_and_survives_source_switch(tmp_path: Path) -> None:
    _make_image(tmp_path / "a.jpg")
    _make_image(tmp_path / "b.jpg")
    app = create_app_from_table(
        [{"path": "photo.jpg", "original": "a.jpg", "alternate": "b.jpg"}],
        options=TableAppOptions(
            base_dir=str(tmp_path), source_column="original", path_column="path",
            trusted_write_origins=("http://test",),
        ),
    )

    async with app_client(app, headers={"Origin": "http://test"}) as client:
        initial = (await client.get("/health")).json()
        client.headers["X-Lenslet-Workspace"] = "another-workspace"
        change = {"source_column": "alternate"}
        stale = await client.post("/table/source-column", json=change)
        assert stale.status_code == 409
        assert stale.json()["error"] == "workspace_changed"
        assert (await client.get("/file?path=/photo.jpg")).status_code == 409
        assert (await client.patch("/item?path=/photo.jpg", content=b"invalid")).status_code == 409
        del client.headers["X-Lenslet-Workspace"]
        events = await client.get("/events?lenslet_workspace=stale")
        assert events.text == "event: workspace-changed\ndata: {}\n\n"
        client.headers["X-Lenslet-Workspace"] = initial["workspace_id"]
        assert (await client.get("/table/source-columns")).json()["current"] == "original"
        assert (await client.post("/table/source-column", json=change)).status_code == 200
        refreshed = (await client.get("/health")).json()
        assert refreshed["workspace_id"] == initial["workspace_id"]
        assert refreshed["table_launch_status"]["source_column"] == "alternate"
