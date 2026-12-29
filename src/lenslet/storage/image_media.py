from __future__ import annotations

import os
import struct
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from functools import lru_cache
from io import BufferedReader, BytesIO
from math import ceil
from threading import BoundedSemaphore, local
from typing import TYPE_CHECKING, BinaryIO, Literal

from .png_decoder import decode_for_resize

if TYPE_CHECKING:
    from PIL.Image import Image as PILImage
    from .image_header import HeaderCapture

DEFAULT_THUMB_SIZE = 384
DEFAULT_THUMB_QUALITY = 70
DEFAULT_THUMB_CACHE_MIB = 200
PREVIEW_MAX_EDGE = 2048
THUMBNAIL_RENDER_VERSION = 6  # Scaled decoding, staged reduction and checksummed disk records.
_THUMBNAIL_REDUCING_GAP = 2.5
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


def _display_grayscale(image: PILImage) -> PILImage:
    """Keep the high byte of a 16-bit PNG, matching browser display."""
    if not image.mode.startswith("I;16"):
        return image
    from PIL import Image

    transparent = image.info.get("transparency")
    if image.mode != "I;16":
        # Pillow's point transform accepts I;16 and I. Decode other byte
        # orders explicitly before scaling, since direct RGB conversion clips.
        raw_mode = "I;16" if image.mode == "I;16L" else image.mode
        image = Image.frombytes("I", image.size, image.tobytes(), "raw", raw_mode)
    gray = image.point(lambda sample: sample / 256).convert("L")
    gray.info.pop("transparency", None)
    if isinstance(transparent, int) and 0 <= transparent < 65536:
        # Match the original sample before quantization. Adjacent shades may
        # have the same display value but different opacity.
        alpha = bytearray([255]) * 65536
        alpha[transparent] = 0
        gray.putalpha(image.convert("I").point(alpha, "L"))
    return gray


def copy_image_for_display(image: PILImage) -> PILImage:
    """Detach a full-resolution image with the orientation and color of its preview."""
    detached = _oriented_copy(image, _display_orientation(image))
    return _display_color(_display_grayscale(detached), source_mode=image.mode)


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


def read_dimensions_from_bytes(
    data: bytes, ext: str | None, *, require_complete_header: bool = False,
) -> tuple[int, int] | None:
    if not data:
        return None

    # Content negotiation can serve WebP at a JPEG URL or under a row alias.
    kind = _kind_from_header(data) or _kind_from_extension(ext)
    if kind is None:
        return None

    try:
        buf = BytesIO(data)
        if kind == "jpeg":
            return read_jpeg_dimensions(buf, require_complete_header=require_complete_header)
        if kind == "png":
            return read_png_dimensions(buf, require_complete_header=require_complete_header)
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


def _resize_preview(
    image: PILImage, target: tuple[int, int], box: tuple[float, float, float, float] | None,
) -> PILImage:
    from PIL import Image

    if image.has_transparency_data:
        if image.mode != "RGBA":
            image = image.convert("RGBA")
        # Editors often save opaque photos with an unused alpha channel.
        if image.getchannel("A").getextrema() == (255, 255):
            image = image.convert("RGB")
    elif image.mode not in ("L", "RGB"):
        image = image.convert("RGB")
    if image.size == target:
        return image

    width, height = target
    # Two previews can run together. Use at most half the cores per photo,
    # and avoid worker overhead for small images.
    bands = min(3, (os.cpu_count() or 1) // 2, image.width * image.height // 3_000_000, height)
    if bands < 2 or image.mode == "RGBA":
        return image.resize(target, Image.Resampling.LANCZOS, box=box)

    # Decode once. Each output band samples the full, read-only input so
    # the Lanczos filter keeps its neighbors across the join.
    image.load()
    left, top, right, bottom = box or (0, 0, image.width, image.height)

    def resize_band(index: int) -> PILImage:
        start, end = height * index // bands, height * (index + 1) // bands
        y0 = top + (bottom - top) * start / height
        y1 = top + (bottom - top) * end / height
        return image.resize((width, end - start), Image.Resampling.LANCZOS, box=(left, y0, right, y1))

    result = Image.new(image.mode, target)
    result.info.update(image.info)
    with ThreadPoolExecutor(max_workers=bands - 1, thread_name_prefix="lenslet-resize") as pool:
        rest = [pool.submit(resize_band, i) for i in range(1, bands)]
        result.paste(resize_band(0))
        for i, band in enumerate(rest, start=1):
            result.paste(band.result(), (0, height * i // bands))
    return result


class _ThumbnailSlot(local):
    """A worker holds one source slot until it finishes or identifies a small local JPEG."""

    _held: BoundedSemaphore | None = None

    @contextmanager
    def reserve(self, slots: BoundedSemaphore | None) -> Iterator[None]:
        if slots is not None:
            slots.acquire()
        self._held = slots
        try:
            yield
        finally:
            self.release()

    def release(self) -> None:
        if self._held is not None:
            self._held.release()
            self._held = None


thumbnail_slot = _ThumbnailSlot()


def _resize_thumbnail(
    image: PILImage, target: tuple[int, int], box: tuple[float, float, float, float] | None,
) -> PILImage:
    from PIL import Image

    # Expand grayscale only after shrinking. Keyed transparency and palettes
    # need their actual colors and alpha before any samples are combined.
    mode, gray = ("RGBA", "LA") if image.has_transparency_data else ("RGB", "L")
    if image.mode not in (mode, gray):
        image = image.convert(mode)
    if image.size != target:
        # Pillow drops reducing_gap during automatic premultiplication.
        # Do it explicitly so transparent originals get the same fast first
        # pass as opaque ones, without leaking colors from invisible pixels.
        original = image.mode
        if original in ("RGBA", "LA"):
            image = image.convert("RGBa" if original == "RGBA" else "La")
        image = image.resize(
            target, Image.Resampling.LANCZOS, box=box, reducing_gap=_THUMBNAIL_REDUCING_GAP,
        )
        if image.mode != original:
            image = image.convert(original)
    return image if image.mode == mode else image.convert(mode)


def _reduce_for_display(
    image: PILImage, target: tuple[int, int], *, thumbnail_source: BinaryIO | None = None,
) -> tuple[PILImage, tuple[int, int]]:
    """Reduce before rotating or correcting color, retaining the original display size."""
    from PIL import Image

    thumbnail = thumbnail_source is not None
    width, height = image.size
    source_mode = image.mode
    orientation = _display_orientation(image)
    box = None
    if image.format == "JPEG" and min(width, height) >= 2 * min(target):
        # Keep some headroom for final filtering, but let the JPEG decoder
        # skip the larger DCT scales when building a gallery thumbnail.
        # The fractional crop keeps odd-sized originals aligned.
        w, h = target
        minimum = (ceil(w * 1.25), ceil(h * 1.25)) if thumbnail else (2 * w, 2 * h)
        draft = image.draft(None, minimum)
        if draft is not None:
            box = draft[1]
    elif image.format == "PNG":
        image, box = decode_for_resize(
            image, target, reducing_gap=_THUMBNAIL_REDUCING_GAP if thumbnail else None,
        )
    # Judge the actual raster after draft reduction. Progressive JPEGs can
    # retain full-size coefficient buffers and remote reads retain their body.
    if (
        isinstance(thumbnail_source, BufferedReader) and image.format == "JPEG"
        and image.mode in ("RGB", "L") and not image.info.get("progressive")
        and image.width * image.height <= 1024 * 1024
    ):
        thumbnail_slot.release()
    resize = _resize_thumbnail if thumbnail else _resize_preview
    image = resize(_display_grayscale(image), target, box)
    image = _display_color(image, source_mode=source_mode)
    if orientation != 1:
        image = _oriented_copy(image, orientation)
    return image, _display_size(width, height, orientation)


def _preview_dimensions(size: tuple[int, int], edge: int) -> tuple[int, int]:
    scale = min(1.0, edge / max(size))
    return max(1, round(size[0] * scale)), max(1, round(size[1] * scale))


def make_preview(
    source: BinaryIO, *, source_size: int, edge: int = PREVIEW_MAX_EDGE,
    capture: HeaderCapture | None = None,
) -> tuple[bytes, ImageMime, tuple[int, int]]:
    """Encode a display copy without forwarding source metadata or original bytes."""
    from PIL import Image

    with Image.open(source, formats=("JPEG", "PNG", "WEBP")) as original:
        if Image.MAX_IMAGE_PIXELS and original.width * original.height > Image.MAX_IMAGE_PIXELS:
            raise Image.DecompressionBombError("preview source exceeds pixel limit")
        if capture:
            capture.remember(original, source)
        standard = _preview_dimensions(original.size, PREVIEW_MAX_EDGE)
        # A compact hint applies only to sources already being reduced.
        # Resampling a small diagram can blur text and increase its size.
        target = standard
        if edge < PREVIEW_MAX_EDGE and standard != original.size:
            target = _preview_dimensions(original.size, edge)
        image, dimensions = _reduce_for_display(original, target)
        image.load()
        image.info.clear()
        output = BytesIO()
        # Recognize text and line art at the standard two-bit threshold.
        # A smaller display copy must keep the same lossless color treatment.
        lossless = original.format == "PNG" and source_size * 4 <= standard[0] * standard[1]
        if lossless or image.mode == "RGBA":
            image.save(output, format="WEBP", quality=92, method=2, lossless=lossless)
            return output.getvalue(), "image/webp", dimensions
        # Preserve fine colored detail, including text and line art.
        image.save(output, format="JPEG", quality=95, subsampling=0)
        if output.tell() >= source_size:
            # A high-quality JPEG can grow an already compact photo. Try
            # WebP only in this case, without giving up any display pixels.
            compact = BytesIO()
            image.save(compact, format="WEBP", quality=86, method=2)
            if compact.tell() < output.tell():
                return compact.getvalue(), "image/webp", dimensions
        return output.getvalue(), "image/jpeg", dimensions


def make_webp_thumbnail(
    img_bytes: bytes | BinaryIO,
    *,
    thumb_size: int,
    thumb_quality: int,
    capture: HeaderCapture | None = None,
) -> tuple[bytes, tuple[int, int] | None]:
    from PIL import Image

    source = BytesIO(img_bytes) if isinstance(img_bytes, bytes) else img_bytes
    with Image.open(source) as image:
        if capture:
            capture.remember(image, source)
        target = _thumbnail_dimensions(image.width, image.height, thumb_size)
        image, dimensions = _reduce_for_display(image, target, thumbnail_source=source)
        output = BytesIO()
        image.save(output, format="WEBP", quality=thumb_quality, method=2)
        return output.getvalue(), dimensions


def read_jpeg_dimensions(
    handle: BinaryIO, *, require_complete_header: bool = False,
) -> tuple[int, int] | None:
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
            if require_complete_header and len(data) < length - 2:
                return None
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
    else:
        # A short range can end after the size but before a later APP1.
        if require_complete_header:
            return None
    return dimensions


def read_png_dimensions(
    handle: BinaryIO, *, require_complete_header: bool = False,
) -> tuple[int, int] | None:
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
            if require_complete_header and len(data) < length:
                return None
            return _display_size(w, h, _exif_orientation(data))
        handle.seek(length + 4, 1)
    else:
        if require_complete_header:
            return None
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
