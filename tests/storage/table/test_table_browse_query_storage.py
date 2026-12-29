from __future__ import annotations

from array import array
from dataclasses import replace
import hashlib
from unittest.mock import patch

from lenslet.browse.query import (
    BrowseFilterAst,
    BrowseQuerySpec,
    BrowseWindowProjection,
    BuiltinSortSpec,
    CategoricalInFilter,
    DerivedMetricCategoricalTerm,
    DerivedMetricNumericTerm,
    DerivedMetricSpec,
    MetricRangeFilter,
    MetricSortSpec,
    NotesContainsFilter,
    SortTerm,
    StarsInFilter,
    WidthCompareFilter,
    derived_metric_key,
)
from lenslet.storage.table import TableStorage, TableStorageOptions, query_numeric


def _table_storage(rows: list[dict[str, object]]) -> TableStorage:
    return TableStorage(
        rows,
        options=TableStorageOptions(
            source_column="source",
            path_column="path",
            skip_dimension_probe=True,
            allow_local=False,
        ),
    )


def _rows() -> list[dict[str, object]]:
    return [
        {
            "source": f"https://example.test/gallery/img{index}.jpg",
            "path": f"gallery/img{index}.jpg",
            "width": 8,
            "height": 6,
            "source_column": "target" if index in {4, 5} else "other",
            "score": float(index),
        }
        for index in range(6)
    ]


def test_table_query_filters_full_scope_and_materializes_only_window() -> None:
    storage = _table_storage(_rows())
    row_store = storage._row_store
    assert row_store is not None
    assert row_store.materialized_item_count == 0

    result = storage.query_browse_scope(
        BrowseQuerySpec(
            path="/gallery",
            recursive=True,
            offset=0,
            limit=1,
            filters=BrowseFilterAst(
                and_clauses=(CategoricalInFilter("source_column", ("target",)),)
            ),
            sort=BuiltinSortSpec("name", "asc"),
        )
    )

    assert result.scope_total == 6
    assert result.filtered_total == 2
    assert [item.path for item in result.items] == ["gallery/img4.jpg"]
    assert row_store.materialized_item_count == 1
    assert result.metric_keys == ()
    assert result.categorical_keys == ()


def test_only_subsets_can_reuse_an_order_built_on_a_partial_interval() -> None:
    storage = _table_storage([
        {"source": f"https://example.test/{i}.jpg", "path": f"gallery/{i}.jpg",
         "x": i, "quality": i % 7, "detail": -i}
        for i in range(7000)
    ])
    engine = storage.query_engine
    scope = storage._require_row_store().rows_in_scope("gallery")
    sort = MetricSortSpec("quality", "desc", (SortTerm("metric", "detail", "asc"),))

    def check(low: int, size: int) -> None:
        bounds = MetricRangeFilter("x", low, low + size - 1)
        spec = BrowseQuerySpec("/gallery", True, 0, 20, sort=sort, filters=BrowseFilterAst((bounds,)))
        actual = engine.order(engine.analyze_filter(scope, spec), sort)
        expected = sorted(range(low, low + size), key=lambda i: (-(i % 7), -i))
        assert list(actual.ordered_row_ids) == expected

    with patch.object(query_numeric, "sort_positions", wraps=query_numeric.sort_positions) as sorts:
        check(4000, 3000)
        check(4200, 2600)
        assert sorts.call_count == 1
        check(3999, 3000)
        check(3900, 2200)
        assert sorts.call_count == 3


def test_changing_intervals_keep_source_order_positions_and_respect_edits() -> None:
    # Folder traversal, physical rows and numeric order are all different.
    rows = [
        {
            "source": None if i % 97 == 0 else f"https://example.test/img{i:04}.jpg",
            "path": f"gallery/group{i % 7}/img{i:04}.jpg",
            "quality": float(i % 5),
            "score": None if i % 23 == 0 else float((i * 257) % 4096),
            "x": float((i * 31) % 4096),
            "y": float(i % 8),
        }
        for i in range(4096)
    ]
    storage = _table_storage(rows)
    engine = storage.query_engine
    scope = storage._require_row_store().rows_in_scope("gallery")
    sort = MetricSortSpec("quality", "desc", (SortTerm("metric", "score", "asc"),))
    base = BrowseQuerySpec("/gallery", True, 0, 3, sort=sort)
    engine.order(engine.analyze_filter(scope, base), sort)

    with patch.object(query_numeric, "sort_positions", side_effect=AssertionError("re-sorted interval")):
        for low, high in ((100, 4000), (250, 3750), (0, 3440)):
            filters = BrowseFilterAst((MetricRangeFilter("x", low, high), MetricRangeFilter("y", 1, 7)))
            spec = replace(base, filters=filters)
            matching = [i for i in scope if low <= (31 * i) % 4096 <= high and i % 8]
            expected = sorted(matching, key=lambda i: (-(i % 5), (257 * i) % 4096 if i % 23 else 4096, i))
            analysis = engine.analyze_filter(scope, spec)
            order = engine.order(analysis, sort)
            assert list(analysis.row_ids) == matching
            assert list(order.ordered_row_ids) == expected
            assert order.position(expected[-1]) == len(expected) - 1
            assert order.position(97) is None
            assert order.positions({expected[10], expected[1], 97}, 3) == (1, 10)
            assert order.positions(set(expected[2:14]) | {97}, 10) == tuple(range(2, 12))
            digest = hashlib.sha256(engine.columns.source_generation.encode())
            digest.update(array("Q", expected))
            assert order.order_token == digest.hexdigest()[:24]
            selected = replace(spec, window_paths=(f"/{rows[expected[-1]]['path']}",))
            result = storage.query_browse_scope_from_analysis(selected, analysis, order)
            assert result.window_positions == (len(expected) - 1,)
            assert result.items[0].row_idx == expected[-1]

    edited = expected[2]
    storage.set_sidecar(f"/{rows[edited]['path']}", {"metrics": {"score": -1.0}})
    changed = engine.order(engine.analyze_filter(scope, spec), sort)
    assert changed.ordered_row_ids[0] == edited
    assert changed.order_token != order.order_token
    assert list(order.ordered_row_ids) == expected
    storage.replace_sidecars({})
    assert engine.order(engine.analyze_filter(scope, spec), sort).order_token == order.order_token


def test_interval_edits_reuse_matching_scope_until_text_or_dimensions_change() -> None:
    storage = _table_storage([
        {
            "source": f"https://example.test/img{i:04}.jpg",
            "path": f"gallery/img{i:04}.jpg",
            "width": 16, "height": 12, "score": float(i),
        }
        for i in range(3000)
    ])
    engine = storage.query_engine
    scope = storage._require_row_store().rows_in_scope("gallery")
    target = "/gallery/img0200.jpg"
    width = WidthCompareFilter(">=", 10)
    initial = BrowseQuerySpec(
        "/gallery", True, 0, 1, BrowseFilterAst((width, MetricRangeFilter("score", 50))), text_query="img",
    )
    assert list(engine.analyze_filter(scope, initial).row_ids) == list(range(50, 3000))
    interval = replace(initial, filters=BrowseFilterAst((MetricRangeFilter("score", 100, 2600), width)))
    with patch.object(engine, "_scan_rows", side_effect=AssertionError("repeated text scan")):
        assert list(engine.analyze_filter(scope, interval).row_ids) == list(range(100, 2601))
        engine.update_sidecar(target, {"metrics": {"score": -1}})
        assert 200 not in engine.analyze_filter(scope, interval).row_ids
        engine.update_sidecar(target, {})
        assert 200 in engine.analyze_filter(scope, interval).row_ids

    engine.update_dimensions(target, (5, 12))
    assert 200 not in engine.analyze_filter(scope, interval).row_ids
    engine.update_dimensions(target, (16, 12))
    assert 200 in engine.analyze_filter(scope, interval).row_ids
    search = replace(interval, text_query="marker")
    assert not engine.analyze_filter(scope, search).row_ids
    engine.update_sidecar(target, {"notes": "marker"})
    assert engine.analyze_filter(scope, search).row_ids == (200,)
    assert not engine.analyze_filter(scope[201:], search).row_ids
    notes = replace(interval, filters=BrowseFilterAst((NotesContainsFilter("marker"), *interval.filters.and_clauses)))
    assert engine.analyze_filter(scope, notes).row_ids == (200,)
    engine.update_sidecar(target, {"notes": "revised"})
    assert not engine.analyze_filter(scope, notes).row_ids


def test_ratings_and_filename_share_natural_order_across_interval_changes() -> None:
    def name(i: int) -> str:
        return f"group{i % 7}/frame{i % 48}-{i}.jpg"

    storage = _table_storage([
        {
            "source": f"https://example.test/{name(i)}" if i else None,
            "path": f"gallery/{name(i)}", "score": float(i),
        }
        for i in range(2800)
    ])
    scope = storage._require_row_store().rows_in_scope("gallery")
    engine = storage.query_engine
    storage.replace_sidecars({
        f"/gallery/{name(i)}": {"star": star} for i, star in ((200, 0), (201, 5), (202, 4))
    })
    stars = StarsInFilter((0, 5))
    spec = BrowseQuerySpec(
        "/gallery", True, 0, 3, BrowseFilterAst((MetricRangeFilter("score", 10, 2600), stars)),
        BuiltinSortSpec("rating", "desc"),
    )
    rated = engine.analyze_filter(scope, spec)
    assert engine.rating_counts(rated) == {"0": 2589, "1": 0, "2": 0, "3": 0, "4": 0, "5": 1}
    assert engine.order(rated, spec.sort).ordered_row_ids[0] == 201
    assert engine.project_sidecar(rated, 200)["star"] == 0
    assert engine.project_sidecar(rated, 199)["star"] is None

    storage.replace_sidecars({})
    narrowed = replace(spec, filters=BrowseFilterAst((stars, MetricRangeFilter("score", 25, 2600))))
    current = engine.analyze_filter(scope, narrowed)
    assert engine.rating_counts(current)["0"] == 2576
    assert engine.project_sidecar(current, 200)["star"] is None
    assert engine.project_sidecar(rated, 201)["star"] == 5
    expected = sorted(range(25, 2601), key=lambda i: (i % 48, i))
    with patch("lenslet.browse.names.natural_name_key", side_effect=AssertionError("reparsed names")):
        for direction, ids in (("asc", expected), ("desc", expected[::-1])):
            ordered = engine.order(current, BuiltinSortSpec("name", direction))
            assert list(ordered.ordered_row_ids) == ids


def test_table_query_centers_a_large_initial_window_on_an_anchor() -> None:
    storage = _table_storage([
        {
            "source": f"https://example.test/gallery/img{index:04}.jpg",
            "path": f"gallery/img{index:04}.jpg",
            "width": 8,
            "height": 6,
        }
        for index in range(1_585)
    ])
    row_store = storage._require_row_store()
    row_store.materialized_item_count = 0

    result = storage.query_browse_scope(BrowseQuerySpec(
        path="/gallery",
        recursive=True,
        offset=0,
        limit=1_000,
        sort=BuiltinSortSpec("name", "asc"),
        anchor_path="/gallery/img0792.jpg",
    ))

    assert result.offset == 292
    assert len(result.items) == 1_000
    assert result.items[500].path == "gallery/img0792.jpg"
    assert row_store.materialized_item_count == 1_000


def test_table_anchor_refresh_keeps_neighbors_when_a_rating_removes_the_photo() -> None:
    storage = _table_storage(_rows())
    path = "/gallery/img5.jpg"
    window = BrowseQuerySpec(
        "/gallery", True, 0, 3, anchor_path=path, sort=BuiltinSortSpec("name", "asc"),
        filters=BrowseFilterAst((StarsInFilter((0,)),)),
    )
    initial = storage.query_browse_scope(window)
    assert initial.offset == 3
    refresh = replace(window, offset=initial.offset)
    moved = storage.query_browse_scope(replace(refresh, sort=BuiltinSortSpec("name", "desc")))
    assert moved.offset == 0 and moved.items[0].path == path.lstrip("/")

    sidecar = storage.ensure_sidecar(path)
    sidecar.update(star=5, version=2)
    storage.set_sidecar(path, sidecar)
    remaining = storage.query_browse_scope(refresh)
    assert remaining.offset == initial.offset
    assert [item.path for item in remaining.items] == ["gallery/img3.jpg", "gallery/img4.jpg"]


def test_table_query_and_facets_use_columns_and_bound_window_materialization(
    monkeypatch,
) -> None:
    metric_count = 300
    rows = [
        {
            "source": f"https://example.test/gallery/img{index:04}.jpg",
            "path": f"gallery/img{index:04}.jpg",
            "width": 8,
            "height": 6,
            "metrics": {
                f"q{metric_index}": float(index + metric_index)
                for metric_index in range(metric_count)
            },
        }
        for index in range(500)
    ]
    storage = _table_storage(rows)
    row_store = storage._require_row_store()
    row_store.materialized_item_count = 0

    def fail_row_metric_expansion(_row_idx: int) -> dict[str, float]:
        raise AssertionError("production query paths must read prebuilt columns")

    def fail_facet_sort(*_args, **_kwargs):
        raise AssertionError("facet aggregation must not order filtered rows")

    monkeypatch.setattr(storage, "_metrics_for_row", fail_row_metric_expansion)
    spec = BrowseQuerySpec(
        path="/gallery",
        recursive=True,
        offset=100,
        limit=200,
        sort=BuiltinSortSpec("name", "asc"),
        projection=BrowseWindowProjection(metric_keys=("q0", "q1", "q2")),
    )

    result = storage.query_browse_scope(spec)

    assert len(result.items) == 200
    assert row_store.materialized_item_count == 200
    assert all(set(item.metrics) == {"q0", "q1", "q2"} for item in result.items)

    row_store.materialized_item_count = 0
    monkeypatch.setattr(storage.query_engine, "order", fail_facet_sort)
    facets = storage.facet_summary_for_query(spec)

    assert facets["total_items"] == 500
    assert facets["metrics"]["q0"]["histogram"]["count"] == 500
    assert row_store.materialized_item_count == 0


def test_table_projects_original_tags_even_when_search_text_does_not_change() -> None:
    storage = _table_storage(_rows())
    path = "/gallery/img4.jpg"
    spec = BrowseQuerySpec(
        path="/gallery", recursive=True, offset=0, limit=1, window_paths=(path,),
    )
    sidecar = storage.ensure_sidecar(path)
    sidecar["notes"] = "Review later"
    for version, tags in enumerate((["Blue sky", "portrait"], ["blue", "sky portrait"], [], []), start=2):
        sidecar.update(tags=tags, version=version)
        storage.set_sidecar(path, sidecar)
        result = storage.query_browse_scope(spec)
        assert result.items[0].sidecar_snapshot["tags"] == tags
        assert result.items[0].sidecar_snapshot["notes"] == "Review later"
        assert result.items[0].sidecar_snapshot["version"] == version


def test_dynamic_sidecar_metrics_are_projected_and_faceted() -> None:
    storage = _table_storage(_rows())
    path = "/gallery/img4.jpg"
    sidecar = storage.ensure_sidecar(path)
    sidecar["metrics"] = {"review_score": 42.0, "score": 0.0}
    storage.set_sidecar(path, sidecar)
    assert storage.metric_keys() == ["review_score", "score"]
    spec = BrowseQuerySpec(
        path="/gallery",
        recursive=True,
        offset=0,
        limit=10,
        filters=BrowseFilterAst((MetricRangeFilter("review_score", 40.0, 50.0),)),
        sort=MetricSortSpec("review_score", "desc"),
        projection=BrowseWindowProjection(metric_keys=("review_score",)),
    )

    result = storage.query_browse_scope(spec)
    facets = storage.facet_summary_for_query(spec)

    assert [item.path for item in result.items] == ["gallery/img4.jpg"]
    assert result.items[0].metrics == {"review_score": 42.0}
    assert result.items[0].mutable_metric_keys == ("review_score",)
    assert "review_score" in result.metric_keys
    assert facets["metric_keys"] == ["review_score", "score"]
    assert facets["metrics"]["review_score"]["histogram"]["count"] == 1

    switched = replace(spec, projection=BrowseWindowProjection(metric_keys=("score",)))
    edited = storage.query_browse_scope(switched).items[0]
    assert edited.metrics == {"score": 0.0}
    assert edited.mutable_metric_keys == ("score",)
    storage.replace_sidecars({})
    restored = storage.query_browse_scope(
        replace(switched, filters=BrowseFilterAst(), sort=BuiltinSortSpec(), window_paths=(path,))
    ).items[0]
    assert restored.metrics == {"score": 4.0}
    assert restored.mutable_metric_keys == ()


def test_off_page_selection_generation_tracks_membership_and_ordering_edits() -> None:
    storage = _table_storage(_rows())
    path = "/gallery/img5.jpg"
    storage.replace_sidecars({f"/gallery/img{i}.jpg": {"notes": "target"} for i in range(6)})
    base = BrowseQuerySpec("/gallery", True, 0, 1, sort=MetricSortSpec("score", "asc"))
    selected = replace(base, window_paths=(path,))
    filtered = replace(selected, filters=BrowseFilterAst((NotesContainsFilter("target"),)))
    before = storage.query_browse_scope(selected)
    initial = storage.query_browse_scope(filtered)
    assert before.window_positions == initial.window_positions == (5,)
    assert storage.query_browse_scope(base).generation_token == before.generation_token

    storage.set_sidecar(path, {"notes": "finished"})
    excluded = storage.query_browse_scope(filtered)
    assert excluded.window_positions == ()
    assert excluded.generation_token != initial.generation_token
    assert storage.query_browse_scope(base).generation_token == before.generation_token

    storage.set_sidecar(path, {"notes": "finished", "metrics": {"score": -1.0}})
    moved = storage.query_browse_scope(selected)
    assert moved.window_positions == (0,)
    assert moved.generation_token != before.generation_token
    assert storage.query_browse_scope(base).generation_token == moved.generation_token


def test_lazy_dimensions_update_column_filters_and_projected_items() -> None:
    storage = _table_storage([{
        "source": "https://example.test/gallery/img0.jpg",
        "path": "gallery/img0.jpg",
        "width": 0,
        "height": 0,
    }])
    spec = BrowseQuerySpec(
        path="/gallery",
        recursive=True,
        offset=0,
        limit=10,
        filters=BrowseFilterAst((WidthCompareFilter(">=", 8),)),
    )
    baseline_stamp = storage.query_engine.dependency_stamp(spec)

    initial = storage.query_browse_scope(spec)
    assert initial.items == ()

    storage._update_dimensions("/gallery/img0.jpg", (8, 6))
    result = storage.query_browse_scope(spec)

    assert storage.query_engine.dependency_stamp(spec) != baseline_stamp
    assert result.generation_token != initial.generation_token
    assert [(item.path, item.width, item.height) for item in result.items] == [
        ("gallery/img0.jpg", 8, 6),
    ]


def test_table_query_sidecar_filters_do_not_materialize_unsliced_candidates() -> None:
    storage = _table_storage(_rows())
    row_store = storage._row_store
    assert row_store is not None

    star_sidecar = storage.ensure_sidecar("/gallery/img4.jpg")
    star_sidecar["star"] = 5
    star_sidecar["notes"] = "blue target"
    storage.set_sidecar("/gallery/img4.jpg", star_sidecar)
    notes_sidecar = storage.ensure_sidecar("/gallery/img5.jpg")
    notes_sidecar["notes"] = "blue target"
    storage.set_sidecar("/gallery/img5.jpg", notes_sidecar)
    row_store.materialized_item_count = 0

    star_result = storage.query_browse_scope(
        BrowseQuerySpec(
            path="/gallery",
            recursive=True,
            offset=0,
            limit=10,
            filters=BrowseFilterAst(and_clauses=(StarsInFilter((5,)),)),
            sort=BuiltinSortSpec("name", "asc"),
        )
    )

    assert star_result.filtered_total == 1
    assert [item.path for item in star_result.items] == ["gallery/img4.jpg"]
    assert row_store.materialized_item_count == 1
    row_store.materialized_item_count = 0

    notes_result = storage.query_browse_scope(
        BrowseQuerySpec(
            path="/gallery",
            recursive=True,
            offset=0,
            limit=1,
            filters=BrowseFilterAst(and_clauses=(NotesContainsFilter("blue"),)),
            sort=BuiltinSortSpec("name", "asc"),
        )
    )

    assert notes_result.filtered_total == 2
    assert [item.path for item in notes_result.items] == ["gallery/img4.jpg"]
    assert row_store.materialized_item_count == 1


def test_table_query_text_search_respects_source_toggle() -> None:
    rows = [
        {
            "source": "https://cdn.example.test/source-token/local.jpg",
            "path": "gallery/local.jpg",
            "width": 8,
            "height": 6,
        },
    ]
    enabled = TableStorage(
        rows,
        options=TableStorageOptions(
            source_column="source",
            path_column="path",
            skip_dimension_probe=True,
            allow_local=False,
            include_source_in_search=True,
        ),
    )
    disabled = TableStorage(
        rows,
        options=TableStorageOptions(
            source_column="source",
            path_column="path",
            skip_dimension_probe=True,
            allow_local=False,
            include_source_in_search=False,
        ),
    )
    spec = BrowseQuerySpec(
        path="/gallery",
        recursive=True,
        offset=0,
        limit=10,
        text_query="source-token",
        sort=BuiltinSortSpec("name", "asc"),
    )

    assert [item.path for item in enabled.query_browse_scope(spec).items] == ["gallery/local.jpg"]
    assert disabled.query_browse_scope(spec).items == ()


def test_table_query_sorts_by_derived_metric_across_full_scope() -> None:
    rows = [
        {
            "source": f"https://example.test/gallery/img{index}.jpg",
            "path": f"gallery/img{index}.jpg",
            "width": 8,
            "height": 6,
            "q1": float(index),
            "dataset_from": "gt" if index == 4 else "other",
        }
        for index in range(6)
    ]
    storage = _table_storage(rows)
    row_store = storage._row_store
    assert row_store is not None
    spec = DerivedMetricSpec(
        id="rubric_1",
        name="Rubric score",
        intercept=0.0,
        numeric_terms=(DerivedMetricNumericTerm("q1", 1.0, "invalid"),),
        categorical_terms=(DerivedMetricCategoricalTerm("dataset_from", "gt", 10.0),),
    )
    key = derived_metric_key(spec)

    result = storage.query_browse_scope(
        BrowseQuerySpec(
            path="/gallery",
            recursive=True,
            offset=0,
            limit=1,
            filters=BrowseFilterAst(and_clauses=(MetricRangeFilter(key, 10.0, 20.0),)),
            sort=MetricSortSpec(key, "desc"),
            derived_metric=spec,
            projection=BrowseWindowProjection(metric_keys=(key,)),
        )
    )

    assert result.filtered_total == 1
    assert [item.path for item in result.items] == ["gallery/img4.jpg"]
    assert result.items[0].metrics[key] == 14.0
    assert row_store.materialized_item_count == 1


def test_ordered_folder_kinds_follow_the_query_snapshot_during_source_switch() -> None:
    image = "https://example.test/image.jpg"
    storage = _table_storage([
        {"path": "Run 10/deep/a.jpg", "source": image, "other": None},
        {"path": "Run 10/b.jpg", "source": image, "other": image},
        {"path": "Run 2/c.jpg", "source": image, "other": image},
        {"path": "Run 2/nested/d.jpg", "source": None, "other": image},
    ])
    initial = storage.query_snapshot()
    storage.switch_source_column("other")

    spec = BrowseQuerySpec("/", True, 0, 1)
    for view, kinds in ((initial, ["leaf", "branch"]), (storage, ["branch", "leaf"])):
        index = view.load_index("/")
        assert index is not None
        assert index.dirs == ["Run 2", "Run 10"]
        assert [entry.kind for entry in index.folder_entries] == kinds
        assert view.query_browse_scope(spec).folders == index.folder_entries
