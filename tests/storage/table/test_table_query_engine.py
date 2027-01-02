from __future__ import annotations

import math
import random
import sys
from collections import Counter
from dataclasses import replace
from datetime import datetime, timezone
from unittest.mock import Mock, call, patch

import pytest

import lenslet.storage.table.query_engine as query_engine_module
from lenslet.browse.names import natural_name_key
from lenslet.browse.query import (
    BrowseFacetFields,
    BrowseQueryRecord,
    BrowseQuerySpec,
    BuiltinSortSpec,
    CategoricalInFilter,
    DateRangeFilter,
    DerivedMetricCategoricalTerm,
    DerivedMetricNumericTerm,
    DerivedMetricSpec,
    HeightCompareFilter,
    MetricMissingFilter,
    MetricRangeFilter,
    MetricSortSpec,
    NameContainsFilter,
    NameNotContainsFilter,
    NotesContainsFilter,
    NotesNotContainsFilter,
    SortTerm,
    StarsInFilter,
    StarsNotInFilter,
    UnavailableSortMetric,
    UrlContainsFilter,
    WidthCompareFilter,
    derived_metric_key,
    evaluate_browse_records,
    evaluate_derived_metric_for_records,
)
from lenslet.metrics import histogram_summary, normalize_metric_mapping
from lenslet.storage.search_text import build_search_haystack, sidecar_source_fields
from lenslet.storage.source.paths import normalize_item_path
from lenslet.storage.table import TableStorage
from lenslet.storage.table.query_engine import (
    TableQueryCancelled,
    TableQueryEngine,
    TableQueryStale,
)
from tests.browse.fixtures import GALLERY, GALLERY_BY_NAME, all_of
from tests.storage.table.fixtures import gallery_storage


def _scope_rows(storage: TableStorage) -> tuple[int, ...]:
    row_store = storage._require_row_store()
    return row_store.rows_in_scope("gallery")


def _generic_records(storage: TableStorage) -> list[BrowseQueryRecord[int]]:
    row_store = storage._require_row_store()
    records: list[BrowseQueryRecord[int]] = []
    for row_id in _scope_rows(storage):
        path, name, _mime, width, height, _size, mtime, url, source = (
            row_store.item_fields_for_row(row_id)
        )
        canonical = f"/{normalize_item_path(path)}"
        sidecar = storage.get_sidecar_readonly(path)
        tags = sidecar.get("tags", [])
        if not isinstance(tags, list):
            tags = []
        sidecar_source, sidecar_url = sidecar_source_fields(sidecar)
        row_source = source if storage._include_source_in_search else None
        row_url = url if storage._include_source_in_search else None
        search_source = " ".join(
            value for value in (row_source, sidecar_source) if value
        ) or None
        search_url = " ".join(
            value for value in (row_url, sidecar_url) if value
        ) or None
        metrics = row_store.columns.metrics_for_row(row_id)
        metrics.update(normalize_metric_mapping(sidecar.get("metrics")) or {})
        records.append(BrowseQueryRecord(
            payload=row_id,
            stable_identity=canonical,
            path=canonical,
            name=name,
            added_at=(
                datetime.fromtimestamp(mtime, tz=timezone.utc).isoformat()
                if mtime > 0
                else None
            ),
            width=width,
            height=height,
            source=source,
            url=url,
            metrics=metrics,
            categoricals=storage.categoricals_for_path(path),
            star=sidecar.get("star"),
            notes=sidecar.get("notes", ""),
            search_text=build_search_haystack(
                logical_path=canonical,
                name=name,
                tags=tags,
                notes=sidecar.get("notes", ""),
                source=search_source,
                url=search_url,
                include_source_fields=(
                    storage._include_source_in_search
                    or bool(sidecar_source or sidecar_url)
                ),
            ),
        ))
    return records


def _assert_query_parity(storage: TableStorage, spec: BrowseQuerySpec) -> None:
    rows = _scope_rows(storage)
    generic = evaluate_browse_records(
        _generic_records(storage),
        replace(spec, offset=0, limit=max(1, len(rows))),
        metric_keys=storage.metric_keys(),
        categorical_keys=storage.categorical_keys(),
    )
    analysis = storage.query_engine.analyze_filter(rows, spec)
    ordered = storage.query_engine.order(
        analysis,
        spec.sort,
        random_seed=spec.random_seed,
    )

    assert tuple(ordered.ordered_row_ids) == tuple(record.payload for record in generic.window)
    assert analysis.derived_metric_status == generic.derived_metric_status


def _parity_rows(count: int = 80) -> list[dict[str, object]]:
    rows: list[dict[str, object]] = []
    for index in range(count):
        rows.append({
            "source": f"https://bucket-{index % 3}.example.test/assets/{index}.jpg",
            "path": f"gallery/batch-{index % 4}/image-{index:03}.jpg",
            "name": f"item {index % 11:02}.jpg",
            "width": 0 if index % 17 == 0 else 100 + index,
            "height": 0 if index % 19 == 0 else 80 + index,
            "mtime": 1_700_000_000.0 + index * 86_400,
            "q1": math.nan if index % 13 == 0 else float(index % 10),
            "q2": None if index % 7 == 0 else float((index * 3) % 17),
            "category": None if index % 9 == 0 else f"group-{index % 3}",
        })
    return rows


def _annotate_parity_rows(storage: TableStorage) -> None:
    for index in range(0, len(storage.query_engine.columns.row_ids), 5):
        path = f"/gallery/batch-{index % 4}/image-{index:03}.jpg"
        sidecar = storage.ensure_sidecar(path)
        sidecar["star"] = index % 6
        sidecar["notes"] = "blue target" if index % 10 == 0 else "ordinary note"
        sidecar["tags"] = ["tag-needle"] if index % 15 == 0 else []
        storage.set_sidecar(path, sidecar)


@pytest.mark.parametrize("ties", [(), (SortTerm("metric", "q2", "desc"),)])
def test_metric_anchor_uses_logarithmic_reads_on_a_cached_order(ties: tuple[SortTerm, ...]) -> None:
    rows = _parity_rows(2048)
    storage = gallery_storage(rows)
    engine = storage.query_engine
    base = replace(GALLERY, limit=3, sort=MetricSortSpec("q1", "asc", ties))
    analysis = engine.analyze_filter(_scope_rows(storage), base)
    order = engine.order(analysis, base.sort, key=engine.order_key(analysis, base))
    seek = replace(base, anchor_value=9.5)
    assert engine.filter_key(seek) == analysis.key
    assert engine.order_key(analysis, seek) == order.key
    assert engine.window_key(order, seek) != engine.window_key(order, base)

    first_max = next(i for i, row in enumerate(order.ordered_row_ids) if rows[row]["q1"] == 9)
    store = storage._require_row_store()
    initial = store.materialized_item_count
    with patch.object(engine, "_analysis_metric_value", wraps=engine._analysis_metric_value) as read:
        page = storage.query_browse_scope_from_analysis(seek, analysis, order)
    assert page.offset == first_max - 1
    assert read.call_count <= 2 * len(rows).bit_length() + 2
    assert store.materialized_item_count == initial + 3


def test_filter_order_and_window_keys_invalidate_only_their_semantic_layer() -> None:
    storage = gallery_storage(_parity_rows(12), categorical_keys=("category",))
    base = replace(GALLERY_BY_NAME, limit=5, filters=all_of(MetricRangeFilter("q1", 1.0, 8.0)))
    engine = storage.query_engine
    base_filter_key = engine.filter_key(base)
    assert engine.filter_key(replace(base, offset=5, limit=2)) == base_filter_key
    assert engine.filter_key(replace(base, sort=BuiltinSortSpec("added", "desc"))) == base_filter_key
    assert engine.filter_key(replace(base, text_query="item")) != base_filter_key

    rows = _scope_rows(storage)
    analysis = engine.analyze_filter(rows, base, expected_key=base_filter_key)
    base_order_key = engine.order_key(analysis, base)
    assert engine.order_key(analysis, replace(base, offset=5, limit=2)) == base_order_key
    assert engine.order_key(
        analysis,
        replace(base, sort=BuiltinSortSpec("added", "desc")),
    ) != base_order_key

    order = engine.order(analysis, base.sort, key=base_order_key)
    first_window = engine.window_key(order, base, metric_keys=("q1",))
    assert engine.window_key(
        order,
        replace(base, offset=5),
        metric_keys=("q1",),
    ) != first_window
    assert engine.window_key(order, base, metric_keys=("q1", "q2")) != first_window

    sidecar = storage.ensure_sidecar("/gallery/batch-0/image-000.jpg")
    sidecar["star"] = 5
    storage.set_sidecar("/gallery/batch-0/image-000.jpg", sidecar)
    assert engine.filter_key(base) == base_filter_key
    star_spec = replace(base, filters=all_of(StarsInFilter((5,))))
    star_key = engine.filter_key(star_spec)
    sidecar["star"] = 4
    storage.set_sidecar("/gallery/batch-0/image-000.jpg", sidecar)
    assert engine.filter_key(star_spec) != star_key


def test_size_and_date_filters_match_scalar_rows_after_inspection() -> None:
    rows = _parity_rows(2051)
    rows[0]["source"] = None  # Shift every packed position.
    rows[3]["mtime"] = 0
    storage = gallery_storage(rows)
    engine = storage.query_engine
    large = replace(GALLERY, filters=all_of(WidthCompareFilter(">=", 3000)))
    initial = engine.analyze_filter(_scope_rows(storage), large)
    assert not initial.row_ids

    for row in (1024, 1025, 2050):
        storage._update_dimensions(str(rows[row]["path"]), (3000, 2000))
    with patch.object(engine, "_matches_filters", side_effect=AssertionError("scalar table scan")):
        assert tuple(engine.analyze_filter(_scope_rows(storage), large).row_ids) == (1024, 1025, 2050)
        for clauses in (
            (WidthCompareFilter("<", 1550), HeightCompareFilter("<=", 110)),
            (HeightCompareFilter(">", 400), WidthCompareFilter(">=", 900)),
            (DateRangeFilter(None, "2023-11-30"),),
            (DateRangeFilter("2024-01-01T02:00:00+02:00", "2026-12-31"), HeightCompareFilter("<=", 2000)),
            (DateRangeFilter("bad date", None),),
        ):
            _assert_query_parity(storage, replace(GALLERY, filters=all_of(*clauses)))
    assert engine.analyze_filter((1, 1025, 2050), large).row_ids == (1025, 2050)
    with pytest.raises(TableQueryStale):
        engine.refresh_analysis(initial, large)


def test_date_filter_parses_bounds_once_per_analysis() -> None:
    storage = gallery_storage(_parity_rows(80))
    bounds = DateRangeFilter("2023-11-20", "2023-12-15")
    spec = replace(GALLERY, limit=100, filters=all_of(bounds))
    with patch.object(
        query_engine_module, "parse_query_date_bound",
        wraps=query_engine_module.parse_query_date_bound,
    ) as parse:
        storage.query_engine.analyze_filter(_scope_rows(storage), spec)

    assert parse.call_args_list == [
        call("2023-11-20", as_end=False),
        call("2023-12-15", as_end=True),
    ]


def _ordered_paths(storage: TableStorage, spec: BrowseQuerySpec) -> list[str]:
    engine = storage.query_engine
    analysis = engine.analyze_filter(_scope_rows(storage), spec)
    expected_key = engine.order_key(analysis, spec)
    ordered = engine.order(analysis, spec.sort, key=expected_key)
    assert ordered.key == expected_key
    columns = engine.columns
    return [columns.stable_identities[columns.slot_for_row(row)] for row in ordered.ordered_row_ids]


def test_descending_builtin_sorts_match_prefix_name_semantics() -> None:
    storage = gallery_storage(
        [
            {
                "source": f"https://example.test/{name}.jpg",
                "path": f"gallery/{name}",
                "mtime": 1_700_000_000,
            }
            for name in ("a", "aa", "b")
        ]
    )

    for key in ("name", "added"):
        spec = replace(GALLERY, limit=3, sort=BuiltinSortSpec(key, "desc"))
        _assert_query_parity(storage, spec)
        assert _ordered_paths(storage, spec) == ["/gallery/b", "/gallery/aa", "/gallery/a"]


def test_visible_filenames_drive_filtering_numeric_order_and_page_boundaries() -> None:
    expected = [
        "run 2/Frame1.jpg",
        "run 2/frame2.jpg",
        "Run 10/frame2.jpg",
        "run 02/frame02.jpg",
        "run 2/Frame10.jpg",
        "run 2/frame12.jpg",
    ]
    rows = [
        {"source": f"https://example.test/raw-{i}.jpg", "path": f"gallery/{path}"}
        for i, path in enumerate(reversed([*expected, "frame/frame13.jpg", "frame/unrelated.jpg"]))
    ]
    storage = gallery_storage(rows)
    spec = replace(
        GALLERY_BY_NAME, limit=2,
        filters=all_of(NameContainsFilter("FRAME"), NameNotContainsFilter("13")),
    )
    for direction, order in (("asc", expected), ("desc", list(reversed(expected)))):
        request = replace(spec, sort=BuiltinSortSpec("name", direction))
        _assert_query_parity(storage, request)
        pages = [storage.query_browse_scope(replace(request, offset=i)) for i in (0, 2, 4)]
        assert [folder.name for folder in pages[0].folders] == ["frame", "run 2", "run 02", "Run 10"]
        assert all(page.filtered_total == len(expected) for page in pages)
        assert [item.path for page in pages for item in page.items] == [f"gallery/{path}" for path in order]

    # Free text still finds the original source, even when the displayed name differs.
    search = storage.query_browse_scope(replace(spec, filters=all_of(), text_query="raw-2.jpg"))
    assert [item.path for item in search.items] == ["gallery/run 2/frame12.jpg"]


def test_rating_change_refreshes_counts_and_only_invalidates_dependent_filters_and_sorts() -> None:
    storage = gallery_storage(_parity_rows(20))
    _annotate_parity_rows(storage)
    engine = storage.query_engine
    notes = NotesContainsFilter("blue")
    spec = replace(GALLERY, filters=all_of(notes), sort=BuiltinSortSpec("rating", "desc"))
    rows = _scope_rows(storage)
    before = engine.analyze_filter(rows, spec)
    order = engine.order(before, spec.sort, key=engine.order_key(before, spec))
    assert order.ordered_row_ids == (10, 0)
    counts = replace(spec, sort=MetricSortSpec("q1"), facet_fields=BrowseFacetFields(include_ratings=True))
    tied = replace(counts, sort=MetricSortSpec("q1", then_by=(SortTerm("builtin", "rating", "desc"),)))
    counted = engine.analyze_filter(rows, counts)
    assert engine.rating_counts(counted)["5"] == 0
    filters = [
        replace(spec, filters=all_of(notes, stars))
        for stars in (StarsInFilter((0,)), StarsNotInFilter((5,)))
    ]
    previous = [(request, engine.analyze_filter(rows, request)) for request in filters]

    path = "/gallery/batch-0/image-000.jpg"
    storage.set_sidecar(path, {**storage.ensure_sidecar(path), "star": 5})
    assert engine.filter_key(spec) == before.key
    refreshed = engine.refresh_analysis(before, spec)
    assert refreshed.row_ids is before.row_ids
    assert engine.order_key(refreshed, spec) != order.key
    assert engine.order(refreshed, spec.sort).ordered_row_ids == (0, 10)
    with pytest.raises(ValueError, match="order analysis"):
        storage.query_browse_scope_from_analysis(spec, refreshed, order)
    assert engine.filter_key(counts) == counted.key
    current = engine.refresh_analysis(counted, counts)
    assert current.row_ids is counted.row_ids
    assert engine.rating_counts(current)["5"] == 1
    assert engine.order_key(current, counts) == engine.order_key(counted, counts)
    assert engine.order_key(current, tied) != engine.order_key(counted, tied)
    for request, analysis in previous:
        with pytest.raises(TableQueryStale):
            engine.refresh_analysis(analysis, request)
        assert 0 not in engine.analyze_filter(rows, request).row_ids

    storage.set_sidecar(path, {**storage.ensure_sidecar(path), "notes": "done"})
    with pytest.raises(TableQueryStale):
        engine.refresh_analysis(refreshed, spec)


def test_rating_edits_reuse_natural_filename_order_across_large_filtered_views() -> None:
    rows = _parity_rows(2600)
    rows[0]["source"] = None
    paths = ("run 10/frame2", "run 2/frame10", "run 2/frame2", "run 2/frame02", "run 2/frame3")
    for index, path in enumerate(paths, 1):
        rows[index]["path"] = f"gallery/{path}.jpg"
    storage = gallery_storage(rows)
    for path, star in zip(paths, (4, 4, 4, 1, 0), strict=True):
        storage.set_sidecar(f"/gallery/{path}.jpg", {"star": star})

    spec = replace(GALLERY, sort=BuiltinSortSpec("rating", "desc"))
    filtered = replace(spec, filters=all_of(MetricRangeFilter("q1", 1.0)))
    _assert_query_parity(storage, spec)
    storage.set_sidecar("/gallery/run 2/frame3.jpg", {"star": 5})
    engine = storage.query_engine
    analysis = engine.analyze_filter(_scope_rows(storage), filtered)
    with patch("lenslet.browse.names.natural_name_key", side_effect=AssertionError("parsed cached filename")):
        ordered = engine.order(analysis, filtered.sort)
    assert ordered.ordered_row_ids[0] == 5
    _assert_query_parity(storage, filtered)
    _assert_query_parity(storage, replace(filtered, sort=BuiltinSortSpec("rating", "asc")))


def test_large_rating_filters_keep_ranges_and_normalized_scores_on_packed_slots() -> None:
    rows = _parity_rows(3000)
    rows[0]["source"] = None  # Source row IDs differ from packed slots.
    storage = gallery_storage(rows)
    score = DerivedMetricSpec("apply", "Combined", 0.0, (DerivedMetricNumericTerm("q2", 0.5, "zero", True),))
    key = derived_metric_key(score)
    base = replace(GALLERY, sort=MetricSortSpec("q1", "desc"), derived_metric=score)
    include = StarsInFilter((0, 4))
    exclude = StarsNotInFilter((4, 5))
    metric = MetricRangeFilter("q1", 0.0)
    cutoff = MetricRangeFilter(key, 0.0)
    unrated = replace(base, filters=all_of(StarsInFilter((0,))))
    engine = storage.query_engine
    initial = engine.analyze_filter(_scope_rows(storage), unrated)
    assert len(initial.row_ids) == len(rows) - 1
    for index, rating in [(1, 0), (2, 4), (3, 5)]:
        storage.set_sidecar(f"/gallery/batch-{index}/image-{index:03}.jpg", {"star": rating})
    with pytest.raises(TableQueryStale):
        engine.refresh_analysis(initial, unrated)
    with patch.object(engine, "_matches_filters", side_effect=AssertionError("scalar rating scan")):
        for clauses in (
            (include,), (exclude, metric), (metric, include, cutoff), (include, exclude, cutoff),
            (include, MetricMissingFilter("q1")), (exclude, MetricMissingFilter("unknown")),
            (StarsInFilter((5,)),), (StarsInFilter((4,)), exclude),
        ):
            _assert_query_parity(storage, replace(base, filters=all_of(*clauses)))
        missing = all_of(include, MetricMissingFilter(key))
        invalid = replace(score, numeric_terms=(DerivedMetricNumericTerm("q2", 0.5, "invalid", True),))
        for formula in (invalid, score):
            _assert_query_parity(storage, replace(base, filters=missing, derived_metric=formula))

    # A sparse selection retains the full filtered positions and actual stars.
    selected = replace(
        unrated, sort=BuiltinSortSpec("row", "asc"), derived_metric=None,
        window_paths=tuple(f"/{rows[i]['path']}" for i in (2999, 2, 1)),
    )
    result = storage.query_browse_scope(selected)
    assert result.window_positions == (0, 2996)
    assert [item.row_idx for item in result.items] == [1, 2999]
    assert [(item.sidecar_snapshot or {})["star"] for item in result.items] == [0, None]


@pytest.mark.parametrize(("population", "count", "sort"), [
    (1536, 256, BuiltinSortSpec("name", "desc")),
    (17_000, 2048, BuiltinSortSpec("rating", "desc", (SortTerm("metric", "q1", "asc"),))),
])
def test_narrowed_order_ranks_only_visible_names_until_full_ranks_are_cached(
    population: int, count: int, sort: BuiltinSortSpec,
) -> None:
    storage = gallery_storage(_parity_rows(population))
    engine = storage.query_engine
    rows = _scope_rows(storage)
    spec = replace(GALLERY, limit=2, sort=sort)
    narrow = engine.analyze_filter(rows[:count], spec)
    full = engine.analyze_filter(rows, spec)
    with patch("lenslet.browse.names.natural_name_key", wraps=natural_name_key) as rank:
        first = engine.order(narrow, sort)
        assert 0 < rank.call_count < len(rows)
    ordered = engine.order(full, sort)
    with patch("lenslet.browse.names.natural_name_key", side_effect=AssertionError("parsed cached filename")):
        cached = engine.order(narrow, sort)
        assert cached.order_token == first.order_token
        assert tuple(cached.ordered_row_ids) == tuple(first.ordered_row_ids)
    included = set(narrow.row_ids)
    assert tuple(first.ordered_row_ids) == tuple(row for row in ordered.ordered_row_ids if row in included)


def test_partial_table_keeps_source_rows_for_text_categories_and_derived_scores() -> None:
    rows = _parity_rows(1803)
    rows[0]["source"] = rows[713]["source"] = None
    storage = gallery_storage(rows, categorical_keys=("category",))
    score = DerivedMetricSpec("rank", "Rank", 0, (DerivedMetricNumericTerm("q2", 1, "zero"),))
    spec = replace(
        GALLERY, text_query="bucket-2", derived_metric=score,
        filters=all_of(CategoricalInFilter("category", ("group-1", "group-2"))),
        sort=MetricSortSpec(derived_metric_key(score), "desc"),
    )
    _assert_query_parity(storage, spec)
    analysis = storage.analyze_table_filter(spec)
    assert len(analysis.row_ids) == 600
    assert analysis.derived_scores[1802] == rows[1802]["q2"]
    # A skipped ID or a negative index must never read the final image.
    columns = storage.query_engine.columns
    for missing in (-1, 0, 713, len(rows)):
        assert missing not in analysis.derived_scores
        with pytest.raises(KeyError):
            columns.slots_for_rows((*analysis.row_ids, missing))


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


def test_malformed_date_filter_bounds_match_no_table_rows() -> None:
    storage = gallery_storage(_parity_rows(8))
    bounds = DateRangeFilter("invalid", "2026-06-30")
    spec = replace(GALLERY, limit=8, filters=all_of(bounds))
    analysis = storage.query_engine.analyze_filter(_scope_rows(storage), spec)

    assert analysis.row_ids == ()


def test_descending_table_order_handles_identity_prefix_unicode_and_missing_dates() -> None:
    storage = gallery_storage([
        {"source": f"https://example.test/{source}", "path": f"gallery/{path}", "mtime": mtime}
        for source, path, mtime in (
            ("group-a/item.jpg", "a", 0),
            ("group-aa/item.jpg", "aa", None),
            ("z.jpg", "unicode-z", 0),
            ("é.jpg", "unicode-é", None),
            ("a.jpg", "recent", 1_700_000_000),
        )
    ])
    expectations = {
        "name": [
            "/gallery/unicode-é",
            "/gallery/unicode-z",
            "/gallery/recent",
            "/gallery/aa",
            "/gallery/a",
        ],
        "added": [
            "/gallery/recent",
            "/gallery/unicode-é",
            "/gallery/unicode-z",
            "/gallery/a",
            "/gallery/aa",
        ],
    }

    for key, expected_paths in expectations.items():
        spec = replace(GALLERY, limit=5, sort=BuiltinSortSpec(key, "desc"))
        assert _ordered_paths(storage, spec) == expected_paths


def test_column_store_normalizes_once_with_stable_rows_and_bounded_buffers() -> None:
    rows = [
        {
            "source": f"https://example.test/gallery/{index}.jpg",
            "path": f"gallery/{index:04}.jpg",
            "width": 8,
            "height": 6,
        }
        for index in range(2_000)
    ]
    storage = gallery_storage(rows)
    row_store = storage._require_row_store()
    metric_calls: Counter[int] = Counter()
    categorical_calls: Counter[int] = Counter()
    metric_keys = tuple(f"q{index}" for index in range(300))

    def metrics_for_row(row_id: int) -> dict[str, float]:
        metric_calls[row_id] += 1
        values = {key: float(row_id + index) for index, key in enumerate(metric_keys)}
        if row_id == 0:
            values.update(q0=math.nan, q1=math.inf)
        return values

    def categoricals_for_row(row_id: int) -> dict[str, str]:
        categorical_calls[row_id] += 1
        return {"split": "even" if row_id % 2 == 0 else "odd"}

    engine = TableQueryEngine.from_row_store(
        row_store,
        source_generation="fixture-v1",
        metric_keys=metric_keys,
        categorical_keys=("split",),
        metrics_for_row=metrics_for_row,
        categoricals_for_row=categoricals_for_row,
        include_source_in_search=True,
    )

    assert engine.columns.row_ids == tuple(range(2_000))
    assert engine.columns.stable_identities[:2] == ("/gallery/0000.jpg", "/gallery/0001.jpg")
    assert set(metric_calls.values()) == {1}
    assert set(categorical_calls.values()) == {1}
    assert engine.columns.metric_value(0, "q0") is None
    assert engine.columns.metric_value(0, "q1") is None
    assert engine.columns.metric_value(1, "q1") == 2.0
    assert engine.columns.buffer_nbytes <= 16 * 1024 * 1024


def test_sidecar_updates_change_only_relevant_dependency_generations() -> None:
    storage = gallery_storage(_parity_rows(10), categorical_keys=("category",))
    engine = storage.query_engine
    rows = _scope_rows(storage)
    path = "/gallery/batch-0/image-000.jpg"
    star_spec = replace(GALLERY, filters=all_of(StarsInFilter((5,))))
    notes_spec = replace(GALLERY, filters=all_of(NotesContainsFilter("blue")))
    metric_spec = replace(GALLERY, filters=all_of(MetricRangeFilter("dynamic", 0.0, 1.0)))
    name_spec = replace(GALLERY, filters=all_of(NameContainsFilter("item")))
    unknown_spec = replace(name_spec, unsupported_metric_intent="future-clause")
    baseline = {
        "star": engine.dependency_stamp(star_spec),
        "notes": engine.dependency_stamp(notes_spec),
        "metric": engine.dependency_stamp(metric_spec),
        "name": engine.dependency_stamp(name_spec),
        "unknown": engine.dependency_stamp(unknown_spec),
    }

    sidecar = storage.ensure_sidecar(path)
    sidecar["version"] = 2
    storage.set_sidecar(path, sidecar)
    assert engine.dependency_stamp(name_spec) == baseline["name"]
    assert engine.dependency_stamp(star_spec) == baseline["star"]

    sidecar["star"] = 5
    storage.set_sidecar(path, sidecar)
    starred = engine.analyze_filter(rows, star_spec)
    assert starred.row_ids == (0,)
    assert engine.dependency_stamp(star_spec) != baseline["star"]
    assert engine.dependency_stamp(notes_spec) == baseline["notes"]
    assert engine.dependency_stamp(metric_spec) == baseline["metric"]
    assert engine.dependency_stamp(unknown_spec) != baseline["unknown"]

    sidecar["notes"] = "blue target"
    storage.set_sidecar(path, sidecar)
    assert engine.dependency_stamp(notes_spec) != baseline["notes"]
    assert engine.dependency_stamp(metric_spec) == baseline["metric"]

    sidecar["metrics"] = {"dynamic": 0.5}
    storage.set_sidecar(path, sidecar)
    assert engine.dependency_stamp(metric_spec) != baseline["metric"]
    assert engine.analyze_filter(rows, metric_spec).row_ids == (0,)

    sidecar["star"] = None
    storage.set_sidecar(path, sidecar)
    assert starred.row_ids == (0,)
    assert engine.analyze_filter(rows, star_spec).row_ids == ()

    storage.replace_sidecars({})
    assert engine.analyze_filter(rows, notes_spec).row_ids == ()
    assert engine.analyze_filter(rows, metric_spec).row_ids == ()


_PARITY_QUERY = replace(GALLERY, limit=100)


@pytest.mark.parametrize(
    "spec",
    [
        replace(_PARITY_QUERY, text_query="tag-needle"),
        replace(
            _PARITY_QUERY,
            filters=all_of(StarsInFilter((0, 5)), NameContainsFilter("image-0")),
            sort=BuiltinSortSpec("name", "asc"),
        ),
        replace(
            _PARITY_QUERY,
            filters=all_of(NotesNotContainsFilter("blue")),
            sort=BuiltinSortSpec("name", "desc"),
        ),
        replace(_PARITY_QUERY, filters=all_of(UrlContainsFilter("bucket-1"))),
        replace(_PARITY_QUERY, filters=all_of(DateRangeFilter("2023-11-20", "2023-12-15"))),
        replace(
            _PARITY_QUERY,
            filters=all_of(WidthCompareFilter(">=", 120), HeightCompareFilter("<", 150)),
        ),
        replace(
            _PARITY_QUERY,
            filters=all_of(
                MetricRangeFilter("q1", 2.0, 8.0),
                MetricRangeFilter("q2", 3.0, 14.0),
                CategoricalInFilter("category", ("group-1", "group-2")),
            ),
            sort=MetricSortSpec("q2", "desc"),
        ),
    ],
    ids=["tag", "stars-name", "notes", "url", "date", "dimensions", "metrics-category"],
)
def test_column_filters_match_generic_evaluator(spec: BrowseQuerySpec) -> None:
    storage = gallery_storage(_parity_rows(), categorical_keys=("category",))
    _annotate_parity_rows(storage)
    _assert_query_parity(storage, spec)


def test_column_filtering_does_not_materialize_generic_query_records() -> None:
    storage = gallery_storage(_parity_rows(), categorical_keys=("category",))
    assert not hasattr(storage, "_query_record_for_row")
    spec = replace(GALLERY, limit=80, filters=all_of(MetricRangeFilter("q1", 2.0, 8.0)))
    result = storage.query_engine.analyze_filter(_scope_rows(storage), spec)
    assert result.row_ids


def test_randomized_metric_and_categorical_filters_match_generic_evaluator() -> None:
    storage = gallery_storage(_parity_rows(), categorical_keys=("category",))
    rng = random.Random(20260717)
    for _index in range(24):
        low = rng.randint(0, 7)
        high = rng.randint(low, 12)
        categories = tuple(rng.sample(("group-0", "group-1", "group-2"), rng.randint(1, 3)))
        spec = replace(
            _PARITY_QUERY,
            filters=all_of(
                MetricRangeFilter("q1", float(low), float(high)),
                CategoricalInFilter("category", categories),
            ),
            sort=MetricSortSpec("q1", rng.choice(("asc", "desc"))),
        )
        _assert_query_parity(storage, spec)


def test_text_search_source_toggle_and_sidecar_source_match_generic_evaluator() -> None:
    storage = gallery_storage(_parity_rows(5), include_source_in_search=False)
    spec = replace(GALLERY, text_query="bucket-0")
    _assert_query_parity(storage, spec)
    assert storage.query_engine.analyze_filter(_scope_rows(storage), spec).row_ids == ()

    path = "/gallery/batch-0/image-000.jpg"
    sidecar = storage.ensure_sidecar(path)
    sidecar["source"] = "sidecar-only-token"
    storage.set_sidecar(path, sidecar)
    sidecar_spec = replace(spec, text_query="sidecar-only-token")
    _assert_query_parity(storage, sidecar_spec)


def test_filter_cancellation_checks_row_and_time_bounds() -> None:
    storage = gallery_storage(_parity_rows(600), categorical_keys=("category",))
    spec = replace(GALLERY, limit=600)
    cancel = Mock(side_effect=[False, True])
    rows = iter(_scope_rows(storage))
    with pytest.raises(TableQueryCancelled):
        storage.query_engine.analyze_filter(rows, spec, cancel)
    assert cancel.call_count == 2
    assert next(rows, None) is not None

    class TickClock:
        value = 0.0

        def __call__(self) -> float:
            self.value += 0.03
            return self.value

    timed_engine = TableQueryEngine(storage.query_engine.columns, clock=TickClock())
    cancel = Mock(side_effect=[False, True])
    with pytest.raises(TableQueryCancelled):
        timed_engine.analyze_filter(_scope_rows(storage), spec, cancel)
    assert cancel.call_count == 2


@pytest.mark.parametrize("count", [40, 1_057])
@pytest.mark.parametrize(
    "derived",
    [
        DerivedMetricSpec(
            "applied",
            "Applied",
            1.0,
            (
                DerivedMetricNumericTerm("q1", 2.0, "zero", True),
                DerivedMetricNumericTerm("q2", 0.5, "invalid"),
            ),
            (DerivedMetricCategoricalTerm("category", "group-1", 4.0),),
        ),
        DerivedMetricSpec(
            "category_only",
            "Category only",
            0.25,
            categorical_terms=(
                DerivedMetricCategoricalTerm("category", "group-1", 0.3),
                DerivedMetricCategoricalTerm("category", "group-1", -0.2),
                DerivedMetricCategoricalTerm("category", "absent", 0.8),
            ),
        ),
        DerivedMetricSpec(
            "zero_variance",
            "Zero variance",
            0.0,
            (DerivedMetricNumericTerm("constant", 1.0, "invalid", True),),
        ),
        DerivedMetricSpec(
            "unavailable",
            "Unavailable",
            0.0,
            (DerivedMetricNumericTerm("missing_key", 1.0, "invalid"),),
        ),
        DerivedMetricSpec("bad id", "Invalid", 0.0),
    ],
)
def test_derived_analysis_matches_generic_evaluator(derived: DerivedMetricSpec, count: int) -> None:
    rows = _parity_rows(count)
    for row in rows:
        row["constant"] = 3.0
    storage = gallery_storage(rows, categorical_keys=("category",))
    records = _generic_records(storage)
    generic = evaluate_derived_metric_for_records(
        records,
        derived,
        metric_keys=storage.metric_keys(),
        categorical_keys=storage.categorical_keys(),
    )
    spec = replace(_PARITY_QUERY, derived_metric=derived)
    analysis = storage.query_engine.analyze_filter(_scope_rows(storage), spec)
    expected_scores: dict[int, float] = {}
    expected_key = generic.status.key
    for record in generic.records:
        if expected_key is not None and record.metrics and expected_key in record.metrics:
            expected_scores[record.payload] = float(record.metrics[expected_key])

    assert dict(analysis.derived_scores) == expected_scores
    assert analysis.derived_metric_status == generic.status


def test_derived_bonus_for_explicit_categories_beyond_byte_range() -> None:
    rows = _parity_rows(1_057)
    for index, row in enumerate(rows):
        row["category"] = f"group-{index % 315}" if index % 17 else None
    storage = gallery_storage(rows, categorical_keys=("category",))
    score = DerivedMetricSpec(
        "rank", "Rank", 0.5,
        (DerivedMetricNumericTerm("q1", 1.0, "zero"),),
        (DerivedMetricCategoricalTerm("category", "group-300", 20.0),),
    )
    spec = replace(
        GALLERY, limit=30, derived_metric=score,
        sort=MetricSortSpec(derived_metric_key(score), "desc"),
    )
    analysis = storage.query_engine.analyze_filter(_scope_rows(storage), spec)
    assert analysis.derived_scores[300] == 20.5
    assert analysis.derived_scores[0] == 0.5
    _assert_query_parity(storage, spec)


def test_derived_analysis_checks_cancellation_around_population_passes() -> None:
    storage = gallery_storage(_parity_rows(20), categorical_keys=("category",))
    derived = DerivedMetricSpec(
        "cancel", "Cancel", 0.0, (DerivedMetricNumericTerm("q1", 1.0, "zero", True),),
    )
    spec = replace(GALLERY, limit=20, derived_metric=derived)
    cancel = Mock(side_effect=[False, False, True])
    with pytest.raises(TableQueryCancelled):
        storage.query_engine.analyze_filter(_scope_rows(storage), spec, cancel)
    assert cancel.call_count == 3


def test_derived_filter_and_sort_match_generic_evaluator() -> None:
    storage = gallery_storage(_parity_rows(40), categorical_keys=("category",))
    derived = DerivedMetricSpec(
        "filtered",
        "Filtered",
        0.0,
        (DerivedMetricNumericTerm("q1", 1.0, "invalid", True),),
        (DerivedMetricCategoricalTerm("category", "group-2", 2.0),),
    )
    key = derived_metric_key(derived)
    spec = replace(
        GALLERY,
        limit=40,
        filters=all_of(MetricRangeFilter(key, -0.5, 3.0)),
        sort=MetricSortSpec(key, "desc"),
        derived_metric=derived,
    )
    _assert_query_parity(storage, spec)


def test_ordering_matches_generic_semantics_and_random_pages_are_stable() -> None:
    rows = _parity_rows(30)
    for index, row in enumerate(rows):
        row["name"] = "duplicate.jpg" if index < 8 else row["name"]
    storage = gallery_storage(rows, categorical_keys=("category",))
    derived = DerivedMetricSpec(
        "rank",
        "Rank",
        0.0,
        (DerivedMetricNumericTerm("q1", 1.0, "zero"),),
    )
    spec = replace(
        GALLERY, limit=30, sort=BuiltinSortSpec("random", "asc"), random_seed="stable-seed",
    )
    for sort in (
        BuiltinSortSpec("added", "asc"),
        BuiltinSortSpec("added", "desc"),
        BuiltinSortSpec("name", "asc"),
        BuiltinSortSpec("name", "desc"),
        MetricSortSpec("q1", "asc"),
        MetricSortSpec("q1", "desc"),
        MetricSortSpec(derived_metric_key(derived), "desc"),
        spec.sort,
    ):
        _assert_query_parity(storage, replace(spec, sort=sort, derived_metric=derived))

    analysis = storage.query_engine.analyze_filter(_scope_rows(storage), spec)
    first = storage.query_engine.order(analysis, spec.sort, random_seed=spec.random_seed)
    second = storage.query_engine.order(analysis, spec.sort, random_seed=spec.random_seed)
    assert first.ordered_row_ids == second.ordered_row_ids
    assert set(first.ordered_row_ids[:10]).isdisjoint(first.ordered_row_ids[10:20])


@pytest.mark.parametrize("count", [40, 2304])
def test_tied_fields_match_generic_order_with_missing_values_and_stars(count: int) -> None:
    rows = _parity_rows(count)
    for i, row in enumerate(rows):
        # A source column named rating is independent of Lenslet's star rating.
        row["rating"] = None if i % 7 == 0 else float(i % 3)
    storage = gallery_storage(rows)
    _annotate_parity_rows(storage)
    score = DerivedMetricSpec("rank", "Rank", 0.0, (DerivedMetricNumericTerm("q2", -0.5, "invalid"),))
    q1 = SortTerm("metric", "q1", "asc")
    raw = SortTerm("metric", "rating", "desc")
    stars = SortTerm("builtin", "rating", "asc")
    derived = SortTerm("metric", derived_metric_key(score), "desc")
    for sort in (
        MetricSortSpec(q1.key, "asc", (stars, raw, derived)),
        BuiltinSortSpec("rating", "desc", (derived, q1, raw)),
        MetricSortSpec(derived.key, "desc", (raw, q1, stars)),
    ):
        _assert_query_parity(storage, replace(GALLERY, limit=30, sort=sort, derived_metric=score))


def test_complete_ties_keep_the_primary_filename_rule_across_pages() -> None:
    rows = _parity_rows(2048)
    for i, row in enumerate(rows):
        row["q1"] = 1.0 if i < 998 else None
    # Adjacent scores stay distinct. Signed zeros tie across the page boundary.
    rows[998].update(q1=math.nextafter(0.0, 1.0), q2=-1.0)
    rows[999].update(path="gallery/frame2.jpg", name="frame2.jpg", q1=0.0, q2=2.0)
    rows[1000].update(path="gallery/frame10.jpg", name="frame10.jpg", q1=-0.0, q2=2.0)
    rows[1001].update(q1=0.0, q2=1.0)
    storage = gallery_storage(rows)
    q1 = SortTerm("metric", "q1", "desc")
    q2 = SortTerm("metric", "q2", "desc")
    stars = SortTerm("builtin", "rating", "desc")
    for sort, middle in (
        (MetricSortSpec("q1", "desc", (q2, stars)), (1000, 999)),
        (BuiltinSortSpec("rating", "desc", (q1, q2)), (999, 1000)),
    ):
        spec = replace(GALLERY, offset=998, limit=2, sort=sort)
        pages = [storage.query_browse_scope(replace(spec, offset=i)) for i in (998, 1000)]
        expected = [rows[i]["path"] for i in (998, *middle, 1001)]
        assert [item.path for page in pages for item in page.items] == expected
        selected = storage.query_browse_scope(replace(spec, window_paths=("/gallery/frame2.jpg",)))
        assert selected.window_positions == (999 + middle.index(999),)
        assert selected.filtered_total == len(rows)


def test_secondary_edits_and_direction_change_only_reuse_compatible_results() -> None:
    rows = _parity_rows(4)
    for row in rows:
        row.update(q1=1.0, q2=1.0)
    storage = gallery_storage(rows)
    engine = storage.query_engine
    stars = SortTerm("builtin", "rating", "desc")
    quality = SortTerm("metric", "q2", "asc")
    primary = MetricSortSpec("q1", "desc", (quality, stars))
    spec = replace(GALLERY, limit=2, sort=primary)
    scope = _scope_rows(storage)
    before = engine.analyze_filter(scope, spec)
    order = engine.order(before, primary)
    assert order.ordered_row_ids == (0, 1, 2, 3)
    assert engine.order_key(before, spec) == order.key
    reverse = replace(spec, sort=replace(primary, then_by=(replace(quality, direction="desc"), stars)))
    assert engine.filter_key(reverse) == before.key
    assert engine.order_key(before, reverse) != order.key
    with pytest.raises(TableQueryStale):
        engine.order(before, reverse.sort, key=order.key)
    with pytest.raises(UnavailableSortMetric):
        engine.order(before, replace(primary, then_by=(replace(quality, key="removed"),)))
    with pytest.raises(ValueError, match="order analysis"):
        storage.query_browse_scope_from_analysis(reverse, before, order)

    path = "/gallery/batch-3/image-003.jpg"
    storage.set_sidecar(path, {**storage.ensure_sidecar(path), "star": 5})
    refreshed = engine.refresh_analysis(before, spec)
    assert refreshed.row_ids is before.row_ids
    assert engine.order_key(refreshed, spec) != order.key
    assert engine.order(refreshed, primary).ordered_row_ids == (3, 0, 1, 2)
    with pytest.raises(ValueError, match="order analysis"):
        storage.query_browse_scope_from_analysis(spec, refreshed, order)

    storage.set_sidecar(path, {**storage.ensure_sidecar(path), "metrics": {"q2": 2.0}})
    with pytest.raises(TableQueryStale):
        engine.refresh_analysis(refreshed, spec)
    current = engine.analyze_filter(scope, spec)
    assert engine.order(current, primary).ordered_row_ids == (0, 1, 2, 3)
    assert engine.order(current, reverse.sort).ordered_row_ids == (3, 0, 1, 2)


def test_ordering_checks_cancellation_before_and_after_sort() -> None:
    storage = gallery_storage(_parity_rows(30), categorical_keys=("category",))
    spec = replace(GALLERY, limit=30, sort=MetricSortSpec("q1", "asc"))
    analysis = storage.query_engine.analyze_filter(_scope_rows(storage), spec)

    with pytest.raises(TableQueryCancelled):
        storage.query_engine.order(analysis, spec.sort, cancel=lambda: True)

    cancel = Mock(side_effect=[False, True])
    with pytest.raises(TableQueryCancelled):
        storage.query_engine.order(analysis, spec.sort, cancel=cancel)
    assert cancel.call_count == 2


def test_table_metric_ranges_preserve_population_scores_bins_and_stable_order() -> None:
    rows = _parity_rows(3200)
    for i, row in enumerate(rows):
        row["q3"] = float(i % 47) / 46.0
        row["q4"] = 16.0 if i % 3 else None
        if i % 29 == 0:
            row["source"] = None
    for index, leaf in enumerate(("a", "aa", "é", "éé", "𠮷"), 2):
        rows[index].update(path=f"gallery/{leaf}", name="same.jpg", mtime=1_700_000_000.0)
    storage = gallery_storage(rows)
    engine = storage.query_engine
    score = DerivedMetricSpec("combine", "Combined", 0.125, (
        DerivedMetricNumericTerm("q1", 0.4, "invalid", True),
        DerivedMetricNumericTerm("q2", -0.3, "zero", True),
        DerivedMetricNumericTerm("q3", 0.2, "invalid", True),
        DerivedMetricNumericTerm("q4", 0.1, "zero", True),
    ))
    key = derived_metric_key(score)
    spec = replace(
        GALLERY, limit=1,
        filters=all_of(MetricRangeFilter("q1", 1.0), MetricRangeFilter("q3", 0.0, 0.98)),
        sort=MetricSortSpec(key, "desc"), derived_metric=score,
        facet_fields=BrowseFacetFields(include_ratings=True),
    )
    _assert_query_parity(storage, spec)
    population = _scope_rows(storage)
    analysis = engine.analyze_filter(population, spec)
    assert len(analysis.row_ids) > 2048
    for name, domain in (
        (key, None), ("q1", (1.0, 9.0)), ("q2", (2.0, 8.0)), ("q4", (16.0, 16.0)),
        ("q2", (-sys.float_info.max, sys.float_info.max)), ("q2", (0.0, math.ulp(0.0))),
    ):
        expected = histogram_summary(list(engine.iter_metric_values(analysis, name)), 40, domain=domain)
        assert engine.metric_histogram(analysis, name, 40, domain) == expected
    _assert_query_parity(storage, replace(spec, sort=MetricSortSpec(key, "asc")))
    _assert_query_parity(storage, replace(spec, sort=MetricSortSpec("q2", "desc")))
    _assert_query_parity(storage, replace(spec, sort=BuiltinSortSpec("added", "desc")))
    narrowed = replace(spec, filters=all_of(*spec.filters.and_clauses, MetricRangeFilter(key, 0.0)))
    _assert_query_parity(storage, narrowed)

    source = "/gallery/batch-1/image-001.jpg"
    previous = storage.ensure_sidecar(source)
    previous.update(notes="Changed", star=4)
    storage.set_sidecar(source, previous)
    assert engine.filter_key(spec) == analysis.key
    fresh = engine.refresh_analysis(analysis, spec)
    assert engine.project_sidecar(fresh, 1)["star"] == 4
    assert engine.project_sidecar(analysis, 1)["star"] is None

    # Changing the score cutoff after a rating updates the visible rows.
    # The same population still supplies the normalized input values.
    restricted = engine.analyze_filter(population, narrowed)
    assert 0 < len(restricted.row_ids) < len(analysis.row_ids)
    assert restricted.derived_scores is analysis.derived_scores
    assert engine.rating_counts(fresh)["4"] == 1

    previous["metrics"] = {"q2": 1000.0}
    storage.set_sidecar(source, previous)
    assert engine.filter_key(spec) != analysis.key
    _assert_query_parity(storage, spec)
    updated = engine.analyze_filter(population, spec)
    assert updated.derived_scores[1] != analysis.derived_scores[1]
    storage.set_sidecar(source, {**previous, "metrics": {}})
    restored = engine.analyze_filter(population, narrowed)
    assert restored.derived_scores[1] == analysis.derived_scores[1]
    empty = replace(spec, filters=all_of(MetricRangeFilter("q1", 100.0)))
    _assert_query_parity(storage, empty)


def test_reordered_folders_and_changing_categories_keep_their_own_slot_order() -> None:
    storage = gallery_storage(_parity_rows(3200), categorical_keys=("category",))
    engine = storage.query_engine
    # Identical first and last slots alone do not make a contiguous slice.
    forward = tuple(range(100, 3100))
    flipped = (forward[0], *forward[-2:0:-1], forward[-1])
    engine.update_sidecar("/gallery/batch-1/image-201.jpg", {"star": 5})
    for rows in (forward, flipped, forward[1:]):
        for groups in ((), ("group-0", "group-1"), ("group-2",), ("unknown",)):
            clauses = (CategoricalInFilter("category", groups),) if groups else ()
            spec = replace(GALLERY, filters=all_of(
                *clauses, MetricRangeFilter("q1", 1, 7), MetricRangeFilter("q2", 2, 16),
                StarsNotInFilter((5,)),
            ))
            result = engine.analyze_filter(rows, spec)
            expected = [
                i for i in rows
                if i % 13 and 1 <= i % 10 <= 7 and i % 7 and (3 * i) % 17 >= 2 and i != 201
                and (not groups or (i % 9 and f"group-{i % 3}" in groups))
            ]
            assert list(result.row_ids) == expected
            assert engine.category_counts(result, "category") == Counter(
                f"group-{i % 3}" for i in expected if i % 9
            )

    for i in (205, 211):
        assert engine.update_sidecar(
            f"/gallery/batch-{i % 4}/image-{i}.jpg", {"metrics": {"manual": 0.5, "q2": 70.0}},
        )
    manual = MetricRangeFilter("manual", 0.5, 0.5)
    override = MetricRangeFilter("q2", 70)
    by_score = replace(GALLERY, filters=all_of(override))
    by_manual = replace(GALLERY, filters=all_of(manual))
    narrow = forward[:300]
    for rows, expected in (
        (narrow, (205, 211)), (narrow[::-1], (211, 205)), (forward, (205, 211)), (flipped, (211, 205)),
    ):
        assert tuple(engine.analyze_filter(rows, by_score).row_ids) == expected
        assert tuple(engine.analyze_filter(rows, by_manual).row_ids) == expected
        with patch.object(type(engine.columns.metrics["q2"]), "copy_values", side_effect=AssertionError("rebuilt q2")):
            assert tuple(engine.analyze_filter(rows, by_score).row_ids) == expected
        for terms, wanted in (
            ((manual, override), expected), ((override, manual), expected),
            ((override, MetricMissingFilter("manual")), ()),
        ):
            spec = replace(GALLERY, filters=all_of(*terms))
            result = engine.analyze_filter(rows, spec)
            assert tuple(result.row_ids) == wanted
    engine.update_sidecar("/gallery/batch-1/image-205.jpg", {})
    assert tuple(engine.analyze_filter(flipped, by_score).row_ids) == (211,)


def test_fixed_scale_and_category_counts_follow_changing_intervals_and_overrides() -> None:
    rows = _parity_rows(6400)
    storage = gallery_storage(rows, categorical_keys=("category",))
    engine = storage.query_engine
    scope = _scope_rows(storage)
    domain = (2.0, 12.0)
    codes = query_engine_module.query_numeric.bucket_codes
    with patch.object(query_engine_module.query_numeric, "bucket_codes", wraps=codes) as build:
        for low in (0.0, 1.0, 2.0):
            spec = replace(GALLERY, filters=all_of(
                CategoricalInFilter("category", ("group-1", "group-2")),
                MetricRangeFilter("q1", low),
            ))
            result = engine.analyze_filter(scope, spec)
            expected = [
                i for i in scope if i % 3 and i % 13 and i % 10 >= low
            ]
            assert len(expected) > 2048
            assert list(result.row_ids) == expected
            groups = Counter(f"group-{i % 3}" for i in expected)
            assert engine.category_counts(result, "category") == groups
            values = [float(i * 3 % 17) for i in expected if i % 7]
            original = histogram_summary(values, 10, domain=domain)
            assert engine.metric_histogram(result, "q2", 10, domain) == original
        assert build.call_count == 1

    # The edited label is numeric. It must neither poison the immutable
    # source scale nor reuse the old code for this particular snapshot.
    path = "/gallery/batch-2/image-002.jpg"
    storage.set_sidecar(path, {"metrics": {"q2": -0.5}})
    updated = engine.refresh_analysis(result, spec)
    with patch.object(query_engine_module.query_numeric, "code_counts", return_value={}) as recount:
        assert engine.category_counts(updated, "category") == groups
        recount.assert_not_called()
    values.remove(6.0)
    values.append(-0.5)
    for bins, scale in ((10, domain), (255, (0.0, 16.0)), (256, None)):
        assert engine.metric_histogram(updated, "q2", bins, scale) == histogram_summary(values, bins, domain=scale)
    assert engine.metric_histogram(result, "q2", 10, domain) == original
    storage.replace_sidecars({})
    cleared = engine.refresh_analysis(result, spec)
    assert engine.metric_histogram(cleared, "q2", 10, domain) == original


def test_histogram_tracks_projected_edits_without_reordering_a_different_metric() -> None:
    storage = gallery_storage(_parity_rows(2400))
    engine = storage.query_engine
    spec = replace(GALLERY, limit=1, sort=MetricSortSpec("q1", "asc"))
    analysis = engine.analyze_filter(_scope_rows(storage), spec)
    original = engine.metric_histogram(analysis, "q2", 40, None)
    assert original is not None
    assert sum(original["bins"]) == original["count"]

    reverse = replace(spec, sort=MetricSortSpec("q1", "desc"))
    with_ties = replace(reverse, sort=MetricSortSpec("q1", "desc", (SortTerm("metric", "q2", "asc"),)))
    path = "/gallery/batch-0/image-000.jpg"
    annotation = storage.ensure_sidecar(path)
    with patch.object(engine, "_numeric_values", wraps=engine._numeric_values) as read:
        for request in (reverse, with_ties):
            same = engine.refresh_analysis(analysis, request)
            assert engine.metric_histogram(same, "q2", 40, None) == original
        annotation.update(star=3, notes="reviewed")
        storage.set_sidecar(path, annotation)
        rated = engine.refresh_analysis(analysis, spec)
        assert engine.metric_histogram(rated, "q2", 40, None) == original
        assert read.call_count == 0

    # This row originally had no q2 score. The q1 order is still valid.
    annotation["metrics"] = {"q2": 999.0, "manual": 0.0}
    storage.set_sidecar(path, annotation)
    refreshed = engine.refresh_analysis(analysis, reverse)
    updated = engine.metric_histogram(refreshed, "q2", 40, None)
    assert updated is not None
    assert updated["max"] == 999.0
    assert engine.metric_histogram(refreshed, "manual", 2, None) == {
        "min": 0.0, "max": 0.0, "count": 1, "bins": [1, 0],
    }
    assert sum(updated["bins"]) == updated["count"] == original["count"] + 1
    assert engine.metric_histogram(analysis, "q2", 40, None) == original
    storage.replace_sidecars({})
    cleared = engine.refresh_analysis(analysis, spec)
    assert engine.metric_histogram(cleared, "q2", 40, None) == original
    assert engine.metric_histogram(cleared, "manual", 2, None) is None
