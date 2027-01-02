"""Opt-in display decoder for original PNGs already opened by Pillow."""
from __future__ import annotations

import logging
import os
from io import BufferedReader, BytesIO
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from PIL import Image

# Resolve the optional module once at startup, before any image workers run.
decode_rgb8 = None
if os.getenv("LENSLET_NATIVE_PNG") == "1":
    try:
        from lenslet_native import decode_rgb8
    except ImportError:
        logging.getLogger(__name__).warning(
            "LENSLET_NATIVE_PNG is enabled but lenslet_native could not load. Using Pillow."
        )


def _content(source: object) -> bytes | None:
    if isinstance(source, BytesIO):
        return source.getvalue()
    if not isinstance(source, BufferedReader):
        return None
    position = source.tell()
    try:
        # Pillow also exposes 16-bit truecolor as RGB. Read IHDR before
        # pulling a potentially large, unsupported image into memory.
        source.seek(24)
        if source.read(5) != b"\x08\x02\x00\x00\x00":
            return None
        size = source.seek(0, 2)
        if size > 96_000_000:
            return None
        source.seek(0)
        return source.read(size)
    finally:
        source.seek(position)


def decode_for_resize(
    image: Image.Image, target: tuple[int, int], *, reducing_gap: float | None,
) -> tuple[Image.Image, tuple[float, float, float, float] | None]:
    """Return the original image and stream position if the decoder declines it."""
    w, h = image.size
    if (
        decode_rgb8 is None or image.format != "PNG" or image.mode != "RGB"
        or image.has_transparency_data or getattr(image, "is_animated", False)
        or image.info.get("interlace") or max(w, h) > 32_768 or w * h > 32_000_000
    ):
        return image, None

    # Mirror the integer box reduction that Pillow performs before Lanczos.
    # The fractional box below preserves incomplete edge pixels.
    factor = 1
    if reducing_gap:
        x, y = int(w / target[0] / reducing_gap), int(h / target[1] / reducing_gap)
        if x == y and 2 <= x <= 5:
            factor = x
    size = ((w + factor - 1) // factor, (h + factor - 1) // factor)
    if size[0] * size[1] > 12_000_000:
        return image, None
    from PIL import Image

    try:
        raw = _content(getattr(image, "fp", None))
        if raw is None:
            return image, None
        pixels = decode_rgb8(raw, image.size, factor)
        del raw  # Release the compressed copy before allocating a Pillow raster.
        decoded = Image.frombytes("RGB", size, pixels)
    except (OSError, ValueError, OverflowError):
        return image, None
    decoded.info.update(image.info)
    box = (0.0, 0.0, w / factor, h / factor) if factor > 1 else None
    return decoded, box
