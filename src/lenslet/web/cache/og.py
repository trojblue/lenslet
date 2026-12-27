from __future__ import annotations

import hashlib
import os
import threading
import time
from collections.abc import Callable
from pathlib import Path

from ...storage.image_media import THUMBNAIL_RENDER_VERSION
from .signals import BestEffortCacheMixin


class OgImageCache(BestEffortCacheMixin):
    """Simple on-disk cache for generated OG preview images."""

    def __init__(self, root: Path, *, max_entries: int = 128) -> None:
        self._cache_name = "og"
        self._last_failure = None
        self.root = Path(root)
        self.max_entries = max(1, int(max_entries))
        self._lock = threading.Lock()
        self._last_write_ns = 0
        self._samples: dict[str, tuple[str, ...]] = {}

    def sample_paths(self, key: str, collect: Callable[[], list[str]]) -> tuple[str, ...]:
        """Keep only the sampled paths so cache hits need no folder scan."""
        with self._lock:
            cached = self._samples.get(key)
        if cached is not None:
            return cached
        paths = tuple(collect())
        with self._lock:
            self._samples[key] = paths
            if len(self._samples) > self.max_entries:
                del self._samples[next(iter(self._samples))]
        return paths

    def _path_for(self, key: str) -> Path:
        digest = hashlib.sha256(f"{THUMBNAIL_RENDER_VERSION}:{key}".encode("utf-8")).hexdigest()
        subdir = digest[:2]
        return self.root / subdir / f"{digest}.png"

    def get(self, key: str) -> bytes | None:
        path = self._path_for(key)
        try:
            return path.read_bytes()
        except FileNotFoundError:
            return None
        except OSError as exc:
            self._record_failure("read", target=path, exc=exc)
            return None

    def set(self, key: str, data: bytes) -> bool:
        path = self._path_for(key)
        tmp = path.with_name(f"{path.name}.{threading.get_ident()}.{time.time_ns()}.tmp")
        try:
            with self._lock:
                path.parent.mkdir(parents=True, exist_ok=True)
                tmp.write_bytes(data)
                tmp.replace(path)
                self._mark_written(path)
                self._prune_if_needed()
            return True
        except OSError as exc:
            self._record_failure("write", target=path, exc=exc)
            try:
                tmp.unlink(missing_ok=True)
            except OSError as cleanup_exc:
                self._record_failure("cleanup", target=tmp, exc=cleanup_exc)
            return False

    def _mark_written(self, path: Path) -> None:
        now = time.time_ns()
        write_ns = max(now, self._last_write_ns + 1)
        self._last_write_ns = write_ns
        try:
            os.utime(path, ns=(write_ns, write_ns))
        except OSError as exc:
            self._record_failure("touch", target=path, exc=exc)

    def _prune_if_needed(self) -> None:
        try:
            files = [entry for entry in self.root.rglob("*.png") if entry.is_file()]
        except OSError as exc:
            self._record_failure("scan", target=self.root, exc=exc)
            return
        over_limit = len(files) - self.max_entries
        if over_limit <= 0:
            return
        try:
            files.sort(key=lambda entry: entry.stat().st_mtime_ns)
        except OSError as exc:
            self._record_failure("stat", target=self.root, exc=exc)
            return
        for stale in files[:over_limit]:
            try:
                stale.unlink()
            except OSError as exc:
                self._record_failure("evict", target=stale, exc=exc)
                continue
