from __future__ import annotations

from collections.abc import Iterable
import hashlib
import logging
import os
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from typing import Any
from ..base import SidecarState, StorageWriteUnsupportedError, join_storage_path
from ..local.storage import LocalStorage
from .cache import MemoryCacheInvalidationMixin
from .index import (
    BuiltMemoryItem,
    MemoryBrowseIndex,
    MemoryBrowseItem,
    MemoryIndexBuildError,
    local_index_worker_count,
    root_entry_signature,
)
from .media import MemoryMediaMixin
from ..sidecar_state import SidecarStateMixin, copy_sidecar_state, default_sidecar_state
from ..source.paths import canonical_sidecar_key
from ..progress import LeafBatchTracker, ProgressBar
from ..progress_state import StorageProgressMixin
from ..search_text import build_search_haystack, sidecar_source_fields, normalize_search_path, path_in_scope
from ..image_media import DEFAULT_THUMB_QUALITY, DEFAULT_THUMB_SIZE, guess_image_mime
from ..thumbnail_cache import ThumbnailMemoryCache


class MemoryStorage(SidecarStateMixin, MemoryCacheInvalidationMixin, MemoryMediaMixin, StorageProgressMixin):
    """Read-only local storage with in-memory indexes, thumbnails, and sidecar state."""

    IMAGE_EXTS = (".jpg", ".jpeg", ".png", ".webp")
    LOCAL_INDEX_WORKERS = 16
    LOCAL_INDEX_PARALLEL_MIN_IMAGES = 24
    LOCAL_PROGRESS_MIN_IMAGES = 64
    LEAF_BATCH_MAX_DIRS = 128
    LEAF_BATCH_THRESHOLD = 10
    RECURSIVE_ITEMS_HARD_LIMIT = 10_000

    def __init__(
        self,
        root: str,
        thumb_size: int = DEFAULT_THUMB_SIZE,
        thumb_quality: int = DEFAULT_THUMB_QUALITY,
    ) -> None:
        self.local = LocalStorage(root)
        self.root = root
        self.thumb_size = thumb_size
        self.thumb_quality = thumb_quality
        self._progress_bar = ProgressBar()
        self._leaf_batch = LeafBatchTracker(
            threshold=self.LEAF_BATCH_THRESHOLD,
            list_dir=self.list_dir,
            join=self.join,
            normalize_path=self._normalize_path,
            display_path=self._display_path,
            index_exists=self._index_exists,
        )

        # In-memory caches
        self._indexes: dict[str, MemoryBrowseIndex] = {}
        self._recursive_indexes: dict[str, MemoryBrowseIndex] = {}
        self._thumbnails = ThumbnailMemoryCache()
        self._sidecars: dict[str, SidecarState] = {}  # path -> sidecar state
        self._dimensions: dict[str, tuple[int, int]] = {}  # path -> (w, h)
        self._browse_generation = 0
        self._browse_signature = self._compute_browse_signature()
        self._path_to_row: dict[str, int] = {}
        self._row_index_generation = -1

    def _normalize_path(self, path: str) -> str:
        return path.strip("/") if path else ""

    _canonical_sidecar_key = staticmethod(canonical_sidecar_key)

    def _sidecar_replace_key(self, path: str) -> str:
        return self._canonical_sidecar_key(path)

    def _display_path(self, norm: str) -> str:
        return f"/{norm}" if norm else "/"

    def _cache_item_key(self, path: str) -> str:
        return self._display_path(self._normalize_path(path))

    def _index_exists(self, norm: str) -> bool:
        return norm in self._indexes or norm in self._recursive_indexes

    def is_known_leaf_folder(self, path: str) -> bool:
        index = self._cached_index(self._normalize_path(path), recursive=True)
        return index is not None and not index.dirs

    def _cached_index(self, norm: str, *, recursive: bool) -> MemoryBrowseIndex | None:
        index = self._indexes.get(norm)
        if index is not None:
            return index
        if recursive:
            return self._recursive_indexes.get(norm)
        return None

    def _compute_browse_signature(self) -> str:
        root = self.local.root_real
        try:
            signatures: list[str] = []
            with os.scandir(root) as iterator:
                for entry in iterator:
                    signature = root_entry_signature(entry)
                    if signature is not None:
                        signatures.append(signature)
            signatures.sort()
            payload = "|".join([root, *signatures]).encode("utf-8")
            return hashlib.sha256(payload).hexdigest()
        except OSError as exc:
            logging.getLogger(__name__).debug("Falling back to root path browse signature for %s: %s", root, exc)
            return root

    def _bump_browse_generation(self) -> None:
        self._browse_generation += 1
        self._browse_signature = self._compute_browse_signature()

    def _abs_path(self, path: str) -> str:
        return self.local.resolve_path(path)

    def _is_supported_image(self, name: str) -> bool:
        return name.lower().endswith(self.IMAGE_EXTS)

    def list_dir(self, path: str) -> tuple[list[str], list[str]]:
        """List directory, filtering out auxiliary cache/state files."""
        files, dirs = self.local.list_dir(path)
        # Filter out local auxiliary files from gallery listings.
        files = [
            f for f in files
            if not f.endswith(".json")
            and not f.endswith(".thumbnail")
            and not f.startswith("_")
        ]
        dirs = [d for d in dirs if not d.startswith("_")]
        return files, dirs

    def read_bytes(self, path: str) -> bytes:
        return self.local.read_bytes(path)

    def write_bytes(self, path: str, data: bytes) -> None:
        raise StorageWriteUnsupportedError("memory storage does not support raw writes")

    def exists(self, path: str) -> bool:
        return self.local.exists(path)

    def size(self, path: str) -> int:
        return self.local.size(path)

    def join(self, *parts: str) -> str:
        return join_storage_path(*parts)

    def etag(self, path: str) -> str | None:
        return self.local.etag(path)

    def load_index(self, path: str) -> MemoryBrowseIndex | None:
        """Build a full index even if a lightweight copy exists."""
        return self._load_index(path, lightweight=False)

    def load_recursive_index(self, path: str) -> MemoryBrowseIndex | None:
        """Reuse full indexes when available and skip per-file I/O otherwise."""
        return self._load_index(path, lightweight=True)

    def _load_index(self, path: str, *, lightweight: bool) -> MemoryBrowseIndex | None:
        norm = self._normalize_path(path)
        cached = self._cached_index(norm, recursive=lightweight)
        if cached is not None:
            return cached
        try:
            return self._build_index(path, norm, lightweight=lightweight)
        except (FileNotFoundError, ValueError):
            return None

    def get_browse_item(self, path: str) -> MemoryBrowseItem:
        norm = self._normalize_path(path)
        parent, _, name = norm.rpartition("/")
        index = self.load_index(self._display_path(parent))
        if index is not None:
            for item in index.items:
                if item.name == name:
                    return item
        raise FileNotFoundError(path)

    def validate_image_path(self, path: str) -> None:
        """Ensure path is a supported image and exists on disk."""
        if not path:
            raise ValueError("empty path")
        if not self._is_supported_image(path):
            raise ValueError("unsupported file type")
        # Resolve first so a traversal attempt raises even for a missing file.
        if not os.path.exists(self._abs_path(path)):
            raise FileNotFoundError(path)

    def _build_item(self, path: str, name: str, idx: int, *, lightweight: bool) -> BuiltMemoryItem:
        full = self.join(path, name)
        size, mtime = 0, 0.0
        abs_path = None
        if not lightweight:
            try:
                abs_path = self._abs_path(full)
            except (OSError, ValueError) as exc:
                raise MemoryIndexBuildError.from_exception(full, "path resolution", exc) from exc
            try:
                stat = os.stat(abs_path)
            except OSError as exc:
                raise MemoryIndexBuildError.from_exception(full, "stat", exc) from exc
            size, mtime = stat.st_size, stat.st_mtime

        width, height = self._dimensions.get(full, (0, 0))
        dims = None
        if abs_path is not None and not (width and height):
            try:
                dims = self._read_dimensions_fast(abs_path)
            except (OSError, ValueError) as exc:
                raise MemoryIndexBuildError.from_exception(full, "dimension probe", exc) from exc
            if dims is not None:
                width, height = dims

        item = MemoryBrowseItem(
            path=full,
            name=name,
            mime=guess_image_mime(name),
            width=width,
            height=height,
            size=size,
            mtime=mtime,
            source=full,
        )
        return idx, item, dims

    def browse_generation(self) -> int:
        return self._browse_generation

    def _index_results(self, path: str, names: list[str], *, lightweight: bool) -> Iterable[BuiltMemoryItem]:
        if lightweight or len(names) < self.LOCAL_INDEX_PARALLEL_MIN_IMAGES:
            for idx, name in enumerate(names):
                yield self._build_item(path, name, idx, lightweight=lightweight)
            return

        workers = local_index_worker_count(len(names), max_workers=self.LOCAL_INDEX_WORKERS, cpu_count=os.cpu_count)
        with ThreadPoolExecutor(max_workers=workers) as executor:
            futures = [
                executor.submit(self._build_item, path, name, idx, lightweight=False)
                for idx, name in enumerate(names)
            ]
            for future in as_completed(futures):
                yield future.result()

    def _build_index_items(
        self, path: str, names: list[str], *, lightweight: bool, show_progress: bool,
    ) -> list[MemoryBrowseItem]:
        total = len(names)
        if show_progress:
            self._progress(0, total, "local")
        if not names:
            return []
        last_print = 0.0
        # Only the caller mutates shared dimensions. Keep directory order regardless of completion order.
        items: list[MemoryBrowseItem | None] = [None] * total
        results = self._index_results(path, names, lightweight=lightweight)
        for done, (idx, item, dims) in enumerate(results, start=1):
            items[idx] = item
            if dims:
                self._dimensions[item.path] = dims
            if show_progress:
                now = time.monotonic()
                if done == total or now - last_print > 0.1:
                    self._progress(done, total, "local")
                    last_print = now
        return [item for item in items if item is not None]

    def _build_index(self, path: str, norm: str, *, lightweight: bool) -> MemoryBrowseIndex:
        files, dirs = self.list_dir(path)
        # Progress grouping should never trigger eager probes of high-fanout folders.
        if not lightweight and len(dirs) <= self.LEAF_BATCH_MAX_DIRS:
            self._leaf_batch.maybe_prepare(path, dirs)
        use_leaf_batch = not lightweight and self._leaf_batch.use_batch(norm, dirs)
        names = [f for f in files if self._is_supported_image(f)]
        show_progress = not lightweight and not use_leaf_batch and len(names) >= self.LOCAL_PROGRESS_MIN_IMAGES
        items = self._build_index_items(path, names, lightweight=lightweight, show_progress=show_progress)
        index = MemoryBrowseIndex(
            path=path,
            generated_at=datetime.now(timezone.utc).isoformat(),
            items=items,
            dirs=dirs,
        )
        if lightweight:
            self._recursive_indexes[norm] = index
        else:
            self._indexes[norm] = index
            self._recursive_indexes.pop(norm, None)
        if use_leaf_batch:
            self._leaf_batch.update(norm)
        return index

    def search(self, query: str = "", path: str = "/", limit: int = 100) -> list[MemoryBrowseItem]:
        """Search cached folders without assembling all their items up front."""
        q = (query or "").lower()
        scope_norm = normalize_search_path(path)
        indexes = tuple(self._indexes.values())
        if not indexes:
            root = self.load_index("/")
            if root is None:
                return []
            indexes = (root,)

        results: list[MemoryBrowseItem] = []
        for index in indexes:
            for item in index.items:
                if scope_norm and not path_in_scope(logical_path=item.path, scope_norm=scope_norm):
                    continue
                sidecar = self.get_sidecar_readonly(item.path)
                source, url = sidecar_source_fields(sidecar)
                haystack = build_search_haystack(
                    logical_path=item.path,
                    name=item.name,
                    tags=sidecar.get("tags", []),
                    notes=sidecar.get("notes", ""),
                    source=source,
                    url=url,
                    include_source_fields=bool(source or url),
                )
                if q in haystack:
                    results.append(item)
                    if len(results) >= limit:
                        return results
        return results

    def get_sidecar_readonly(self, path: str) -> SidecarState:
        key = self._canonical_sidecar_key(path)
        sidecar = self._sidecars.get(key)
        if sidecar is not None:
            return copy_sidecar_state(sidecar)

        w, h = self.get_dimensions(path)
        return default_sidecar_state(width=w, height=h)

    def get_source_path(self, logical_path: str) -> str:
        norm = self._normalize_path(logical_path)
        if not self.exists(norm):
            raise FileNotFoundError(logical_path)
        return norm

    def _walk_scope_indexes(self, path: str) -> Iterable[MemoryBrowseIndex]:
        pending = [path or "/"]
        seen: set[str] = set()
        while pending:
            current = pending.pop()
            norm = self._normalize_path(current)
            if norm in seen:
                continue
            seen.add(norm)
            index = self.load_recursive_index(current)
            if index is None:
                continue
            yield index
            for child in index.dirs:
                pending.append(self.join(current, child))

    def total_items(self) -> int:
        return self.count_in_scope("/")

    def items_in_scope(self, path: str) -> list[MemoryBrowseItem]:
        items: list[MemoryBrowseItem] = []
        for index in self._walk_scope_indexes(path):
            items.extend(index.items)
        items.sort(key=lambda item: item.path)
        return items

    def count_in_scope(self, path: str) -> int:
        return sum(len(index.items) for index in self._walk_scope_indexes(path))

    def _rebuild_row_index(self) -> None:
        self._path_to_row = {
            self._normalize_path(item.path): idx
            for idx, item in enumerate(self.items_in_scope("/"))
        }
        self._row_index_generation = self._browse_generation

    def row_index_for_path(self, path: str) -> int | None:
        norm = self._normalize_path(path)
        if not norm:
            return None
        if self._row_index_generation != self._browse_generation:
            self._rebuild_row_index()
        return self._path_to_row.get(norm)

    def sidecar_enrichment_for_path(self, path: str) -> dict[str, Any]:
        _ = path
        return {}

    def recursive_items_hard_limit(self) -> int | None:
        return self.RECURSIVE_ITEMS_HARD_LIMIT

    def refresh_subtree(self, path: str, *, preserve_sidecars: bool = True) -> None:
        target = self._abs_path(path)
        if not os.path.isdir(target):
            raise FileNotFoundError(path)
        self.invalidate_subtree(path, clear_sidecars=not preserve_sidecars)
