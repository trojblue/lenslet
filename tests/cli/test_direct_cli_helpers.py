from __future__ import annotations

from io import StringIO

import pytest

import lenslet.cli.browse_args as cli_browse_args
import lenslet.cli.common as cli_common
import lenslet.cli.rank as cli_rank
import lenslet.degraded as degraded
from tests.api.import_probe import run_import_probe


def test_cli_common_find_available_port_rejects_empty_range() -> None:
    with pytest.raises(RuntimeError, match="No available port"):
        cli_common._find_available_port("127.0.0.1", start_port=7070, max_tries=0)


def test_thumbnail_cache_budget_is_explicit_and_bounded() -> None:
    parse = cli_browse_args._parse_browse_args_or_exit
    assert parse(["."]).thumb_cache_mib == 200
    assert parse([".", "--thumb-cache-mib", "8192"]).thumb_cache_mib == 8192
    assert parse([".", "--no-thumb-cache"]).thumb_cache_mib == 0
    assert parse([".", "--thumb-cache-mib", "0"]).thumb_cache_mib == 0
    with pytest.raises(SystemExit):
        parse([".", "--thumb-cache-mib", "-1"])
    with pytest.raises(SystemExit):
        parse([".", "--thumb-cache-mib", "8192", "--no-thumb-cache"])


def test_browse_cli_import_keeps_optional_runtime_dependencies_lazy() -> None:
    run_import_probe(
        "import lenslet.cli.browse as browse\nassert callable(browse._main_browse)",
        "PIL", "huggingface_hub", "boto3", "uvicorn", "watchfiles", "pyarrow",
        "lenslet.web.serve", "lenslet.embeddings.embedder",
        "lenslet.storage.local.preindex", "lenslet.web.og.rendering",
    )


def _parse(*argv: str) -> cli_browse_args.BrowseCliArgs:
    parser = cli_browse_args._build_browse_parser()
    return cli_browse_args.BrowseCliArgs.from_namespace(parser.parse_args(argv))


def test_browse_parser_uses_thumbnail_defaults_and_respects_overrides() -> None:
    defaults = _parse("/tmp/gallery")
    custom = _parse("/tmp/gallery", "--thumb-size", "256", "--thumb-quality", "86")
    assert (defaults.thumb_size, defaults.thumb_quality) == (384, 70)
    assert (custom.thumb_size, custom.thumb_quality) == (256, 86)


def test_browse_parser_populates_table_path_column() -> None:
    args = _parse("/tmp/items.parquet", "--source-column", "image_uri", "--path-column", "display_path")
    assert args.source_column == "image_uri"
    assert args.path_column == "display_path"


def test_browse_parser_populates_trust_remote_paths() -> None:
    assert _parse("hf://owner/repo", "--trust-remote-paths").trust_remote_paths is True


def test_browse_parser_populates_allow_remote_writes() -> None:
    assert _parse("/tmp/items.parquet", "--allow-remote-writes").allow_remote_writes is True


def test_browse_parser_uses_dimension_probe_vocabulary() -> None:
    args = _parse("/tmp/items.parquet", "--no-cache-dimensions", "--probe-dimensions")
    assert args.dimension_cache == "none"
    assert args.cache_dimensions is False
    assert args.skip_dimension_probe is False


def test_browse_parser_exposes_source_dimension_write_opt_in() -> None:
    args = _parse("/tmp/items.parquet", "--write-source-dimensions")
    assert args.dimension_cache == "source"
    assert args.cache_dimensions is True


def test_browse_parser_only_exposes_state_changing_embedding_cache_flag() -> None:
    assert _parse("/tmp/items.parquet", "--no-embedding-cache").embedding_cache is False
    with pytest.raises(SystemExit):
        _parse("/tmp/items.parquet", "--embedding-cache")


def test_browse_parser_version_uses_explicit_version_resolver(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    import lenslet.version as version_module

    monkeypatch.setattr(version_module, "get_version", lambda: "9.8.7-test")

    with pytest.raises(SystemExit) as exc_info:
        cli_browse_args._parse_browse_args_or_exit(["--version"])

    assert exc_info.value.code == 0
    assert capsys.readouterr().out == "lenslet 9.8.7-test\n"


def test_rank_cli_exits_before_server_start_for_missing_dataset(
    capsys: pytest.CaptureFixture[str],
) -> None:
    with pytest.raises(SystemExit) as exc_info:
        cli_rank._main_rank(["/definitely/missing/ranking.json"])

    assert exc_info.value.code == 1
    assert "dataset file does not exist" in capsys.readouterr().err


def test_degraded_report_returns_structured_notice() -> None:
    stream = StringIO()

    notice = degraded.report_degraded_feature(
        "embedding detection",
        detail="schema unavailable",
        impact="search disabled",
        stream=stream,
    )

    assert notice == degraded.DegradedFeature(
        feature="embedding detection",
        detail="schema unavailable",
        startup_continues=True,
    )
    assert "embedding detection degraded: schema unavailable; search disabled" in stream.getvalue()
