from __future__ import annotations

from collections.abc import Callable
from contextlib import ExitStack
from dataclasses import dataclass
from io import BytesIO
import os
import stat
from typing import Any, BinaryIO, Generic

from ...media_errors import MediaDecodeError, MediaReadError
from ..sidecar_state import SidecarStateMixin, copy_sidecar_state, default_sidecar_state
from ..progress_state import StorageProgressMixin
from ..search_text import build_search_haystack
from .catalog import SourceCatalog
from .media import HeaderDimensionReader, MediaReadService, RemoteImage, RemoteMediaStream
from .state import ItemT, SourceBackedIndexState, SourceRowIndexState
from .probe import (
    RemoteDimensionProbeContext,
    RemoteDimensionTask,
    effective_remote_workers,
    probe_remote_dimensions,
)
from ..base import BrowseIndex, SidecarState
from ..image_header import ImageHeader
from ..image_media import (
    ImageMime, guess_image_mime, image_display_dimensions, local_image_identity, make_webp_thumbnail,
)
from ..thumbnail_cache import (
    REMOTE_IDENTITY_PREFIX, ConfiguredThumbnails, ReadThumbnail, ReducedImage,
    ThumbnailMemoryCache, ThumbnailProfile, ThumbnailResult,
)


_LocalFile = tuple[str, os.stat_result]


def guess_mime(name: str) -> ImageMime:
    return guess_image_mime(name)


@dataclass(frozen=True, slots=True)
class SourceBackedConfig:
    thumb_size: int
    thumb_quality: int
    include_source_in_search: bool
    remote_header_bytes: int
    remote_dim_workers: int
    remote_dim_workers_max: int


@dataclass(frozen=True, slots=True)
class SourceBackedServices:
    normalize_item_path: Callable[[str], str]
    canonical_sidecar_key: Callable[[str], str]
    is_s3_uri: Callable[[str], bool]
    is_http_url: Callable[[str], bool]
    resolve_local_source: Callable[[str], str]
    read_dimensions_from_bytes: HeaderDimensionReader
    progress: Callable[[int, int, str], None]


class SourceBackedStorageBase(ConfiguredThumbnails, SidecarStateMixin, StorageProgressMixin, Generic[ItemT]):
    _source_config: SourceBackedConfig
    _source_services: SourceBackedServices
    _include_source_in_search: bool
    _thumbnails: ThumbnailMemoryCache
    _source_catalog: SourceCatalog[ItemT]
    _media_reads: MediaReadService
    _index_state: SourceBackedIndexState[ItemT]
    _row_index_state: SourceRowIndexState | None
    _items: dict[str, ItemT]
    _source_paths: dict[str, str]
    _row_dimensions: list[tuple[int, int] | None]
    _path_to_row: dict[str, int]
    _row_to_path: dict[int, str] | list[str | None]
    _dimensions: dict[str, tuple[int, int]]
    _sidecars: dict[str, SidecarState]
    _normalize_source_item_path: Callable[[str], str]
    _canonical_source_sidecar_key: Callable[[str], str]
    _source_is_s3_uri: Callable[[str], bool]
    _source_is_http_url: Callable[[str], bool]
    _progress_bar: Any
    _browse_signature: str

    def _initialize_source_backed_state(
        self,
        *,
        config: SourceBackedConfig,
        services: SourceBackedServices,
    ) -> None:
        self._source_config = config
        self._source_services = services
        self.thumb_size = config.thumb_size
        self.thumb_quality = config.thumb_quality
        self._include_source_in_search = config.include_source_in_search
        self._normalize_source_item_path = services.normalize_item_path
        self._canonical_source_sidecar_key = services.canonical_sidecar_key
        self._source_is_s3_uri = services.is_s3_uri
        self._source_is_http_url = services.is_http_url
        self._source_catalog = SourceCatalog(
            SourceBackedIndexState(),
            normalize_item_path=self._normalize_source_item_path,
        )
        self._bind_source_state(self._source_catalog.state)
        self._row_index_state = None
        self._thumbnails = ThumbnailMemoryCache()
        self._sidecars = {}
        self._media_reads = MediaReadService(
            remote_header_bytes=config.remote_header_bytes,
            resolve_local_source=services.resolve_local_source,
            is_s3_uri=self._source_is_s3_uri,
            is_http_url=self._source_is_http_url,
            read_dimensions_from_bytes=services.read_dimensions_from_bytes,
        )

    def _bind_source_state(self, state: SourceBackedIndexState[ItemT]) -> None:
        self._source_catalog.bind(state)
        self._index_state = state
        self._items = state.items
        self._source_paths = state.source_paths
        self._dimensions = state.dimensions

    def _bind_row_index_state(self, state: SourceRowIndexState) -> None:
        self._row_index_state = state
        self._row_dimensions = state.row_dimensions
        self._path_to_row = state.path_to_row
        self._row_to_path = state.row_to_path

    def _lookup_item(self, norm: str) -> ItemT | None:
        return self._source_catalog.lookup_item(norm)

    def get_browse_item(self, path: str) -> ItemT:
        item = self._lookup_item(path)
        if item is None:
            raise FileNotFoundError(path)
        return item

    def _lookup_source_path(self, path: str) -> str | None:
        return self._source_catalog.lookup_source_path(path)

    def guess_mime(self, name: str) -> ImageMime:
        return guess_mime(name)

    def _guess_mime(self, name: str) -> ImageMime:
        return self.guess_mime(name)

    def _effective_remote_workers(self, total: int) -> int:
        return effective_remote_workers(
            total,
            baseline_workers=self._source_config.remote_dim_workers,
            max_workers=self._source_config.remote_dim_workers_max,
            cpu_count=os.cpu_count,
        )

    def _remote_dimension_probe_context(self) -> RemoteDimensionProbeContext:
        return RemoteDimensionProbeContext(
            effective_remote_workers=self._effective_remote_workers,
            get_header_info=lambda task: self._media_reads.remote_header_info(
                task.source, task.name, path=task.path,
            ),
            progress=self._source_services.progress,
        )

    def _probe_remote_dimensions(
        self,
        tasks: list[RemoteDimensionTask],
    ) -> None:
        probe_remote_dimensions(
            self._remote_dimension_probe_context(),
            self._index_state,
            self._row_index_state,
            tasks,
        )

    def _get_safe_remote_header_info(
        self,
        url: str,
        name: str,
    ) -> tuple[tuple[int, int] | None, int | None]:
        return self._media_reads.get_safe_remote_header_info(url, name)

    def _get_presigned_url(self, s3_uri: str, expires_in: int = 3600) -> str:
        return self._media_reads.get_presigned_url(s3_uri, expires_in=expires_in)

    def remote_access_url(self, source: str) -> str | None:
        return self._media_reads.remote_access_url(source)

    def browse_generation(self) -> int:
        return 0

    def read_bytes(self, path: str) -> bytes:
        return self._media_reads.read_bytes(path, self.get_source_path(path))

    def read_remote_image(
        self, path: str, *, lifetime: ExitStack | None = None,
    ) -> RemoteImage | None:
        source = self.get_source_path(path)
        return self._media_reads.read_remote_image(path, source, lifetime=lifetime)

    def cached_image_header(self, path: str) -> ImageHeader | None:
        return self._media_reads.cached_image_header(self.get_source_path(path))

    def read_remote_metadata(self, path: str, fmt: str) -> RemoteImage | None:
        return self._media_reads.read_remote_metadata(path, self.get_source_path(path), fmt, self.size(path))

    def open_remote_media_stream(
        self, path: str, *, range_header: str | None = None,
    ) -> RemoteMediaStream | None:
        return self._media_reads.open_remote_stream(
            path, self.get_source_path(path), range_header=range_header,
        )

    def exists(self, path: str) -> bool:
        norm = self._normalize_source_item_path(path)
        return norm in self._items

    def size(self, path: str) -> int:
        norm = self._normalize_source_item_path(path)
        item = self._items.get(norm)
        if item is None:
            raise FileNotFoundError(path)
        return item.size

    def etag(self, path: str) -> str | None:
        norm = self._normalize_source_item_path(path)
        item = self._items.get(norm)
        if not item:
            return None
        return f"{int(item.mtime)}-{item.size}"

    def _local_image_file(self, source: str) -> _LocalFile | None:
        if self._source_is_s3_uri(source) or self._source_is_http_url(source):
            return None
        try:
            resolved = self._source_services.resolve_local_source(source)
            info = os.stat(resolved)
        except (ValueError, OSError):
            return None
        return (resolved, info) if stat.S_ISREG(info.st_mode) else None

    def _render_thumbnail(
        self, path: str, source: str, local_file: _LocalFile | None, profile: ThumbnailProfile,
    ) -> ReducedImage:
        handle: BinaryIO
        capture = None
        expires_at = None
        with ExitStack() as lifetime:
            try:
                if local_file is not None:
                    # Decode from the file without retaining a second full-size input buffer.
                    handle = lifetime.enter_context(open(local_file[0], "rb"))
                    size, cacheable = local_file[1].st_size, True
                else:
                    remote = self._media_reads.read_remote_image(path, source, lifetime=lifetime)
                    if remote is None:
                        raise FileNotFoundError(path)
                    handle = lifetime.enter_context(BytesIO(remote.data))
                    size, cacheable = len(remote.data), remote.cacheable
                    capture = remote.capture
                    expires_at = remote.expires_at
            except (FileNotFoundError, MediaReadError):
                raise
            except Exception as exc:
                raise MediaReadError.from_exception(path, exc) from exc
            try:
                data, dims = make_webp_thumbnail(
                    handle, thumb_size=profile.size, thumb_quality=profile.quality, capture=capture,
                )
            except Exception as exc:
                raise MediaDecodeError.from_exception(path, exc) from exc
        return ReducedImage(data, dims, size, cacheable=cacheable, expires_at=expires_at)

    def _thumbnail_source(self, path: str) -> tuple[str, ThumbnailMemoryCache, Callable[..., None]]:
        return self.get_source_path(path), self._thumbnails, self.remember_image_dimensions

    def resolve_thumbnail(
        self, path: str, read_disk: ReadThumbnail | None = None, *, profile: ThumbnailProfile | None = None,
    ) -> ThumbnailResult:
        # Pin one original, cache and dimension owner before any I/O. Resolving
        # the same path at every cache tier is costly on network filesystems.
        source, cache, remember = self._thumbnail_source(path)
        local_file = self._local_image_file(source)
        identity = self._thumbnail_identity(source, local_file)
        profile = profile or self.thumbnail_profile
        result = cache.resolve_thumbnail(
            identity, profile, lambda: self._render_thumbnail(path, source, local_file, profile), read_disk,
        )
        image = result.image
        if image.dimensions and image.source_size is not None:
            remember(
                path, image.dimensions, size=image.source_size,
                local_file=local_file if result.source != "memory" else None,
            )
        return result

    def remember_image_dimensions(
        self, path: str, dimensions: tuple[int, int], *, size: int, local_file: _LocalFile | None = None,
    ) -> None:
        norm = self._normalize_source_item_path(path)
        self._dimensions[norm] = dimensions
        item = self._lookup_item(norm)
        if item is not None:
            item.width, item.height = dimensions
            item.size = size

    def get_or_build_thumbnail(self, path: str) -> bytes:
        return self.resolve_thumbnail(path).image.data

    def get_dimensions(self, path: str) -> tuple[int, int]:
        norm = self._normalize_source_item_path(path)
        if norm in self._dimensions:
            return self._dimensions[norm]

        item = self._lookup_item(norm)
        if item is None:
            raise FileNotFoundError(path)
        return item.width, item.height

    def load_dimensions(self, path: str) -> tuple[int, int]:
        norm = self._normalize_source_item_path(path)
        if norm in self._dimensions:
            return self._dimensions[norm]

        item = self._lookup_item(norm)
        if item is None:
            raise FileNotFoundError(path)
        if item.width > 0 and item.height > 0:
            dims = (item.width, item.height)
            self._dimensions[norm] = dims
            return dims

        source = self._lookup_source_path(path)
        if source and (self._source_is_s3_uri(source) or self._source_is_http_url(source)):
            dims, total = self._media_reads.remote_header_info(source, item.name)
            if total:
                item.size = total
            if dims:
                self._dimensions[norm] = dims
                item.width, item.height = dims
                return dims

        try:
            raw = self.read_bytes(norm)
        except FileNotFoundError:
            raise
        except MediaReadError:
            raise
        except (OSError, ValueError) as exc:
            raise MediaReadError.from_exception(path, exc) from exc

        try:
            from PIL import Image

            with Image.open(BytesIO(raw)) as image:
                width, height = image_display_dimensions(image)
        except (OSError, ValueError) as exc:
            raise MediaDecodeError.from_exception(path, exc) from exc

        dims = (width, height)
        self._dimensions[norm] = dims
        item.width = width
        item.height = height
        return dims

    def _default_sidecar(self, norm: str) -> SidecarState:
        width, height = self._dimensions.get(norm, (0, 0))
        item = self._lookup_item(norm)
        if item is not None and (width == 0 or height == 0):
            width, height = item.width, item.height
        return default_sidecar_state(width=width, height=height)

    def get_source_path(self, logical_path: str) -> str:
        return self._source_catalog.source_for_path(logical_path)

    def get_cached_thumbnail(self, path: str) -> bytes | None:
        try:
            source, cache, remember = self._thumbnail_source(path)
        except (OSError, ValueError):
            return None
        key = self.thumbnail_profile.key(self._thumbnail_identity(source, self._local_image_file(source)))
        image = cache.get(key)
        if image is None:
            return None
        # An alias of an already-rendered photo still needs its own row measurements.
        if image.dimensions and image.source_size is not None:
            remember(path, image.dimensions, size=image.source_size)
        return image.data

    def load_recursive_index(self, path: str) -> BrowseIndex | None:
        return self.load_index(path)

    def thumbnail_cache_key(self, path: str) -> str | None:
        try:
            source = self.get_source_path(path)
        except (OSError, ValueError):
            return None
        return self.thumbnail_profile.key(self._thumbnail_identity(source, self._local_image_file(source)))

    def _thumbnail_identity(self, source: str, local_file: _LocalFile | None) -> str | None:
        if local_file:
            return local_image_identity(*local_file)
        if self._source_is_s3_uri(source) or self._source_is_http_url(source):
            return REMOTE_IDENTITY_PREFIX + source
        return None

    def resolve_local_file_path(self, path: str) -> str | None:
        try:
            source = self.get_source_path(path)
        except FileNotFoundError:
            return None
        if self._source_is_s3_uri(source) or self._source_is_http_url(source):
            return None
        try:
            return self._source_services.resolve_local_source(source)
        except ValueError:
            return None

    def _sidecar_snapshot_key(self, path: str) -> str:
        norm = self._normalize_source_item_path(path)
        return self._canonical_source_sidecar_key(norm)

    def _sidecar_replace_key(self, path: str) -> str:
        return self._canonical_source_sidecar_key(path)

    def total_items(self) -> int:
        return self._source_catalog.total_items()

    def items_in_scope(self, path: str) -> list[ItemT]:
        return self._source_catalog.items_in_scope(path)

    def count_in_scope(self, path: str) -> int:
        return self._source_catalog.count_in_scope(path)

    def row_index_for_path(self, path: str) -> int | None:
        if self._row_index_state is None:
            return None
        norm = self._normalize_source_item_path(path)
        row_idx = self._path_to_row.get(norm)
        if row_idx is not None:
            return row_idx
        item = self._items.get(norm)
        item_row_idx = getattr(item, "row_idx", None)
        if isinstance(item_row_idx, int) and item_row_idx >= 0:
            return item_row_idx
        return None

    def sidecar_enrichment_for_path(self, path: str) -> dict[str, Any]:
        _ = path
        return {}

    def recursive_items_hard_limit(self) -> int | None:
        return None

    def get_sidecar_readonly(self, path: str) -> SidecarState:
        norm = self._normalize_source_item_path(path)
        key = self._canonical_source_sidecar_key(norm)
        sidecar = self._sidecars.get(key)
        if sidecar is not None:
            return copy_sidecar_state(sidecar)
        return self._default_sidecar(norm)

    def ensure_sidecar(self, path: str) -> SidecarState:
        norm = self._normalize_source_item_path(path)
        key = self._canonical_source_sidecar_key(norm)
        sidecar = self._sidecars.get(key)
        if sidecar is None:
            sidecar = self.get_sidecar_readonly(path)
            self._sidecars[key] = sidecar
        return sidecar

    def set_sidecar(self, path: str, sidecar: SidecarState) -> None:
        norm = self._normalize_source_item_path(path)
        key = self._canonical_source_sidecar_key(norm)
        self._sidecars[key] = copy_sidecar_state(sidecar)

    def search(self, query: str = "", path: str = "/", limit: int = 100) -> list[ItemT]:
        needle = (query or "").lower()
        results: list[ItemT] = []

        for item in self._source_catalog.items_in_scope(path):
            sidecar_state = self.get_sidecar_readonly(item.path)
            source = None
            if self._include_source_in_search:
                source = getattr(item, "source", None) or self._source_paths.get(item.path)
            haystack = build_search_haystack(
                logical_path=item.path,
                name=item.name,
                tags=sidecar_state.get("tags", []),
                notes=sidecar_state.get("notes", ""),
                source=source,
                url=item.url,
                include_source_fields=self._include_source_in_search,
            )
            if needle in haystack:
                results.append(item)
                if len(results) >= limit:
                    break
        return results
