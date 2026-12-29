from __future__ import annotations

from pathlib import Path
import sys
from types import SimpleNamespace

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from lenslet.cli.hf_table import (
    RemoteTableLoadResult,
    load_hf_parquet_table,
    parse_hf_table_uri,
    select_hf_parquet_files,
)


def _write_parquet(path: Path, data: dict[str, list[object]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    pq.write_table(pa.table(data), path)


def _load_shards(
    monkeypatch: pytest.MonkeyPatch,
    uri: str,
    revision: str,
    shards: dict[str, Path],
    *,
    extra_files: tuple[str, ...] = (),
) -> RemoteTableLoadResult:
    calls: list[tuple[str, str, str, str]] = []

    class Hub:
        def list_repo_files(self, repo_id: str, *, repo_type: str, revision: str) -> list[str]:
            calls.append(("list", repo_id, repo_type, revision))
            return [*extra_files, *shards]

    def download(repo_id: str, filename: str, *, repo_type: str, revision: str) -> str:
        calls.append((filename, repo_id, repo_type, revision))
        return str(shards[filename])

    hub = SimpleNamespace(HfApi=Hub, hf_hub_download=download)
    monkeypatch.setitem(sys.modules, "huggingface_hub", hub)
    result = load_hf_parquet_table(uri)
    assert calls == [("list", "owner/repo", "dataset", revision)] + [
        (filename, "owner/repo", "dataset", revision) for filename in shards
    ]
    return result


def test_parse_hf_table_uri_supports_dataset_prefix_path_and_revision() -> None:
    parsed = parse_hf_table_uri("hf://datasets/owner/repo@abc123/data/train.parquet")

    assert parsed.repo_id == "owner/repo"
    assert parsed.revision == "abc123"
    assert parsed.path_in_repo == "data/train.parquet"


def test_select_hf_parquet_files_defaults_to_all_parquet_files() -> None:
    files = [
        "README.md",
        "data/train-00001.parquet",
        "data/train-00000.parquet",
        "notes/example.json",
    ]

    expected = ("data/train-00000.parquet", "data/train-00001.parquet")
    assert select_hf_parquet_files(files, "") == expected
    assert select_hf_parquet_files(files, "data") == expected


def test_load_hf_parquet_table_reads_shards_without_datasets_cast(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    shard_a = tmp_path / "s3key=train" / "train-00000.parquet"
    shard_b = tmp_path / "s3key=train" / "train-00001.parquet"
    _write_parquet(
        shard_a,
        {
            "s3key": ["https://example.test/r2/a"],
            "path": ["https://example.test/r2/a"],
            "width": [10],
            "score": [0.5],
        },
    )
    _write_parquet(
        shard_b,
        {
            "s3key": ["https://example.test/r2/b"],
            "path": ["https://example.test/r2/b"],
            "width": [12],
            "extra_label": ["kept"],
        },
    )

    result = _load_shards(
        monkeypatch,
        "hf://owner/repo@rev1",
        "rev1",
        {"data/train-00000.parquet": shard_a, "data/train-00001.parquet": shard_b},
        extra_files=("README.md",),
    )
    assert result.source_column == "s3key"
    assert result.table.num_rows == 2
    assert "score" in result.table.schema.names
    assert "extra_label" in result.table.schema.names
    assert result.table["score"].to_pylist() == [0.5, None]
    assert result.table["extra_label"].to_pylist() == [None, "kept"]


def test_load_hf_parquet_table_prefers_image_url_over_page_source_url(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    shard = tmp_path / "train-00000.parquet"
    _write_parquet(
        shard,
        {
            "source_url": [
                "https://example.test/report.html",
                "https://example.test/report.html",
            ],
            "image_url": [
                "https://images.example.test/a.webp",
                "https://images.example.test/r2/encoded-image-key",
            ],
            "width": [10, 12],
            "height": [8, 9],
        },
    )

    result = _load_shards(
        monkeypatch, "hf://owner/repo", "main", {"data/train-00000.parquet": shard},
    )
    assert result.source_column == "image_url"
