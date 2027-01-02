from __future__ import annotations

from contextlib import nullcontext
from io import BytesIO
from pathlib import Path
from unittest.mock import ANY, Mock, patch

import pytest

import lenslet.cli.browse as cli_browse
import lenslet.web.app.local as local_app
from lenslet.cli.browse_args import _parse_browse_args_or_exit
from lenslet.cli.hf_table import RemoteTableLoadResult
from lenslet.server import TableAppOptions
from lenslet.storage.table.launch import TableLaunchNotice, TableLaunchRequest, TableLaunchResult
from lenslet.terminal_banner import terminal_cell_width

_BANNER_BORDER_WIDTH = terminal_cell_width("┌─────────────────────────────────────────────────┐")


def _browse_args(directory: str | Path = "/tmp/gallery", *flags: str) -> cli_browse.BrowseCliArgs:
    return _parse_browse_args_or_exit(
        [str(directory), "--thumb-size", "256", "--no-og-preview", *flags]
    )


def _plan(target: str | Path, *flags: str) -> cli_browse.BrowseLaunchPlan:
    return cli_browse._plan_browse_launch_or_exit(_browse_args(target, "--port", "7070", *flags))


def _directory_target(root: Path) -> cli_browse.BrowseTarget:
    return cli_browse.BrowseTarget(str(root), root, is_table_file=False, is_remote_table=False)


def test_share_banner_and_launch_are_read_only() -> None:
    root = Path("/tmp/gallery")
    args = _browse_args(root, "--share", "--host", "0.0.0.0")
    assert cli_browse._workspace_label_for_banner(args, _directory_target(root)) == "shared read-only"
    assert cli_browse._trusted_write_origins_for_browse_launch(args, 7070) == ()


def test_share_banner_reports_explicit_public_write_override(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    root = tmp_path / "gallery"
    root.mkdir()
    args = _browse_args(root, "--host", "0.0.0.0", "--share", "--allow-remote-writes")
    target = _directory_target(root)
    assert cli_browse._workspace_label_for_banner(args, target) == "publicly writable"

    cli_browse._print_browse_banner(args, target, 7070)

    output = capsys.readouterr().out
    assert "http://127.0.0.1:7070" in output
    assert "network address and port 7070" in output
    assert "read-only" not in output
    assert "Workspace: publicly writable" in output
    assert "WARNING: Remote writes enabled." in output
    assert "Anyone with the server URL can modify workspace data." in output


def test_share_banner_server_row_stays_aligned(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    root = tmp_path / "gallery"
    root.mkdir()
    cli_browse._print_browse_banner(_browse_args(root, "--share"), _directory_target(root), 7072)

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
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    root = tmp_path / "gallery"
    root.mkdir()
    (root / "items.parquet").write_bytes(b"unused by fake launch")
    launch_result = TableLaunchResult(
        storage=object(),
        effective_root=str(root),
        default_root=str(root),
        notices=(TableLaunchNotice(kind="test", message="[lenslet] prepared once"),),
    )
    plan = _plan(root)
    with (
        patch.object(
            cli_browse, "prepare_table_launch", autospec=True, return_value=launch_result,
        ) as prepare,
        patch.object(local_app, "create_local_app", autospec=True) as create,
    ):
        app = cli_browse._create_browse_app_or_exit(plan)

    assert app is create.return_value
    prepare.assert_called_once()
    request = prepare.call_args.args[0]
    assert isinstance(request, TableLaunchRequest)
    assert request.parquet_path == root.resolve() / "items.parquet"
    assert request.base_dir == str(root.resolve())
    assert request.cache_dimensions is False
    assert plan.dataset_workspace is not None
    assert request.dimension_cache_dir == plan.dataset_workspace.dimension_cache_dir()
    create.assert_called_once_with(root_path=str(root.resolve()), options=ANY, table_launch=launch_result)
    assert create.call_args.kwargs["table_launch"] is launch_result
    launch_session = create.call_args.kwargs["options"].launch_session
    assert launch_session.kind == "local_items_parquet"
    assert launch_session.loaded_from_label == "Local Parquet"
    assert launch_session.target_label == ".../items.parquet"
    assert launch_session.title_label == "items.parquet"
    assert launch_session.copy_command is None
    assert capsys.readouterr().out.count("[lenslet] prepared once") == 1


def test_directory_launch_supplies_local_folder_session(tmp_path: Path) -> None:
    root = tmp_path / "images"
    root.mkdir()
    with patch.object(cli_browse.server_api, "create_app", autospec=True) as create:
        app = cli_browse._create_browse_app_or_exit(_plan(root))

    assert app is create.return_value
    create.assert_called_once_with(root_path=str(root.resolve()), options=ANY)
    launch_session = create.call_args.kwargs["options"].launch_session
    assert launch_session.kind == "local_folder"
    assert launch_session.loaded_from_label == "Local folder"
    assert launch_session.target_label == ".../images"
    assert launch_session.title_label == "images"
    assert launch_session.copy_command is None


def test_local_parquet_launch_supplies_session(tmp_path: Path) -> None:
    table_path = tmp_path / "items.parquet"
    table_path.write_bytes(b"unused by fake launch")
    launch_result = TableLaunchResult(
        storage=object(), effective_root=str(tmp_path), default_root=str(tmp_path), notices=(),
    )
    with (
        patch.object(cli_browse, "prepare_table_launch", autospec=True, return_value=launch_result),
        patch.object(cli_browse.server_api, "create_app_from_storage", autospec=True) as create,
    ):
        app = cli_browse._create_browse_app_or_exit(_plan(table_path, "--allow-remote-writes"))

    assert app is create.return_value
    create.assert_called_once_with(launch_result.storage, options=ANY)
    options = create.call_args.kwargs["options"]
    assert options.allow_remote_writes is True
    launch_session = options.launch_session
    assert launch_session.kind == "local_parquet"
    assert launch_session.loaded_from_label == "Local Parquet"
    assert launch_session.target_label == ".../items.parquet"
    assert launch_session.copy_command is None


def _remote_options(
    rows: list[dict[str, str]],
    detected: str,
    *,
    source_column: str | None = None,
    trust_paths: bool = False,
    uri: str | None = None,
) -> TableAppOptions:
    flags = ["--source-column", source_column] if source_column else []
    if trust_paths:
        flags.append("--trust-remote-paths")
    plan = _plan(uri or "owner/repo", *flags)
    loaded = RemoteTableLoadResult(table=rows, source_column=detected)
    with (
        patch.object(cli_browse, "_load_remote_table", autospec=True, return_value=loaded) as load,
        patch.object(cli_browse.server_api, "create_app_from_table", autospec=True) as create,
    ):
        app = cli_browse._create_remote_table_app_or_exit(plan)

    assert app is create.return_value
    load.assert_called_once_with(uri or "hf://owner/repo", source_column=source_column)
    create.assert_called_once()
    assert create.call_args.kwargs["table"] is rows
    return create.call_args.kwargs["options"]


def test_remote_table_launch_uses_detected_source_column() -> None:
    rows = [{"image_url": "https://example.test/a.jpg", "path": "a.jpg"}]
    options = _remote_options(rows, detected="image_url")
    assert options.source_column == "image_url"
    assert options.allow_local is False
    assert options.source_refresh == "restart-required"
    launch_session = options.launch_session
    assert launch_session.kind == "hf_dataset"
    assert launch_session.loaded_from_label == "Hugging Face dataset"
    assert launch_session.target_label == "owner/repo"
    assert launch_session.detail_label == "Read-only session"
    assert launch_session.copy_command == "lenslet owner/repo --source-column image_url"


def test_remote_table_launch_prefers_explicit_source_column() -> None:
    rows = [{"explicit": "https://example.test/a.jpg"}]
    options = _remote_options(rows, detected="detected", source_column="explicit")
    assert options.source_column == "explicit"
    assert options.launch_session.copy_command == "lenslet owner/repo --source-column explicit"


def test_remote_table_launch_can_trust_remote_local_paths(capsys: pytest.CaptureFixture[str]) -> None:
    rows = [{"image_path": "/data/images/a.jpg"}]
    options = _remote_options(rows, detected="image_path", trust_paths=True)
    assert options.allow_local is True
    assert "--trust-remote-paths" in options.launch_session.copy_command
    assert "--trust-remote-paths" in capsys.readouterr().out


def test_remote_table_launch_omits_copy_command_for_signed_uri() -> None:
    options = _remote_options(
        [{"image_url": "https://example.test/a.jpg"}],
        detected="image_url",
        uri="https://user:secret@example.test/items.parquet?sig=token",
    )
    launch_session = options.launch_session
    assert launch_session.kind == "remote_parquet"
    assert launch_session.target_label == "https://example.test/items.parquet"
    assert launch_session.copy_command is None
    assert "secret" not in launch_session.model_dump_json()
    assert "sig=token" not in launch_session.model_dump_json()


def test_remote_parquet_preserves_arrow_columns_after_download() -> None:
    import httpx
    import pyarrow as pa
    import pyarrow.parquet as pq

    table = pa.table({"image": ["a.png", "b.png"], "row": pa.array([None, 2**54 + 1], pa.int64())})
    buffer = BytesIO()
    pq.write_table(table, buffer)
    uri = "https://example.test/table.parquet?sig=token"
    response = httpx.Response(200, request=httpx.Request("GET", uri), content=buffer.getvalue())
    with patch("httpx.stream", return_value=nullcontext(response)) as stream:
        assert cli_browse._load_remote_table(uri).table.equals(table)
        stream.assert_called_once_with("GET", uri, follow_redirects=True, timeout=ANY)

    client = Mock()
    client.download_fileobj.side_effect = lambda bucket, key, file: file.write(buffer.getvalue())
    with patch.object(cli_browse, "create_s3_client", return_value=(None, client)):
        assert cli_browse._load_remote_table("s3://bucket/a/table.parquet").table.equals(table)
        client.download_fileobj.assert_called_once_with("bucket", "a/table.parquet", ANY)
        client.close.assert_called_once()


def test_download_failure_reports_status_without_signed_url() -> None:
    import httpx

    uri = "https://example.test/table.parquet?sig=token" + "x" * 4096
    plan = _plan(uri)
    assert cli_browse._display_target_for_banner(plan.target_info) == "https://example.test/table.parquet"
    response = httpx.Response(403, request=httpx.Request("GET", uri))
    with patch("httpx.stream", return_value=nullcontext(response)), pytest.raises(
        cli_browse.BrowseCliError, match="HTTP 403"
    ) as error:
        cli_browse._create_remote_table_app_or_exit(plan)
    assert "sig=token" not in str(error.value)

    with pytest.raises(cli_browse.BrowseCliError, match="host or port"):
        _plan("https://example.test:bad/table.parquet")
