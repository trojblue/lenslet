from __future__ import annotations

import json
from collections.abc import Callable
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import ANY, patch

import pytest
import uvicorn

import lenslet.cli.browse as cli_browse
import lenslet.cli.browse_args as cli_browse_args
import lenslet.cli.main as cli_main
import lenslet.cli.rank as cli_rank
import lenslet.ranking.app as ranking_app
import lenslet.server as server
from tests.helpers import make_image


@pytest.mark.parametrize(
    ("host", "url_host"),
    [("127.0.0.1", "127.0.0.1"), ("0.0.0.0", "127.0.0.1"), ("::1", "[::1]")],
)
def test_cli_rank_subcommand_dispatch(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    host: str,
    url_host: str,
) -> None:
    make_image(tmp_path / "images/sample.jpg", (8, 8), (50, 100, 150))
    dataset_path = tmp_path / "ranking_dataset.json"
    dataset_path.write_text(
        json.dumps([{"instance_id": "1", "images": ["images/sample.jpg"]}]), encoding="utf-8",
    )
    listener = object()

    def reload_worker(target: Callable[..., None], *args: object) -> None:
        create.assert_not_called()  # Application setup belongs to the worker.
        target(*args)

    def start_server(instance: uvicorn.Server, *, sockets: list[object]) -> None:
        assert sockets == [listener]
        instance.started = True

    with (
        patch.object(ranking_app, "create_ranking_app", autospec=True) as create,
        patch.object(cli_rank, "_listen", return_value=nullcontext(listener)) as listen,
        patch.object(cli_rank, "_run_with_reload", side_effect=reload_worker) as reload,
        patch.object(uvicorn.Server, "run", autospec=True, side_effect=start_server) as run,
    ):
        create.return_value.state.ranking_results_path = tmp_path / "out/results.jsonl"
        cli_main.main([
            "rank", str(dataset_path), "--host", host, "--port", "7099",
            "--reload", "--results-path", "out/results.jsonl",
        ])

    listen.assert_called_once_with(host, 7099)
    reload.assert_called_once()
    create.assert_called_once_with(
        dataset_path.resolve(),
        results_path="out/results.jsonl",
        trusted_write_origins=(
            "http://127.0.0.1:7099",
            "http://localhost:7099",
            "http://[::1]:7099",
        ),
    )
    run.assert_called_once()
    config = run.call_args.args[0].config
    assert not config.reload
    assert config.host == host
    assert config.port == 7099
    assert config.log_level == "warning"
    output = capsys.readouterr().out
    assert f"http://{url_host}:7099" in output
    assert ("Remote browsers have read-only access." in output) == (host == "0.0.0.0")


@pytest.fixture
def gallery(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "gallery"
    root.mkdir()
    monkeypatch.setattr(cli_browse, "_find_available_port", lambda host, start_port=7070: 7070)
    return root


def test_cli_browse_invocation_still_routes_to_existing_factory(gallery: Path) -> None:
    with (
        patch.object(server, "create_app", autospec=True) as create,
        patch("lenslet.web.serve.run_browse_server", autospec=True) as run,
    ):
        cli_main.main([str(gallery)])

    create.assert_called_once_with(root_path=str(gallery.resolve()), options=ANY)
    assert run.call_args.args[0] is create.return_value
    run.assert_called_once_with(
        create.return_value, host="127.0.0.1", port=7070, log_level="warning", sockets=None,
    )


def test_normalize_browse_args_disables_cache_write_for_no_write(
    capsys: pytest.CaptureFixture[str],
) -> None:
    args = cli_browse_args._parse_browse_args_or_exit([
        "/tmp/gallery", "--thumb-size", "256", "--no-write", "--write-source-dimensions",
    ])
    normalized = cli_browse._normalize_browse_args(args)

    assert normalized.cache_dimensions is False
    assert normalized.dimension_cache == "workspace"
    assert args.cache_dimensions is True
    assert args.dimension_cache == "source"
    assert "--no-write uses a temp workspace dimension cache" in capsys.readouterr().out


def test_browse_args_parser_and_normalizer_are_directly_covered(
    capsys: pytest.CaptureFixture[str],
) -> None:
    parser = cli_browse_args._build_browse_parser()
    namespace = parser.parse_args(["/tmp/gallery", "--port", "7080", "--no-write"])

    args = cli_browse_args.BrowseCliArgs.from_namespace(namespace)
    normalized = cli_browse_args._normalize_browse_args(args)

    assert args.port == 7080
    assert args.no_write is True
    assert normalized.cache_dimensions is False
    assert normalized.dimension_cache == "workspace"
    assert capsys.readouterr().out == ""


def test_cli_browse_reports_factory_init_failure(
    gallery: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    with (
        patch.object(server, "create_app", autospec=True, side_effect=RuntimeError("broken startup")),
        pytest.raises(SystemExit) as exc_info,
    ):
        cli_main.main([str(gallery)])

    assert exc_info.value.code == 1
    assert "Error: failed to initialize browse mode: broken startup" in capsys.readouterr().err
