"""A query key and the raw source name may differ for the same table field."""
from __future__ import annotations

from pathlib import Path

from PIL import Image
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from lenslet.browse.query import (
    BrowseFilterAst,
    BrowseQuerySpec,
    BrowseWindowProjection,
    CategoricalInFilter,
    DerivedMetricCategoricalTerm,
    DerivedMetricNumericTerm,
    DerivedMetricSpec,
    MetricRangeFilter,
    MetricSortSpec,
)
from lenslet.storage.table import TableStorage, TableStorageOptions
from lenslet.storage.table.launch import TableLaunchRequest, prepare_table_launch


@pytest.mark.parametrize("nested", [False, True])
def test_padded_parquet_fields_keep_their_values_across_queries(tmp_path: Path, nested: bool) -> None:
    Image.new("RGB", (10, 7)).save(tmp_path / "frame.jpg")
    rows = range(1300)
    scores = (
        {" metrics ": [{" score ": i} for i in rows]}
        if nested else {" score ": list(rows)}
    )
    table = pa.table({
        "source": ["frame.jpg"] * len(rows),
        "path": [f"frame-{i}.jpg" for i in rows],
        " scene ": ["road" if i % 2 else "forest" for i in rows],
        " identifier ": [2**53 + i for i in rows],
        **scores,
    })
    source = tmp_path / "fields.parquet"
    pq.write_table(table, source, row_group_size=300)
    storage = prepare_table_launch(TableLaunchRequest(
        parquet_path=source, base_dir=str(tmp_path), source_column="source", path_column="path",
        cache_dimensions=False, skip_dimension_probe=True,
    )).storage
    assert storage.metric_keys() == ["score"]
    assert storage.categorical_keys() == ["scene"]

    spec = BrowseQuerySpec(
        "/", True, 0, 2,
        filters=BrowseFilterAst((MetricRangeFilter("score", 100, 1200), CategoricalInFilter("scene", ("forest",)))),
        derived_metric=DerivedMetricSpec(
            "review", "Review", 0, (DerivedMetricNumericTerm("score", 2, "invalid"),),
            (DerivedMetricCategoricalTerm("scene", "forest", 1),),
        ),
        sort=MetricSortSpec("@derived/review", "desc"),
        projection=BrowseWindowProjection(("score", "@derived/review"), ("scene",)),
    )
    result = storage.query_browse_scope(spec)
    assert result.filtered_total == 551
    assert [item.path for item in result.items] == ["frame-1200.jpg", "frame-1198.jpg"]
    assert result.items[0].metrics == {"score": 1200, "@derived/review": 2401}
    assert result.items[0].categoricals == {"scene": "forest"}
    facets = storage.facet_summary_for_query(spec)
    assert facets["metrics"]["score"]["histogram"]["count"] == 551
    assert facets["categoricals"]["scene"]["values"] == [{"value": "forest", "population_count": 551}]
    path = "/frame-1200.jpg"
    assert storage.categoricals_for_path(path) == {"scene": "forest"}
    assert storage.sidecar_enrichment_for_path(path)["table_fields"] == {
        " scene ": "forest", " identifier ": str(2**53 + 1200),
    }
    storage.set_sidecar(path, {"metrics": {" score ": -1}})
    assert storage.query_browse_scope(spec).filtered_total == 550
    storage.set_sidecar(path, {"metrics": {}})
    assert storage.with_hidden_sources().query_browse_scope(spec).items[0].metrics == result.items[0].metrics


def test_column_aliases_prefer_exact_names_and_keep_other_fields_for_inspection() -> None:
    storage = TableStorage([
        {
            "source": "https://example.test/frame.jpg", "path": "frame.jpg",
            " score ": 1, "score": 2, " first": 3, "first ": 4,
            " scene ": "road", "scene": "forest",
            "metrics": {" quality ": 5, "quality": 6, " seed ": 2**53 + 1},
        },
        {
            "source": "https://example.test/next.jpg", "path": "next.jpg",
            "metrics": {" quality ": 7},
        },
    ], options=TableStorageOptions(source_column="source", path_column="path", skip_dimension_probe=True))
    path = "/frame.jpg"
    assert storage.get_browse_item(path).metrics == {"score": 2, "first": 3, "quality": 6}
    assert storage.categoricals_for_path(path) == {"scene": "forest"}
    fields = storage.sidecar_enrichment_for_path(path)["table_fields"]
    assert fields[" score "] == 1
    assert fields["first "] == 4
    assert fields[" scene "] == "road"
    assert fields["metrics"] == {" quality ": 5, " seed ": str(2**53 + 1)}
    assert not storage.get_browse_item("/next.jpg").metrics
    assert storage.sidecar_enrichment_for_path("/next.jpg")["table_fields"]["metrics"] == {" quality ": 7}
