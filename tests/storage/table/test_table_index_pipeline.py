from __future__ import annotations

import math
from pathlib import Path

import pytest
from PIL import Image

from lenslet.storage.source import paths as source_paths
from lenslet.storage.source.paths import (
    LocalSourcePathError,
    resolve_local_source,
    resolve_local_source_lexical,
)
from lenslet.storage.table import TableStorage
from lenslet.storage.table.source_detection import TableSourcePaths
from lenslet.storage.table.row_store import TableRowViewItem
from tests.helpers import make_image
from tests.storage.table.fixtures import table_storage


def _root_items(storage: TableStorage) -> list[TableRowViewItem]:
    index = storage.load_index("/")
    assert index is not None
    return list(index.items)


def _image_row(file: Path, **fields: object) -> dict[str, object]:
    make_image(file, (12, 9), (60, 90, 120))
    return {"source": str(file), "path": file.name, **fields}


@pytest.fixture
def image_row(tmp_path: Path) -> dict[str, object]:
    return _image_row(tmp_path / "one.jpg")


def test_metrics_column_overrides_scalar_metric_values(image_row: dict[str, object]) -> None:
    row = dict(
        image_row, clip_aesthetic=0.11, metrics={"clip_aesthetic": 0.91, "quality_score": 0.42},
    )
    item = _root_items(table_storage([row]))[0]

    assert abs(item.metrics["clip_aesthetic"] - 0.91) < 1e-9
    assert abs(item.metrics["quality_score"] - 0.42) < 1e-9


@pytest.mark.parametrize("nested", [False, True], ids=["scalar", "metrics-map"])
def test_internal_metrics_are_filtered(image_row: dict[str, object], nested: bool) -> None:
    fields = {"__index_level_0__": 17, "quality_score": 0.42}
    row = dict(image_row, metrics=fields) if nested else {**image_row, **fields}
    item = _root_items(table_storage([row]))[0]

    assert item.path == "one.jpg"
    assert item.metrics == {"quality_score": 0.42}


def test_nonfinite_table_metrics_are_omitted_from_items_and_fields(
    image_row: dict[str, object],
) -> None:
    row = {
        **image_row,
        "clip_aesthetic": 0.5,
        "quality_score": math.inf,
        "loss_metric": math.nan,
        "metrics": {
            "score": 0.8,
            "nan_score": math.nan,
            "infinite_score": "Infinity",
            "note": "sharp",
        },
    }
    storage = table_storage([row])
    item = _root_items(storage)[0]

    assert item.metrics == {"clip_aesthetic": 0.5, "score": 0.8}
    assert storage.sidecar_enrichment_for_path("/one.jpg") == {
        "table_fields": {"metrics": {"note": "sharp"}}
    }


def test_table_metric_candidates_use_numeric_type_instead_of_column_name(
    image_row: dict[str, object],
) -> None:
    row = {
        **image_row,
        "left_image_id": "123",
        "hamming_distance": 2,
        "quality_score": 0.42,
        "q1_form_structural_quality__confidence": 0.91,
        "q1_form_structural_quality__pending_gpt_q4_value_view": 1,
    }
    storage = table_storage([row])
    item = _root_items(storage)[0]

    assert item.metrics == {
        "hamming_distance": 2.0,
        "quality_score": 0.42,
        "q1_form_structural_quality__confidence": 0.91,
        "q1_form_structural_quality__pending_gpt_q4_value_view": 1.0,
    }
    assert storage.sidecar_enrichment_for_path("/one.jpg") == {
        "table_fields": {"left_image_id": "123"}
    }


def test_untyped_columns_require_numeric_values_to_be_metrics(image_row: dict[str, object]) -> None:
    storage = table_storage([dict(image_row, q1=0.42, q2=None, q10="0.91", q3=True)])
    item = _root_items(storage)[0]

    assert item.metrics == {"q1": 0.42}
    assert storage.metric_keys() == ["q1"]
    assert storage.sidecar_enrichment_for_path("/one.jpg") == {
        "table_fields": {"q10": "0.91", "q3": True}
    }


def test_metric_keys_ignore_metrics_map_entries_from_skipped_rows(tmp_path: Path) -> None:
    rows = [
        {
            "source": str(tmp_path / "missing.jpg"),
            "path": "missing.jpg",
            "metrics": {"ghost_score": 0.99},
        },
        _image_row(tmp_path / "one.jpg", metrics={"real_score": 0.42}),
    ]
    storage = table_storage(rows, root=str(tmp_path), source_column="source")

    assert storage.metric_keys() == ["real_score"]
    assert [item.path for item in storage.items_in_scope("/")] == ["one.jpg"]


def test_string_classification_columns_stay_in_table_fields(tmp_path: Path) -> None:
    rows = [
        _image_row(tmp_path / "one.jpg", l0p_style_family="anime"),
        _image_row(tmp_path / "two.jpg", l0p_style_family="photographic"),
    ]
    storage = table_storage(rows, categorical_columns=("l0p_style_family",))
    items = _root_items(storage)
    assert len(items) == 2
    for item in items:
        assert item.metrics == {}
        assert item.metric_labels == {}
        assert item.categoricals == {}
    assert storage.categoricals_for_path("/one.jpg") == {"l0p_style_family": "anime"}
    assert storage.categoricals_for_path("/two.jpg") == {"l0p_style_family": "photographic"}
    assert storage.sidecar_enrichment_for_path("/one.jpg") == {
        "table_fields": {"l0p_style_family": "anime"}
    }
    assert storage.categorical_keys() == ["l0p_style_family"]


def test_table_browse_cache_signature_tracks_payload_metric_changes(
    image_row: dict[str, object],
) -> None:
    first = table_storage([dict(image_row, quality_score=0.42)])
    second = table_storage([dict(image_row, quality_score=0.84)])

    assert first.browse_cache_signature() != second.browse_cache_signature()


def test_table_signature_includes_image_identity_between_metadata_samples() -> None:
    rows = [
        {"path": f"run/{i:03d}.png", "source": f"https://example.test/{i}.png"}
        for i in range(300)
    ]

    def signature() -> str:
        storage = table_storage(rows, source_column="source", path_column="path")
        return storage.browse_cache_signature()

    original = signature()
    assert original == signature()
    rows[150]["source"] = "https://example.test/other.png"
    assert signature() != original
    rows[150] = {"path": "run/150b.png", "source": "https://example.test/150.png"}
    assert signature() != original


def test_duplicate_logical_paths_keep_stable_row_mappings(tmp_path: Path) -> None:
    rows = [
        _image_row(tmp_path / "first.jpg", path="dup.jpg"),
        _image_row(tmp_path / "second.jpg", path="dup.jpg"),
    ]
    storage = table_storage(rows)

    assert storage.path_for_row_index(0) == "dup.jpg"
    assert storage.path_for_row_index(1) == "dup-2.jpg"
    assert storage.row_index_for_path("dup.jpg") == 0
    assert storage.row_index_for_path("dup-2.jpg") == 1

    assert [item.path for item in _root_items(storage)] == ["dup.jpg", "dup-2.jpg"]


def test_table_storage_startup_and_counts_do_not_materialize_row_items() -> None:
    rows = [
        {
            "source": f"https://example.test/gallery/img_{idx:04d}.jpg",
            "path": f"gallery/img_{idx:04d}.jpg",
            "width": 12,
            "height": 9,
        }
        for idx in range(25)
    ]

    storage = table_storage(rows, allow_local=False)
    row_store = storage._row_store

    assert row_store is not None
    assert row_store.materialized_item_count == 0
    assert storage._items == {}
    assert not getattr(storage, "_indexes", {})
    assert storage.count_in_scope("/gallery") == 25
    assert row_store.materialized_item_count == 0

    window = storage.items_in_scope_window("/gallery", 5, 7)

    assert [item.path for item in window] == [
        f"gallery/img_{idx:04d}.jpg"
        for idx in range(5, 12)
    ]
    assert row_store.materialized_item_count == 7


def _local_table(
    root: Path, source: str, *, image: Path | None = None, **options: bool,
) -> TableStorage:
    stat = image.stat() if image else None
    row = {
        "source": source,
        "path": Path(source).name,
        "size": stat.st_size if stat else 0,
        "mtime": stat.st_mtime if stat else 0.0,
        "width": 12 if stat else 0,
        "height": 9 if stat else 0,
    }
    return table_storage(
        [row], root=str(root), source_column="source", path_column="path", **options,
    )


@pytest.fixture
def strict_resolver_guard(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    image = tmp_path / "one.jpg"
    make_image(image, (12, 9), (60, 90, 120))

    def fail(self: TableSourcePaths, source: str) -> str:
        raise AssertionError("strict local resolver called")

    monkeypatch.setattr(TableSourcePaths, "resolve", fail)
    return image


def test_local_resolution_uses_realpath_by_default(strict_resolver_guard: Path) -> None:
    image = strict_resolver_guard
    with pytest.raises(AssertionError, match="strict local resolver called"):
        _local_table(image.parent, image.name, image=image)


def test_skip_local_realpath_validation_bypasses_strict_resolver(
    strict_resolver_guard: Path,
) -> None:
    image = strict_resolver_guard
    storage = _local_table(
        image.parent, image.name, image=image, skip_local_realpath_validation=True,
    )
    assert storage.exists("one.jpg")


def test_skip_local_realpath_validation_still_blocks_lexical_escape(tmp_path: Path) -> None:
    storage = _local_table(tmp_path, "../outside.jpg", skip_local_realpath_validation=True)
    assert not storage.exists("outside.jpg")


def test_local_source_path_errors_chain_commonpath_failures(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail_commonpath(_paths: list[str]) -> str:
        raise ValueError("mixed path roots")

    monkeypatch.setattr(source_paths.os.path, "commonpath", fail_commonpath)

    with pytest.raises(LocalSourcePathError) as strict_error:
        resolve_local_source(
            "one.jpg",
            root=str(tmp_path),
            root_real=str(tmp_path.resolve()),
            allow_local=True,
        )
    assert strict_error.value.reason == "invalid"
    assert isinstance(strict_error.value.__cause__, ValueError)

    with pytest.raises(LocalSourcePathError) as lexical_error:
        resolve_local_source_lexical(
            "one.jpg",
            root=str(tmp_path),
            allow_local=True,
        )
    assert lexical_error.value.reason == "invalid"
    assert isinstance(lexical_error.value.__cause__, ValueError)


def test_unexpected_local_resolver_value_error_is_not_converted_to_boundary_skip(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail_resolver(self: TableSourcePaths, _source: str) -> str:
        raise ValueError("unexpected resolver failure")

    monkeypatch.setattr(TableSourcePaths, "resolve", fail_resolver)
    with pytest.raises(ValueError, match="unexpected resolver failure"):
        _local_table(tmp_path, "one.jpg")


def test_s3_rows_honor_explicit_path_column(tmp_path: Path) -> None:
    rows = [
        {
            "source": "s3://bucket/raw/first.jpg",
            "display_path": "logical/alpha.jpg",
        },
        {
            "source": "s3://bucket/raw/nested/second.jpg",
            "display_path": "logical/nested/beta.jpg",
        },
    ]

    storage = table_storage(
        rows,
        root=str(tmp_path),
        source_column="source",
        path_column="display_path",
    )

    assert [item.path for item in storage.items_in_scope("/")] == [
        "logical/alpha.jpg",
        "logical/nested/beta.jpg",
    ]
    assert storage.path_for_row_index(0) == "logical/alpha.jpg"
    assert storage.path_for_row_index(1) == "logical/nested/beta.jpg"


@pytest.mark.parametrize(
    ("expected", "explicit_path"),
    [
        ("images.example.test/r2/encoded-image-key", False),
        ("img.metanomaly.co/r2/encoded-image-key", True),
    ],
    ids=["s3key", "explicit-remote-path"],
)
def test_extensionless_s3key_normalizes_path_without_probe(
    monkeypatch: pytest.MonkeyPatch, expected: str, explicit_path: bool,
) -> None:
    def fail_probe(self: TableStorage, source: str) -> bool:
        raise AssertionError(f"s3key should not need an extensionless probe: {source}")

    monkeypatch.setattr(TableStorage, "_source_header_is_image", fail_probe)
    source_url = f"https://{expected}"
    row = {"s3key": source_url, "width": 12, "height": 9}
    if explicit_path:
        row["path"] = source_url
    storage = table_storage([row])

    assert storage.count_in_scope("/") == 1
    item = storage.items_in_scope("/")[0]
    assert item.path == expected
    assert item.source == source_url
    assert item.url == source_url
    assert storage.path_for_row_index(0) == expected
    assert storage.get_source_path(f"/{expected}") == source_url


def _extensionless_rows(second_host: str = "images.example.test") -> list[dict[str, object]]:
    return [
        {
            "asset_url": "https://images.example.test/r2/encoded-image-key",
            "width": 12,
            "height": 9,
        },
        {
            "asset_url": f"https://{second_host}/r2/second-encoded-key",
            "width": 11,
            "height": 8,
        },
    ]


@pytest.mark.parametrize("source_column", ["asset_url", None], ids=["explicit", "auto"])
def test_extensionless_source_column_uses_one_image_probe(
    monkeypatch: pytest.MonkeyPatch, source_column: str | None,
) -> None:
    probed: list[str] = []

    def probe(self: TableStorage, source: str) -> bool:
        probed.append(source)
        return True

    monkeypatch.setattr(TableStorage, "_source_header_is_image", probe)
    rows = _extensionless_rows()
    if source_column is None:
        rows[0]["deepghs_ai_prob"] = 0.91
        rows[1]["larry_ai_prob"] = 0.82
    storage = table_storage(rows, source_column=source_column)

    assert probed == ["https://images.example.test/r2/encoded-image-key"]
    assert storage.count_in_scope("/") == 2
    if source_column is None:
        items = list(storage.items_in_scope("/"))
        assert items[0].metrics == {"deepghs_ai_prob": 0.91}
        assert items[1].metrics == {"larry_ai_prob": 0.82}


def test_explicit_extensionless_probe_trust_is_limited_to_sample_origin(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(TableStorage, "_source_header_is_image", lambda self, source: True)
    storage = table_storage(_extensionless_rows("other.example.test"), source_column="asset_url")

    assert storage.count_in_scope("/") == 1
    assert storage.path_for_row_index(0) == "images.example.test/r2/encoded-image-key"
    assert storage.path_for_row_index(1) is None


def test_explicit_extensionless_source_column_skips_rows_when_probe_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(TableStorage, "_source_header_is_image", lambda self, source: False)
    storage = table_storage(_extensionless_rows()[:1], source_column="asset_url")
    assert storage.count_in_scope("/") == 0


def test_trusted_extensionless_url_column_reports_usable_samples(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(TableStorage, "_source_header_is_image", lambda self, source: True)
    rows = [
        {"url": "https://images.example.test/r2/encoded-image-key"},
        {"url": "https://images.example.test/r2/second-encoded-key"},
    ]

    storage = table_storage(rows, source_column="url", allow_local=False)

    state = storage.table_source_column_state()
    selected = next(column for column in state.columns if column.selected)
    assert storage.count_in_scope("/") == 2
    assert selected.sample_usable == 2
    assert state.warning is None


def test_auto_source_detection_prefers_image_url_over_page_source_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(TableStorage, "_source_header_is_image", lambda self, source: False)
    rows = [
        {
            "source_url": "https://example.test/report.html",
            "image_url": "https://images.example.test/a.webp",
            "width": 12,
            "height": 9,
        },
        {
            "source_url": "https://example.test/report.html",
            "image_url": "https://images.example.test/b.webp",
            "width": 11,
            "height": 8,
        },
    ]

    storage = table_storage(rows, allow_local=False)

    assert storage.table_source_column_state().current == "image_url"
    assert storage.count_in_scope("/") == 2
    assert [item.source for item in storage.items_in_scope("/")] == [
        "https://images.example.test/a.webp",
        "https://images.example.test/b.webp",
    ]


@pytest.fixture
def source_candidates() -> list[dict[str, str]]:
    return [
        {
            "image_url": f"https://pages.example.test/report-{name}",
            "candidate": f"https://images.example.test/{name}.jpg",
        }
        for name in ("a", "b")
    ]


def test_auto_source_detection_samples_before_falling_back_from_bad_extensionless_column(
    monkeypatch: pytest.MonkeyPatch, source_candidates: list[dict[str, str]],
) -> None:
    def fail_probe(self: TableStorage, source: str) -> bool:
        raise AssertionError(f"fallback should avoid probing the bad source column: {source}")

    monkeypatch.setattr(TableStorage, "_source_header_is_image", fail_probe)
    storage = table_storage(source_candidates, allow_local=False)

    assert storage.table_source_column_state().current == "candidate"
    assert storage.count_in_scope("/") == 2
    state = storage.table_source_column_state()
    selected = next(column for column in state.columns if column.selected)
    assert state.current == "candidate"
    assert selected.sample_usable == 2


@pytest.fixture
def empty_source(
    monkeypatch: pytest.MonkeyPatch, source_candidates: list[dict[str, str]],
) -> TableStorage:
    monkeypatch.setattr(TableStorage, "_source_header_is_image", lambda self, source: False)
    return table_storage(source_candidates, source_column="image_url", allow_local=False)


def test_source_column_state_warns_when_selected_column_loads_no_rows(
    empty_source: TableStorage,
) -> None:
    state = empty_source.table_source_column_state()
    assert empty_source.count_in_scope("/") == 0
    assert state.current == "image_url"
    assert state.warning == "The selected source column produced no loadable gallery entries."


def test_source_column_switch_rebuilds_table_index(empty_source: TableStorage) -> None:
    state = empty_source.switch_source_column("candidate")

    assert state.current == "candidate"
    assert state.warning is None
    assert empty_source.count_in_scope("/") == 2
    assert [item.source for item in empty_source.items_in_scope("/")] == [
        "https://images.example.test/a.jpg",
        "https://images.example.test/b.jpg",
    ]


@pytest.mark.parametrize("skip_probe", [True, False])
def test_source_switch_reuses_file_metadata_only_for_the_same_image(
    tmp_path: Path, skip_probe: bool,
) -> None:
    original = tmp_path / "original.png"
    alternate = tmp_path / "alternate.jpg"
    Image.new("RGB", (36, 12), color="red").save(original)
    Image.new("RGB", (14, 30), color="blue").save(alternate)
    metadata = dict(source=original.name, width=36, height=12, mime="image/png", size=100, mtime=1234)
    rows = [
        dict(metadata, path="changed.png", name="legacy.png", alternate=alternate.name),
        dict(metadata, path="same.png", alternate=original.name, width=240, height=80),
    ]
    storage = table_storage(
        rows, root=str(tmp_path), source_column="source", path_column="path", skip_dimension_probe=skip_probe,
    )

    for _ in range(2):
        storage.switch_source_column("alternate")
        items = {item.path: item for item in _root_items(storage)}
        changed = items["changed.png"]
        expected = (0, 0) if skip_probe else (14, 30)
        assert (changed.width, changed.height) == expected
        assert changed.mime == "image/jpeg"
        assert changed.size == alternate.stat().st_size
        assert changed.mtime == alternate.stat().st_mtime
        same = items["same.png"]
        assert (same.width, same.height, same.mime, same.size, same.mtime) == (240, 80, "image/png", 100, 1234)

        storage.switch_source_column("source")
        restored = next(item for item in _root_items(storage) if item.path == "changed.png")
        assert (restored.width, restored.height) == (36, 12)
        assert (restored.mime, restored.size, restored.mtime) == ("image/png", 100, 1234)


def test_sparse_launch_column_stays_available_with_a_distinct_link_id() -> None:
    rows = [
        {"a": None if i < 100 else "https://example.test/a.jpg", "b": f"https://example.test/b{i}.jpg"}
        for i in range(101)
    ]
    storage = table_storage(rows, source_column="a")
    original = storage.table_source_column_state()
    switched = storage.switch_source_column("b")
    assert original.source_column_id and switched.source_column_id
    assert original.source_column_id != switched.source_column_id
    assert [column.name for column in switched.columns] == ["b", "a"]
    assert storage.switch_source_column("a").source_column_id == original.source_column_id


def test_path_alias_and_source_switch_distinguish_local_whitespace(tmp_path: Path) -> None:
    Image.new("RGB", (12, 14), color="red").save(tmp_path / "red.png")
    alternate = tmp_path / " red.png"
    Image.new("RGB", (72, 35), color="blue").save(alternate)
    storage = table_storage(
        [dict(source="red.png", path=alternate.name, alternate=alternate.name, width=12, height=14, size=78)],
        root=str(tmp_path), source_column="source", skip_dimension_probe=False,
    )
    [original] = _root_items(storage)
    assert (original.path, original.source) == (alternate.name, "red.png")

    storage.switch_source_column("alternate")
    [changed] = _root_items(storage)
    assert (changed.path, changed.source) == (alternate.name, alternate.name)
    assert (changed.width, changed.height, changed.size) == (72, 35, alternate.stat().st_size)


def test_http_source_switch_uses_source_suffix_and_ignores_uri_padding() -> None:
    source = "https://example.test/red.jpg"
    storage = table_storage(
        [
            dict(path="a.jpg", name="legacy.jpg", source=source, mime="image/jpeg",
                 s3key=" https://example.test/blue.webp?width=32 "),
            dict(path="b.jpg", name="legacy.jpg", source=source, mime="image/png", s3key=f" {source} "),
            dict(path="c.png", name="legacy.jpg", source=source, s3key="https://example.test/file.asset"),
        ],
        source_column="source", path_column="path",
    )
    storage.switch_source_column("s3key")
    changed, same, opaque = _root_items(storage)
    assert (changed.name, changed.mime) == ("legacy.jpg", "image/webp")
    assert (same.source, same.mime) == (source, "image/png")
    assert opaque.mime == "image/png"


@pytest.mark.parametrize(
    "options",
    [{}, {"skip_local_realpath_validation": False}, {"skip_local_realpath_validation": True}],
    ids=["default", "strict", "lexical"],
)
def test_absolute_local_source_outside_root_is_blocked(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], options: dict[str, bool],
) -> None:
    root = tmp_path / "gallery"
    root.mkdir()
    outside = tmp_path / "outside.jpg"
    make_image(outside, (12, 9), (60, 90, 120))
    storage = _local_table(root, str(outside), image=outside, **options)

    assert not storage.exists("outside.jpg")
    captured = capsys.readouterr()
    assert "outside base_dir boundary" in captured.out
    assert str(root) in captured.out


def test_local_symlink_target_outside_root_reports_resolved_boundary(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    root = tmp_path / "gallery"
    outside = tmp_path / "source-images" / "outside.jpg"
    symlink = root / "linked.jpg"
    make_image(outside, (12, 9), (60, 90, 120))
    symlink.parent.mkdir(parents=True, exist_ok=True)
    symlink.symlink_to(outside)

    storage = _local_table(root, symlink.name, image=outside)
    captured = capsys.readouterr()
    assert not storage.exists("linked.jpg")
    assert "inside base_dir but resolve outside it" in captured.out
    assert "symlinks point outside the launched directory" in captured.out
    assert str(root) in captured.out
