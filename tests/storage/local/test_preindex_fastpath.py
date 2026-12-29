from __future__ import annotations

import os
from pathlib import Path
from threading import Event

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from PIL import Image

from lenslet.storage import local_io
from lenslet.storage.local import preindex
from lenslet.storage.local.preindex import ensure_local_preindex
from lenslet.storage.table import TableStorage
import lenslet.web.app.factory as server_factory
import lenslet.web.app.local as local_app
from lenslet.web.context import get_app_context
from lenslet.workspace import Workspace


def _make_image(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (12, 9), color=(24, 64, 96)).save(path, format="JPEG")


def test_parallel_scan_retains_row_order_through_skips(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = tmp_path / "source=training"
    for run in reversed(range(32)):
        file = root / f"run_{run:02d}" / "frame.jpg"
        file.parent.mkdir(parents=True)
        Image.new("RGB", (10 + run, 9), "red").save(file)
    _make_image(root / ".hidden" / "a.jpg")
    _make_image(root / "_scratch" / "a.jpg")
    (root / "loop").symlink_to(root, target_is_directory=True)
    (root / "run_25" / "frame.jpg").write_bytes(b"broken")
    outside = tmp_path / "outside.jpg"
    _make_image(outside)
    linked = root / "run_26" / "frame.jpg"
    linked.unlink()
    linked.symlink_to(outside)

    # Simulate a slow mount without making correctness depend on a timing threshold.
    monkeypatch.setattr(local_io, "_SLOW_SAMPLE_SECONDS", 0)
    second_read = Event()
    probe = preindex._probe_dimensions

    def out_of_order(path: Path) -> tuple[tuple[int, int] | None, str | None]:
        if path.parent.name == "run_16":
            assert second_read.wait(5)
        result = probe(path)
        if path.parent.name == "run_24":
            second_read.set()
        return result

    monkeypatch.setattr(preindex, "_probe_dimensions", out_of_order)
    workspace = Workspace.for_dataset(str(root), can_write=True)
    result = ensure_local_preindex(root, workspace)
    assert result is not None
    assert result.image_count == 31
    assert [item.path for item in result.skipped_image_examples] == ["run_25/frame.jpg"]
    storage = local_app.load_preindex_storage(
        str(root), workspace, thumb_size=256, thumb_quality=70, skip_dimension_probe=True,
    )
    assert storage is not None
    assert storage.total_items() == 30
    assert storage.path_for_row_index(25) is None  # symlink outside the gallery
    for index, run in ((0, 0), (16, 16), (24, 24), (26, 27), (30, 31)):
        path = f"run_{run:02d}/frame.jpg"
        assert storage.path_for_row_index(index) == path
        assert storage.get_dimensions(path) == (10 + run, 9)


def test_preindex_detects_reoriented_replacement_with_same_length_and_mtime(tmp_path: Path) -> None:
    workspace = Workspace.for_dataset(str(tmp_path), can_write=True)
    source = tmp_path / "photo.jpg"
    stamp = 1_700_000_000_000_000_000
    photo = Image.new("RGB", (12, 9), "red")
    for orientation, expected in ((1, (12, 9)), (6, (9, 12))):
        replacement = tmp_path / "next.jpg"
        exif = Image.Exif()
        exif[274] = orientation
        photo.save(replacement, exif=exif)
        if source.exists():
            assert source.stat().st_size == replacement.stat().st_size
        os.utime(replacement, ns=(stamp, stamp))
        os.replace(replacement, source)
        fresh = ensure_local_preindex(tmp_path, workspace)
        assert fresh is not None and not fresh.reused
        warm = ensure_local_preindex(tmp_path, workspace)
        assert warm is not None and warm.reused
        storage = local_app.load_preindex_storage(
            str(tmp_path), workspace, thumb_size=384, thumb_quality=70, skip_dimension_probe=True,
        )
        assert storage is not None
        assert storage.get_dimensions("/photo.jpg") == expected


def test_preindex_storage_uses_strict_local_validation(tmp_path: Path) -> None:
    root = tmp_path / "gallery"
    _make_image(root / "a.jpg")

    workspace = Workspace.for_dataset(str(root), can_write=True)
    preindex = ensure_local_preindex(root, workspace)
    assert preindex is not None

    storage = local_app.load_preindex_storage(
        str(root),
        preindex.workspace,
        thumb_size=256,
        thumb_quality=70,
        skip_dimension_probe=False,
        preindex_signature=preindex.signature,
    )

    assert storage is not None
    assert storage.table_launch_status().root_policy == "base-dir"


def test_create_app_folder_items_parquet_uses_strict_local_validation(tmp_path: Path) -> None:
    root = tmp_path / "gallery"
    _make_image(root / "a.jpg")
    table = pa.table({"source": ["a.jpg"], "path": ["a.jpg"]})
    pq.write_table(table, root / "items.parquet")

    app = server_factory.create_app(str(root))
    storage = get_app_context(app).storage
    assert isinstance(storage, TableStorage)
    assert storage.table_launch_status().root_policy == "base-dir"


def test_preindex_storage_reports_symlink_target_outside_root(
    tmp_path: Path,
    capsys,
) -> None:
    root = tmp_path / "gallery"
    outside = tmp_path / "source-images" / "a.jpg"
    symlink = root / "linked" / "a.jpg"
    _make_image(outside)
    symlink.parent.mkdir(parents=True, exist_ok=True)
    symlink.symlink_to(outside)

    workspace = Workspace.for_dataset(str(root), can_write=True)
    preindex = ensure_local_preindex(root, workspace)
    assert preindex is not None
    capsys.readouterr()

    storage = local_app.load_preindex_storage(
        str(root),
        preindex.workspace,
        thumb_size=256,
        thumb_quality=70,
        skip_dimension_probe=False,
        preindex_signature=preindex.signature,
    )

    captured = capsys.readouterr()
    assert storage is not None
    assert storage.total_items() == 0
    assert "inside base_dir but resolve outside it" in captured.out
    assert "symlinks point outside the launched directory" in captured.out


def test_preindex_reports_scan_phase(
    tmp_path: Path,
    capsys,
) -> None:
    root = tmp_path / "gallery"
    _make_image(root / "a.jpg")
    workspace = Workspace.for_dataset(str(root), can_write=True)

    class SilentProgress:
        def update(self, done: int, total: int, label: str) -> None:
            _ = (done, total, label)

    result = ensure_local_preindex(root, workspace, progress=SilentProgress())
    assert result is not None
    captured = capsys.readouterr()
    assert "[lenslet] Scanning files..." in captured.out


def test_preindex_skips_corrupt_images_and_reports_examples(
    tmp_path: Path,
    capsys,
) -> None:
    root = tmp_path / "gallery"
    _make_image(root / "good.jpg")
    bad_path = root / "bad.jpg"
    bad_path.write_bytes(b"not an image")
    workspace = Workspace.for_dataset(str(root), can_write=True)

    class SilentProgress:
        def update(self, done: int, total: int, label: str) -> None:
            _ = (done, total, label)

    result = ensure_local_preindex(root, workspace, progress=SilentProgress())
    assert result is not None
    assert result.image_count == 1
    assert result.skipped_image_count == 1
    assert result.skipped_image_examples[0].path == "bad.jpg"

    captured = capsys.readouterr()
    assert "[lenslet] Preindex skipped 1 unreadable/corrupt image(s)." in captured.out
    assert "bad.jpg" in captured.out

    storage = local_app.load_preindex_storage(
        str(root),
        result.workspace,
        thumb_size=256,
        thumb_quality=70,
        skip_dimension_probe=False,
        preindex_signature=result.signature,
    )
    assert storage is not None
    assert storage.total_items() == 1
    assert storage.path_for_row_index(0) == "good.jpg"

    cached = ensure_local_preindex(root, result.workspace, progress=SilentProgress())
    assert cached is not None
    assert cached.reused is True
    assert cached.skipped_image_count == 1
    assert cached.skipped_image_examples[0].path == "bad.jpg"

    cached_output = capsys.readouterr().out
    assert "[lenslet] Preindex skipped 1 unreadable/corrupt image(s)." in cached_output
    assert "bad.jpg" in cached_output


def _open_directory(root: Path, workspace: Workspace) -> TableStorage:
    storage, _, _ = local_app.ensure_preindex_storage(
        str(root), workspace, thumb_size=256, thumb_quality=70, skip_dimension_probe=False,
    )
    assert storage is not None
    return storage


def test_preindex_refresh_reads_only_new_or_replaced_images(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = tmp_path / "photos"
    workspace = Workspace(root=tmp_path / "workspace", can_write=True)
    _make_image(root / "keep.jpg")
    target = root / "photo.png"
    probed: list[str] = []
    probe = preindex._probe_dimensions

    def observe(path: Path) -> tuple[tuple[int, int] | None, str | None]:
        probed.append(path.name)
        return probe(path)

    def replace_photo(color: str) -> None:
        replacement = tmp_path / "next.png"
        Image.new("RGB", (8, 8), color).save(replacement, compress_level=0)
        stamp = 1_700_000_000_000_000_000
        os.utime(replacement, ns=(stamp, stamp))
        if target.exists():
            assert target.stat().st_size == replacement.stat().st_size
        os.replace(replacement, target)

    monkeypatch.setattr(preindex, "_probe_dimensions", observe)
    replace_photo("red")
    before = _open_directory(root, workspace)
    assert probed == ["keep.jpg", "photo.png"]
    probed.clear()
    warm = _open_directory(root, workspace)
    assert warm.browse_cache_signature() == before.browse_cache_signature()
    assert probed == []

    replace_photo("blue")
    changed = _open_directory(root, workspace)
    assert changed.browse_cache_signature() != before.browse_cache_signature()
    assert probed == ["photo.png"]
    probed.clear()
    target.unlink()
    _make_image(root / "first.jpg")
    (root / "bad.jpg").write_bytes(b"damaged")
    moved = _open_directory(root, workspace)
    assert probed == ["bad.jpg", "first.jpg"]
    assert moved.row_index_map() == {0: "first.jpg", 1: "keep.jpg"}
    assert moved.get_dimensions("/keep.jpg") == (12, 9)


def test_preindex_rechecks_directory_replaced_by_symlink_during_launch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = tmp_path / "photos"
    workspace = Workspace(root=tmp_path / "workspace", can_write=True)
    _make_image(root / "keep.jpg")
    _make_image(root / "shots" / "frame.jpg")
    _make_image(tmp_path / "outside" / "frame.jpg")
    original = local_app.ensure_local_preindex

    def swap_directory(path: Path, launch_workspace: Workspace) -> preindex.PreindexResult | None:
        result = original(path, launch_workspace)
        (root / "shots").rename(tmp_path / "old")
        (root / "shots").symlink_to(tmp_path / "outside", target_is_directory=True)
        return result

    monkeypatch.setattr(local_app, "ensure_local_preindex", swap_directory)
    storage = _open_directory(root, workspace)
    assert storage.row_index_map() == {0: "keep.jpg"}


@pytest.mark.parametrize("wrong_source", ["../outside.jpg", "_linked.jpg"])
def test_preindex_fingerprint_cannot_authorize_a_different_path(tmp_path: Path, wrong_source: str) -> None:
    root = tmp_path / "photos"
    workspace = Workspace(root=tmp_path / "workspace", can_write=True)
    _make_image(root / "a.jpg")
    _make_image(root / "b.jpg")
    _make_image(tmp_path / "outside.jpg")
    (root / "_linked.jpg").symlink_to(tmp_path / "outside.jpg")
    result = ensure_local_preindex(root, workspace)
    assert result is not None
    path = result.paths.parquet_path
    with pq.ParquetFile(path) as source:
        table = source.read()
    sources = pa.array([wrong_source, "b.jpg"])
    pq.write_table(table.set_column(table.schema.get_field_index("source"), "source", sources), path)
    storage = _open_directory(root, workspace)
    assert storage.row_index_map() == {1: "b.jpg"}
