from __future__ import annotations

from pathlib import Path
from typing import Any

import lenslet.cli.browse as cli_browse
import lenslet.web.app.local as local_app
from lenslet.cli.hf_table import RemoteTableLoadResult
from lenslet.embeddings.config import EmbeddingConfig
from lenslet.server import BrowseAppOptions, EmbeddingAppOptions
from lenslet.storage.table.launch import TableLaunchNotice, TableLaunchRequest, TableLaunchResult
from lenslet.terminal_banner import terminal_cell_width
from lenslet.workspace import Workspace

_BANNER_BORDER_WIDTH = terminal_cell_width("┌─────────────────────────────────────────────────┐")


def _browse_args(**overrides: Any) -> cli_browse.BrowseCliArgs:
    base: dict[str, Any] = {
        "directory": "/tmp/gallery",
        "host": "127.0.0.1",
        "port": None,
        "thumb_size": 256,
        "thumb_quality": 70,
        "source_column": None,
        "path_column": None,
        "base_dir": None,
        "dimension_cache": "workspace",
        "cache_dimensions": False,
        "skip_dimension_probe": True,
        "thumb_cache_mib": 200,
        "og_preview": False,
        "reload": False,
        "no_write": False,
        "trust_remote_paths": False,
        "embedding_column": None,
        "embedding_metric": None,
        "embed": False,
        "batch_size": 32,
        "parquet_batch_size": 256,
        "num_workers": 8,
        "embedding_preload": False,
        "embedding_cache": True,
        "embedding_cache_dir": None,
        "verbose": False,
        "share": False,
        "allow_remote_writes": False,
    }
    base.update(overrides)
    return cli_browse.BrowseCliArgs(**base)


def test_share_banner_and_launch_are_read_only() -> None:
    args = _browse_args(share=True, host="0.0.0.0")
    target = cli_browse.BrowseTarget(
        raw_target="/tmp/gallery",
        target=Path("/tmp/gallery"),
        is_table_file=False,
        is_remote_table=False,
    )

    assert cli_browse._workspace_label_for_banner(args, target) == "shared read-only"
    assert cli_browse._trusted_write_origins_for_browse_launch(args, 7070) == ()


def test_share_banner_reports_explicit_public_write_override(tmp_path: Path, capsys) -> None:
    root = tmp_path / "gallery"
    root.mkdir()
    args = _browse_args(directory=str(root), host="0.0.0.0", share=True, allow_remote_writes=True)
    target = cli_browse.BrowseTarget(
        raw_target=str(root),
        target=root,
        is_table_file=False,
        is_remote_table=False,
    )

    assert cli_browse._workspace_label_for_banner(args, target) == "publicly writable"

    cli_browse._print_browse_banner(args, target, 7070)

    output = capsys.readouterr().out
    assert "http://127.0.0.1:7070" in output
    assert "network address and port 7070" in output
    assert "read-only" not in output
    assert "Workspace: publicly writable" in output
    assert "WARNING: Remote writes enabled." in output
    assert "Anyone with the server URL can modify workspace data." in output


def test_share_banner_server_row_stays_aligned(tmp_path: Path, capsys) -> None:
    root = tmp_path / "gallery"
    root.mkdir()
    args = _browse_args(directory=str(root), share=True)
    target = cli_browse.BrowseTarget(
        raw_target=str(root),
        target=root,
        is_table_file=False,
        is_remote_table=False,
    )

    cli_browse._print_browse_banner(args, target, 7072)

    output = capsys.readouterr().out
    banner_lines = [
        line for line in output.splitlines() if line.startswith(("┌", "│", "├", "└"))
    ]
    assert "│  Server:    http://127.0.0.1:7072               │" in banner_lines
    assert {terminal_cell_width(line) for line in banner_lines} == {_BANNER_BORDER_WIDTH}


def test_local_browse_launch_keeps_trusted_write_origins() -> None:
    origins = cli_browse._trusted_write_origins_for_browse_launch(_browse_args(), 7070)

    assert origins == (
        "http://127.0.0.1:7070",
        "http://localhost:7070",
        "http://[::1]:7070",
    )


def test_directory_items_parquet_launch_result_passed_to_create_app(
    monkeypatch,
    tmp_path: Path,
    capsys,
) -> None:
    root = tmp_path / "gallery"
    root.mkdir()
    (root / "items.parquet").write_bytes(b"unused by fake launch")
    sentinel_app = object()
    launch_result = TableLaunchResult(
        storage=object(),
        effective_root=str(root),
        default_root=str(root),
        notices=(TableLaunchNotice(kind="test", message="[lenslet] prepared once"),),
    )
    captured: dict[str, Any] = {}

    def _fake_prepare_table_launch(request: TableLaunchRequest) -> TableLaunchResult:
        captured["request"] = request
        return launch_result

    def _fake_create_local_app(root_path: str, *, options, table_launch=None) -> object:
        captured["root_path"] = root_path
        captured["options"] = options
        captured["table_launch"] = table_launch
        return sentinel_app

    monkeypatch.setattr(cli_browse, "prepare_table_launch", _fake_prepare_table_launch)
    monkeypatch.setattr(local_app, "create_local_app", _fake_create_local_app)

    plan = cli_browse.BrowseLaunchPlan(
        args=_browse_args(directory=str(root), cache_dimensions=False),
        target_info=cli_browse.BrowseTarget(
            raw_target=str(root),
            target=root.resolve(),
            is_table_file=False,
            is_remote_table=False,
        ),
        port=7070,
        dataset_workspace=Workspace.for_dataset(str(root), can_write=True),
        preindex_signature=None,
        embedding_config=EmbeddingConfig(),
        browse_options=BrowseAppOptions(),
        embedding_options=EmbeddingAppOptions(),
        trusted_write_origins=(),
    )
    app = cli_browse._create_browse_app_or_exit(plan)

    assert app is sentinel_app
    request = captured["request"]
    assert isinstance(request, TableLaunchRequest)
    assert request.parquet_path == root.resolve() / "items.parquet"
    assert request.base_dir == str(root.resolve())
    assert request.cache_dimensions is False
    assert request.dimension_cache_dir == plan.dataset_workspace.dimension_cache_dir()
    assert captured["table_launch"] is launch_result
    assert captured["root_path"] == str(root.resolve())
    launch_session = captured["options"].launch_session
    assert launch_session.kind == "local_items_parquet"
    assert launch_session.loaded_from_label == "Local Parquet"
    assert launch_session.target_label == ".../items.parquet"
    assert launch_session.title_label == "items.parquet"
    assert launch_session.copy_command is None
    assert capsys.readouterr().out.count("[lenslet] prepared once") == 1


def test_directory_launch_supplies_local_folder_session(monkeypatch, tmp_path: Path) -> None:
    root = tmp_path / "images"
    root.mkdir()
    captured: dict[str, Any] = {}
    sentinel_app = object()

    def _fake_create_app(root_path: str, *, options) -> object:
        captured["root_path"] = root_path
        captured["options"] = options
        return sentinel_app

    monkeypatch.setattr(cli_browse.server_api, "create_app", _fake_create_app)

    plan = cli_browse.BrowseLaunchPlan(
        args=_browse_args(directory=str(root)),
        target_info=cli_browse.BrowseTarget(
            raw_target=str(root),
            target=root.resolve(),
            is_table_file=False,
            is_remote_table=False,
        ),
        port=7070,
        dataset_workspace=Workspace.for_dataset(str(root), can_write=True),
        preindex_signature=None,
        embedding_config=EmbeddingConfig(),
        browse_options=BrowseAppOptions(),
        embedding_options=EmbeddingAppOptions(),
        trusted_write_origins=(),
    )

    app = cli_browse._create_browse_app_or_exit(plan)

    assert app is sentinel_app
    launch_session = captured["options"].launch_session
    assert launch_session.kind == "local_folder"
    assert launch_session.loaded_from_label == "Local folder"
    assert launch_session.target_label == ".../images"
    assert launch_session.title_label == "images"
    assert launch_session.copy_command is None


def test_local_parquet_launch_supplies_session(monkeypatch, tmp_path: Path) -> None:
    table_path = tmp_path / "items.parquet"
    table_path.write_bytes(b"unused by fake launch")
    captured: dict[str, Any] = {}
    sentinel_app = object()
    launch_result = TableLaunchResult(
        storage=object(),
        effective_root=str(tmp_path),
        default_root=str(tmp_path),
        notices=(),
    )

    def _fake_create_app_from_storage(storage, *, options):
        captured["options"] = options
        return sentinel_app

    monkeypatch.setattr(cli_browse, "prepare_table_launch", lambda request: launch_result)
    monkeypatch.setattr(cli_browse.server_api, "create_app_from_storage", _fake_create_app_from_storage)

    plan = cli_browse.BrowseLaunchPlan(
        args=_browse_args(directory=str(table_path), allow_remote_writes=True),
        target_info=cli_browse.BrowseTarget(
            raw_target=str(table_path),
            target=table_path.resolve(),
            is_table_file=True,
            is_remote_table=False,
        ),
        port=7070,
        dataset_workspace=None,
        preindex_signature=None,
        embedding_config=EmbeddingConfig(),
        browse_options=BrowseAppOptions(),
        embedding_options=EmbeddingAppOptions(),
        trusted_write_origins=(),
    )

    app = cli_browse._create_browse_app_or_exit(plan)

    assert app is sentinel_app
    assert captured["options"].allow_remote_writes is True
    launch_session = captured["options"].launch_session
    assert launch_session.kind == "local_parquet"
    assert launch_session.loaded_from_label == "Local Parquet"
    assert launch_session.target_label == ".../items.parquet"
    assert launch_session.copy_command is None


def test_remote_table_launch_uses_detected_source_column(monkeypatch) -> None:
    sentinel_app = object()
    rows = [{"image_url": "https://example.test/a.jpg", "path": "a.jpg"}]
    captured: dict[str, Any] = {}

    def _fake_load_remote_table(uri: str, *, source_column: str | None = None):
        captured["uri"] = uri
        captured["requested_source_column"] = source_column
        return RemoteTableLoadResult(table=rows, source_column="image_url")

    def _fake_create_app_from_table(table, *, options):
        captured["table"] = table
        captured["options"] = options
        return sentinel_app

    monkeypatch.setattr(cli_browse, "_load_remote_table", _fake_load_remote_table)
    monkeypatch.setattr(cli_browse.server_api, "create_app_from_table", _fake_create_app_from_table)

    plan = cli_browse.BrowseLaunchPlan(
        args=_browse_args(directory="owner/repo", skip_dimension_probe=True),
        target_info=cli_browse.BrowseTarget(
            raw_target="owner/repo",
            target=None,
            is_table_file=False,
            is_remote_table=True,
            remote_kind="hf",
            remote_uri="hf://owner/repo",
        ),
        port=7070,
        dataset_workspace=None,
        preindex_signature=None,
        embedding_config=EmbeddingConfig(),
        browse_options=BrowseAppOptions(),
        embedding_options=EmbeddingAppOptions(),
        trusted_write_origins=(),
    )

    app = cli_browse._create_remote_table_app_or_exit(plan)

    assert app is sentinel_app
    assert captured["uri"] == "hf://owner/repo"
    assert captured["requested_source_column"] is None
    assert captured["table"] is rows
    assert captured["options"].source_column == "image_url"
    assert captured["options"].allow_local is False
    assert captured["options"].source_refresh == "restart-required"
    launch_session = captured["options"].launch_session
    assert launch_session.kind == "hf_dataset"
    assert launch_session.loaded_from_label == "Hugging Face dataset"
    assert launch_session.target_label == "owner/repo"
    assert launch_session.detail_label == "Read-only session"
    assert launch_session.copy_command == "lenslet owner/repo --source-column image_url"


def test_remote_table_launch_prefers_explicit_source_column(monkeypatch) -> None:
    captured: dict[str, Any] = {}

    monkeypatch.setattr(
        cli_browse,
        "_load_remote_table",
        lambda uri, *, source_column=None: RemoteTableLoadResult(
            table=[{"explicit": "https://example.test/a.jpg"}],
            source_column="detected",
        ),
    )
    monkeypatch.setattr(
        cli_browse.server_api,
        "create_app_from_table",
        lambda table, *, options: captured.setdefault("options", options),
    )

    plan = cli_browse.BrowseLaunchPlan(
        args=_browse_args(
            directory="owner/repo",
            source_column="explicit",
            skip_dimension_probe=True,
        ),
        target_info=cli_browse.BrowseTarget(
            raw_target="owner/repo",
            target=None,
            is_table_file=False,
            is_remote_table=True,
            remote_kind="hf",
            remote_uri="hf://owner/repo",
        ),
        port=7070,
        dataset_workspace=None,
        preindex_signature=None,
        embedding_config=EmbeddingConfig(),
        browse_options=BrowseAppOptions(),
        embedding_options=EmbeddingAppOptions(),
        trusted_write_origins=(),
    )

    cli_browse._create_remote_table_app_or_exit(plan)

    assert captured["options"].source_column == "explicit"
    assert captured["options"].launch_session.copy_command == "lenslet owner/repo --source-column explicit"


def test_remote_table_launch_can_trust_remote_local_paths(monkeypatch, capsys) -> None:
    captured: dict[str, Any] = {}

    monkeypatch.setattr(
        cli_browse,
        "_load_remote_table",
        lambda uri, *, source_column=None: RemoteTableLoadResult(
            table=[{"image_path": "/data/images/a.jpg"}],
            source_column="image_path",
        ),
    )
    monkeypatch.setattr(
        cli_browse.server_api,
        "create_app_from_table",
        lambda table, *, options: captured.setdefault("options", options),
    )

    plan = cli_browse.BrowseLaunchPlan(
        args=_browse_args(
            directory="owner/repo",
            trust_remote_paths=True,
            skip_dimension_probe=True,
        ),
        target_info=cli_browse.BrowseTarget(
            raw_target="owner/repo",
            target=None,
            is_table_file=False,
            is_remote_table=True,
            remote_kind="hf",
            remote_uri="hf://owner/repo",
        ),
        port=7070,
        dataset_workspace=None,
        preindex_signature=None,
        embedding_config=EmbeddingConfig(),
        browse_options=BrowseAppOptions(),
        embedding_options=EmbeddingAppOptions(),
        trusted_write_origins=(),
    )

    cli_browse._create_remote_table_app_or_exit(plan)

    assert captured["options"].allow_local is True
    assert "--trust-remote-paths" in captured["options"].launch_session.copy_command
    assert "--trust-remote-paths" in capsys.readouterr().out


def test_remote_table_launch_omits_copy_command_for_signed_uri(monkeypatch) -> None:
    captured: dict[str, Any] = {}

    monkeypatch.setattr(
        cli_browse,
        "_load_remote_table",
        lambda uri, *, source_column=None: RemoteTableLoadResult(
            table=[{"image_url": "https://example.test/a.jpg"}],
            source_column="image_url",
        ),
    )
    monkeypatch.setattr(
        cli_browse.server_api,
        "create_app_from_table",
        lambda table, *, options: captured.setdefault("options", options),
    )

    plan = cli_browse.BrowseLaunchPlan(
        args=_browse_args(
            directory="https://user:secret@example.test/items.parquet?sig=token",
            skip_dimension_probe=True,
        ),
        target_info=cli_browse.BrowseTarget(
            raw_target="https://user:secret@example.test/items.parquet?sig=token",
            target=None,
            is_table_file=False,
            is_remote_table=True,
            remote_kind="remote",
            remote_uri="https://user:secret@example.test/items.parquet?sig=token",
        ),
        port=7070,
        dataset_workspace=None,
        preindex_signature=None,
        embedding_config=EmbeddingConfig(),
        browse_options=BrowseAppOptions(),
        embedding_options=EmbeddingAppOptions(),
        trusted_write_origins=(),
    )

    cli_browse._create_remote_table_app_or_exit(plan)

    launch_session = captured["options"].launch_session
    assert launch_session.kind == "remote_parquet"
    assert launch_session.target_label == "https://example.test/items.parquet"
    assert launch_session.copy_command is None
    assert "secret" not in launch_session.model_dump_json()
    assert "sig=token" not in launch_session.model_dump_json()
