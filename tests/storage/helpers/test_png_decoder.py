"""The optional decoder must preserve Lenslet's display recipe and its fallbacks."""
from __future__ import annotations

import random
import struct
import zlib
from io import BytesIO
from pathlib import Path

import pytest
from PIL import Image, PngImagePlugin

from lenslet.storage import image_media, png_decoder
from lenslet.storage.image_header import HeaderCapture


def _sample(**options: object) -> bytes:
    # Both edges leave a partial box at reduction factors 2, 3, 4 and 5.
    size = (853, 541)
    source = Image.frombytes("RGB", size, random.Random(33).randbytes(3 * size[0] * size[1]))
    text = PngImagePlugin.PngInfo()
    text.add_text("Comment", "Review note")
    exif = Image.Exif()
    exif[274] = 6
    buffer = BytesIO()
    source.save(buffer, format="PNG", pnginfo=text, exif=exif, **options)
    return buffer.getvalue()


def test_declined_png_returns_the_original_stream_to_pillow(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = tmp_path / "photo.png"
    path.write_bytes(_sample())
    calls: list[int] = []

    def reject(data: bytes, size: tuple[int, int], factor: int) -> bytes:
        calls.append(factor)
        raise ValueError("Unsupported")

    def thumbnail() -> tuple[bytes, tuple[int, int] | None]:
        with path.open("rb") as stream:
            return image_media.make_webp_thumbnail(stream, thumb_size=70, thumb_quality=70)

    monkeypatch.setattr(png_decoder, "decode_rgb8", None)
    expected = thumbnail()
    monkeypatch.setattr(png_decoder, "decode_rgb8", reject)
    assert thumbnail() == expected
    assert calls == [3]
    path.write_bytes(_sample(transparency=(1, 2, 3)))
    thumbnail()
    assert calls == [3]


def test_native_png_matches_encoded_photos_and_headers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    native = pytest.importorskip("lenslet_native")
    data = _sample()
    path = tmp_path / "photo.png"
    path.write_bytes(data)
    factors: list[int] = []

    def decode(raw: bytes, size: tuple[int, int], factor: int) -> bytes:
        result = native.decode_rgb8(raw, size, factor)
        factors.append(factor)
        return result

    def render(enabled: bool) -> list[object]:
        monkeypatch.setattr(png_decoder, "decode_rgb8", decode if enabled else None)
        header = HeaderCapture(1)
        outputs: list[object] = []
        with path.open("rb") as stream:
            outputs.append(image_media.make_preview(stream, source_size=len(data), capture=header))
        assert header.header and header.header.png_text
        outputs.append(header.header)
        for edge in (99, 70, 53, 43):
            outputs.append(image_media.make_webp_thumbnail(data, thumb_size=edge, thumb_quality=70))
        return outputs

    assert render(False) == render(True)
    assert factors == [1, 2, 3, 4, 5]

    # A valid text entry after IDAT is interpreted by Pillow at load time.
    # Bypassing it could change the color profile or skip a text limit.
    text = b"tEXtComment\0late"
    chunk = struct.pack(">I", len(text) - 4) + text + struct.pack(">I", zlib.crc32(text))
    late = data[:-12] + chunk + data[-12:]
    with pytest.raises(ValueError):
        native.decode_rgb8(late, (853, 541))
    with pytest.raises(ValueError):
        native.decode_rgb8(data, (1, 1))
