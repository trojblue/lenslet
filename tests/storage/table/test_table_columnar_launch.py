from __future__ import annotations

from decimal import Decimal
import json
import math
from pathlib import Path

from PIL import Image
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from lenslet.storage.source import probe_headers
from lenslet.storage.source.media import MediaReadService
from lenslet.storage.table import TableStorage, TableStorageOptions, load_parquet_table, row_scan
from lenslet.storage.table.categoricals import ArrowCategoricalRows, build_categorical_columns
from lenslet.storage.table.input import table_to_columns
from lenslet.storage.table.launch import TableLaunchRequest, prepare_table_launch


def test_projected_file_preserves_column_order_and_missing_field_errors(tmp_path: Path) -> None:
    source = tmp_path / "rows.parquet"
    pq.write_table(pa.table({"path": ["a", "b"], "score": [2, 1]}), source, row_group_size=1)
    assert load_parquet_table(str(source), ["score", "path"]).column_names == ["score", "path"]
    assert load_parquet_table(str(source), []).num_rows == 2
    with pytest.raises(pa.ArrowInvalid):
        load_parquet_table(str(source), ["missing"])


def test_metadata_slices_preserve_signedness_nulls_and_exact_values() -> None:
    data = pa.table({
        "signed": pa.array([0, -(2**63), 2**63 - 1], pa.int64()),
        "unsigned": pa.array([0, 2**63, 2**64 - 1], pa.uint64()),
        "float": pa.array([0, 0.1, -0.5], pa.float32()),
        "decimal": [Decimal("0"), Decimal("0.123456789123456789"), Decimal("1")],
        "nullable": [0, None, 42],
    })
    for table in (data.slice(1), pa.concat_tables([data.slice(1, 1), data.slice(2)])):
        names, columns, count = table_to_columns(table, python_columns=set(table.column_names))
        assert count == 2
        assert {key: list(columns[key]) for key in names} == data.slice(1).to_pydict()


def test_typed_metrics_follow_accepted_rows_across_chunks(tmp_path: Path) -> None:
    Image.new("RGB", (10, 7)).save(tmp_path / "a.jpg")
    data = pa.table({
        "source": ["a.jpg", "missing.jpg", "a.jpg", "a.jpg", "a.jpg", "a.jpg"],
        "path": ["a.jpg", "b.jpg", "c.jpg", "d.jpg", "e.jpg", "f.jpg"],
        "width": [10] * 6,
        "height": [7] * 6,
        "quality": pa.array([0.125, 8, None, math.inf, -math.inf, math.nan], pa.float32()),
        "distance": pa.array([-2**53 + 1, 7, -1, 0, 2, 2**53 - 1], pa.int64()),
        "exact": pa.array([2**63 + row for row in range(6)], pa.uint64()),
    })
    storage = TableStorage(
        pa.concat_tables([data.slice(0, 2), data.slice(2)]),
        options=TableStorageOptions(root=str(tmp_path), source_column="source", path_column="path"),
    )
    columns = storage.query_engine.columns
    assert columns.row_ids == (0, 2, 3, 4, 5)
    assert columns.paths == ("a.jpg", "c.jpg", "d.jpg", "e.jpg", "f.jpg")
    assert set(columns.metrics) == {"quality", "distance"}
    for slot, row in enumerate(columns.row_ids):
        expected = storage._metrics_for_row(row)
        for key in columns.metrics:
            assert columns.metric_value(slot, key) == expected.get(key)
    assert columns.metric_value(1, "quality") is None
    assert columns.metric_value(4, "distance") == 2**53 - 1


@pytest.mark.parametrize("index_type", [pa.int8(), pa.int32(), pa.uint16()])
def test_category_dictionaries_follow_their_own_chunk_and_slice(index_type: pa.DataType) -> None:
    def chunk(labels: list[str], indices: list[int | None]) -> pa.DictionaryArray:
        return pa.DictionaryArray.from_arrays(pa.array(indices, type=index_type), pa.array(labels))

    first = chunk(["  海  ", "a%2Fb", " "], [0, 1, 0, None, 2])
    second = chunk(["a%2Fb", "  海  ", "y" * 257], [1, 0, 2, 1])
    table = pa.table({
        "scene": pa.chunked_array([first, second]),
        "dark": [False, True, False, None, True, False, True, None, True],
    }).slice(1, 7)
    provider = ArrowCategoricalRows(table)
    keys = ("dark", "scene")
    expected = {
        "dark": ("true", "false", None, "true", "false", "true", None),
        "scene": ("a%2Fb", "海", None, None, "海", "a%2Fb", None),
    }
    order = tuple(range(7))
    assert provider.project(keys, order) == expected
    assert build_categorical_columns(provider, keys, order[::-1]) == {
        key: values[::-1] for key, values in expected.items()
    }


def test_parquet_categories_stay_on_their_source_rows_after_a_skip(tmp_path: Path) -> None:
    Image.new("RGB", (10, 7)).save(tmp_path / "photo.jpg")
    source = tmp_path / "categories.parquet"
    pq.write_table(pa.table({
        "source": ["photo.jpg", "missing.jpg", "photo.jpg", "photo.jpg", "photo.jpg"],
        "path": ["a.jpg", "b.jpg", "c.jpg", "d.jpg", "e.jpg"],
        "scene": ["one", "skip", None, " two ", "one"],
    }), source, row_group_size=2)
    storage = prepare_table_launch(TableLaunchRequest(
        parquet_path=source, base_dir=str(tmp_path), source_column="source", path_column="path",
        cache_dimensions=False, skip_dimension_probe=True,
    )).storage
    columns = storage.query_engine.columns
    assert columns.row_ids == (0, 2, 3, 4)
    assert columns.categoricals["scene"] == ("one", None, "two", "one")


def test_local_aliases_share_metadata_only_within_one_validation_scan(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = tmp_path / "gallery"
    root.mkdir()
    photo = root / "photo.jpg"
    outside = tmp_path / "outside.jpg"
    Image.new("RGB", (16, 9)).save(photo)
    Image.new("RGB", (32, 18)).save(outside)
    (root / "linked.jpg").symlink_to(photo)
    (root / "escape.jpg").symlink_to(outside)
    files = ["photo"] * 3 + ["linked"] * 2 + ["escape"] * 2 + ["missing"] * 2
    rows = [
        {"source": f"{name}.jpg", "path": f"alias-{idx}.jpg", "width": None if idx == 2 else idx + 1, "height": 8}
        for idx, name in enumerate(files)
    ]
    checked: list[int] = []
    resolve = row_scan._resolve_local_source

    def checking(
        context: row_scan.TableIndexInput, source: str, idx: int,
    ) -> row_scan.LocalSourceResolution:
        checked.append(idx)
        return resolve(context, source, idx)

    monkeypatch.setattr(row_scan, "_resolve_local_source", checking)
    storage = TableStorage(rows, options=TableStorageOptions(
        root=str(root), source_column="source", path_column="path", skip_dimension_probe=False,
    ))
    assert sorted(checked) == [0, 2, 3, 4, 5, 6, 7, 8]
    assert storage.row_dimensions() == [(1, 8), (2, 8), (16, 9), (4, 8), (5, 8), None, None, None, None]
    storage.set_sidecar("/alias-1.jpg", {"notes": "second row only"})
    assert storage.get_sidecar_readonly("alias-1.jpg")["notes"] == "second row only"
    assert not storage.get_sidecar_readonly("alias-0.jpg").get("notes")
    assert storage.resolve_local_file_path("alias-1.jpg") == str(photo)
    photo.unlink()
    photo.symlink_to(outside)
    assert storage.resolve_local_file_path("alias-1.jpg") is None


@pytest.mark.parametrize("width_key", ["width", "w"])
def test_workspace_caches_only_probed_dimensions(tmp_path: Path, width_key: str) -> None:
    source = tmp_path / "items.parquet"
    cache = tmp_path / "cache"
    Image.new("RGB", (16, 9)).save(tmp_path / "photo.jpg")
    request = TableLaunchRequest(
        parquet_path=source, base_dir=str(tmp_path), source_column="source", path_column="path",
        cache_dimensions=False, skip_dimension_probe=True, dimension_cache_dir=cache,
    )
    data = {
        "source": ["photo.jpg"] * 2,
        "path": ["first.jpg", "second.jpg"],
        width_key: [18, 19],
        "height": [11, 10],
    }
    if width_key != "width":
        data["width"] = [20, 21]
    pq.write_table(pa.table(data), source)
    assert prepare_table_launch(request).storage.row_dimensions() == [(18, 11), (19, 10)]
    assert not cache.exists()
    data[width_key] = [18, None]
    pq.write_table(pa.table(data), source)
    assert prepare_table_launch(request).storage.row_dimensions() == [(18, 11), (16, 9)]
    payload = json.loads(next(cache.rglob("*.json")).read_text(encoding="utf-8"))
    assert [row["row"] for row in payload["rows"]] == [1]
    assert payload["rows"][0]["local_key"]


def test_workspace_remeasures_only_http_rows_when_the_requested_representation_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    table = tmp_path / "items.parquet"
    urls = ["https://example.test/a.jpg", "http://example.test/b.jpg"]
    Image.new("RGB", (16, 9)).save(tmp_path / "photo.jpg")
    pq.write_table(pa.table({"source": ["photo.jpg", "s3://bucket/c.jpg", *urls]}), table)
    request = TableLaunchRequest(
        parquet_path=table, base_dir=str(tmp_path), source_column="source",
        cache_dimensions=False, skip_dimension_probe=False, dimension_cache_dir=tmp_path / "cache",
    )
    probes: list[str] = []
    shape = (30, 20)

    def probe(
        _self: MediaReadService, source: str, name: str, *, path: str | None = None,
    ) -> tuple[tuple[int, int], int]:
        probes.append(source)
        return shape, 100

    monkeypatch.setattr(MediaReadService, "remote_header_info", probe)
    with monkeypatch.context() as previous:
        previous.setattr(probe_headers, "image_source_headers", lambda: {"Accept": "image/webp"})
        assert prepare_table_launch(request).storage.row_dimensions() == [(16, 9), shape, shape, shape]
    probes.clear()
    shape = (90, 60)
    monkeypatch.setattr(row_scan, "read_dimensions_fast", lambda path: pytest.fail(f"reopened {path}"))
    for _ in range(2):
        assert prepare_table_launch(request).storage.row_dimensions() == [(16, 9), (30, 20), shape, shape]
    assert sorted(probes) == sorted(urls)
