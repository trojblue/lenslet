from pathlib import Path

import pyarrow as pa
import pytest
from PIL import Image

from lenslet.storage.table import TableStorage, TableStorageOptions


def _annotate_visible(storage: TableStorage) -> None:
    for row, path in storage.row_index_map().items():
        sidecar = storage.get_sidecar_readonly(path)
        sidecar.update(notes=f"row {row}", tags=[f"run-{row}"], star=4)
        storage.set_sidecar(path, sidecar)


@pytest.mark.parametrize("path_column", [None, "path"])
def test_missing_sources_reserve_duplicate_paths_across_local_and_http_columns(
    tmp_path: Path, path_column: str | None,
) -> None:
    for name in ("a.png", "b.png"):
        Image.new("RGB", (12, 8)).save(tmp_path / name)
    table = pa.table({
        "path": ["run/x.png", "run/x-2.png", "/run/x.png", "run//x.png", "././run/x.png", "run/./x.png"],
        "source": ["a.png", "missing.png", None, "b.png", "  ", "b.png"],
        "s3key": [None, "https://cdn.test/1", "https://cdn.test/2", "https://cdn.test/3", None, "https://cdn.test/5"],
    })
    storage = TableStorage(table, options=TableStorageOptions(
        root=str(tmp_path), source_column="source", path_column=path_column, skip_dimension_probe=True,
    ))
    original = {0: "run/x.png", 3: "run/x-4.png", 5: "run/x-6.png"}
    assert storage.row_index_map() == original
    _annotate_visible(storage)
    storage.switch_source_column("s3key")
    assert storage.row_index_map() == {1: "run/x-2.png", 2: "run/x-3.png", 3: "run/x-4.png", 5: "run/x-6.png"}
    for row, path in storage.row_index_map().items():
        sidecar = storage.get_sidecar_readonly(path)
        assert sidecar["notes"] == (f"row {row}" if row in original else "")
        assert sidecar["tags"] == ([f"run-{row}"] if row in original else [])
    storage.switch_source_column("source")
    assert storage.row_index_map() == original
    assert storage.get_sidecar_readonly("run/x.png")["notes"] == "row 0"


def test_implicit_paths_do_not_transfer_annotations_after_swap_or_relaunch(tmp_path: Path) -> None:
    for name in ("a.png", "b.png"):
        Image.new("RGB", (12, 8)).save(tmp_path / name)
    table = pa.table({
        "source": ["a.png", "b.png", "a.png"],
        "alternate": ["b.png", "a.png", "a.png"],
        "third": ["b.png", None, "a.png"],
    })

    def launch(initial: str) -> TableStorage:
        return TableStorage(table, options=TableStorageOptions(root=str(tmp_path), source_column=initial))

    storage = launch("source")
    original = {0: "a.png", 1: "b.png", 2: "a-2.png"}
    assert storage.row_index_map() == original
    _annotate_visible(storage)
    storage.switch_source_column("alternate")
    switched = {0: "b-2.png", 1: "a-3.png", 2: "a-2.png"}
    assert storage.row_index_map() == switched
    assert [item.name for item in storage.load_index("/").items] == ["b.png", "a.png", "a.png"]
    assert [storage.get_sidecar_readonly(path)["notes"] for path in switched.values()] == ["", "", "row 2"]
    _annotate_visible(storage)
    restored = launch("alternate")
    restored.replace_sidecars(dict(storage.sidecar_items()))
    assert restored.row_index_map() == switched
    restored.switch_source_column("third")
    assert restored.row_index_map() == {0: "b-2.png", 2: "a-2.png"}
    restored.switch_source_column("source")
    assert restored.row_index_map() == original
    assert [restored.get_sidecar_readonly(path)["notes"] for path in original.values()] == [
        "row 0", "row 1", "row 2",
    ]


def test_auto_path_alias_checks_every_row_and_preserves_source_names() -> None:
    sources = [f"https://images.test/{row}.jpg" for row in range(1025)]
    paths = [f"images.test/{row}.jpg" for row in range(1024)] + ["review/frame.jpg"]
    table = pa.table({"s3key": sources, "path": paths, "alternate": list(reversed(sources))})
    storage = TableStorage(table, options=TableStorageOptions(source_column="s3key", skip_dimension_probe=True))
    assert storage.path_for_row_index(1024) == "review/frame.jpg"
    storage.switch_source_column("alternate")
    assert storage.path_for_row_index(1024) == "review/frame.jpg"
    assert storage.load_index("/review").items[0].name == "0.jpg"


def test_sparse_implicit_columns_have_the_same_paths_when_relaunched(tmp_path: Path) -> None:
    for name in ("a.png", "b.png"):
        Image.new("RGB", (12, 8)).save(tmp_path / name)
    table = pa.table({
        "one": [None] * 100 + ["a.png", "b.png"],
        "two": [None] * 100 + ["b.png", "a.png"],
    })
    launched = TableStorage(table, options=TableStorageOptions(root=str(tmp_path), source_column="one"))
    launched.switch_source_column("two")
    reopened = TableStorage(table, options=TableStorageOptions(root=str(tmp_path), source_column="two"))
    assert launched.row_index_map() == reopened.row_index_map() == {100: "b-2.png", 101: "a-2.png"}


def test_absolute_sources_keep_filenames_and_virtual_paths_keep_their_folders(tmp_path: Path) -> None:
    source = tmp_path / "images" / "a.png"
    source.parent.mkdir()
    Image.new("RGB", (12, 8)).save(source)
    options = TableStorageOptions(root=str(tmp_path), source_column="source")
    table = TableStorage([{"source": str(source)}], options=options)
    assert table.path_for_row_index(0) == "images/a.png"
    rows = [{"source": str(source), "path": f"/gallery/run/{i}.png"} for i in range(2)]
    virtual = TableStorage(rows, options=options)
    assert virtual.row_index_map() == {0: "gallery/run/0.png", 1: "gallery/run/1.png"}
    remote = TableStorage(
        [dict(row, source=f"https://images.test/{i}.png") for i, row in enumerate(rows)],
        options=TableStorageOptions(source_column="source", skip_dimension_probe=True),
    )
    assert remote.row_index_map() == virtual.row_index_map()


def test_explicit_gallery_paths_distinguish_sibling_folders_from_aliases(tmp_path: Path) -> None:
    root = tmp_path / "run"
    root.mkdir()
    Image.new("RGB", (12, 8)).save(root / "photo.png")
    sibling = tmp_path / "run-2" / "海" / "frame.png"
    paths = [str(root / "海" / "frame.png"), f"{root}/./海//frame.png", str(sibling)]
    storage = TableStorage(
        [{"source": "photo.png", "path": path} for path in paths],
        options=TableStorageOptions(root=str(root), source_column="source", path_column="path"),
    )
    assert storage.row_index_map() == {
        0: "run/海/frame.png",
        1: "run/海/frame-2.png",
        2: sibling.as_posix().lstrip("/"),
    }


def test_s3_folders_follow_the_common_prefix_of_each_bucket_and_keep_source_names() -> None:
    storage = TableStorage(
        [
            {"source": "s3://east/gallery/海.png?version=1"},
            {"source": "s3://west/archive/fall/hill.webp"},
            {"source": "s3://east/gallery/keeps/海.png#detail"},
            {"source": "s3://west/archive/spring/field.webp"},
            {"source": "s3://east/gallery/海.png?version=2"},
            {"source": "s3://west/current/view.jpg"},
        ],
        options=TableStorageOptions(source_column="source", skip_dimension_probe=True),
    )
    assert storage.row_index_map() == {
        0: "east/海.png",
        1: "west/archive/fall/hill.webp",
        2: "east/keeps/海.png",
        3: "west/archive/spring/field.webp",
        4: "east/海-2.png",
        5: "west/current/view.jpg",
    }
    alias = storage.get_browse_item("east/海-2.png")
    assert (alias.name, alias.source) == ("海.png", "s3://east/gallery/海.png?version=2")


def test_http_filename_and_url_search_follow_the_source_after_disambiguation() -> None:
    red = "https://images.test/red.png?token=signed-secret"
    blue = "https://images.test/blue.png"
    storage = TableStorage(
        [{"source": red, "variant": blue}, {"source": blue, "variant": red}],
        options=TableStorageOptions(source_column="source", include_source_in_search=True, skip_dimension_probe=True),
    )
    storage.switch_source_column("variant")
    for term in ("red.png", red, "https://images.test/red.png", "red-2.png"):
        [item] = storage.search(term)
        assert (item.path, item.name, item.source) == ("images.test/red-2.png", "red.png", red)
    assert storage.search("signed-secret") == []


def test_http_fast_path_does_not_drop_a_late_local_row(tmp_path: Path) -> None:
    Image.new("RGB", (12, 8)).save(tmp_path / "local.png")
    values = [f"https://images.test/{i}.png" for i in range(1024)] + ["local.png"]
    storage = TableStorage(pa.table({"s3key": values}), options=TableStorageOptions(
        root=str(tmp_path), source_column="s3key", skip_dimension_probe=True,
    ))
    assert storage.total_items() == len(values)
    assert storage.path_for_row_index(1024) == "local.png"
