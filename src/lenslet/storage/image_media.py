from __future__ import annotations

import os
import struct
from functools import lru_cache
from io import BytesIO
from typing import TYPE_CHECKING, BinaryIO, Literal

if TYPE_CHECKING:
    from PIL.Image import Image as PILImage

DEFAULT_THUMB_SIZE = 384
DEFAULT_THUMB_QUALITY = 70
THUMBNAIL_RENDER_VERSION = 4  # Orientation, transparency and RGB profile corrections.
_WEBP_MAX_EDGE = 16_383
_EXIF_PROBE_BYTES = 65_536
_MAX_RGB_PROFILE_BYTES = 64 * 1024

ImageMime = Literal["image/webp", "image/jpeg", "image/png"]


def local_image_identity(path: str, stat: os.stat_result) -> str:
    # Originals and thumbnails must agree after an atomic replacement, even
    # when both files have the same modification time and length.
    return repr((
        path, stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns,
    ))


def _exif_orientation(data: bytes | None) -> int:
    if not data:
        return 1
    from PIL import ExifTags, Image

    try:
        tags = Image.Exif()
        tags.load(data)
        value = tags.get(ExifTags.Base.Orientation)
    except (OSError, SyntaxError, TypeError, ValueError, struct.error):
        # Broken optional metadata must not make a readable photo disappear.
        return 1
    return value if isinstance(value, int) and 1 <= value <= 8 else 1


def _display_orientation(image: PILImage) -> int:
    # Match browser rendering of the original. Chromium does not rotate WebP.
    if image.format not in ("JPEG", "PNG"):
        return 1
    return _exif_orientation(image.info.get("exif"))


def _display_size(width: int, height: int, orientation: int) -> tuple[int, int]:
    return (height, width) if orientation >= 5 else (width, height)


def image_display_dimensions(image: PILImage) -> tuple[int, int]:
    return _display_size(image.width, image.height, _display_orientation(image))


def _oriented_copy(image: PILImage, orientation: int) -> PILImage:
    if orientation == 1:
        return image.copy()
    from PIL.Image import Transpose

    # Only the pixels are needed. Rewriting unrelated EXIF fields can fail
    # on an otherwise readable photo with a damaged camera metadata block.
    operation = {
        2: Transpose.FLIP_LEFT_RIGHT,
        3: Transpose.ROTATE_180,
        4: Transpose.FLIP_TOP_BOTTOM,
        5: Transpose.TRANSPOSE,
        6: Transpose.ROTATE_270,
        7: Transpose.TRANSVERSE,
        8: Transpose.ROTATE_90,
    }[orientation]
    result = image.transpose(operation)
    result.info.pop("exif", None)
    return result


@lru_cache(maxsize=8)
def _needs_rgb_conversion(profile: bytes) -> bool:
    # Cameras embed the same profile in many photos. Check its neutral and
    # primary ramps once so ordinary sRGB photos skip a full pixel transform.
    # Cache only the decision, keeping mutable transforms local to each worker.
    from PIL import Image, ImageCms

    source = ImageCms.ImageCmsProfile(BytesIO(profile))
    if source.profile.xcolor_space.strip() != "RGB" or not source.profile.is_matrix_shaper:
        return False
    ramp = Image.new("RGB", (4, 256))
    ramp.putdata([
        pixel for v in range(256) for pixel in ((v, v, v), (v, 0, 0), (0, v, 0), (0, 0, v))
    ])
    original = ramp.tobytes()
    ImageCms.profileToProfile(ramp, source, ImageCms.createProfile("sRGB"), inPlace=True)
    return any(abs(a - b) > 1 for a, b in zip(original, ramp.tobytes()))


def _display_color(image: PILImage, *, source_mode: str) -> PILImage:
    """Normalize a detached export or reduced thumbnail to its output color space."""
    profile = image.info.get("icc_profile")
    if (
        source_mode not in ("P", "RGB", "RGBA")
        or not isinstance(profile, bytes)
        or not 128 <= len(profile) <= _MAX_RGB_PROFILE_BYTES
        or int.from_bytes(profile[:4], "big") != len(profile)
    ):
        return image
    from PIL import ImageCms

    try:
        if _needs_rgb_conversion(profile):
            mode = "RGBA" if image.has_transparency_data else "RGB"
            if image.mode != mode:
                image = image.convert(mode)
            ImageCms.profileToProfile(image, BytesIO(profile), ImageCms.createProfile("sRGB"), inPlace=True)
    except (ImportError, OSError, ValueError, ImageCms.PyCMSError):
        # Optional LittleCMS support and damaged profiles must not block display.
        pass
    return image


def copy_image_for_display(image: PILImage) -> PILImage:
    """Detach a full-resolution image with the orientation and color of its preview."""
    detached = _oriented_copy(image, _display_orientation(image))
    return _display_color(detached, source_mode=image.mode)


def guess_image_mime(name: str) -> ImageMime:
    if len(name) >= 5 and name[-5:].lower() == ".webp":
        return "image/webp"
    if len(name) >= 4 and name[-4:].lower() == ".png":
        return "image/png"
    return "image/jpeg"


def normalize_image_mime(value: object, fallback_name: str) -> ImageMime:
    normalized = str(value or "").strip().lower()
    if normalized in {"image/webp", "webp"}:
        return "image/webp"
    if normalized in {"image/png", "png"}:
        return "image/png"
    if normalized in {"image/jpeg", "image/jpg", "jpeg", "jpg"}:
        return "image/jpeg"
    return guess_image_mime(fallback_name)


def _kind_from_extension(ext: str | None) -> str | None:
    if ext in ("jpg", "jpeg"):
        return "jpeg"
    if ext == "png":
        return "png"
    if ext == "webp":
        return "webp"
    return None


def _kind_from_header(data: bytes) -> str | None:
    if data.startswith(b"\xff\xd8"):
        return "jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "webp"
    return None


def read_dimensions_from_bytes(data: bytes, ext: str | None) -> tuple[int, int] | None:
    if not data:
        return None

    kind = _kind_from_extension(ext) or _kind_from_header(data)
    if kind is None:
        return None

    try:
        buf = BytesIO(data)
        if kind == "jpeg":
            return read_jpeg_dimensions(buf)
        if kind == "png":
            return read_png_dimensions(buf)
        if kind == "webp":
            return read_webp_dimensions(buf)
    except Exception:
        return None
    return None


def read_dimensions_fast(filepath: str) -> tuple[int, int] | None:
    try:
        with open(filepath, "rb") as handle:
            # Table sources can be extensionless or use a different extension
            # from the logical filename. Each reader seeks back to the start.
            kind = _kind_from_header(handle.read(12))
            if kind == "jpeg":
                return read_jpeg_dimensions(handle)
            if kind == "png":
                return read_png_dimensions(handle)
            if kind == "webp":
                return read_webp_dimensions(handle)
    except Exception:
        return None
    return None


def _thumbnail_dimensions(width: int, height: int, thumb_size: int) -> tuple[int, int]:
    short, long = sorted((width, height))
    target_short = min(short, max(1, thumb_size))
    target_long = long * target_short // short
    # Very wide panoramas can exceed the WebP encoder limit even after resizing.
    if target_long > _WEBP_MAX_EDGE:
        target_long = _WEBP_MAX_EDGE
        target_short = max(1, short * target_long // long)
    if width < height:
        return target_short, target_long
    return target_long, target_short


def make_webp_thumbnail(
    img_bytes: bytes,
    *,
    thumb_size: int,
    thumb_quality: int,
) -> tuple[bytes, tuple[int, int] | None]:
    from PIL import Image

    with Image.open(BytesIO(img_bytes)) as image:
        width, height = image.size
        source_mode = image.mode
        orientation = _display_orientation(image)
        target = _thumbnail_dimensions(width, height, thumb_size)
        box = None
        if image.format == "JPEG" and min(width, height) >= 4 * min(target):
            # Decode at least twice the final size before Lanczos filtering.
            # The decoder's fractional crop keeps odd-sized originals aligned.
            draft = image.draft(None, (target[0] * 2, target[1] * 2))
            if draft is not None:
                box = draft[1]
        mode = "RGBA" if image.has_transparency_data else "RGB"
        if image.mode != mode:
            image = image.convert(mode)
        if target != image.size:
            image = image.resize(target, Image.Resampling.LANCZOS, box=box)
        image = _display_color(image, source_mode=source_mode)
        if orientation != 1:
            image = _oriented_copy(image, orientation)
        output = BytesIO()
        image.save(output, format="WEBP", quality=thumb_quality, method=4)
        return output.getvalue(), _display_size(width, height, orientation)


def read_jpeg_dimensions(handle: BinaryIO) -> tuple[int, int] | None:
    handle.seek(0)
    if handle.read(2) != b"\xff\xd8":
        return None

    # APP1 can follow the frame header. Stop at the first scan, or earlier
    # once both pieces are known. A partial header can still give a size.
    dimensions = None
    orientation = None
    while len(header := handle.read(4)) == 4:
        prefix, marker, length = struct.unpack(">BBH", header)
        if prefix != 0xFF or marker in (0xD9, 0xDA) or length < 2:
            break
        if marker == 0xE1:
            data = handle.read(length - 2)
            if data.startswith(b"Exif\0\0"):
                orientation = _exif_orientation(data)
        elif 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            if length < 7:
                break
            h, w = struct.unpack(">xHH", handle.read(5))
            dimensions = w, h
            if orientation is None:
                handle.seek(length - 7, 1)
        else:
            handle.seek(length - 2, 1)
        if dimensions and orientation is not None:
            return _display_size(*dimensions, orientation)
    return dimensions


def read_png_dimensions(handle: BinaryIO) -> tuple[int, int] | None:
    handle.seek(0)
    if handle.read(8) != b"\x89PNG\r\n\x1a\n":
        return None
    handle.read(4)
    if handle.read(4) != b"IHDR":
        return None
    w, h = struct.unpack(">II", handle.read(8))
    handle.read(9)  # Remaining IHDR fields and CRC
    while len(chunk := handle.read(8)) == 8:
        length, kind = struct.unpack(">I4s", chunk)
        if kind in (b"IDAT", b"IEND"):
            break
        if kind == b"eXIf":
            data = handle.read(min(length, _EXIF_PROBE_BYTES))
            return _display_size(w, h, _exif_orientation(data))
        handle.seek(length + 4, 1)
    return w, h


def read_webp_dimensions(handle: BinaryIO) -> tuple[int, int] | None:
    handle.seek(0)
    if handle.read(4) != b"RIFF":
        return None
    handle.read(4)
    if handle.read(4) != b"WEBP":
        return None
    chunk = handle.read(4)
    if chunk == b"VP8 ":
        handle.read(4)
        handle.read(3)
        if handle.read(3) != b"\x9d\x01\x2a":
            return None
        data = handle.read(4)
        w = (data[0] | (data[1] << 8)) & 0x3FFF
        h = (data[2] | (data[3] << 8)) & 0x3FFF
        return w, h
    if chunk == b"VP8L":
        handle.read(4)
        if handle.read(1) != b"\x2f":
            return None
        data = struct.unpack("<I", handle.read(4))[0]
        w = (data & 0x3FFF) + 1
        h = ((data >> 14) & 0x3FFF) + 1
        return w, h
    if chunk == b"VP8X":
        handle.read(4)
        handle.read(4)
        data = handle.read(6)
        w = (data[0] | (data[1] << 8) | (data[2] << 16)) + 1
        h = (data[3] | (data[4] << 8) | (data[5] << 16)) + 1
        return w, h
    return None
