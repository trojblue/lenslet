from __future__ import annotations

import hashlib
import os
import tempfile
import threading
from pathlib import Path

from ...storage.image_media import THUMBNAIL_RENDER_VERSION
from .signals import BestEffortCacheMixin


class ThumbCache(BestEffortCacheMixin):
    """Simple on-disk WebP thumbnail cache."""

    def __init__(self, root: Path, *, max_disk_bytes: int | None = None) -> None:
        self._cache_name = "thumb"
        self._last_failure = None
        self.root = Path(root)
        self.max_disk_bytes = max(0, int(max_disk_bytes or 0))
        self._lock = threading.Lock()
        self._current_size_bytes: int | None = None
        if self.max_disk_bytes > 0:
            self._current_size_bytes = self._evict_to_cap()

    def _scan_cache_entries(self) -> tuple[int, list[tuple[float, int, Path]]]:
        try:
            paths = list(self.root.rglob("*.webp"))
        except OSError as exc:
            self._record_failure("scan", target=self.root, exc=exc)
            return 0, []
        total = 0
        entries: list[tuple[float, int, Path]] = []
        for path in paths:
            try:
                stat = path.stat()
            except OSError as exc:
                self._record_failure("stat", target=path, exc=exc)
                continue
            total += stat.st_size
            entries.append((stat.st_mtime, stat.st_size, path))
        return total, entries

    def _evict_to_cap(self) -> int:
        if self.max_disk_bytes <= 0:
            return self._current_size_bytes or 0
        total, entries = self._scan_cache_entries()
        if total <= self.max_disk_bytes:
            self._current_size_bytes = total
            return total
        # Leave 5% free after an overflow so scrolling a full gallery doesn't
        # scan the entire cache on every write. Keep a lone entry if it fits.
        target = self.max_disk_bytes - self.max_disk_bytes // 20
        entries.sort(key=lambda entry: entry[0])
        for _mtime, size, path in entries:
            if total <= target or (total == size and size <= self.max_disk_bytes):
                break
            try:
                path.unlink()
            except OSError as exc:
                self._record_failure("evict", target=path, exc=exc)
                continue
            total -= size
        self._current_size_bytes = total
        return total

    def _path_for(self, key: str) -> Path:
        digest = hashlib.sha256(f"{THUMBNAIL_RENDER_VERSION}:{key}".encode("utf-8")).hexdigest()
        subdir = digest[:2]
        return self.root / subdir / f"{digest}.webp"

    def get(self, key: str) -> bytes | None:
        path = self._path_for(key)
        try:
            data = path.read_bytes()
        except FileNotFoundError:
            return None
        except OSError as exc:
            self._record_failure("read", target=path, exc=exc)
            return None
        if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
            return data
        self._record_failure("read", target=path, detail="invalid WebP payload")
        return None

    def set(self, key: str, data: bytes) -> bool:
        path = self._path_for(key)
        tmp: Path | None = None
        try:
            with self._lock:
                old_size = 0
                if self.max_disk_bytes > 0:
                    try:
                        old_size = path.stat().st_size if path.exists() else 0
                    except OSError as exc:
                        self._record_failure("stat", target=path, exc=exc)
                        old_size = 0
                path.parent.mkdir(parents=True, exist_ok=True)
                fd, temp_name = tempfile.mkstemp(
                    prefix=f".{path.name}.",
                    suffix=".tmp",
                    dir=path.parent,
                )
                tmp = Path(temp_name)
                with os.fdopen(fd, "wb") as handle:
                    handle.write(data)
                os.replace(tmp, path)
                tmp = None
                if self.max_disk_bytes <= 0:
                    return True
                if self._current_size_bytes is None:
                    self._current_size_bytes = self._evict_to_cap()
                    return True
                self._current_size_bytes = max(
                    0,
                    self._current_size_bytes - old_size + len(data),
                )
                if self._current_size_bytes > self.max_disk_bytes:
                    self._current_size_bytes = self._evict_to_cap()
            return True
        except OSError as exc:
            self._record_failure("write", target=path, exc=exc)
            if tmp is not None:
                try:
                    tmp.unlink(missing_ok=True)
                except OSError as cleanup_exc:
                    self._record_failure("cleanup", target=tmp, exc=cleanup_exc)
            return False
