from __future__ import annotations

import socket
import sys
from collections.abc import Callable, Iterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

import lenslet.cli.browse as browse
from lenslet.cli.common import _listen
from lenslet.cli.main import main


@pytest.mark.skipif(sys.platform != "linux", reason="TCP socket inheritance varies by platform")
def test_reload_and_share_pass_nodelay_to_accepted_connections() -> None:
    with _listen("127.0.0.1", 0) as listener, socket.create_connection(listener.getsockname(), timeout=3):
        connection, _ = listener.accept()
        with connection:
            assert connection.getsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY) == 1


@pytest.mark.parametrize("share", [False, True])
def test_reload_builds_one_gallery_per_worker_and_keeps_the_listener(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, share: bool,
) -> None:
    source = tmp_path / "images.parquet"
    source.touch()
    listener = socket.create_server(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    launches: list[browse.BrowseLaunchPlan] = []
    events: list[str] = []

    def create(plan: browse.BrowseLaunchPlan) -> object:
        launches.append(plan)
        return plan

    def serve(app: object, **options: Any) -> None:
        assert app is launches[-1]
        assert options == {
            "host": "127.0.0.1", "port": port, "log_level": "info", "sockets": [listener],
        }
        events.append("serve")

    def tunnel(options: browse.ShareTunnelOptions) -> SimpleNamespace:
        assert options.bind_host == "127.0.0.1"
        assert options.port == port
        events.append("share")
        return SimpleNamespace(stop=lambda: events.append("stop"))

    def restart(target: Callable[..., None], *args: object) -> None:
        assert not launches
        target(*args)
        target(*args)

    monkeypatch.setattr(browse, "_find_available_port", lambda *_: port)
    monkeypatch.setattr(browse, "_listen", lambda *_: listener)
    monkeypatch.setattr(browse, "_create_browse_app_or_exit", create)
    monkeypatch.setattr(browse, "_start_share_tunnel", tunnel)
    monkeypatch.setattr(browse, "_warm_shared_gallery", lambda _: events.append("warm"))
    monkeypatch.setattr("lenslet.web.serve.run_browse_server", serve)
    monkeypatch.setattr(browse, "_run_with_reload", restart)

    args = [str(source), "--verbose", "--reload"]
    if share:
        args.append("--share")
    main(args)

    assert listener.fileno() == -1
    assert len(launches) == 2
    local = (f"http://127.0.0.1:{port}", f"http://localhost:{port}", f"http://[::1]:{port}")
    for plan in launches:
        assert plan.target_info.target == source.resolve()
        assert plan.args.allow_remote_writes is False
        assert plan.trusted_write_origins == (() if share else local)
    if share:
        assert events == ["share", "warm", "serve", "warm", "serve", "stop"]
    else:
        assert events == ["serve", "serve"]


@pytest.mark.parametrize("reload_args", [[], ["--reload"]])
def test_busy_port_cannot_expose_another_service(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, reload_args: list[str],
) -> None:
    source = tmp_path / "images.parquet"
    source.touch()
    monkeypatch.setattr(browse, "_create_browse_app_or_exit", lambda _: object())
    monkeypatch.setattr(browse, "_warm_shared_gallery", lambda _: None)
    monkeypatch.setattr(browse, "_start_share_tunnel", lambda _: pytest.fail("unexpected tunnel"))
    with socket.create_server(("127.0.0.1", 0)) as occupied:
        port = str(occupied.getsockname()[1])
        with pytest.raises(SystemExit) as error:
            main([str(source), "--port", port, "--share", *reload_args])
    assert error.value.code == 1


def test_rejected_dataset_stops_the_watcher_and_releases_the_port(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capfd: pytest.CaptureFixture[str],
) -> None:
    source = tmp_path / "invalid.json"
    source.write_text("invalid", encoding="utf-8")
    listener = socket.create_server(("127.0.0.1", 0))
    port = str(listener.getsockname()[1])

    def watch(path: Path, *, stop_event: Any, watch_filter: Any) -> Iterator[object]:
        # Run the actual spawned server, bounding the wait even on a regression.
        assert path == Path(browse.__file__).resolve().parents[1]
        assert watch_filter(None, "web/app.py")
        assert not any(watch_filter(None, f"web/app.{ext}") for ext in ("pyc", "json", "jpg"))
        assert stop_event.wait(timeout=20)
        yield from ()

    monkeypatch.setattr("lenslet.cli.rank._listen", lambda *_: listener)
    monkeypatch.setattr("watchfiles.watch", watch)
    with pytest.raises(SystemExit) as error:
        main(["rank", str(source), "--port", port, "--reload"])
    assert error.value.code == 1
    assert "dataset JSON is invalid" in capfd.readouterr().err
    assert listener.fileno() == -1
