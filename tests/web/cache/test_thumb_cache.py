from __future__ import annotations

import logging
from pathlib import Path
from unittest.mock import patch

import pytest

from lenslet.storage.thumbnail_cache import ReducedImage
from lenslet.web.app.options import BrowseAppOptions
from lenslet.web.app.shared import thumb_cache_from_workspace
from lenslet.web.cache.thumbs import ThumbCache, ThumbCacheFull
from lenslet.workspace import Workspace


def test_thumb_cache_enforces_max_disk_bytes(tmp_path):
    cache = ThumbCache(tmp_path / "thumbs", max_disk_bytes=30)

    cache.set("a", ReducedImage(b"12345678"))
    cache.set("b", ReducedImage(b"12345678"))

    cached_files = list((tmp_path / "thumbs").rglob("*.thumb"))
    total_bytes = sum(path.stat().st_size for path in cached_files)

    assert len(cached_files) == 1
    assert total_bytes <= cache.max_disk_bytes


def test_thumb_cache_reuses_space_after_one_overflow_scan(tmp_path: Path) -> None:
    payload = ReducedImage(b"RIFF\x04\x00\x00\x00WEBP", (640, 960), 2**33)
    cache = ThumbCache(tmp_path, max_disk_bytes=100 * (20 + len(payload.data)))
    for number in range(100):
        assert cache.set(str(number), payload)

    with patch.object(cache, "_scan_cache_entries", wraps=cache._scan_cache_entries) as scan:
        for number in range(100, 105):
            assert cache.set(str(number), payload)
        scan.assert_called_once()

    assert cache.get("104") == payload
    assert sum(f.stat().st_size for f in tmp_path.rglob("*.thumb")) <= cache.max_disk_bytes


def test_disk_cache_rejects_images_restricted_by_the_origin(tmp_path: Path) -> None:
    cache = ThumbCache(tmp_path)
    assert not cache.set("temporary", ReducedImage(b"thumbnail", expires_at=float("inf")))
    assert not cache.set("private", ReducedImage(b"thumbnail", cacheable=False))
    assert not list(tmp_path.rglob("*.thumb"))


def test_non_evicting_pass_accounts_for_previous_renders_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    image = ReducedImage(b"RIFF\x04\x00\x00\x00WEBP")
    previous = ThumbCache(tmp_path)
    assert previous.set("photo", image)
    budget = 2 * next(tmp_path.rglob("*.thumb")).stat().st_size
    monkeypatch.setattr("lenslet.web.cache.thumbs.THUMBNAIL_RENDER_VERSION", "new-render")
    cache = ThumbCache(tmp_path, max_disk_bytes=budget)
    assert cache.get("photo") is None
    with patch.object(cache, "_scan_cache_entries", wraps=cache._scan_cache_entries) as scan:
        assert cache.set("photo", image, evict=False)
        assert cache.set("photo", image, evict=False)  # Replacing the same key needs no extra space.
        with pytest.raises(ThumbCacheFull):
            cache.set("next", image, evict=False)
        scan.assert_called_once()
    assert cache.get("photo") == image
    assert cache.get("next") is None
    assert len(list(tmp_path.rglob("*.thumb"))) == 2


def test_interrupted_write_never_publishes_partial_records(tmp_path: Path) -> None:
    cache = ThumbCache(tmp_path, max_disk_bytes=1024)
    with patch("lenslet.web.cache.thumbs.os.replace", side_effect=KeyboardInterrupt):
        with pytest.raises(KeyboardInterrupt):
            cache.set("photo", ReducedImage(b"thumbnail"), evict=False)
    assert not list(tmp_path.rglob("*.tmp"))
    assert not list(tmp_path.rglob("*.thumb"))


@pytest.mark.parametrize("damage", ["truncated", "measurements", "pixels", "checksum"])
def test_thumb_cache_rejects_and_replaces_damaged_records(tmp_path: Path, damage: str) -> None:
    cache = ThumbCache(tmp_path)
    image = ReducedImage(b"RIFF\x08\x00\x00\x00WEBPdata", (800, 600), 1000)
    assert cache.set("photo", image)
    record = next(tmp_path.rglob("*.thumb"))
    content = bytearray(record.read_bytes())
    if damage == "truncated":
        content.pop()
    else:
        index = {"measurements": 3, "pixels": content.index(b"data"), "checksum": -1}[damage]
        content[index] ^= 1
    record.write_bytes(content)
    assert cache.get("photo") is None
    assert cache.set("photo", image)
    assert cache.get("photo") == image


def test_thumb_cache_from_workspace_uses_default_cap(tmp_path):
    workspace = Workspace(root=tmp_path / ".lenslet", can_write=True, is_temp=False)

    cache = thumb_cache_from_workspace(workspace, BrowseAppOptions().thumb_cache_mib)

    assert isinstance(cache, ThumbCache)
    assert cache.max_disk_bytes == 200 * 1024**2
    assert thumb_cache_from_workspace(workspace, 0) is None
    large = thumb_cache_from_workspace(workspace, 8192)
    assert large is not None and large.max_disk_bytes == 8 * 1024**3


def test_reopening_a_warm_cache_only_accounts_for_space_on_first_write(tmp_path: Path) -> None:
    payload = ReducedImage(b"RIFF\x04\x00\x00\x00WEBP")
    previous = ThumbCache(tmp_path)
    for key in ("a", "b", "c"):
        assert previous.set(key, payload)

    with patch("lenslet.web.cache.thumbs.os.walk", side_effect=AssertionError("unexpected scan")):
        cache = ThumbCache(tmp_path, max_disk_bytes=64)
        assert cache.get("a") == payload
        assert cache.get("missing") is None
    assert cache.set("d", payload)
    assert sum(f.stat().st_size for f in tmp_path.rglob("*.thumb")) <= 64


def test_thumb_cache_records_read_failures(tmp_path, monkeypatch, caplog):
    cache = ThumbCache(tmp_path / "thumbs")

    def _fail(_self: Path) -> bytes:
        raise OSError("forced read failure")

    monkeypatch.setattr(Path, "read_bytes", _fail)
    with caplog.at_level(logging.WARNING):
        assert cache.get("a") is None

    assert cache.last_failure is not None
    assert cache.last_failure.operation == "read"
    assert "thumb cache read failed" in caplog.text


def test_thumb_cache_cleans_atomic_temp_file_after_write_failure(tmp_path, monkeypatch):
    cache_root = tmp_path / "thumbs"
    cache = ThumbCache(cache_root)

    def _fail_replace(_source: Path, _target: Path) -> None:
        raise OSError("forced replace failure")

    monkeypatch.setattr("lenslet.web.cache.thumbs.os.replace", _fail_replace)

    assert not cache.set("a", ReducedImage(b"thumbnail"))
    assert not list(cache_root.rglob("*.tmp"))
    assert not list(cache_root.rglob("*.thumb"))
    assert cache.last_failure is not None
    assert cache.last_failure.operation == "write"


def test_thumb_cache_does_not_fsync_best_effort_thumbnail_files(tmp_path, monkeypatch):
    cache = ThumbCache(tmp_path / "thumbs")

    def _fail_fsync(_fd: int) -> None:
        raise AssertionError("best-effort thumbnail persistence must not fsync")

    monkeypatch.setattr("lenslet.web.cache.thumbs.os.fsync", _fail_fsync)

    assert cache.set("a", ReducedImage(b"thumbnail"))
