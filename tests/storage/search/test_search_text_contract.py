from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path

import pytest

from lenslet.storage.base import BrowseItem
from lenslet.storage.dataset import DatasetStorage
from lenslet.storage.memory import MemoryIndexBuildError, MemoryStorage
from lenslet.storage.search_text import (
    build_search_haystack,
    normalize_search_path,
    path_in_scope,
    sidecar_source_fields,
)
from lenslet.storage.table import TableStorage, load_parquet_table
from tests.helpers import make_image
from tests.storage.table.fixtures import table_storage

SearchGallery = tuple[MemoryStorage | TableStorage | DatasetStorage, str]


def _result_paths(items: Iterable[BrowseItem]) -> set[str]:
    return {item.path.lstrip("/") for item in items}


@pytest.fixture(params=["memory", "table-parquet", "table", "dataset"])
def search_gallery(request: pytest.FixtureRequest, tmp_path: Path) -> SearchGallery:
    sources = [tmp_path / "source-token" / name for name in ("cat.jpg", "dog.jpg")]
    for path in sources:
        make_image(path, (12, 8), (44, 88, 132))
    files = [str(path) for path in sources]
    paths = ["gallery/cat.jpg", "gallery/dog.jpg"]
    cat_path = paths[0]
    if request.param == "memory":
        storage = MemoryStorage(str(tmp_path))
        storage.load_index("/source-token")
        cat_path = "source-token/cat.jpg"
    elif request.param == "dataset":
        storage = DatasetStorage({"gallery": files})
        cat_path = "/gallery/cat.jpg"
    elif request.param == "table-parquet":
        pa = pytest.importorskip("pyarrow")
        pq = pytest.importorskip("pyarrow.parquet")
        source = tmp_path / "items.parquet"
        table = pa.table({"image_id": [1, 2], "path": paths, "source": files})
        pq.write_table(table, source)
        storage = table_storage(load_parquet_table(str(source)))
    else:
        rows = [{"path": path, "source": file} for path, file in zip(paths, files, strict=True)]
        storage = table_storage(rows)

    sidecar = storage.ensure_sidecar(cat_path)
    sidecar.update(tags=["feline", "portrait"], notes="night scout")
    storage.set_sidecar(cat_path, sidecar)
    return storage, cat_path


def test_search_contract_name_path_tags_notes(search_gallery: SearchGallery) -> None:
    storage, expected_cat_path = search_gallery
    expected = expected_cat_path.lstrip("/")
    scope_path = "/" + expected.split("/", 1)[0]

    assert expected in _result_paths(storage.search(query="cat"))
    assert expected in _result_paths(storage.search(query=expected))
    assert expected in _result_paths(storage.search(query="feline"))
    assert expected in _result_paths(storage.search(query="night scout"))
    assert expected in _result_paths(storage.search(query="cat", path=scope_path))
    assert expected not in _result_paths(storage.search(query="cat", path="/outside"))


def test_memory_search_partial_path_tokens_respect_scope(tmp_path: Path) -> None:
    make_image(tmp_path / "animals" / "cats" / "tabby.jpg", (12, 8), (44, 88, 132))
    make_image(tmp_path / "animals" / "dogs" / "beagle.jpg", (12, 8), (44, 88, 132))
    make_image(tmp_path / "outside" / "cats" / "street.jpg", (12, 8), (44, 88, 132))

    storage = MemoryStorage(str(tmp_path))
    storage.load_index("/animals/cats")
    storage.load_index("/animals/dogs")
    storage.load_index("/outside/cats")

    assert "animals/cats/tabby.jpg" in _result_paths(
        storage.search(query="animals/cats/tab", path="/animals")
    )
    assert "outside/cats/street.jpg" not in _result_paths(
        storage.search(query="cats", path="/animals")
    )
    assert "animals/cats/tabby.jpg" not in _result_paths(
        storage.search(query="tabby", path="/outside")
    )


def test_memory_search_optional_source_like_sidecar_fields(tmp_path: Path) -> None:
    image_path = tmp_path / "gallery" / "local.jpg"
    make_image(image_path, (12, 8), (44, 88, 132))

    storage = MemoryStorage(str(tmp_path))
    storage.load_index("/gallery")
    path = "gallery/local.jpg"
    sidecar_state = storage.ensure_sidecar(path)
    sidecar_state["source"] = "s3://bucket/source-token/local.jpg"
    sidecar_state["url"] = "https://cdn.example.com/media/local.jpg"
    storage.set_sidecar(path, sidecar_state)

    assert path in _result_paths(storage.search(query="source-token"))
    assert path in _result_paths(storage.search(query="cdn.example.com"))


def test_memory_search_raises_when_root_index_build_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    make_image(tmp_path / "cat.jpg", (12, 8), (44, 88, 132))
    make_image(tmp_path / "dog.jpg", (12, 8), (44, 88, 132))

    storage = MemoryStorage(str(tmp_path))
    original_resolve_path = storage.local.resolve_path

    def _failing_resolve_path(path: str) -> str:
        if path.endswith("/dog.jpg"):
            raise OSError("stat blocked")
        return original_resolve_path(path)

    monkeypatch.setattr(storage.local, "resolve_path", _failing_resolve_path)

    with pytest.raises(MemoryIndexBuildError, match=r"/dog\.jpg"):
        storage.search(query="cat")


@pytest.mark.parametrize("backend", ["table", "dataset"])
def test_search_source_and_url_fields_respect_toggle(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, backend: str,
) -> None:
    local_source = tmp_path / "source-token" / "local.jpg"
    make_image(local_source, (12, 8), (44, 88, 132))
    remote_source = "https://cdn.example.com/media/remote.jpg"
    if backend == "dataset":
        monkeypatch.setattr(DatasetStorage, "_probe_remote_dimensions", lambda self, tasks: None)
        datasets = {"gallery": [str(local_source), remote_source]}
        enabled = DatasetStorage(datasets, include_source_in_search=True)
        disabled = DatasetStorage(datasets, include_source_in_search=False)
    else:
        rows = [
            {"path": "gallery/local.jpg", "source": str(local_source)},
            {"path": "gallery/remote.jpg", "source": remote_source},
        ]
        enabled = table_storage(rows, include_source_in_search=True)
        disabled = table_storage(rows, include_source_in_search=False)

    assert "gallery/local.jpg" in _result_paths(enabled.search(query="source-token"))
    assert "gallery/remote.jpg" in _result_paths(enabled.search(query="cdn.example.com"))
    assert "gallery/local.jpg" not in _result_paths(disabled.search(query="source-token"))
    assert "gallery/remote.jpg" not in _result_paths(disabled.search(query="cdn.example.com"))


def test_table_search_name_cache_preserves_hits_without_materializing_misses() -> None:
    rows = [
        {
            "path": f"custom/id-{idx:04d}.jpg",
            "source": f"https://cdn.example.test/source-name-{idx:04d}.jpg",
            "width": 12,
            "height": 9,
        }
        for idx in range(50)
    ]

    storage = table_storage(rows, include_source_in_search=False, allow_local=False)
    row_store = storage._row_store
    assert row_store is not None
    assert row_store.materialized_item_count == 0

    assert storage.search(query="definitely-not-present") == []
    assert row_store.materialized_item_count == 0
    assert len(vars(row_store)["search_names"]) == 50
    assert "search_sources" not in vars(row_store)

    assert "custom/id-0007.jpg" in _result_paths(storage.search(query="source-name-0007"))
    assert row_store.materialized_item_count == 1


def test_annotation_search_uses_source_slots_when_sorted_paths_skip_rows() -> None:
    storage = table_storage([
        {"path": "gallery/z.jpg", "source": "https://example.test/z.jpg"},
        {"path": "gallery/b.jpg", "source": None},
        {"path": "gallery/a.jpg", "source": "https://example.test/a.jpg"},
    ], source_column="source", path_column="path")
    storage.set_sidecar("/gallery/a.jpg", {"tags": ["Night", "sky"], "notes": "High contrast"})
    storage.set_sidecar("/gallery/z.jpg", {"star": 3})
    [hit] = storage.search("SKY high", path="/gallery")
    assert hit.path == "gallery/a.jpg"
    assert storage.search("night", path="/other") == []


def test_search_finishing_after_a_source_switch_cannot_cache_names_on_the_new_column(monkeypatch) -> None:
    storage = table_storage([{
        "path": "run/a.jpg", "source": "https://img.test/first.jpg", "other": "https://img.test/second.jpg",
    }], source_column="source", path_column="path", include_source_in_search=False)
    store = storage._require_row_store()
    read_name = type(store).name_for_row

    def switch_while_reading(owner, row):
        if owner is store:
            storage.switch_source_column("other")
        return read_name(owner, row)

    monkeypatch.setattr(type(store), "name_for_row", switch_while_reading)
    assert [item.name for item in storage.search("first")] == ["first.jpg"]
    assert [item.name for item in storage.search("second")] == ["second.jpg"]
    assert storage.search("first") == []


def test_table_search_treats_auto_http_path_as_source_alias() -> None:
    pa = pytest.importorskip("pyarrow")

    table = pa.table(
        {
            "s3key": [
                "https://img.metanomaly.co/r2/one",
                "https://img.metanomaly.co/r2/two",
            ],
            "path": [
                "img.metanomaly.co/r2/one",
                "img.metanomaly.co/r2/two",
            ],
            "width": [10, 11],
            "height": [12, 13],
        }
    )

    storage = table_storage(table, source_column="s3key", include_source_in_search=True)

    assert storage._path_column == "path"
    assert storage._require_row_store().source_in_path
    assert storage._index_context.table.path_column is None
    assert "img.metanomaly.co/r2/one" in _result_paths(storage.search(query="https://img.metanomaly.co/r2/one"))
    assert "img.metanomaly.co/r2/two" in _result_paths(storage.search(query="img.metanomaly.co/r2/two"))


def test_search_miss_does_not_grow_sidecar_state(search_gallery: SearchGallery) -> None:
    storage, _ = search_gallery
    before = dict(storage.sidecar_items())

    assert storage.search(query="definitely-not-present") == []
    assert dict(storage.sidecar_items()) == before


def test_search_text_helpers_cover_scope_and_haystack_contract() -> None:
    assert normalize_search_path("/") == ""
    assert normalize_search_path("\\gallery\\cat.jpg") == "gallery/cat.jpg"
    assert path_in_scope(
        logical_path="/gallery/sub/cat.jpg",
        scope_norm=normalize_search_path("/gallery"),
    )
    assert not path_in_scope(
        logical_path="/gallery/sub/cat.jpg",
        scope_norm=normalize_search_path("/other"),
    )

    haystack = build_search_haystack(
        logical_path="/gallery/sub/cat.jpg",
        name="cat.jpg",
        tags=["feline", "tabby"],
        notes="night scout",
        source="s3://bucket/source-token/cat.jpg",
        url="https://cdn.example.com/media/cat.jpg",
        include_source_fields=True,
    )
    assert "gallery/sub/cat.jpg" in haystack
    assert "feline tabby" in haystack
    assert "source-token" in haystack
    assert "cdn.example.com" in haystack
    url = "https://cdn.example.com/media/cat.jpg"
    assert build_search_haystack(
        logical_path="cat.jpg", name="cat.jpg", tags=[], notes="",
        source=url, url=url, include_source_fields=True,
    ).count(url) == 1
    assert sidecar_source_fields({"source_path": " s3://bucket/cat.jpg ", "source_url": " "}) == (
        "s3://bucket/cat.jpg",
        None,
    )
