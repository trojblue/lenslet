from __future__ import annotations

import threading
from pathlib import Path

import pytest
from PIL import Image

from lenslet.storage import image_media
from lenslet.web import media
from lenslet.web.thumbs import ThumbnailScheduler


@pytest.mark.parametrize(
    ("cpus", "sources", "workers"),
    [(1, 1, 1), (4, 4, 4), (5, 4, 4), (6, 4, 5), (7, 4, 5), (8, 4, 6), (32, 4, 6)],
)
def test_thumbnail_capacity_respects_process_cpus(
    monkeypatch: pytest.MonkeyPatch, cpus: int, sources: int, workers: int,
) -> None:
    monkeypatch.setattr(media, "_thumbnail_cpu_count", lambda: cpus)
    scheduler = ThumbnailScheduler(
        max_workers=media.thumb_worker_count(), extra_jpeg_workers=media.extra_jpeg_worker_count(),
    )
    counters = scheduler.diagnostics()
    assert counters["thumbnail_workers"] == workers
    assert counters["thumbnail_source_workers"] == sources


def test_spare_capacity_requires_a_full_thumbnail_pool() -> None:
    assert ThumbnailScheduler().stats()["workers"] == 4
    for limit in (1, 2, 3):
        pool = ThumbnailScheduler(max_workers=limit, extra_jpeg_workers=2)
        assert pool.stats()["workers"] == limit


@pytest.mark.parametrize(
    ("format_name", "progressive", "in_memory", "short_edge", "capacity"),
    [
        ("JPEG", False, False, 120, 6),
        ("JPEG", True, False, 120, 4),
        ("JPEG", False, True, 120, 4),
        ("JPEG", False, False, 1000, 4),
        ("WEBP", False, False, 120, 4),
        ("PNG", False, False, 120, 4),
    ],
)
def test_only_small_file_backed_jpegs_release_source_slots(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, format_name: str, progressive: bool,
    in_memory: bool, short_edge: int, capacity: int,
) -> None:
    path = tmp_path / ("photo.asset" if format_name == "JPEG" else "wrong.jpg")
    Image.new("RGB", (1200, 1000), "orange").save(path, format_name, progressive=progressive)
    raw = path.read_bytes()
    expected = image_media.make_webp_thumbnail(raw, thumb_size=short_edge, thumb_quality=70)
    arrived = threading.Barrier(capacity + 1, timeout=5)
    release = threading.Event()
    resize = image_media._resize_thumbnail

    def hold_decode(
        image: Image.Image, target: tuple[int, int], box: tuple[float, float, float, float] | None,
    ) -> Image.Image:
        arrived.wait()
        assert release.wait(timeout=5)
        return resize(image, target, box)

    def render() -> bytes:
        with path.open("rb") as source:
            result = image_media.make_webp_thumbnail(
                raw if in_memory else source, thumb_size=short_edge, thumb_quality=70,
            )
        assert result == expected
        return result[0]

    def fail_after_render() -> bytes:
        render()
        raise OSError("thumbnail write failed")

    pool: ThumbnailScheduler[bytes] = ThumbnailScheduler(extra_jpeg_workers=2)
    try:
        # Exercise failure both with a slot still held and after its early release.
        with pytest.raises(OSError, match="thumbnail write failed"):
            pool.submit("failed", fail_after_render).result(timeout=5)
        monkeypatch.setattr(image_media, "_resize_thumbnail", hold_decode)
        active = [pool.submit(i, render) for i in range(capacity)]
        arrived.wait()
        started = threading.Event()
        queued = pool.submit("obsolete", lambda: started.set() or b"obsolete")
        assert not started.wait(timeout=0.05)
        assert pool.diagnostics()["thumbnail_active_work"] == capacity
        assert pool.cancel("obsolete", queued) == "queued"
        release.set()
        for future in active:
            assert future.result(timeout=5) == expected[0]
    finally:
        release.set()
        pool.close()
