from __future__ import annotations

import hashlib
import os
import struct
import tempfile
import threading
import zlib
from pathlib import Path

from ...storage.image_media import THUMBNAIL_RENDER_VERSION
from ...storage.thumbnail_cache import ReducedImage
from .signals import BestEffortCacheMixin


# Display width, height and original byte length. Zero means unknown.
# The render version in the filename also versions this record.
_HEADER = struct.Struct(">IIQ")
# A valid RIFF header alone cannot detect a damaged bitstream. Cover both
# the source measurements and the WebP without decoding every disk hit.
_CHECKSUM = struct.Struct(">I")


class ThumbCacheFull(RuntimeError):
    """A preparation pass cannot fit the next thumbnail without eviction."""


class ThumbCache(BestEffortCacheMixin):
    """One atomic record per thumbnail, including its original's measurements."""

    def __init__(self, root: Path, *, max_disk_bytes: int | None = None) -> None:
        self._cache_name = "thumb"
        self._last_failure = None
        self.root = Path(root)
        self.max_disk_bytes = max(0, int(max_disk_bytes or 0))
        self._lock = threading.Lock()
        # Reads need only the hashed path. The first background write
        # accounts for existing entries, including its own new record.
        self._current_size_bytes: int | None = None

    def _scan_cache_entries(
        self, *, for_eviction: bool = True,
    ) -> tuple[int, list[tuple[float, int, str]]]:
        def scan_error(exc: OSError) -> None:
            if not isinstance(exc, FileNotFoundError):
                if not for_eviction:
                    raise exc
                self._record_failure("scan", target=exc.filename or self.root, exc=exc)

        # A full cache can contain thousands of files. Keep one list and
        # count superseded renders toward the quota until evicted.
        total = 0
        entries: list[tuple[float, int, str]] = []
        for folder, _, names in os.walk(self.root, onerror=scan_error):
            for name in names:
                if not name.endswith((".thumb", ".webp")):
                    continue
                path = os.path.join(folder, name)
                try:
                    stat = os.stat(path, follow_symlinks=False)
                except OSError as exc:
                    if not for_eviction:
                        raise
                    self._record_failure("stat", target=path, exc=exc)
                    continue
                total += stat.st_size
                if for_eviction:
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
                os.unlink(path)
            except OSError as exc:
                self._record_failure("evict", target=path, exc=exc)
                continue
            total -= size
        self._current_size_bytes = total
        return total

    def _path_for(self, key: str) -> Path:
        digest = hashlib.sha256(f"{THUMBNAIL_RENDER_VERSION}:{key}".encode("utf-8")).hexdigest()
        subdir = digest[:2]
        return self.root / subdir / f"{digest}.thumb"

    def get(self, key: str) -> ReducedImage | None:
        path = self._path_for(key)
        try:
            record = path.read_bytes()
        except FileNotFoundError:
            return None
        except OSError as exc:
            self._record_failure("read", target=path, exc=exc)
            return None
        payload = memoryview(record)[:-_CHECKSUM.size]
        data = payload[_HEADER.size:]
        if (
            len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"
            and int.from_bytes(data[4:8], "little") + 8 == len(data)
            and zlib.crc32(payload) == _CHECKSUM.unpack_from(record, len(payload))[0]
        ):
            width, height, size = _HEADER.unpack_from(record)
            dimensions = (width, height) if width and height else None
            return ReducedImage(bytes(data), dimensions, size or None)
        self._record_failure("read", target=path, detail="invalid WebP payload")
        return None

    def _write_growth(self, path: Path, size: int, *, evict: bool) -> int:
        if not self.max_disk_bytes:
            return 0
        try:
            growth = size - path.stat(follow_symlinks=False).st_size
        except FileNotFoundError:
            growth = size
        except OSError as exc:
            if not evict:
                raise
            self._record_failure("stat", target=path, exc=exc)
            growth = size
        if not evict:
            # Only scan on the first miss. Preparation must keep the
            # beginning of the requested window available on restart.
            if self._current_size_bytes is None:
                self._current_size_bytes, _ = self._scan_cache_entries(for_eviction=False)
            if self._current_size_bytes + growth > self.max_disk_bytes:
                raise ThumbCacheFull
        return growth

    def set(self, key: str, image: ReducedImage, *, evict: bool = True) -> bool:
        """With evict=False, raise ThumbCacheFull before displacing any existing records."""
        if not image.persistable:
            return False
        width, height = image.dimensions or (0, 0)
        data = _HEADER.pack(width, height, image.source_size or 0) + image.data
        checksum = _CHECKSUM.pack(zlib.crc32(data))
        path = self._path_for(key)
        tmp: Path | None = None
        try:
            with self._lock:
                growth = self._write_growth(path, len(data) + len(checksum), evict=evict)
                path.parent.mkdir(parents=True, exist_ok=True)
                fd, temp_name = tempfile.mkstemp(
                    prefix=f".{path.name}.",
                    suffix=".tmp",
                    dir=path.parent,
                )
                tmp = Path(temp_name)
                with os.fdopen(fd, "wb") as handle:
                    handle.write(data)
                    handle.write(checksum)
                os.replace(tmp, path)
                tmp = None
                if self.max_disk_bytes <= 0:
                    return True
                if self._current_size_bytes is None:
                    self._current_size_bytes = self._evict_to_cap()
                    return True
                self._current_size_bytes = max(0, self._current_size_bytes + growth)
                if self._current_size_bytes > self.max_disk_bytes:
                    self._current_size_bytes = self._evict_to_cap()
            return True
        except OSError as exc:
            self._record_failure("write", target=path, exc=exc)
            return False
        finally:
            if tmp is not None:
                try:
                    tmp.unlink(missing_ok=True)
                except OSError as cleanup_exc:
                    self._record_failure("cleanup", target=tmp, exc=cleanup_exc)
