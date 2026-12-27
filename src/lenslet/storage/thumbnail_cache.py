"""Compressed thumbnails owned by a single storage generation."""

from __future__ import annotations

import os
from collections import OrderedDict
from collections.abc import Callable
from threading import Lock
from typing import NamedTuple

from .image_media import local_image_identity


def local_thumbnail_cache_key(
    source: str | None, size: int, quality: int, *, file_stat: os.stat_result | None = None,
) -> str | None:
    if not source:
        return None
    try:
        stat = file_stat or os.stat(source)
    except (OSError, ValueError):
        return None
    # Table rows may have no mtime, or only whole seconds. Use the same
    # resolved file identity for a local photo regardless of its catalog.
    return f"{local_image_identity(source, stat)}|{size}|{quality}"


class _Thumbnail(NamedTuple):
    key: str
    data: bytes


class ThumbnailMemoryCache:
    """Keep recently viewed WebP bytes bounded even without a disk cache."""

    def __init__(self, *, max_bytes: int = 32 * 1024 * 1024, max_entries: int = 2048) -> None:
        self._entries: OrderedDict[str, _Thumbnail] = OrderedDict()
        self._lock = Lock()
        self._bytes = 0
        self._max_bytes = max(0, max_bytes)
        self._max_entries = max(0, max_entries)

    def get(self, path: str, key_for_path: Callable[[str], str | None]) -> bytes | None:
        with self._lock:
            entry = self._entries.get(path)
            if entry is None:
                return None
            self._entries.move_to_end(path)
        # File metadata checks can block. Skip them on misses and keep them
        # outside the lock so other workers can access unrelated photos.
        return entry.data if entry.key == key_for_path(path) else None

    def put(self, path: str, key: str | None, data: bytes) -> None:
        with self._lock:
            self._discard_locked(path)
            if key is None or len(data) > self._max_bytes:
                return
            self._entries[path] = _Thumbnail(key, data)
            self._bytes += len(data)
            while self._bytes > self._max_bytes or len(self._entries) > self._max_entries:
                _, removed = self._entries.popitem(last=False)
                self._bytes -= len(removed.data)

    def _discard_locked(self, path: str) -> None:
        entry = self._entries.pop(path, None)
        if entry is not None:
            self._bytes -= len(entry.data)

    def discard(self, path: str) -> None:
        with self._lock:
            self._discard_locked(path)

    def paths(self) -> tuple[str, ...]:
        with self._lock:
            return tuple(self._entries)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()
            self._bytes = 0
