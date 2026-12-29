from __future__ import annotations

from collections import Counter
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from lenslet.storage.table import launch
from lenslet.storage.table.source_refresh import TableSourceChangedError, TableSourceRefreshTracker


def test_launch_stops_rejected_fields_early_and_keeps_raw_categories(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = tmp_path / "fields.parquet"
    count = 256
    data = pa.table({
        "source": ["https://example.test/one.jpg"] * count,
        "path": [f"{i}.jpg" for i in range(count)],
        "distinct": [f"item-{i}" for i in range(count)],
        # The second chunk is individually eligible, but brings the total to 60.
        "spill": ["first"] * 64 + [f"label-{i % 59}" for i in range(count - 64)],
        "late": pa.array([None] * (count - 1) + ["  海  "]).dictionary_encode(),
        "long": ["short"] * (count - 1) + ["x" * 500],
        "flag": [True, False, None, False] * (count // 4),
        "score": list(range(count)),
        "details": [{"tags": ["a", "b"], "id": 2**60 + i} for i in range(count)],
    })
    pq.write_table(data, source, row_group_size=128)
    monkeypatch.setattr(launch, "_FIELD_BATCH_ROWS", 64)
    reads: Counter[str] = Counter()
    batches = pq.ParquetFile.iter_batches

    def track(self: pq.ParquetFile, **kwargs: Any) -> Iterator[pa.RecordBatch]:
        for batch in batches(self, **kwargs):
            reads.update(batch.schema.names)
            yield batch

    monkeypatch.setattr(pq.ParquetFile, "iter_batches", track)
    storage = launch.prepare_table_launch(launch.TableLaunchRequest(
        parquet_path=source, base_dir=None, source_column=None, path_column="path",
        cache_dimensions=False, skip_dimension_probe=True,
    )).storage
    assert reads["source"] == reads["path"] == 1
    assert reads["distinct"] == 1
    assert reads["spill"] == 2
    assert reads["late"] == reads["long"] == reads["flag"] == 4
    assert reads["details"] == reads["score"] == 0
    assert set(storage.categorical_keys()) == {"flag", "late"}
    assert storage.categoricals_for_path("/255.jpg") == {"flag": "false", "late": "海"}
    reads.clear()
    assert storage.sidecar_enrichment_for_path("/255.jpg")["table_fields"] == {
        "distinct": "item-255",
        "spill": "label-14",
        "late": "  海  ",
        "long": "x" * 500,
        "flag": False,
        "details": {"tags": ["a", "b"], "id": str(2**60 + 255)},
    }
    assert reads == {"distinct": 2, "spill": 2, "long": 2, "details": 2}


@pytest.mark.parametrize("requested, expected", [(None, "image_url"), ("SoUrCe", "source")])
def test_browse_scan_preserves_image_sample_and_explicit_choice(
    tmp_path: Path, requested: str | None, expected: str,
) -> None:
    # Only the first 50 rows determine image candidates, even when category
    # discovery examines a larger batch.
    source = tmp_path / "choices.parquet"
    data = pa.table({
        "source": ["https://example.test/a.jpg"] * 200,
        "image_url": ["https://example.test/b.jpg"] * 50 + ["missing"] * 150,
        "path": [f"{i}.jpg" for i in range(200)],
    })
    pq.write_table(data, source)
    selection = launch.select_browse_columns(
        parquet_path=source, schema=data.schema, readable_columns=None,
        request=launch.TableLaunchRequest(
            parquet_path=source, base_dir=None, source_column=requested, path_column="path",
            cache_dimensions=False, skip_dimension_probe=True,
        ),
    )
    assert selection.source_column == expected
    assert set(selection.columns or ()) == {"source", "path", "image_url"}
    assert set(selection.table_field_columns) == {"source", "image_url"} - {expected}


def test_lazy_detail_streams_large_groups_and_checks_each_new_window(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = tmp_path / "large.parquet"
    pq.write_table(pa.table({"field": [f"row-{i}" for i in range(19)]}), source, row_group_size=10)
    monkeypatch.setattr(launch, "_FIELD_BATCH_ROWS", 4)
    provider = launch.ParquetRowFieldProvider(source, ("field",))
    provider.set_source_refresh_tracker(TableSourceRefreshTracker.for_local_file(source))
    reads: list[int] = []
    batches = provider._parquet_file.iter_batches

    def track(**kwargs: Any) -> Iterator[pa.RecordBatch]:
        for batch in batches(**kwargs):
            reads.append(batch.num_rows)
            yield batch

    monkeypatch.setattr(provider._parquet_file, "iter_batches", track)
    for row in (0, 3, 1):
        assert provider(row) == {"field": f"row-{row}"}
    assert reads == [4]
    for row in (4, 7, 8, 9):
        assert provider(row) == {"field": f"row-{row}"}
    assert reads == [4, 4, 2]
    assert provider(18) == {"field": "row-18"}
    assert provider(9) == {"field": "row-9"}
    assert provider(2) == {"field": "row-2"}
    assert reads == [4, 4, 2, 4, 4, 1, 4]
    assert provider(-1) == provider(19) == {}
    source.unlink()
    assert provider(3) == {"field": "row-3"}
    with pytest.raises(TableSourceChangedError):
        provider(4)
