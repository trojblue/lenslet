from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import create_autospec, patch

import pytest

import lenslet.cli.share as cli


@pytest.fixture
def cloudflared(tmp_path: Path) -> Path:
    binary = tmp_path / "cloudflared"
    binary.write_text("#!/bin/sh\n", encoding="utf-8")
    binary.chmod(0o755)
    return binary


def test_ensure_cloudflared_binary_uses_explicit_env_path(
    monkeypatch: pytest.MonkeyPatch, cloudflared: Path,
) -> None:
    monkeypatch.setenv("LENSLET_CLOUDFLARED_BIN", str(cloudflared))
    assert cli._ensure_cloudflared_binary() == cloudflared


def test_ensure_cloudflared_binary_rejects_non_executable_env_path(
    monkeypatch: pytest.MonkeyPatch, cloudflared: Path,
) -> None:
    cloudflared.chmod(0o644)
    monkeypatch.setenv("LENSLET_CLOUDFLARED_BIN", str(cloudflared))
    with pytest.raises(RuntimeError, match="executable"):
        cli._ensure_cloudflared_binary()


def test_ensure_cloudflared_binary_uses_path_lookup(
    monkeypatch: pytest.MonkeyPatch, cloudflared: Path,
) -> None:
    monkeypatch.delenv("LENSLET_CLOUDFLARED_BIN", raising=False)
    monkeypatch.setattr(cli.shutil, "which", lambda _name: str(cloudflared))
    assert cli._ensure_cloudflared_binary() == cloudflared


def test_ensure_cloudflared_binary_requires_trusted_binary(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("LENSLET_CLOUDFLARED_BIN", raising=False)
    monkeypatch.setattr(cli.shutil, "which", lambda _name: None)

    with pytest.raises(RuntimeError, match="cloudflared is required"):
        cli._ensure_cloudflared_binary()


@pytest.mark.parametrize(
    ("bind_host", "url_host"),
    [("0.0.0.0", "127.0.0.1"), ("127.0.0.2", "127.0.0.2"), ("::", "[::1]"), ("::1", "[::1]")],
)
def test_share_tunnel_runner_launch_records_owned_process(
    cloudflared: Path, bind_host: str, url_host: str,
) -> None:
    runner = cli._ShareTunnel(port=8888, bind_host=bind_host, verbose=False)
    with (
        patch.object(cli, "_ensure_cloudflared_binary", return_value=cloudflared),
        patch.object(cli.subprocess, "Popen", autospec=True) as popen,
    ):
        assert runner.launch() is popen.return_value

    assert runner._process is popen.return_value
    popen.assert_called_once()
    command, = popen.call_args.args
    assert command == [str(cloudflared), "tunnel", "--url", f"http://{url_host}:8888"]
    kwargs = popen.call_args.kwargs
    assert isinstance(kwargs, dict)
    assert kwargs["stdout"] == cli.subprocess.PIPE
    assert kwargs["stderr"] == cli.subprocess.STDOUT
    assert kwargs["shell"] is False


def test_share_tunnel_runner_reads_cleaned_url() -> None:
    runner = cli._ShareTunnel(port=7070, bind_host="127.0.0.1", verbose=False)
    process = SimpleNamespace(
        stdout=iter(["\x1b[32mINFO https://example.trycloudflare.com).\n"])
    )

    assert runner.read_url(process) == "https://example.trycloudflare.com"


def test_share_tunnel_runner_stop_terminates_owned_process() -> None:
    runner = cli._ShareTunnel(port=7070, bind_host="127.0.0.1", verbose=False)
    process = create_autospec(cli.subprocess.Popen, instance=True)
    process.poll.return_value = None
    process.wait.return_value = 0
    runner._process = process

    runner.stop()

    assert runner._stop_event.is_set()
    process.terminate.assert_called_once_with()
    process.wait.assert_called_once()
    process.kill.assert_not_called()


def test_share_stop_during_binary_lookup_prevents_late_launch(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    runner = cli._ShareTunnel(port=8888, bind_host="127.0.0.1", verbose=False)

    def cancel_during_lookup() -> Path:
        runner.stop()
        return tmp_path / "cloudflared"

    monkeypatch.setattr(cli, "_ensure_cloudflared_binary", cancel_during_lookup)
    monkeypatch.setattr(cli, "start_process", lambda *a, **kw: pytest.fail("late tunnel"))
    runner.run()
    assert runner._process is None
