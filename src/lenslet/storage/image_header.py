"""Small, detached metadata from an original opened for display."""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
from io import BytesIO
import struct
from sys import getsizeof
from typing import TYPE_CHECKING, Any, BinaryIO

if TYPE_CHECKING:
    from PIL.Image import Image


_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
_HEADER_BYTES = 64 * 1024
PngTextChunk = tuple[bytes, bytes]


def has_complete_jpeg_header(data: bytes) -> bool:
    """Require the entire header through the start of scan, not just the dimensions."""
    from PIL import Image

    # Use the Inspector's decoder. APP1, XMP and comments may follow the
    # frame marker, and a JPEG filename can point at a different format.
    try:
        with Image.open(BytesIO(data), formats=("JPEG",)) as image:
            return image.format == "JPEG"
    except (OSError, ValueError, SyntaxError, IndexError, struct.error, Image.DecompressionBombError):
        return False


def png_text_chunks(
    source: BinaryIO, *, end: int | None = None, budget: int | None = None,
) -> Iterator[PngTextChunk]:
    """Read all text, including duplicates and chunks after the last IDAT."""
    if end is None:
        end = source.seek(0, 2)
    source.seek(0)
    if source.read(8) != _PNG_SIGNATURE:
        raise ValueError("Not a PNG file.")
    offset = 8
    while offset + 8 <= end:
        if budget is not None:
            # Limit both the scan and the retained text on the display path.
            budget -= 8
            if budget < 0:
                raise ValueError("too many PNG chunks")
        source.seek(offset)
        length, kind = struct.unpack(">I4s", source.read(8))
        offset += length + 12  # Header, payload and CRC
        if offset > end or kind == b"IEND":
            break
        if kind in (b"tEXt", b"zTXt", b"iTXt"):
            if budget is not None:
                budget -= length + 128
                if budget < 0:
                    raise ValueError("too much PNG text")
            yield kind, source.read(length)


def _value_size(value: Any) -> int:
    # Keep only immutable values. A Pillow object can reference its entire input.
    if type(value) in (bytes, str, int, float, bool, type(None)):
        return getsizeof(value)
    if type(value) is tuple and len(value) <= 32:
        return getsizeof(value) + sum(_value_size(part) for part in value)
    raise ValueError("unsupported image header field")


@dataclass(frozen=True, slots=True)
class ImageHeader:
    format: str
    info: dict[str, Any]
    png_text: tuple[PngTextChunk, ...]


@dataclass(slots=True)
class HeaderCapture:
    """A single transfer's optional header. Never holds the image or stream."""

    expires: float
    header: ImageHeader | None = None

    def remember(self, image: Image, source: BinaryIO) -> None:
        if self.header or image.format not in ("JPEG", "PNG", "WEBP") or len(image.info) > 128:
            return
        try:
            info = {}
            budget = _HEADER_BYTES
            for key, value in image.info.items():
                # Strip the auxiliary language attributes of Pillow's iTXt
                # strings. These are preserved in the raw text chunks below.
                if isinstance(value, str) and type(value) is not str:
                    if len(value) > budget:
                        return
                    value = str(value)
                budget -= _value_size(key) + _value_size(value) + 64
                if budget < 0:
                    return
                info[key] = value
            chunks: tuple[PngTextChunk, ...] = ()
            if image.format == "PNG":
                position = source.tell()
                try:
                    chunks = tuple(png_text_chunks(source, budget=budget))
                finally:
                    source.seek(position)
            self.header = ImageHeader(image.format.lower(), info, chunks)
        except (TypeError, ValueError, OSError, struct.error):
            # The Inspector will read this original normally if requested.
            return
