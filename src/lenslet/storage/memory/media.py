from __future__ import annotations

import os
import stat
from collections.abc import Callable
from io import BytesIO

from PIL import Image

from ...media_errors import MediaDecodeError, MediaReadError
from ..image_media import (
    ImageMime,
    guess_image_mime,
    image_display_dimensions,
    local_image_identity,
    make_webp_thumbnail,
    read_dimensions_fast,
)
from ..thumbnail_cache import (
    ConfiguredThumbnails, ReadThumbnail, ReducedImage, ThumbnailMemoryCache, ThumbnailProfile, ThumbnailResult,
)


class MemoryMediaMixin(ConfiguredThumbnails):
    _abs_path: Callable[[str], str]
    _browse_generation: int = 0
    _cache_item_key: Callable[[str], str]
    _dimensions: dict[str, tuple[int, int]]
    _load_dimensions_fast: Callable[[str], tuple[int, int] | None]
    _read_dimensions_fast: Callable[[str], tuple[int, int] | None]
    _thumbnails: ThumbnailMemoryCache
    get_cached_thumbnail: Callable[[str], bytes | None]
    get_source_path: Callable[[str], str]
    read_bytes: Callable[[str], bytes]
    resolve_local_file_path: Callable[[str], str | None]

    def _abs_path(self, path: str) -> str:
        raise NotImplementedError

    def _cache_item_key(self, path: str) -> str:
        raise NotImplementedError

    def get_source_path(self, logical_path: str) -> str:
        raise NotImplementedError

    def read_bytes(self, path: str) -> bytes:
        raise NotImplementedError

    def get_dimensions(self, path: str) -> tuple[int, int]:
        key = self._cache_item_key(path)
        return self._dimensions.get(key, (0, 0))

    def load_dimensions(self, path: str) -> tuple[int, int]:
        """Load image dimensions and update dimension cache state."""
        key = self._cache_item_key(path)
        if key in self._dimensions:
            return self._dimensions[key]

        dims = self._load_dimensions_fast(path)
        if dims:
            self._dimensions[key] = dims
            return dims

        try:
            raw = self.read_bytes(path)
        except FileNotFoundError:
            raise
        except (OSError, ValueError) as exc:
            raise MediaReadError.from_exception(path, exc) from exc

        try:
            with Image.open(BytesIO(raw)) as im:
                width, height = image_display_dimensions(im)
        except (OSError, ValueError, Image.DecompressionBombError) as exc:
            raise MediaDecodeError.from_exception(path, exc) from exc
        self._dimensions[key] = (width, height)
        return width, height

    def _load_dimensions_fast(self, path: str) -> tuple[int, int] | None:
        try:
            abs_path = self._abs_path(path)
            return self._read_dimensions_fast(abs_path)
        except (OSError, ValueError):
            return None

    def _read_dimensions_fast(self, filepath: str) -> tuple[int, int] | None:
        return read_dimensions_fast(filepath)

    def resolve_thumbnail(
        self, path: str, read_disk: ReadThumbnail | None = None, *, profile: ThumbnailProfile | None = None,
    ) -> ThumbnailResult:
        generation = self._browse_generation

        def current() -> bool:
            return self._browse_generation == generation

        try:
            source = self._abs_path(path)
            info = os.stat(source)
            if not stat.S_ISREG(info.st_mode):
                raise FileNotFoundError(path)
        except FileNotFoundError:
            raise
        except (OSError, ValueError) as exc:
            raise MediaReadError.from_exception(path, exc) from exc

        identity = local_image_identity(source, info)
        profile = profile or self.thumbnail_profile
        item = self._cache_item_key(path)
        result = self._thumbnails.resolve_thumbnail(
            identity, profile, lambda: self._render_thumbnail(path, source, info.st_size, profile),
            read_disk, path=item, current=current,
        )
        if result.image.dimensions and current():
            self._dimensions[item] = result.image.dimensions
        return result

    def _render_thumbnail(self, path: str, source: str, size: int, profile: ThumbnailProfile) -> ReducedImage:
        try:
            handle = open(source, "rb")
        except FileNotFoundError:
            raise
        except (OSError, ValueError) as exc:
            raise MediaReadError.from_exception(path, exc) from exc

        try:
            with handle:
                thumb, dims = make_webp_thumbnail(
                    handle, thumb_size=profile.size, thumb_quality=profile.quality,
                )
        except (OSError, ValueError, Image.DecompressionBombError) as exc:
            raise MediaDecodeError.from_exception(path, exc) from exc

        return ReducedImage(thumb, dims, size)

    def get_or_build_thumbnail(self, path: str) -> bytes:
        return self.resolve_thumbnail(path).image.data

    def get_cached_thumbnail(self, path: str) -> bytes | None:
        image = self._thumbnails.get(self.thumbnail_cache_key(path), path=self._cache_item_key(path))
        return image.data if image is not None else None

    def thumbnail_cache_key(self, path: str) -> str | None:
        try:
            source = self._abs_path(path)
            return self.thumbnail_profile.key(local_image_identity(source, os.stat(source)))
        except (OSError, ValueError):
            return None

    def resolve_local_file_path(self, path: str) -> str | None:
        try:
            return self._abs_path(self.get_source_path(path))
        except (FileNotFoundError, ValueError):
            return None

    @staticmethod
    def guess_mime(name: str) -> ImageMime:
        return guess_image_mime(name)
