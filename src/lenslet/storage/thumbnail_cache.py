"""Compressed thumbnails owned by a single storage generation."""

from __future__ import annotations

from collections import OrderedDict
from collections.abc import Callable, Hashable
from concurrent.futures import Future
from dataclasses import dataclass, field
from threading import Lock
from time import monotonic
from typing import Literal, NamedTuple

from .image_media import DEFAULT_THUMB_QUALITY, DEFAULT_THUMB_SIZE, ImageMime


# Earlier remote entries may have ignored revalidation. Keep local artifacts valid.
REMOTE_IDENTITY_PREFIX = "remote-v2:"


class ThumbnailProfile(NamedTuple):
    size: int
    quality: int
    compact: bool = False

    def key(self, identity: str | None) -> str | None:
        return f"{identity}|{self.size}|{self.quality}" if identity else None


DEFAULT_THUMBNAIL = ThumbnailProfile(DEFAULT_THUMB_SIZE, DEFAULT_THUMB_QUALITY)
COMPACT_THUMBNAIL = ThumbnailProfile(256, 80, compact=True)


class ConfiguredThumbnails:
    thumb_size: int
    thumb_quality: int

    @property
    def thumbnail_profile(self) -> ThumbnailProfile:
        return ThumbnailProfile(self.thumb_size, self.thumb_quality)


@dataclass(frozen=True, slots=True)
class ReducedImage:
    data: bytes = field(repr=False)
    dimensions: tuple[int, int] | None = None
    source_size: int | None = None
    mime: ImageMime = "image/webp"
    cacheable: bool = True
    expires_at: float | None = None

    @property
    def persistable(self) -> bool:
        """Only unbounded images can enter caches that cannot track origin expiry."""
        return self.cacheable and self.expires_at is None

    @property
    def fresh(self) -> bool:
        return self.cacheable and (self.expires_at is None or monotonic() < self.expires_at)


ThumbnailOrigin = Literal["memory", "disk", "generated"]
ReadThumbnail = Callable[[str], ReducedImage | None]


@dataclass(frozen=True, slots=True)
class ThumbnailResult:
    image: ReducedImage
    source: ThumbnailOrigin
    persist_key: str | None = None
    compact: bool = False


class _Entry(NamedTuple):
    identity: Hashable
    image: ReducedImage


class ThumbnailMemoryCache:
    """Bound compressed images by bytes and count, sharing work on identical sources."""

    def __init__(self, *, max_bytes: int = 32 * 1024 * 1024, max_entries: int = 2048) -> None:
        self._entries: OrderedDict[Hashable, _Entry] = OrderedDict()
        self._pending: dict[Hashable, Future[_Entry]] = {}
        self._lock = Lock()
        self._bytes = 0
        self._max_bytes = max(0, max_bytes)
        self._max_entries = max(0, max_entries)

    def _get_locked(self, key: Hashable, path: str | None) -> _Entry | None:
        slot = path if path is not None else key
        entry = self._entries.get(slot)
        if entry is None or entry.identity != key:
            return None
        if not entry.image.fresh:
            self._discard_locked(slot)
            return None
        self._entries.move_to_end(slot)
        return entry

    def get(self, key: Hashable | None, *, path: str | None = None) -> ReducedImage | None:
        if key is None:
            return None
        with self._lock:
            entry = self._get_locked(key, path)
            return entry.image if entry else None

    def resolve_thumbnail(
        self,
        identity: str | None,
        profile: ThumbnailProfile,
        build: Callable[[], ReducedImage],
        read_disk: ReadThumbnail | None,
        *,
        path: str | None = None,
        current: Callable[[], bool] | None = None,
    ) -> ThumbnailResult:
        """Only the worker that generated an image should persist it."""
        key = profile.key(identity)
        if key is None:
            return ThumbnailResult(build(), "generated", compact=profile.compact)
        # A larger prepared thumbnail satisfies a compact request. Never read
        # the original to downsize an image we already have.
        standard = DEFAULT_THUMBNAIL.key(identity) if profile.compact else None
        keys = (standard, key) if standard else (key,)
        origin: ThumbnailOrigin = "memory"

        def load() -> _Entry:
            nonlocal origin
            if read_disk:
                for candidate in keys:
                    cached = read_disk(candidate)
                    if cached is not None:
                        origin = "disk"
                        return _Entry(candidate, cached)
                if standard:
                    # A peer may have requested the larger version during disk I/O.
                    with self._lock:
                        ready = self._get_locked(standard, path)
                        pending = self._pending.get(standard)
                    if ready is not None:
                        return ready
                    if pending is not None:
                        return pending.result()
            origin = "generated"
            return _Entry(key, build())

        entry = self._resolve(keys, load, path, current)
        persist_key = key if origin == "generated" and entry.image.persistable else None
        return ThumbnailResult(entry.image, origin, persist_key, profile.compact and entry.identity == key)

    def get_or_create(
        self, key: Hashable | None, build: Callable[[], ReducedImage], *, path: str | None = None,
    ) -> ReducedImage:
        if key is None:
            return build()
        return self._resolve((key,), lambda: _Entry(key, build()), path).image

    def _resolve(
        self,
        keys: tuple[Hashable, ...],
        load: Callable[[], _Entry],
        path: str | None,
        current: Callable[[], bool] | None = None,
    ) -> _Entry:
        """Prefer a ready image, then join compatible work before starting a render."""
        preferred, target = keys[0], keys[-1]
        with self._lock:
            pending = None
            for candidate in keys:
                entry = self._get_locked(candidate, path)
                if entry is not None:
                    return entry
                if pending is None:
                    pending = self._pending.get(candidate)
            owner = pending is None
            if pending is None:
                pending = self._pending[target] = Future()
        if not owner:
            return pending.result()

        try:
            entry = load()
            with self._lock:
                if current is None or current():
                    self._store_locked(entry, path, preferred)
        except BaseException as exc:
            pending.set_exception(exc)
            raise
        else:
            pending.set_result(entry)
            return entry
        finally:
            with self._lock:
                self._pending.pop(target, None)

    def _store_locked(self, entry: _Entry, path: str | None, preferred: Hashable) -> None:
        # A larger render can finish first in the same folder slot.
        if path is not None and entry.identity != preferred and self._get_locked(preferred, path):
            return
        # Folder refresh invalidates by path. Table and dataset aliases share
        # one slot for the actual source and encoding.
        slot = path if path is not None else entry.identity
        self._discard_locked(slot)
        size = len(entry.image.data)
        if not entry.image.fresh or size > self._max_bytes:
            return
        self._entries[slot] = entry
        self._bytes += size
        while self._bytes > self._max_bytes or len(self._entries) > self._max_entries:
            _, removed = self._entries.popitem(last=False)
            self._bytes -= len(removed.image.data)

    def _discard_locked(self, slot: Hashable) -> None:
        entry = self._entries.pop(slot, None)
        if entry is not None:
            self._bytes -= len(entry.image.data)

    def discard(self, path: str) -> None:
        with self._lock:
            self._discard_locked(path)

    def paths(self) -> tuple[str, ...]:
        with self._lock:
            return tuple(key for key in self._entries if isinstance(key, str))

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()
            self._bytes = 0
