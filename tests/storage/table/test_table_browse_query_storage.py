from __future__ import annotations

import hashlib
from array import array
from dataclasses import replace
from typing import Any
from unittest.mock import patch

import pytest

from lenslet.browse.query import (
    BrowseQuerySpec,
    BrowseWindowProjection,
    BuiltinSortSpec,
    MetricRangeFilter,
    MetricSortSpec,
    NameContainsFilter,
    NotesContainsFilter,
    SortTerm,
    StarsInFilter,
    WidthCompareFilter,
)
from lenslet.metrics import (
    DerivedMetricCategoricalTerm,
    DerivedMetricNumericTerm,
    DerivedMetricSpec,
    derived_metric_key,
)
from lenslet.storage.table import TableStorage, query_numeric
from lenslet.storage.table.query_engine import TableFilterAnalysis
from tests.browse.fixtures import GALLERY, GALLERY_BY_NAME, TARGET_FILTER, all_of
from tests.storage.table.fixtures import gallery_storage


def _image_row(name: str, **fields: object) -> dict[str, object]:
    return {
        "source": f"https://example.test/gallery/{name}",
        "path": f"gallery/{name}",
        "width": 8,
        "height": 6,
        **fields,
    }


def _gallery() -> TableStorage:
    return gallery_storage([
        _image_row(
            f"img{index}.jpg",
            source_column="target" if index in {4, 5} else "other",
            score=float(index),
        )
        for index in range(6)
    ])


def test_table_query_filters_full_scope_and_materializes_only_window() -> None:
    storage = _gallery()
    row_store = storage._row_store
    assert row_store is not None
    assert row_store.materialized_item_count == 0

    spec = replace(GALLERY_BY_NAME, limit=1, filters=all_of(TARGET_FILTER))
    result = storage.query_browse_scope(spec)

    assert result.scope_total == 6
    assert result.filtered_total == 2
    assert [item.path for item in result.items] == ["gallery/img4.jpg"]
    assert row_store.materialized_item_count == 1
    assert result.metric_keys == ()
    assert result.categorical_keys == ()


def test_only_subsets_can_reuse_an_order_built_on_a_partial_interval() -> None:
    storage = gallery_storage([
        {"source": f"https://example.test/{i}.jpg", "path": f"gallery/{i}.jpg",
         "x": i, "quality": i % 7, "detail": -i}
        for i in range(7000)
    ])
    engine = storage.query_engine
    scope = storage._row_store.rows_in_scope("gallery")
    sort = MetricSortSpec("quality", "desc", (SortTerm("metric", "detail", "asc"),))

    def check(low: int, size: int) -> None:
        bounds = MetricRangeFilter("x", low, low + size - 1)
        spec = replace(GALLERY, limit=20, sort=sort, filters=all_of(bounds))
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
    storage = gallery_storage(rows)
    engine = storage.query_engine
    scope = storage._row_store.rows_in_scope("gallery")
    sort = MetricSortSpec("quality", "desc", (SortTerm("metric", "score", "asc"),))
    base = replace(GALLERY, limit=3, sort=sort)
    engine.order(engine.analyze_filter(scope, base), sort)

    with patch.object(query_numeric, "sort_positions", side_effect=AssertionError("re-sorted interval")):
        for low, high in ((100, 4000), (250, 3750), (0, 3440)):
            filters = all_of(MetricRangeFilter("x", low, high), MetricRangeFilter("y", 1, 7))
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
    storage.set_sidecar(f"/{rows[expected[0]]['path']}", {"star": 4})
    smaller = replace(spec, filters=all_of(*spec.filters.and_clauses, MetricRangeFilter("quality", 2)))
    with patch.object(query_numeric, "sort_positions", side_effect=AssertionError("re-sorted edited values")):
        selection = engine.analyze_filter(scope, smaller)
        subset = engine.order(selection, sort)
        assert list(subset.ordered_row_ids) == [i for i in changed.ordered_row_ids if rows[i]["quality"] >= 2]
    storage.set_sidecar(f"/{rows[edited]['path']}", {"metrics": {"score": 5000.0}})
    assert engine.order(engine.analyze_filter(scope, smaller), sort).ordered_row_ids[0] != edited
    assert engine.order(selection, sort).order_token == subset.order_token
    storage.replace_sidecars({})
    assert engine.order(engine.analyze_filter(scope, spec), sort).order_token == order.order_token


def test_interval_edits_reuse_matching_scope_until_text_or_dimensions_change() -> None:
    storage = gallery_storage([
        {
            "source": f"https://example.test/img{i:04}.jpg",
            "path": f"gallery/img{i:04}.jpg",
            "width": 16, "height": 12, "score": float(i),
        }
        for i in range(3000)
    ])
    engine = storage.query_engine
    scope = storage._row_store.rows_in_scope("gallery")
    target = "/gallery/img0200.jpg"
    width = WidthCompareFilter(">=", 10)
    initial = replace(
        GALLERY, limit=1, filters=all_of(width, MetricRangeFilter("score", 50)), text_query="img",
    )
    assert list(engine.analyze_filter(scope, initial).row_ids) == list(range(50, 3000))
    interval = replace(initial, filters=all_of(MetricRangeFilter("score", 100, 2600), width))
    with patch.object(engine, "_scan_rows", side_effect=AssertionError("repeated text scan")):
        assert list(engine.analyze_filter(scope, interval).row_ids) == list(range(100, 2601))
        engine.update_sidecar(target, {"metrics": {"score": -1}})
        assert 200 not in engine.analyze_filter(scope, interval).row_ids
        engine.update_sidecar(target, {})
        assert 200 in engine.analyze_filter(scope, interval).row_ids

    storage.remember_image_dimensions(target, (5, 12), size=400)
    assert 200 not in engine.analyze_filter(scope, interval).row_ids
    storage.remember_image_dimensions(target, (16, 12), size=400)
    assert 200 in engine.analyze_filter(scope, interval).row_ids
    search = replace(interval, text_query="marker")
    assert not engine.analyze_filter(scope, search).row_ids
    engine.update_sidecar(target, {"notes": "marker"})
    assert engine.analyze_filter(scope, search).row_ids == (200,)
    assert not engine.analyze_filter(scope[201:], search).row_ids
    notes = replace(
        interval, filters=all_of(NotesContainsFilter("marker"), *interval.filters.and_clauses),
    )
    assert engine.analyze_filter(scope, notes).row_ids == (200,)
    engine.update_sidecar(target, {"notes": "revised"})
    assert not engine.analyze_filter(scope, notes).row_ids


def test_ratings_and_filename_share_natural_order_across_interval_changes() -> None:
    def name(i: int) -> str:
        return f"group{i % 7}/frame{i % 48}-{i}.jpg"

    storage = gallery_storage([
        {
            "source": f"https://example.test/{name(i)}" if i else None,
            "path": f"gallery/{name(i)}", "score": float(i),
        }
        for i in range(2800)
    ])
    scope = storage._row_store.rows_in_scope("gallery")
    engine = storage.query_engine
    storage.replace_sidecars({
        f"/gallery/{name(i)}": {"star": star} for i, star in ((200, 0), (201, 5), (202, 4))
    })
    stars = StarsInFilter((0, 5))
    spec = replace(
        GALLERY, limit=3,
        filters=all_of(MetricRangeFilter("score", 10, 2600), stars),
        sort=BuiltinSortSpec("rating", "desc"),
    )
    rated = engine.analyze_filter(scope, spec)
    assert engine.rating_counts(rated) == {"0": 2589, "1": 0, "2": 0, "3": 0, "4": 0, "5": 1}
    assert engine.order(rated, spec.sort).ordered_row_ids[0] == 201
    assert engine.project_sidecar(rated, 200)["star"] == 0
    assert engine.project_sidecar(rated, 199)["star"] is None

    storage.replace_sidecars({})
    narrowed = replace(spec, filters=all_of(stars, MetricRangeFilter("score", 25, 2600)))
    current = engine.analyze_filter(scope, narrowed)
    assert engine.rating_counts(current)["0"] == 2576
    assert engine.project_sidecar(current, 200)["star"] is None
    assert engine.project_sidecar(rated, 201)["star"] == 5
    expected = sorted(range(25, 2601), key=lambda i: (i % 48, i))
    with patch("lenslet.browse.names.natural_name_key", side_effect=AssertionError("reparsed names")):
        for direction, ids in (("asc", expected), ("desc", expected[::-1])):
            ordered = engine.order(current, BuiltinSortSpec("name", direction))
            assert list(ordered.ordered_row_ids) == ids


def test_row_order_tracks_physical_rows_through_gaps_and_interleaved_folders() -> None:
    paths = ["b/frame5", "a/missing", "a/frame3", "a/out", "b/frame2", "a/frame8"]
    storage = gallery_storage([
        {
            "source": None if i == 1 else f"https://example.test/{7 - i}.jpg",
            "path": f"gallery/{path}.jpg",
            "mtime": 1_700_000_000 - i,
        }
        for i, path in enumerate(paths)
    ])
    spec = replace(GALLERY, limit=2, filters=all_of(NameContainsFilter("frame")))
    for direction, expected in (("asc", [0, 2, 4, 5]), ("desc", [5, 4, 2, 0])):
        ordered = replace(spec, sort=BuiltinSortSpec("row", direction))
        pages = [storage.query_browse_scope(replace(ordered, offset=offset)) for offset in (0, 2)]
        assert [item.row_idx for page in pages for item in page.items] == expected
        selected = replace(ordered, window_paths=("/gallery/a/frame8.jpg", "/gallery/a/frame3.jpg"))
        sparse = storage.query_browse_scope(selected)
        assert [item.row_idx for item in sparse.items] == [row for row in expected if row in {2, 5}]
        assert sparse.window_positions == tuple(i for i, row in enumerate(expected) if row in {2, 5})


def test_table_query_centers_a_large_initial_window_on_an_anchor() -> None:
    storage = gallery_storage([_image_row(f"img{i:04}.jpg") for i in range(1_585)])
    row_store = storage._row_store
    row_store.materialized_item_count = 0

    spec = replace(GALLERY_BY_NAME, limit=1_000, anchor_path="/gallery/img0792.jpg")
    result = storage.query_browse_scope(spec)

    assert result.offset == 292
    assert len(result.items) == 1_000
    assert result.items[500].path == "gallery/img0792.jpg"
    assert row_store.materialized_item_count == 1_000


def test_table_anchor_refresh_keeps_neighbors_when_a_rating_removes_the_photo() -> None:
    storage = _gallery()
    path = "/gallery/img5.jpg"
    window = replace(
        GALLERY_BY_NAME, limit=3, anchor_path=path, filters=all_of(StarsInFilter((0,))),
    )
    initial = storage.query_browse_scope(window)
    assert initial.offset == 3
    refresh = replace(window, offset=initial.offset)
    moved = storage.query_browse_scope(replace(refresh, sort=BuiltinSortSpec("name", "desc")))
    assert moved.offset == 0 and moved.items[0].path == path.lstrip("/")

    sidecar = storage.get_sidecar_readonly(path)
    sidecar.update(star=5, version=2)
    storage.set_sidecar(path, sidecar)
    remaining = storage.query_browse_scope(refresh)
    assert remaining.offset == initial.offset
    assert [item.path for item in remaining.items] == ["gallery/img3.jpg", "gallery/img4.jpg"]


def test_table_query_and_facets_use_columns_and_bound_window_materialization(
    monkeypatch,
) -> None:
    rows = [
        _image_row(
            f"img{index:04}.jpg",
            metrics={f"q{metric}": float(index + metric) for metric in range(300)},
        )
        for index in range(500)
    ]
    storage = gallery_storage(rows)
    row_store = storage._row_store
    row_store.materialized_item_count = 0

    def fail_row_metric_expansion(_self: object, _row_idx: int) -> dict[str, float]:
        raise AssertionError("production query paths must read prebuilt columns")

    def fail_facet_sort(*_args, **_kwargs):
        raise AssertionError("facet aggregation must not order filtered rows")

    monkeypatch.setattr(type(row_store.columns), "metrics_for_row", fail_row_metric_expansion)
    spec = replace(
        GALLERY_BY_NAME,
        offset=100,
        limit=200,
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
    assert storage.facet_summary_for_scope("/gallery")["metrics"] == facets["metrics"]
    assert row_store.materialized_item_count == 0


def test_review_pages_share_untouched_rows_and_isolate_live_readers() -> None:
    storage = gallery_storage([_image_row(f"{i}.jpg") for i in range(2051)])
    engine = storage.query_engine
    query = replace(GALLERY, filters=all_of(NotesContainsFilter("keep")))
    initial = storage.analyze_table_filter(GALLERY)
    storage.set_sidecar("/gallery/1023.jpg", {"version": 2, "notes": "keep", "star": 2})
    first = storage.refresh_table_filter(GALLERY, initial)
    storage.set_sidecar("/gallery/1024.jpg", {"version": 3, "notes": "keep", "tags": ["blue"]})
    second = storage.refresh_table_filter(GALLERY, first)
    assert second._mutable.notes.pages[0] is first._mutable.notes.pages[0]
    assert second._mutable.notes.pages[-1] is initial._mutable.notes.pages[-1]
    assert engine.project_sidecar(first, 1024)["version"] == 1
    assert engine.project_sidecar(second, 1024)["tags"] == ["blue"]
    assert storage.analyze_table_filter(query).row_ids == (1023, 1024)
    assert engine.analyze_filter((1024, 2050), query).row_ids == (1024,)

    storage.replace_sidecars({"/gallery/2050.jpg": {"version": 2, "notes": "keep"}})
    assert storage.analyze_table_filter(query).row_ids == (2050,)
    assert engine.project_sidecar(initial, 1023)["notes"] == ""
    assert engine.project_sidecar(first, 1023)["star"] == 2
    assert engine.project_sidecar(second, 1024)["notes"] == "keep"


def test_rating_reuses_unchanged_columns_without_mutating_inflight_queries() -> None:
    storage = gallery_storage([_image_row(f"{i}.jpg") for i in range(600)])
    engine = storage.query_engine
    storage.set_sidecar("/gallery/1.jpg", {"metrics": {"manual": 3.0}})
    before = storage.analyze_table_filter(GALLERY)
    assert engine.metric_histogram(before, "manual", 4, None)["max"] == 3.0

    storage.set_sidecar("/gallery/0.jpg", {"version": 2, "star": 5})
    after = storage.refresh_table_filter(GALLERY, before)
    for field in ("notes", "tags", "search_overrides", "dimension_overrides", "dynamic_metrics"):
        assert getattr(after._mutable, field) is getattr(before._mutable, field)
    assert engine.project_sidecar(before, 0)["star"] is None
    assert engine.project_sidecar(before, 0)["version"] == 1
    assert engine.project_sidecar(after, 0)["star"] == 5
    assert engine.project_sidecar(after, 0)["version"] == 2

    storage.replace_sidecars({"/gallery/2.jpg": {"metrics": {"manual": 5.0}}})
    replaced = storage.refresh_table_filter(GALLERY, after)
    # Change the bin count to force a fresh chart from each snapshot.
    assert engine.metric_histogram(replaced, "manual", 5, None)["max"] == 5.0
    assert engine.metric_histogram(after, "manual", 6, None)["max"] == 3.0
    assert engine.project_sidecar(after, 0)["star"] == 5

    # A set of new edits can shrink back to one while the old view stays open.
    for i in range(80):
        storage.set_sidecar(f"/gallery/{i}.jpg", {"metrics": {"manual": float(i)}})
    dense = storage.refresh_table_filter(GALLERY, replaced)
    for i in range(79):
        storage.set_sidecar(f"/gallery/{i}.jpg", {})
    sparse = storage.refresh_table_filter(GALLERY, dense)
    assert list(engine.iter_metric_values(sparse, "manual")) == [79.0]
    assert engine.metric_histogram(sparse, "manual", 5, None)["count"] == 1
    assert engine.metric_histogram(dense, "manual", 5, None)["count"] == 80


def test_table_projects_original_tags_even_when_search_text_does_not_change() -> None:
    storage = _gallery()
    path = "/gallery/img4.jpg"
    spec = replace(GALLERY, limit=1, window_paths=(path,))
    sidecar = storage.get_sidecar_readonly(path)
    sidecar["notes"] = "Review later"
    for version, tags in enumerate((["Blue sky", "portrait"], ["blue", "sky portrait"], [], []), start=2):
        sidecar.update(tags=tags, version=version)
        storage.set_sidecar(path, sidecar)
        result = storage.query_browse_scope(spec)
        assert result.items[0].sidecar_snapshot["tags"] == tags
        assert result.items[0].sidecar_snapshot["notes"] == "Review later"
        assert result.items[0].sidecar_snapshot["version"] == version


def test_dynamic_sidecar_metrics_are_projected_and_faceted() -> None:
    storage = _gallery()
    path = "/gallery/img4.jpg"
    sidecar = storage.get_sidecar_readonly(path)
    sidecar["metrics"] = {"review_score": 42.0, "score": 0.0}
    storage.set_sidecar(path, sidecar)
    assert storage.metric_keys() == ["review_score", "score"]
    spec = replace(
        GALLERY,
        filters=all_of(MetricRangeFilter("review_score", 40.0, 50.0)),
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
    assert storage.facet_summary_for_scope("/gallery")["metrics"] == (
        storage.facet_summary_for_query(GALLERY)["metrics"]
    )

    switched = replace(spec, projection=BrowseWindowProjection(metric_keys=("score",)))
    edited = storage.query_browse_scope(switched).items[0]
    assert edited.metrics == {"score": 0.0}
    assert edited.mutable_metric_keys == ("score",)
    storage.replace_sidecars({})
    restored = storage.query_browse_scope(
        replace(switched, filters=all_of(), sort=BuiltinSortSpec(), window_paths=(path,))
    ).items[0]
    assert restored.metrics == {"score": 4.0}
    assert restored.mutable_metric_keys == ()


def test_off_page_selection_generation_tracks_membership_and_ordering_edits() -> None:
    storage = _gallery()
    path = "/gallery/img5.jpg"
    storage.replace_sidecars({f"/gallery/img{i}.jpg": {"notes": "target"} for i in range(6)})
    base = replace(GALLERY, limit=1, sort=MetricSortSpec("score", "asc"))
    selected = replace(base, window_paths=(path,))
    filtered = replace(selected, filters=all_of(NotesContainsFilter("target")))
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


def test_hidden_table_keeps_its_own_reviews_and_measurements() -> None:
    caller = gallery_storage([_image_row("cat.jpg", width=0, height=0)])
    path = "gallery/cat.jpg"
    caller.set_sidecar(path, {"version": 2, "notes": "First"})
    hidden = caller.with_hidden_sources()
    assert hidden.get_sidecar_readonly(path)["notes"] == "First"
    views = ((hidden, "Private", 80), (caller, "Second", 12))
    for owner, note, width in views:
        owner.remember_image_dimensions(path, (width, 9), size=width * 10)
        owner.set_sidecar(path, {"version": 3, "notes": note})
    for owner, note, width in views:
        [item] = owner.query_browse_scope(GALLERY).items
        assert (item.width, item.height) == owner.get_dimensions(path) == (width, 9)
        assert item.size == owner.size(path) == width * 10
        assert item.sidecar_snapshot is not None
        assert item.sidecar_snapshot["notes"] == owner.get_sidecar_readonly(path)["notes"] == note


def test_lazy_dimensions_update_column_filters_and_projected_items() -> None:
    storage = gallery_storage([_image_row("img0.jpg", width=0, height=0)])
    spec = replace(GALLERY, filters=all_of(WidthCompareFilter(">=", 8)))
    baseline_stamp = storage.query_engine.dependency_stamp(spec)

    initial = storage.query_browse_scope(spec)
    assert initial.items == ()

    path = "/gallery/img0.jpg"
    storage._update_dimensions(path, (8, 6))
    result = storage.query_browse_scope(spec)

    assert storage.query_engine.dependency_stamp(spec) != baseline_stamp
    assert result.generation_token != initial.generation_token
    assert [(item.path, item.width, item.height) for item in result.items] == [
        ("gallery/img0.jpg", 8, 6),
    ]

    # A thumbnail may finish while a reader returns a cached dimension pair.
    def delayed_read(row: int) -> tuple[int, int]:
        storage.remember_image_dimensions(path, (5, 4), size=140)
        return (8, 6)

    held = storage.analyze_table_filter(spec)
    with patch.object(storage._row_store, "dimensions_for_row", side_effect=delayed_read):
        assert storage.load_dimensions(path) == (8, 6)
    assert storage.get_dimensions(path) == (5, 4)
    assert storage.query_browse_scope(spec).filtered_total == 0
    [prior] = storage.query_engine.project_rows(storage._row_store, held, held.row_ids, spec.projection)
    assert (prior.width, prior.height) == (8, 6)


def test_table_query_sidecar_filters_do_not_materialize_unsliced_candidates() -> None:
    storage = _gallery()
    row_store = storage._row_store
    assert row_store is not None

    for path in ("/gallery/img4.jpg", "/gallery/img5.jpg"):
        sidecar = storage.get_sidecar_readonly(path)
        sidecar["notes"] = "blue target"
        if path == "/gallery/img4.jpg":
            sidecar["star"] = 5
        storage.set_sidecar(path, sidecar)

    for clause, limit, total in ((StarsInFilter((5,)), 10, 1), (NotesContainsFilter("blue"), 1, 2)):
        row_store.materialized_item_count = 0
        spec = replace(GALLERY_BY_NAME, limit=limit, filters=all_of(clause))
        result = storage.query_browse_scope(spec)
        assert result.filtered_total == total
        assert [item.path for item in result.items] == ["gallery/img4.jpg"]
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
    enabled = gallery_storage(rows, include_source_in_search=True)
    disabled = gallery_storage(rows, include_source_in_search=False)
    spec = replace(GALLERY_BY_NAME, text_query="source-token")

    assert [item.path for item in enabled.query_browse_scope(spec).items] == ["gallery/local.jpg"]
    assert disabled.query_browse_scope(spec).items == ()


def test_table_query_sorts_by_derived_metric_across_full_scope() -> None:
    rows = [
        _image_row(f"img{i}.jpg", q1=float(i), dataset_from="gt" if i == 4 else "other")
        for i in range(6)
    ]
    storage = gallery_storage(rows)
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
        replace(
            GALLERY,
            limit=1,
            filters=all_of(MetricRangeFilter(key, 10.0, 20.0)),
            sort=MetricSortSpec(key, "desc"),
            derived_metric=spec,
            projection=BrowseWindowProjection(metric_keys=(key,)),
        )
    )

    assert result.filtered_total == 1
    assert [item.path for item in result.items] == ["gallery/img4.jpg"]
    assert result.items[0].metrics[key] == 14.0
    assert row_store.materialized_item_count == 1


@pytest.mark.parametrize("facets", [False, True])
def test_source_switch_between_filtering_and_projection_keeps_one_source(facets: bool) -> None:
    storage = gallery_storage([
        _image_row("a.jpg", other="https://example.test/new.jpg", score=1.0),
        _image_row("b.jpg", other=None, score=2.0),
    ])
    analyze = storage.query_engine.analyze_filter

    def switch_after_filter(*args: Any, **kwargs: Any) -> TableFilterAnalysis:
        analysis = analyze(*args, **kwargs)
        storage.switch_source_column("other")
        return analysis

    with patch.object(storage.query_engine, "analyze_filter", switch_after_filter):
        if facets:
            summary = storage.facet_summary_for_query(GALLERY)
            assert summary["metrics"]["score"]["histogram"]["count"] == 2
            assert summary["count_provenance"]["scope_total"] == 2
        else:
            assert [item.name for item in storage.query_browse_scope(GALLERY_BY_NAME).items] == ["a.jpg", "b.jpg"]
    assert [item.name for item in storage.query_browse_scope(GALLERY).items] == ["new.jpg"]


@pytest.mark.parametrize(("method", "path"), [
    ("categoricals_for_path", "/gallery/b.jpg"),
    ("sidecar_enrichment_for_path", "/gallery/a.jpg"),
])
def test_table_row_details_keep_one_source_during_a_column_switch(method: str, path: str) -> None:
    storage = gallery_storage([
        _image_row("a.jpg", other="https://example.test/new.jpg", category="day"),
        _image_row("b.jpg", other=None, category="night"),
    ], categorical_keys=("category",))
    read = getattr(storage, method)
    before = read(path)
    store = storage._row_store
    lookup = store.row_index_for_path

    def switch_after_lookup(value: str) -> int | None:
        row = lookup(value)
        storage.switch_source_column("other")
        return row

    with patch.object(store, "row_index_for_path", switch_after_lookup):
        assert read(path) == before
    assert read(path) != before


def test_lazy_folder_keeps_its_source_when_the_new_column_skips_rows() -> None:
    storage = gallery_storage([
        {"path": "Run/a.jpg", "source": "https://img.test/one.jpg", "other": "https://img.test/new.jpg", "q": 1},
        {"path": "Run/b.jpg", "source": "https://img.test/two.jpg", "other": None, "q": 2},
    ])
    original = storage.load_index("/Run")
    assert original.total_items == 2
    assert storage._row_store.materialized_item_count == 0

    storage.switch_source_column("other")
    current = storage.load_index("/Run")
    assert [item.name for item in current.items] == ["new.jpg"]
    assert [(item.name, item.metrics["q"]) for item in original.items] == [("one.jpg", 1), ("two.jpg", 2)]
    assert original.items is original.items
    assert storage._row_store.materialized_item_count == 1


def test_ordered_folder_kinds_follow_the_query_snapshot_during_source_switch() -> None:
    image = "https://example.test/image.jpg"
    storage = gallery_storage([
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
