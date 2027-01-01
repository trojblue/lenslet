from __future__ import annotations

from pathlib import Path

from lenslet.storage.image_media import read_dimensions_from_bytes
from lenslet.storage.source.backed import SourceBackedServices
from lenslet.storage.source.paths import is_http_url, is_s3_uri
from lenslet.storage.table.index import build_index_columns
from lenslet.storage.table.row_store import TableRowSourceAdapter, build_table_row_store
from tests.helpers import make_image
from tests.storage.table.fixtures import SOURCE_CONFIG, index_input


def test_row_store_preserves_http_aliases_duplicates_scope_and_original_rows() -> None:
    first_source = "https://img.metanomaly.co/r2/encoded-image-key"
    values = {
        "s3key": [
            first_source,
            "https://img.metanomaly.co/raw/first-dup.jpg",
            "https://img.metanomaly.co/raw/second-dup.jpg",
        ],
        "path": [
            first_source,
            "logical/dup.jpg",
            "logical/dup.jpg",
        ],
        "width": [12, 10, 11],
        "height": [9, 8, 7],
        "size": [120, 100, 110],
        "mtime": [1.0, 2.0, 3.0],
        "metrics": [{"row": float(row)} for row in range(3)],
    }
    context = index_input(
        values,
        source_column="s3key",
        allow_local=False,
        trust_extensionless=True,
    )

    result = build_table_row_store(context, build_index_columns(context))
    store = result.store

    assert store.paths == (
        "img.metanomaly.co/r2/encoded-image-key",
        "logical/dup.jpg",
        "logical/dup-2.jpg",
    )
    assert store.path_for_row_index(0) == "img.metanomaly.co/r2/encoded-image-key"
    assert store.path_for_row_index(1) == "logical/dup.jpg"
    assert store.path_for_row_index(2) == "logical/dup-2.jpg"
    assert store.row_index_for_path("/logical/dup-2.jpg") == 2
    assert store.row_to_slot is None
    assert [(entry.name, entry.kind) for entry in store.folder_entries("/")] == [
        ("img.metanomaly.co", "branch"),
        ("logical", "leaf"),
    ]
    assert store.direct_rows("/logical") == (1, 2)
    assert store.count_in_scope("/logical") == 2
    assert store.rows_in_scope("/logical") == (2, 1)
    assert store.rows_in_scope_window("/logical", 1, 1) == (1,)
    assert store.materialized_item_count == 0
    assert not hasattr(store, "items")

    item = store.materialize_item(2)

    assert item.path == "logical/dup-2.jpg"
    assert item.row_idx == 2
    assert item._metrics is None
    assert item.metrics == {"row": 2.0}
    assert store.materialized_item_count == 1


def test_scope_includes_supplementary_characters_and_excludes_adjacent_folders() -> None:
    paths = [
        "album/👩🏾‍🎨.jpg",
        "album/𠮷/第1張.jpg",
        "album/z.jpg",
        "album0/neighbor.jpg",
        "album-extra/neighbor.jpg",
    ]
    context = index_input({"source": paths, "path": paths})
    store = build_table_row_store(context, build_index_columns(context)).store

    assert store.count_in_scope("/album") == 3
    assert store.rows_in_scope("/album") == (2, 0, 1)
    assert store.rows_in_scope_window("/album", 1, 3) == (0, 1)
    assert store.rows_in_scope("/album/𠮷") == (1,)


def test_row_source_adapter_reads_media_and_uses_overlays_without_item_map(tmp_path: Path) -> None:
    image_path = tmp_path / "images" / "cat.jpg"
    make_image(image_path, (13, 7), (70, 90, 120))
    source = "images/cat.jpg"
    values = {
        "source": [source],
        "path": ["gallery/cat.jpg"],
        "width": [0],
        "height": [0],
        "size": [None],
        "mtime": [7.0],
    }
    context = index_input(values, root=tmp_path)

    result = build_table_row_store(context, build_index_columns(context))
    store = result.store
    adapter = TableRowSourceAdapter.from_services(
        store,
        config=SOURCE_CONFIG,
        services=SourceBackedServices(
            normalize_item_path=lambda path: path.strip("/"),
            canonical_sidecar_key=lambda path: "/" + path.strip("/"),
            is_s3_uri=is_s3_uri,
            is_http_url=is_http_url,
            resolve_local_source=lambda raw_source: str(tmp_path / raw_source),
            read_dimensions_from_bytes=read_dimensions_from_bytes,
            progress=lambda _done, _total, _label: None,
        ),
    )

    assert result.skipped_local_missing == 0
    assert adapter.exists("/gallery/cat.jpg")
    assert adapter.get_source_path("gallery/cat.jpg") == source
    assert adapter.read_bytes("/gallery/cat.jpg") == image_path.read_bytes()
    assert adapter.size("/gallery/cat.jpg") == image_path.stat().st_size
    assert adapter.get_dimensions("/gallery/cat.jpg") == (0, 0)
    assert adapter.row_index_for_path("/gallery/cat.jpg") == 0
    assert adapter.etag("/gallery/cat.jpg") == f"7-{image_path.stat().st_size}"
    assert store.materialized_item_count == 0

    store.update_dimensions("/gallery/cat.jpg", (13, 7), size=321)

    assert adapter.get_dimensions("/gallery/cat.jpg") == (13, 7)
    assert adapter.size("/gallery/cat.jpg") == 321
    assert store.materialized_item_count == 0

    item = store.materialize_item(0)
    assert (item.width, item.height, item.size) == (13, 7, 321)
    store.update_dimensions(item.path, (26, 14))
    item.size = 456
    assert adapter.get_dimensions(item.path) == (26, 14)
    store.update_size(item.path, 789)
    item.width = 27
    assert adapter.size(item.path) == 789
    assert adapter.get_dimensions(item.path) == (27, 14)


def test_row_store_allocates_slot_map_only_when_rows_are_skipped() -> None:
    values = {
        "source": [None, "/data/cat.jpg"],
        "path": [None, "animals/cat.jpg"],
        "width": [0, 12],
        "height": [0, 9],
    }
    context = index_input(values)

    result = build_table_row_store(context, build_index_columns(context))
    store = result.store

    assert store.row_to_slot is not None and store.row_to_slot.readonly
    assert tuple(store.row_to_slot) == (-1, 0)
    assert store.path_for_row_index(0) is None
    assert store.path_for_row_index(1) == "animals/cat.jpg"
    assert store.row_index_for_path("animals/cat.jpg") == 1
    assert store.materialize_item(1).name == "cat.jpg"
