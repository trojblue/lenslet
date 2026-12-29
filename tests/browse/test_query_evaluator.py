from __future__ import annotations

import math
from dataclasses import replace

import lenslet.browse.query as query_module
import pytest

from lenslet.browse.query import (
    BrowseFilterAst,
    BrowseFacetFields,
    BrowseQueryRecord,
    BrowseQuerySpec,
    BrowseWindowProjection,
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
    UrlContainsFilter,
    WidthCompareFilter,
    browse_analysis_query_key,
    browse_facet_request_token,
    browse_filter_query_key,
    browse_order_query_key,
    browse_query_request_token,
    browse_window_request_token,
    derived_metric_key,
    evaluate_browse_records,
)


def _record(
    name: str,
    *,
    path: str | None = None,
    added_at: str | None = None,
    width: int | float | None = 8,
    height: int | float | None = 6,
    source: str | None = None,
    url: str | None = None,
    metrics: dict[str, object] | None = None,
    categoricals: dict[str, str] | None = None,
    star: int | None = None,
    notes: str | None = "",
    search_text: str | None = None,
) -> BrowseQueryRecord[str]:
    record_path = path or f"/gallery/{name}"
    return BrowseQueryRecord(
        payload=record_path,
        stable_identity=record_path,
        path=record_path,
        name=name,
        added_at=added_at,
        width=width,
        height=height,
        source=source,
        url=url,
        metrics=metrics or {},
        categoricals=categoricals or {},
        star=star,
        notes=notes,
        search_text=search_text if search_text is not None else f"{name} {record_path}",
    )


def _matches(clause, record: BrowseQueryRecord[str]) -> bool:
    spec = BrowseQuerySpec(
        path="/gallery",
        recursive=True,
        offset=0,
        limit=10,
        filters=BrowseFilterAst(and_clauses=(clause,)),
        sort=BuiltinSortSpec(key="name", direction="asc"),
    )
    return bool(evaluate_browse_records((record,), spec).window)


def test_backend_filter_evaluator_matches_frontend_edge_cases() -> None:
    assert not _matches(CategoricalInFilter("kind", ("cat",)), _record("a.jpg"))
    missing = MetricMissingFilter("score")
    assert not _matches(missing, _record("a.jpg"))  # Unknown field.
    assert not _matches(missing, _record("a.jpg", metrics={"score": 0}))
    for absent in (None, math.inf, -math.inf, math.nan):
        assert _matches(missing, _record("a.jpg", metrics={"score": absent}))
    assert not _matches(MetricRangeFilter("score", 0.1, 0.9), _record("a.jpg"))
    assert not _matches(
        MetricRangeFilter("score", 0.1, 0.9), _record("a.jpg", metrics={"score": math.inf})
    )

    missing_star = _record("a.jpg", star=None)
    assert _matches(StarsInFilter((0,)), missing_star)
    assert not _matches(StarsNotInFilter((0,)), missing_star)

    assert _matches(StarsInFilter(()), missing_star)
    assert _matches(CategoricalInFilter("kind", ()), _record("a.jpg"))

    missing_notes = _record("a.jpg", notes=None)
    assert not _matches(NotesContainsFilter("cat"), missing_notes)
    assert not _matches(NotesNotContainsFilter("cat"), missing_notes)

    assert _matches(
        DateRangeFilter(to_value="2026-06-09"),
        _record("a.jpg", added_at="2026-06-09T23:59:59+00:00"),
    )
    assert not _matches(
        DateRangeFilter(to_value="2026-06-09"),
        _record("a.jpg", added_at="2026-06-10T00:00:00+00:00"),
    )

    assert not _matches(
        UrlContainsFilter("target"),
        _record("a.jpg", source="", url="https://example.test/target.jpg"),
    )
    assert _matches(
        UrlContainsFilter("target"),
        _record("a.jpg", source=None, url="https://example.test/target.jpg"),
    )
    assert not _matches(
        UrlContainsFilter("url-token"),
        _record("a.jpg", source="source-token", url="url-token"),
    )

    assert not _matches(WidthCompareFilter(">", 1), _record("a.jpg", width=0))
    assert not _matches(HeightCompareFilter(">", 1), _record("a.jpg", height=None))
    assert _matches(WidthCompareFilter(">=", 8), _record("a.jpg", width=8))


def test_backend_text_filter_variants() -> None:
    record = _record("Cathedral.jpg", notes="night scout")

    assert _matches(NameContainsFilter("cat"), record)
    assert not _matches(NameNotContainsFilter("cat"), record)
    assert _matches(NotesContainsFilter("scout"), record)
    assert _matches(NotesNotContainsFilter("missing"), record)


def test_date_filter_parses_bounds_once_per_evaluation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[str | None, bool]] = []
    original = query_module.parse_query_date_bound

    def counting_parse(value: str | None, *, as_end: bool) -> float | None:
        calls.append((value, as_end))
        return original(value, as_end=as_end)

    monkeypatch.setattr(query_module, "parse_query_date_bound", counting_parse)
    records = tuple(
        _record(f"{index}.jpg", added_at=f"2026-06-{index + 10:02d}T12:00:00+00:00")
        for index in range(3)
    )
    spec = BrowseQuerySpec(
        path="/gallery",
        recursive=True,
        offset=0,
        limit=10,
        filters=BrowseFilterAst((DateRangeFilter("2026-06-01", "2026-06-30"),)),
    )

    evaluate_browse_records(records, spec)

    assert calls.count(("2026-06-01", False)) == 1
    assert calls.count(("2026-06-30", True)) == 1


def test_filename_sort_reverses_prefix_names_and_preserves_added_date_ties() -> None:
    records = tuple(
        _record(name, added_at="2026-06-10T00:00:00+00:00") for name in ("a", "aa", "b")
    )

    for key, expected in (("name", ["b", "aa", "a"]), ("added", ["b", "a", "aa"])):
        result = evaluate_browse_records(
            records,
            BrowseQuerySpec(
                path="/gallery",
                recursive=True,
                offset=0,
                limit=10,
                sort=BuiltinSortSpec(key=key, direction="desc"),
            ),
        )
        assert [record.name for record in result.window] == expected


def test_row_order_uses_input_order_before_windowing() -> None:
    records = [_record(name) for name in ("c", "a", "b", "d")]
    spec = BrowseQuerySpec("/gallery", True, 1, 2, sort=BuiltinSortSpec("row", "asc"))
    assert list(evaluate_browse_records(records, spec).window) == records[1:3]
    reverse = replace(spec, sort=BuiltinSortSpec("row", "desc"))
    assert list(evaluate_browse_records(records, reverse).window) == records[2:0:-1]


def test_numeric_filename_order_preserves_unicode_and_long_sample_ids() -> None:
    names = [
        "frame0.png",
        "frame00.png",
        "Frame2.png",
        "frame2.png",
        "frame３.png",
        "frame10.png",
        "frame" + "9" * 5000 + ".png",
        "frame1" + "0" * 5000 + ".png",
    ]
    result = evaluate_browse_records(
        tuple(_record(name) for name in reversed(names)),
        BrowseQuerySpec("/gallery", True, 0, len(names), sort=BuiltinSortSpec("name", "asc")),
    )
    assert [record.name for record in result.window] == names


def test_descending_builtin_sorts_preserve_unicode_identity_and_missing_date_order() -> None:
    same_name = (
        _record("same", path="/gallery/a"),
        _record("same", path="/gallery/aa"),
    )
    name_result = evaluate_browse_records(
        same_name,
        BrowseQuerySpec(
            path="/gallery",
            recursive=True,
            offset=0,
            limit=10,
            sort=BuiltinSortSpec(key="name", direction="desc"),
        ),
    )
    assert [record.path for record in name_result.window] == ["/gallery/aa", "/gallery/a"]

    dates = (
        _record("a", added_at="2026-06-10T00:00:00+00:00"),
        _record("z", added_at="2025-06-10T00:00:00+00:00"),
        _record("m", added_at=None),
        _record("é", added_at="invalid"),
    )
    added_result = evaluate_browse_records(
        dates,
        BrowseQuerySpec(
            path="/gallery",
            recursive=True,
            offset=0,
            limit=10,
            sort=BuiltinSortSpec(key="added", direction="desc"),
        ),
    )
    assert [record.name for record in added_result.window] == ["a", "z", "é", "m"]


def test_malformed_date_filter_bounds_match_no_records() -> None:
    result = evaluate_browse_records(
        (_record("a", added_at="2026-06-10T00:00:00+00:00"),),
        BrowseQuerySpec(
            path="/gallery",
            recursive=True,
            offset=0,
            limit=10,
            filters=BrowseFilterAst((DateRangeFilter("invalid", "2026-06-30"),)),
        ),
    )

    assert result.window == ()


def test_metric_sort_keeps_invalid_values_after_valid_values_in_both_directions() -> None:
    records = (
        _record("b.jpg", metrics={"score": 0.2}),
        _record("invalid-a.jpg", metrics={"score": math.inf}),
        _record("invalid-b.jpg", metrics={"score": -math.inf}),
        _record("invalid-c.jpg", metrics={"score": math.nan}),
        _record("invalid-d.jpg", metrics={"score": None}),
        _record("a.jpg", metrics={"score": 0.8}),
        _record("missing.jpg"),
    )

    asc = evaluate_browse_records(
        records,
        BrowseQuerySpec(
            path="/gallery",
            recursive=True,
            offset=0,
            limit=10,
            sort=MetricSortSpec("score", "asc"),
        ),
    )
    desc = evaluate_browse_records(
        records,
        BrowseQuerySpec(
            path="/gallery",
            recursive=True,
            offset=0,
            limit=10,
            sort=MetricSortSpec("score", "desc"),
        ),
    )

    assert [record.name for record in asc.window] == [
        "b.jpg",
        "a.jpg",
        "invalid-a.jpg",
        "invalid-b.jpg",
        "invalid-c.jpg",
        "invalid-d.jpg",
        "missing.jpg",
    ]
    assert [record.name for record in desc.window] == [
        "a.jpg",
        "b.jpg",
        "invalid-a.jpg",
        "invalid-b.jpg",
        "invalid-c.jpg",
        "invalid-d.jpg",
        "missing.jpg",
    ]


def test_multiple_sort_fields_break_exact_and_missing_ties_then_use_the_primary_tie_rule() -> None:
    records = [
        _record("image2", star=2, metrics={"a": 1, "b": 0}),
        _record("image10", star=2, metrics={"a": 1, "b": 0}),
        _record("c", star=5, metrics={"a": math.nextafter(1, 2), "b": 1}),
        _record("d", star=0, metrics={"a": 1, "b": 2}),
        _record("e", star=None, metrics={"a": 1, "b": 3}),
        _record("f", star=1),
        _record("g", star=5, metrics={"a": math.nan, "b": 2}),
        _record("h", star=5, metrics={"a": math.inf, "b": 3}),
    ]
    metric_first = MetricSortSpec("a", "asc", (
        SortTerm("builtin", "rating", "desc"), SortTerm("metric", "b", "desc"),
    ))
    rating_first = BuiltinSortSpec("rating", "asc", (
        SortTerm("metric", "a", "desc"), SortTerm("metric", "b", "asc"),
    ))
    for sort, expected in (
        (metric_first, ["image10", "image2", "e", "d", "c", "h", "g", "f"]),
        (rating_first, ["f", "image2", "image10", "c", "g", "h", "d", "e"]),
    ):
        spec = BrowseQuerySpec(path="/gallery", recursive=True, offset=0, limit=8, sort=sort)
        for source in (records, records[::-1]):
            assert [row.name for row in evaluate_browse_records(source, spec).window] == expected


def test_sort_ties_have_stable_path_tiebreakers() -> None:
    records = (
        _record("same.jpg", path="/gallery/b.jpg", metrics={"score": 1.0}),
        _record("same.jpg", path="/gallery/a.jpg", metrics={"score": 1.0}),
        _record("same.jpg", path="/gallery/c.jpg", metrics={"score": 1.0}),
    )

    result = evaluate_browse_records(
        records,
        BrowseQuerySpec(
            path="/gallery",
            recursive=True,
            offset=0,
            limit=10,
            sort=MetricSortSpec("score", "desc"),
        ),
    )

    assert [record.path for record in result.window] == [
        "/gallery/a.jpg",
        "/gallery/b.jpg",
        "/gallery/c.jpg",
    ]


def test_seeded_random_sort_is_stable_across_offset_windows() -> None:
    records = tuple(_record(f"img{i}.jpg") for i in range(6))
    base = BrowseQuerySpec(
        path="/gallery",
        recursive=True,
        offset=0,
        limit=6,
        sort=BuiltinSortSpec("random", "asc"),
        random_seed="seed-1",
    )
    full = evaluate_browse_records(records, base)
    first = evaluate_browse_records(records, replace(base, offset=0, limit=2))
    second = evaluate_browse_records(records, replace(base, offset=2, limit=2))

    assert [record.path for record in first.window + second.window] == [
        record.path for record in full.window[:4]
    ]
    assert not {record.path for record in first.window} & {record.path for record in second.window}
    assert [record.path for record in full.window] == [
        record.path for record in evaluate_browse_records(records, base).window
    ]


def test_sparse_window_uses_the_full_filtered_order_and_its_own_request_token() -> None:
    records = tuple(_record(f"img{i}.jpg") for i in range(8))
    base = BrowseQuerySpec(
        path="/gallery", recursive=True, offset=0, limit=3,
        filters=BrowseFilterAst(and_clauses=(NameNotContainsFilter("img5"),)),
        sort=BuiltinSortSpec("name", "desc"),
    )
    paths = ("/gallery/img0.jpg", "/gallery/img5.jpg", "/gallery/img4.jpg")
    spec = replace(base, window_paths=paths)
    result = evaluate_browse_records(records, spec)

    assert result.filtered_total == 7
    assert [record.path for record in result.window] == [paths[2], paths[0]]
    assert result.window_positions == (2, 6)
    assert browse_analysis_query_key(base) == browse_analysis_query_key(spec)
    assert browse_window_request_token(base) != browse_window_request_token(spec)
    assert browse_window_request_token(spec) == browse_window_request_token(
        replace(spec, window_paths=tuple(reversed(paths)))
    )


def test_anchor_centers_the_initial_filtered_ordered_window() -> None:
    records = tuple(_record(f"img{i}.jpg") for i in range(8))
    result = evaluate_browse_records(
        records,
        BrowseQuerySpec(
            path="/gallery",
            recursive=True,
            offset=0,
            limit=4,
            sort=BuiltinSortSpec("name", "asc"),
            anchor_path="/gallery/img6.jpg",
        ),
    )

    assert result.offset == 4
    assert [record.path for record in result.window] == [
        "/gallery/img4.jpg",
        "/gallery/img5.jpg",
        "/gallery/img6.jpg",
        "/gallery/img7.jpg",
    ]


def test_anchor_preserves_significant_whitespace_in_gallery_ids() -> None:
    records = tuple(_record(name) for name in ("a", "b", "b ", "c"))
    base = BrowseQuerySpec(
        "/gallery", True, 0, 1, sort=BuiltinSortSpec("name", "asc"), anchor_path="/gallery/b",
    )
    sibling = replace(base, anchor_path="/gallery/b ")
    assert browse_window_request_token(base) != browse_window_request_token(sibling)
    assert evaluate_browse_records(records, sibling).window == (records[2],)


def test_resume_keeps_row_alignment_without_changing_centered_refreshes() -> None:
    records = tuple(_record(f"img{i}.jpg") for i in range(9))
    base = BrowseQuerySpec(
        "/gallery", True, 1, 4, sort=BuiltinSortSpec("name", "asc"), anchor_path="/gallery/img4.jpg",
    )
    positioned = replace(base, anchor_before=3)
    assert evaluate_browse_records(records, positioned).window == records[1:5]
    assert evaluate_browse_records(records, base).window == records[2:6]
    assert browse_window_request_token(base) != browse_window_request_token(positioned)
    assert evaluate_browse_records(records, replace(positioned, anchor_path="/gallery/img0.jpg")).offset == 0
    tail = replace(base, anchor_before=1, anchor_path="/gallery/img8.jpg")
    assert evaluate_browse_records(records, tail).window == records[7:]


def test_anchor_tracks_surviving_image_or_preserves_its_window_when_filtered_out() -> None:
    records = tuple(_record(f"img{i}.jpg") for i in range(8))
    base = BrowseQuerySpec(
        path="/gallery",
        recursive=True,
        offset=0,
        limit=3,
        filters=BrowseFilterAst(
            and_clauses=(CategoricalInFilter("source_column", ("target",)),)
        ),
        sort=BuiltinSortSpec("name", "asc"),
        anchor_path="/gallery/img6.jpg",
    )
    filtered_records = tuple(
        replace(record, categoricals={"source_column": "target" if index < 4 else "other"})
        for index, record in enumerate(records)
    )

    missing = evaluate_browse_records(filtered_records, base)
    refresh = evaluate_browse_records(filtered_records, replace(base, offset=1))
    moved = evaluate_browse_records(filtered_records, replace(base, offset=1, anchor_path="/gallery/img0.jpg"))

    assert missing.offset == 0
    assert [record.path for record in missing.window] == [
        "/gallery/img0.jpg",
        "/gallery/img1.jpg",
        "/gallery/img2.jpg",
    ]
    assert moved.offset == 0
    assert refresh.offset == 1
    assert [record.path for record in refresh.window] == [
        "/gallery/img1.jpg",
        "/gallery/img2.jpg",
        "/gallery/img3.jpg",
    ]
    assert evaluate_browse_records(filtered_records, replace(base, offset=8)).offset == 1
    assert not evaluate_browse_records(filtered_records, replace(base, offset=8, anchor_path=None)).window


def test_analysis_query_key_excludes_window_fields() -> None:
    base = BrowseQuerySpec(
        path="/gallery",
        recursive=True,
        offset=0,
        limit=10,
        filters=BrowseFilterAst(and_clauses=(CategoricalInFilter("source_column", ("target",)),)),
        sort=BuiltinSortSpec("name", "asc"),
        text_query="cat",
        random_seed="inactive-seed",
    )

    assert browse_analysis_query_key(base) == browse_analysis_query_key(
        replace(base, offset=20, limit=50, random_seed="ignored-seed")
    )
    assert browse_analysis_query_key(base) == browse_analysis_query_key(
        replace(base, projection=BrowseWindowProjection(metric_keys=("score",)))
    )
    assert browse_analysis_query_key(base) == browse_analysis_query_key(
        replace(base, anchor_path="/gallery/img5.jpg")
    )
    assert browse_analysis_query_key(base) != browse_analysis_query_key(
        replace(base, text_query="dog")
    )
    assert browse_analysis_query_key(base) != browse_analysis_query_key(
        replace(base, unsupported_metric_intent="derived-filter")
    )
    assert browse_analysis_query_key(
        replace(base, unsupported_metric_intent=" derived-filter ")
    ) == browse_analysis_query_key(
        replace(base, unsupported_metric_intent="derived-filter")
    )
    assert browse_analysis_query_key(
        replace(base, sort=BuiltinSortSpec("random", "asc"), random_seed="seed-a")
    ) != browse_analysis_query_key(
        replace(base, sort=BuiltinSortSpec("random", "asc"), random_seed="seed-b")
    )


def test_all_sort_terms_affect_order_and_request_identity_but_preserve_filter_reuse() -> None:
    stars = SortTerm("builtin", "rating", "desc")
    score = SortTerm("metric", "score", "asc")
    specs = [
        BrowseQuerySpec(path="/", recursive=True, offset=0, limit=10, sort=MetricSortSpec("a", "asc", terms))
        for terms in (
            (), (stars,), (stars, score), (score, stars),
            (replace(stars, kind="metric"), score), (stars, replace(score, direction="desc")),
        )
    ]
    assert len({browse_filter_query_key(spec) for spec in specs}) == 1
    for token in (
        browse_order_query_key, browse_analysis_query_key, browse_window_request_token, browse_facet_request_token,
    ):
        assert len({token(spec) for spec in specs}) == len(specs)


def test_window_request_token_includes_window_fields_and_generation() -> None:
    base = BrowseQuerySpec(
        path="/gallery",
        recursive=True,
        offset=0,
        limit=10,
        sort=BuiltinSortSpec("name", "asc"),
    )

    assert browse_window_request_token(base) == browse_query_request_token(base)
    assert browse_window_request_token(base) != browse_window_request_token(
        replace(base, offset=10)
    )
    assert browse_window_request_token(base) != browse_window_request_token(replace(base, limit=20))
    assert browse_window_request_token(base) != browse_window_request_token(
        replace(base, projection=BrowseWindowProjection(metric_keys=("score",)))
    )
    assert browse_window_request_token(base) != browse_window_request_token(
        replace(base, anchor_path="/gallery/img5.jpg")
    )
    assert browse_window_request_token(
        base, generation_token="gen-a"
    ) != browse_window_request_token(
        base,
        generation_token="gen-b",
    )


def test_facet_request_token_separates_projection_from_analysis_identity() -> None:
    base = BrowseQuerySpec(
        path="/gallery",
        recursive=True,
        offset=0,
        limit=10,
        sort=BuiltinSortSpec("name", "asc"),
    )
    score = replace(
        base,
        facet_fields=BrowseFacetFields(metric_keys=("score",)),
    )
    category = replace(
        base,
        facet_fields=BrowseFacetFields(categorical_keys=("split",)),
    )
    overlay = replace(
        base,
        facet_fields=BrowseFacetFields(metric_keys=("score",), histogram_domains=(("score", (0.0, 1.0)),)),
    )

    assert browse_analysis_query_key(score) == browse_analysis_query_key(category)
    assert browse_analysis_query_key(score) == browse_analysis_query_key(overlay)
    assert browse_query_request_token(score) == browse_query_request_token(overlay)
    assert browse_facet_request_token(score) != browse_facet_request_token(overlay)
    assert browse_facet_request_token(score) != browse_facet_request_token(category)
    assert browse_facet_request_token(score) == browse_facet_request_token(
        replace(score, facet_fields=BrowseFacetFields(metric_keys=("score", "score")))
    )


def test_filtered_window_is_sliced_after_full_scope_filtering() -> None:
    records = tuple(
        _record(
            f"img{i}.jpg",
            categoricals={"source_column": "target" if i in {4, 5} else "other"},
        )
        for i in range(6)
    )
    result = evaluate_browse_records(
        records,
        BrowseQuerySpec(
            path="/gallery",
            recursive=True,
            offset=0,
            limit=2,
            filters=BrowseFilterAst(
                and_clauses=(CategoricalInFilter("source_column", ("target",)),)
            ),
            sort=BuiltinSortSpec("name", "asc"),
        ),
    )

    assert result.filtered_total == 2
    assert [record.name for record in result.window] == ["img4.jpg", "img5.jpg"]


def test_derived_metric_sort_and_filter_run_before_windowing() -> None:
    spec = DerivedMetricSpec(
        id="rubric_1",
        name="Rubric score",
        intercept=1.0,
        numeric_terms=(
            DerivedMetricNumericTerm("q1", 2.0, "invalid"),
            DerivedMetricNumericTerm("q2", 1.0, "zero"),
        ),
        categorical_terms=(DerivedMetricCategoricalTerm("dataset_from", "gt", 3.0),),
    )
    key = derived_metric_key(spec)
    records = (
        _record("low.jpg", metrics={"q1": 0.1}, categoricals={"dataset_from": "synthetic"}),
        _record("high.jpg", metrics={"q1": 0.9, "q2": 1.2}, categoricals={"dataset_from": "gt"}),
        _record("mid.jpg", metrics={"q1": 0.5}, categoricals={"dataset_from": "gt"}),
        _record("invalid.jpg", metrics={"q2": 1.0}, categoricals={"dataset_from": "gt"}),
    )

    result = evaluate_browse_records(
        records,
        BrowseQuerySpec(
            path="/gallery",
            recursive=True,
            offset=0,
            limit=2,
            filters=BrowseFilterAst(and_clauses=(MetricRangeFilter(key, 4.0, 10.0),)),
            sort=MetricSortSpec(key, "desc"),
            derived_metric=spec,
        ),
        metric_keys=("q1", "q2"),
        categorical_keys=("dataset_from",),
    )

    assert result.filtered_total == 2
    assert [record.name for record in result.window] == ["high.jpg", "mid.jpg"]
    assert result.window[0].metrics and result.window[0].metrics[key] == 7.0
    assert result.derived_metric_status.status == "applied"
    assert result.derived_metric_status.score_scope == "query_filtered"
    assert result.derived_metric_status.score_population_count == 4
    assert result.derived_metric_status.valid_count == 3
    assert result.derived_metric_status.invalid_count == 1


def test_derived_metric_z_normalize_uses_query_filtered_population() -> None:
    spec = DerivedMetricSpec(
        id="rubric_1",
        name="Rubric score",
        intercept=0.0,
        numeric_terms=(DerivedMetricNumericTerm("q1", 1.0, "invalid", z_normalize=True),),
    )
    key = derived_metric_key(spec)
    records = (
        _record("low.jpg", metrics={"q1": 0.0}, categoricals={"source_column": "other"}),
        _record("mid.jpg", metrics={"q1": 10.0}, categoricals={"source_column": "target"}),
        _record("high.jpg", metrics={"q1": 20.0}, categoricals={"source_column": "target"}),
    )

    result = evaluate_browse_records(
        records,
        BrowseQuerySpec(
            path="/gallery",
            recursive=True,
            offset=0,
            limit=2,
            filters=BrowseFilterAst(
                and_clauses=(
                    CategoricalInFilter("source_column", ("target",)),
                    MetricRangeFilter(key, 0.5, 2.0),
                )
            ),
            sort=MetricSortSpec(key, "desc"),
            derived_metric=spec,
        ),
        metric_keys=("q1",),
        categorical_keys=("source_column",),
    )

    assert result.filtered_total == 1
    assert [record.name for record in result.window] == ["high.jpg"]
    assert result.window[0].metrics
    assert math.isclose(result.window[0].metrics[key], 1.0)
    assert result.derived_metric_status.score_population_count == 2
    assert result.derived_metric_status.valid_count == 2
    assert result.derived_metric_status.z_stats["q1"].mean == 15.0
    assert result.derived_metric_status.z_stats["q1"].std == 5.0
    assert result.derived_metric_status.z_stats["q1"].count == 2


def test_derived_metric_is_not_applied_when_inputs_are_unavailable() -> None:
    spec = DerivedMetricSpec(
        id="rubric_1",
        name="Rubric score",
        intercept=0.0,
        numeric_terms=(DerivedMetricNumericTerm("missing_q", 1.0, "zero"),),
    )
    key = derived_metric_key(spec)
    result = evaluate_browse_records(
        (_record("a.jpg", metrics={"q1": 0.9}),),
        BrowseQuerySpec(
            path="/gallery",
            recursive=True,
            offset=0,
            limit=10,
            sort=MetricSortSpec(key, "desc"),
            derived_metric=spec,
        ),
        metric_keys=("q1",),
    )

    assert result.window[0].metrics == {"q1": 0.9}
    assert result.derived_metric_status.status == "unavailable"
    assert result.derived_metric_status.missing_numeric_inputs == ("missing_q",)
