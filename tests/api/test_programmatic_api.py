from __future__ import annotations

from collections.abc import Callable
from multiprocessing.reduction import ForkingPickler
from pathlib import Path
from unittest.mock import ANY, patch

import lenslet.api as api
import lenslet.server as server
import pytest

from tests.helpers import make_image


@pytest.mark.parametrize("probe", [False, True])
def test_python_launchers_can_defer_remote_measurements_without_losing_local_sizes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, probe: bool,
) -> None:
    from fastapi import FastAPI

    from lenslet.storage.source.media import MediaReadService
    from lenslet.web.context import get_app_context

    local = tmp_path / "local.jpg"
    make_image(local, (32, 20), "black")
    remote = "s3://images/remote.jpg"
    reads: list[str] = []
    inspected: list[str] = []

    def measure(
        _self: MediaReadService, source: str, _name: str, *, path: str | None = None,
    ) -> tuple[tuple[int, int], int]:
        reads.append(source)
        return (24, 16), 123

    def inspect_app(app: FastAPI, **_kwargs: object) -> None:
        context = get_app_context(app)
        inspected.append(context.storage_mode)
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
    assert inspected == ["dataset", "table"]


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


def test_subprocess_banners_repeat_only_browser_ready_addresses(
    capsys: pytest.CaptureFixture[str],
) -> None:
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


def test_launch_blocking_builds_dataset_app_and_runs_server() -> None:
    datasets = {"demo": ["a.jpg"]}
    options = api.LaunchOptions(
        blocking=True, port=8080, thumb_size=512, thumb_quality=81, show_source=False, verbose=True,
    )
    with (
        patch.object(server, "create_app_from_datasets", autospec=True) as create,
        patch.object(api, "_print_dataset_launch_banner", autospec=True) as banner,
        patch("lenslet.web.serve.run_browse_server", autospec=True) as run,
    ):
        process = api.launch(datasets, options)

    assert process is None
    create.assert_called_once_with(datasets, options=ANY)
    app_options = create.call_args.kwargs["options"]
    assert app_options.show_source is False
    assert app_options.browse.thumb_size == 512
    assert app_options.browse.thumb_quality == 81
    run.assert_called_once_with(create.return_value, host="127.0.0.1", port=8080, log_level="info")
    banner.assert_called_once_with(datasets=datasets, host="127.0.0.1", port=8080, process_id=None)


def test_launch_table_nonblocking_spawns_process_and_runs_worker() -> None:
    table = [{"path": "gallery/a.jpg", "source": "/tmp/a.jpg"}]
    options = api.TableLaunchOptions(
        blocking=False,
        host="0.0.0.0",
        port=9090,
        source_column="source",
        path_column="display_path",
        base_dir="/data",
    )
    with (
        patch.object(server, "create_app_from_table", autospec=True) as create,
        patch.object(api, "_print_table_launch_banner", autospec=True) as banner,
        patch.object(api.mp, "Process", autospec=True) as process,
        patch("lenslet.web.serve.run_browse_server", autospec=True) as run,
    ):
        process.return_value.pid = 4242
        process.return_value.start.side_effect = lambda: process.call_args.kwargs["target"]()
        worker = api.launch_table(table, options)

    process.assert_called_once_with(target=ANY, daemon=False)
    assert worker is process.return_value
    process.return_value.start.assert_called_once_with()
    create.assert_called_once_with(table=table, options=ANY)
    app_options = create.call_args.kwargs["options"]
    assert app_options.base_dir == "/data"
    assert app_options.source_column == "source"
    assert app_options.path_column == "display_path"
    assert app_options.show_source is True
    assert app_options.browse.thumb_size == 384
    assert app_options.browse.thumb_quality == 70
    assert app_options.trusted_write_origins == (
        "http://127.0.0.1:9090",
        "http://localhost:9090",
        "http://[::1]:9090",
    )
    run.assert_called_once_with(create.return_value, host="0.0.0.0", port=9090, log_level="warning")
    banner.assert_called_once_with(
        table=table, host="0.0.0.0", port=9090, source_column="source", process_id=4242,
    )
