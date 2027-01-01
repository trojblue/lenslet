from __future__ import annotations

import gzip
import json
import logging
import math
import threading
from dataclasses import replace
from pathlib import Path

import pytest

from lenslet.web.browse import _record_recursive_cache_persist_status
from lenslet.web.cache.browse import (
    CACHE_PERSIST_QUEUED,
    CACHE_PERSIST_SKIPPED,
    CACHE_PERSIST_WRITTEN,
    RecursiveBrowseCache,
    RecursiveCachedItemSnapshot,
)
from lenslet.web.cache.browse_snapshot import RecursiveSnapshotWindow
from lenslet.web.hotpath import HotpathTelemetry


def _snapshot(path: str, seed: int) -> RecursiveCachedItemSnapshot:
    return RecursiveCachedItemSnapshot(
        path=path,
        name=path.rsplit("/", 1)[-1],
        mime="image/jpeg",
        width=640,
        height=480,
        size=2048 + seed,
        mtime=1700000000.0 + float(seed),
        source=f"s3://bucket/source-{seed:04d}",
        metrics={"score": float(seed)},
    )


def test_recursive_snapshot_window_round_trips_payloads() -> None:
    items = [_snapshot("/animals/cat.jpg", 1), _snapshot("/animals/dog.jpg", 2)]
    window = RecursiveSnapshotWindow(
        scope_path="/animals",
        sort_mode="name",
        generation="gen",
        items=tuple(items),
    )

    payload = items[0].to_payload()
    restored = RecursiveCachedItemSnapshot.from_payload(payload)

    assert window.total_items == 2
    assert window.scope_path == "/animals"
    assert payload == {
        "path": "/animals/cat.jpg",
        "name": "cat.jpg",
        "mime": "image/jpeg",
        "width": 640,
        "height": 480,
        "size": 2049,
        "mtime": 1700000001.0,
        "source": "s3://bucket/source-0001",
        "metrics": {"score": 1.0},
    }
    assert restored.path == "/animals/cat.jpg"
    assert restored.metrics == {"score": 1.0}


def test_recursive_snapshot_window_round_trips_metric_labels() -> None:
    item = replace(
        _snapshot("/animals/cat.jpg", 0), source=None,
        metrics={"style": 0.0},
        metric_labels={"style": "anime"},
    )

    restored = RecursiveCachedItemSnapshot.from_payload(item.to_payload())

    assert restored.metrics == {"style": 0.0}
    assert restored.metric_labels == {"style": "anime"}


def test_recursive_snapshot_payload_omits_nonfinite_metrics() -> None:
    item = replace(
        _snapshot("/animals/cat.jpg", 0), source=None,
        metrics={
            "score": 1.0,
            "nan_score": math.nan,
            "infinite_score": math.inf,
            "negative_infinite_score": -math.inf,
        },
    )

    payload = item.to_payload()
    restored = RecursiveCachedItemSnapshot.from_payload({
        **payload,
        "metrics": {
            "score": 1.0,
            "nan_score": math.nan,
            "infinite_score": "Infinity",
            "negative_infinite_score": -math.inf,
        },
    })

    assert payload["metrics"] == {"score": 1.0}
    assert restored.metrics == {"score": 1.0}


def _disk_cache(
    root: Path, *, max_entries: int = 2, max_bytes: int = 20_000,
) -> RecursiveBrowseCache:
    return RecursiveBrowseCache(
        cache_dir=root / "browse-cache",
        max_disk_bytes=max_bytes,
        max_memory_entries=max_entries,
    )


def test_recursive_browse_cache_disk_payload_omits_nonfinite_metrics(tmp_path: Path) -> None:
    cache = _disk_cache(tmp_path, max_bytes=100_000)
    item = replace(
        _snapshot("/animals/cat.jpg", 0), source=None,
        metrics={"score": 1.0, "nan_score": math.nan, "infinite_score": math.inf},
    )

    _window, status = cache.save("/", "name", "gen", [item])

    assert status == CACHE_PERSIST_WRITTEN
    cache_file = next((cache.cache_dir or tmp_path).rglob("*.json.gz"))
    with gzip.open(cache_file, "rt", encoding="utf-8") as handle:
        raw = handle.read()
    assert "NaN" not in raw
    assert "Infinity" not in raw
    assert json.loads(raw)["items"][0]["metrics"] == {"score": 1.0}


def test_recursive_snapshot_window_round_trips_categoricals() -> None:
    item = RecursiveCachedItemSnapshot(
        path="/gallery/a.jpg",
        name="a.jpg",
        mime="image/jpeg",
        width=8,
        height=6,
        size=1,
        mtime=1.0,
        categoricals={"l0r_viewpoint_family": "frontal"},
    )

    restored = RecursiveCachedItemSnapshot.from_payload(item.to_payload())

    assert restored.categoricals == {"l0r_viewpoint_family": "frontal"}


def test_recursive_browse_cache_enforces_disk_cap(tmp_path: Path) -> None:
    cap_bytes = 8_000
    cache = _disk_cache(tmp_path, max_entries=3, max_bytes=cap_bytes)

    for idx in range(8):
        items = [
            _snapshot(f"/scope_{idx}/img_{img_idx:03d}.jpg", seed=idx * 100 + img_idx)
            for img_idx in range(40)
        ]
        cache.save(f"/scope_{idx}", "scan", f"gen-{idx}", items)

    assert cache.disk_usage_bytes() <= cap_bytes


def test_recursive_browse_cache_save_reports_persistence_status(tmp_path: Path) -> None:
    persisted = RecursiveBrowseCache(
        cache_dir=tmp_path / "browse-cache",
        max_disk_bytes=20_000,
    )
    _window, written_status = persisted.save(
        "/gallery",
        "scan",
        "gen-1",
        [_snapshot("/gallery/a.jpg", seed=1)],
    )

    memory_only = RecursiveBrowseCache(max_disk_bytes=20_000)
    _window, skipped_status = memory_only.save(
        "/gallery",
        "scan",
        "gen-1",
        [_snapshot("/gallery/a.jpg", seed=1)],
    )

    assert written_status == CACHE_PERSIST_WRITTEN
    assert skipped_status == CACHE_PERSIST_SKIPPED


def test_recursive_browse_cache_invalidate_path_clears_matching_entries(tmp_path: Path) -> None:
    cache = _disk_cache(tmp_path, max_entries=4)
    cache.save("/gallery", "scan", "gen-1", [_snapshot("/gallery/a.jpg", seed=1)])

    before = cache.load("/gallery", "scan", "gen-1")
    assert before is not None

    cache.invalidate_path("/gallery")

    after = cache.load("/gallery", "scan", "gen-1")
    assert after is None


def test_recursive_browse_cache_invalidate_path_keeps_unrelated_persisted_entries(
    tmp_path: Path,
) -> None:
    seeded = _disk_cache(tmp_path)
    entries = [
        ("/", "gen-root", "/gallery/root.jpg"),
        ("/gallery", "gen-gallery", "/gallery/a.jpg"),
        ("/gallery/child", "gen-child", "/gallery/child/b.jpg"),
        ("/gallery/sibling", "gen-sibling", "/gallery/sibling/c.jpg"),
        ("/other", "gen-other", "/other/d.jpg"),
    ]
    for seed, (scope, generation, path) in enumerate(entries, start=1):
        seeded.save(scope, "scan", generation, [_snapshot(path, seed)])

    cache = _disk_cache(tmp_path)
    assert cache.load("/", "scan", "gen-root") is not None
    assert cache.load("/gallery/sibling", "scan", "gen-sibling") is not None
    assert cache.load("/other", "scan", "gen-other") is not None

    cache.invalidate_path("/gallery/child")

    assert cache.load("/", "scan", "gen-root") is None
    assert cache.load("/gallery", "scan", "gen-gallery") is None
    assert cache.load("/gallery/child", "scan", "gen-child") is None
    assert cache.load("/gallery/sibling", "scan", "gen-sibling") is not None
    assert cache.load("/other", "scan", "gen-other") is not None


def test_deferred_writes_bound_pending_windows_and_release_cancelled_slots(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache = _disk_cache(tmp_path, max_entries=2)
    started = threading.Event()
    release = threading.Event()
    original_save = cache._save_disk_window

    def _blocking_save(window, *, cancel_event=None):
        started.set()
        release.wait(timeout=5.0)
        return original_save(window, cancel_event=cancel_event)

    monkeypatch.setattr(cache, "_save_disk_window", _blocking_save)

    def defer(folder: str, name: str) -> str:
        item = _snapshot(f"{folder}/{name}.jpg", seed=99)
        return cache.save(folder, "scan", "gen-1", [item], defer_persist=True)[1]

    try:
        assert defer("/gallery", "active") == CACHE_PERSIST_QUEUED
        assert started.wait(timeout=2.0)
        assert defer("/gallery", "duplicate") == CACHE_PERSIST_SKIPPED
        assert defer("/gallery/sub", "waiting") == CACHE_PERSIST_QUEUED
        assert defer("/other", "overflow") == CACHE_PERSIST_SKIPPED
        assert cache.load("/other", "scan", "gen-1")[1] == "memory"
        cache.invalidate_path("/gallery")
        assert defer("/gallery/sub", "replacement") == CACHE_PERSIST_QUEUED
    finally:
        release.set()
        cache.close()

    reopened = _disk_cache(tmp_path)
    assert reopened.load("/gallery", "scan", "gen-1") is None
    assert reopened.load("/other", "scan", "gen-1") is None
    window, source = reopened.load("/gallery/sub", "scan", "gen-1")
    assert source == "disk" and window.items == (_snapshot("/gallery/sub/replacement.jpg", seed=99),)


def test_close_finishes_queued_writes_and_releases_snapshots(tmp_path: Path) -> None:
    cache = _disk_cache(tmp_path, max_entries=1)
    first = _snapshot("/gallery/a.jpg", seed=1)
    assert cache.save("/gallery", "scan", "old", [first], defer_persist=True)[1] == CACHE_PERSIST_QUEUED
    cache.close()
    cache.close()
    assert not cache._memory and not cache._persist_jobs
    # A request holding the retired context can finish without restarting its worker.
    assert cache.save("/gallery", "scan", "late", [first], defer_persist=True)[1] == CACHE_PERSIST_SKIPPED
    reopened = _disk_cache(tmp_path, max_entries=1)
    window, source = reopened.load("/gallery", "scan", "old")
    assert source == "disk" and window.items == (first,)
    assert reopened.load("/gallery", "scan", "late") is None


def test_recursive_cache_persist_status_metrics_are_distinct() -> None:
    telemetry = HotpathTelemetry()

    _record_recursive_cache_persist_status(telemetry, CACHE_PERSIST_WRITTEN)
    _record_recursive_cache_persist_status(telemetry, CACHE_PERSIST_QUEUED)
    _record_recursive_cache_persist_status(telemetry, CACHE_PERSIST_SKIPPED)

    counters = telemetry.snapshot().counters
    assert counters["folders_recursive_cache_persist_write_total"] == 1
    assert counters["folders_recursive_cache_persist_queued_total"] == 1
    assert counters["folders_recursive_cache_persist_skipped_total"] == 1


@pytest.mark.parametrize("payload", [
    pytest.param(b"not a gzip payload", id="invalid-header"),
    pytest.param(gzip.compress(b"{}")[:-4], id="truncated"),
    pytest.param(gzip.compress(b"{}")[:10] + b"\x07", id="invalid-deflate"),
    pytest.param(gzip.compress(b"\xff"), id="invalid-utf8"),
    pytest.param(gzip.compress(b"{"), id="invalid-json"),
])
def test_recursive_browse_cache_records_invalid_disk_payload(
    tmp_path: Path, caplog: pytest.LogCaptureFixture, payload: bytes,
) -> None:
    cache = _disk_cache(tmp_path)
    disk_path = cache._disk_path_for("/gallery", "scan", "gen-1")
    disk_path.parent.mkdir(parents=True, exist_ok=True)
    disk_path.write_bytes(payload)

    with caplog.at_level(logging.WARNING):
        assert cache.load("/gallery", "scan", "gen-1") is None

    assert cache.last_failure is not None
    assert cache.last_failure.operation == "read"
    assert "browse cache read failed" in caplog.text
    assert not disk_path.exists()


def test_root_invalidation_removes_all_windows_without_decoding_them(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache = _disk_cache(tmp_path)
    cache.save("/gallery/child", "scan", "gen", [_snapshot("/gallery/child/a.jpg", 1)])
    assert cache.disk_usage_bytes() > 0
    monkeypatch.setattr(cache, "_read_disk_scope", lambda _path: pytest.fail("read payload on full clear"))
    cache.invalidate_path("/")
    assert cache.disk_usage_bytes() == 0
