from __future__ import annotations

from collections.abc import Callable
from multiprocessing.reduction import ForkingPickler
from pathlib import Path
from typing import Any

import lenslet.api as api
import lenslet.server as server
import pytest


@pytest.mark.parametrize("probe", [False, True])
def test_python_launchers_can_defer_remote_measurements_without_losing_local_sizes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, probe: bool,
) -> None:
    from fastapi import FastAPI
    from PIL import Image

    from lenslet.storage.source.media import MediaReadService
    from lenslet.web.context import get_app_context

    local = tmp_path / "local.jpg"
    Image.new("RGB", (32, 20)).save(local)
    remote = "s3://images/remote.jpg"
    reads: list[str] = []

    def measure(
        _self: MediaReadService, source: str, _name: str, *, path: str | None = None,
    ) -> tuple[tuple[int, int], int]:
        reads.append(source)
        return (24, 16), 123

    def inspect_app(app: FastAPI, **_kwargs: Any) -> None:
        context = get_app_context(app)
        storage = context.storage
        assert reads == ([remote] if probe else [])
        if context.storage_mode == "table":
            assert storage.get_dimensions("/local.jpg") == (32, 20)
            path = "/remote.jpg"
        else:
            path = next(item.path for item in storage.load_index("/demo").items if item.name == "remote.jpg")
        assert storage.get_dimensions(path) == ((24, 16) if probe else (0, 0))
        assert storage.load_dimensions(path) == (24, 16)
        assert reads == [remote]
        reads.clear()

    monkeypatch.setattr(MediaReadService, "remote_header_info", measure)
    monkeypatch.setattr("lenslet.web.serve.run_browse_server", inspect_app)
    opts = {"probe_remote_dimensions": True} if probe else {}
    api.launch({"demo": [str(local), remote]}, api.LaunchOptions(blocking=True, **opts))
    api.launch_table(
        [{"source": str(local), "path": "local.jpg"}, {"source": remote, "path": "remote.jpg"}],
        api.TableLaunchOptions(
            blocking=True, source_column="source", path_column="path", base_dir=str(tmp_path), **opts,
        ),
    )


def test_nonblocking_workers_can_start_without_fork(monkeypatch: pytest.MonkeyPatch) -> None:
    """Both launchers must cross the spawn boundary before building an app."""
    started: list[Callable[[], None]] = []

    class SpawnProcess:
        pid = 4242

        def __init__(self, *, target: Callable[[], None], daemon: bool) -> None:
            self.target = target

        def start(self) -> None:
            started.append(ForkingPickler.loads(ForkingPickler.dumps(self.target)))

    monkeypatch.setattr(api.mp, "Process", SpawnProcess)
    dataset = api.launch({"demo": ["a.jpg"]})
    table = api.launch_table([{"path": "demo/a.jpg", "source": "a.jpg"}])
    assert isinstance(dataset, SpawnProcess) and isinstance(table, SpawnProcess)
    assert dataset is not table
    assert len(started) == 2
    assert all(callable(worker) for worker in started)


def test_subprocess_banners_repeat_only_browser_ready_addresses(capsys: pytest.CaptureFixture[str]) -> None:
    api._print_dataset_launch_banner(
        datasets={"demo": ["a.jpg"]}, host="0.0.0.0", port=7070, process_id=101,
    )
    api._print_table_launch_banner(
        table=[{"source": "a.jpg"}], source_column="source", host="::", port=7071, process_id=102,
    )
    output = capsys.readouterr().out
    assert output.count("http://127.0.0.1:7070") == 2
    assert output.count("http://[::1]:7071") == 2
    assert "http://0.0.0.0" not in output
    assert "http://::" not in output


def test_launch_blocking_builds_dataset_app_and_runs_server(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    datasets = {"demo": ["a.jpg"]}
    sentinel_app = object()
    created: dict[str, Any] = {}
    banner_calls: list[dict[str, Any]] = []
    server_calls: dict[str, Any] = {}

    def _fake_create_app_from_datasets(
        payload: dict[str, list[str]],
        *,
        options,
    ) -> object:
        created["datasets"] = payload
        created["show_source"] = options.show_source
        created["options"] = options
        return sentinel_app

    def _fake_banner(**kwargs: Any) -> None:
        banner_calls.append(kwargs)

    def _fake_run_browse_server(app: object, *, host: str, port: int, log_level: str) -> None:
        server_calls["app"] = app
        server_calls["host"] = host
        server_calls["port"] = port
        server_calls["log_level"] = log_level

    monkeypatch.setattr(server, "create_app_from_datasets", _fake_create_app_from_datasets)
    monkeypatch.setattr(api, "_print_dataset_launch_banner", _fake_banner)
    monkeypatch.setattr("lenslet.web.serve.run_browse_server", _fake_run_browse_server)

    process = api.launch(
        datasets,
        api.LaunchOptions(
            blocking=True,
            port=8080,
            thumb_size=512,
            thumb_quality=81,
            show_source=False,
            verbose=True,
        ),
    )

    assert process is None
    assert created["datasets"] == datasets
    assert created["show_source"] is False
    assert created["options"].browse.thumb_size == 512
    assert created["options"].browse.thumb_quality == 81
    assert server_calls == {
        "app": sentinel_app,
        "host": "127.0.0.1",
        "port": 8080,
        "log_level": "info",
    }
    assert banner_calls == [
        {
            "datasets": datasets,
            "host": "127.0.0.1",
            "port": 8080,
            "process_id": None,
        }
    ]


def test_launch_table_nonblocking_spawns_process_and_runs_worker(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    table = [{"path": "gallery/a.jpg", "source": "/tmp/a.jpg"}]
    sentinel_app = object()
    created: dict[str, Any] = {}
    banner_calls: list[dict[str, Any]] = []
    server_calls: dict[str, Any] = {}
    process_state: dict[str, Any] = {}

    def _fake_create_app_from_table(
        *,
        table: object,
        options,
    ) -> object:
        created["table"] = table
        created["base_dir"] = options.base_dir
        created["source_column"] = options.source_column
        created["path_column"] = options.path_column
        created["show_source"] = options.show_source
        created["options"] = options
        return sentinel_app

    def _fake_banner(**kwargs: Any) -> None:
        banner_calls.append(kwargs)

    def _fake_run_browse_server(app: object, *, host: str, port: int, log_level: str) -> None:
        server_calls["app"] = app
        server_calls["host"] = host
        server_calls["port"] = port
        server_calls["log_level"] = log_level

    class _FakeProcess:
        def __init__(self, *, target, daemon: bool):
            process_state["daemon"] = daemon
            self._target = target
            self.pid = 4242

        def start(self) -> None:
            process_state["started"] = True
            self._target()

    monkeypatch.setattr(server, "create_app_from_table", _fake_create_app_from_table)
    monkeypatch.setattr(api, "_print_table_launch_banner", _fake_banner)
    monkeypatch.setattr(api.mp, "Process", _FakeProcess)
    monkeypatch.setattr("lenslet.web.serve.run_browse_server", _fake_run_browse_server)

    api.launch_table(
        table,
        api.TableLaunchOptions(
            blocking=False,
            host="0.0.0.0",
            port=9090,
            source_column="source",
            path_column="display_path",
            base_dir="/data",
        ),
    )

    assert created["table"] == table
    assert created["base_dir"] == "/data"
    assert created["source_column"] == "source"
    assert created["path_column"] == "display_path"
    assert created["show_source"] is True
    assert created["options"].browse.thumb_size == 384
    assert created["options"].browse.thumb_quality == 70
    assert created["options"].trusted_write_origins == (
        "http://127.0.0.1:9090",
        "http://localhost:9090",
        "http://[::1]:9090",
    )
    assert process_state == {"daemon": False, "started": True}
    assert server_calls == {
        "app": sentinel_app,
        "host": "0.0.0.0",
        "port": 9090,
        "log_level": "warning",
    }
    assert banner_calls == [
        {
            "table": table,
            "host": "0.0.0.0",
            "port": 9090,
            "source_column": "source",
            "process_id": 4242,
        }
    ]
