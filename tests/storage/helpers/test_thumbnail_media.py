from __future__ import annotations

import os
import struct
from io import BytesIO
from pathlib import Path

import pytest
from PIL import Image, ImageCms, features

from lenslet.storage import image_media
from lenslet.storage.table import TableStorage, TableStorageOptions

_COLORS = {
    "r": (232, 53, 45),
    "g": (58, 183, 70),
    "b": (43, 61, 224),
    "y": (244, 222, 43),
}


def _plain_png(size: tuple[int, int]) -> bytes:
    output = BytesIO()
    Image.new("RGB", size, color=(10, 20, 30)).save(output, format="PNG")
    return output.getvalue()


@pytest.mark.parametrize(
    ("mode", "order"), [("I;16", "<"), ("I;16L", "<"), ("I;16B", ">"), ("I;16N", "=")],
)
def test_grayscale_display_preserves_byte_order_and_exact_transparency(mode: str, order: str) -> None:
    samples = (0, 255, 256, 16384, 32768, 32769, 49152, 65535)
    raw = struct.pack(f"{order}8H", *samples)
    image = Image.frombytes(mode, (8, 1), raw)
    image.info["transparency"] = 32768
    with image_media.copy_image_for_display(image) as displayed:
        assert displayed.getchannel("L").tobytes() == bytes(value >> 8 for value in samples)
        assert displayed.getchannel("A").tobytes() == bytes([255] * 4 + [0] + [255] * 3)
    assert image.tobytes() == raw


@pytest.mark.parametrize("mode", ["L", "I;16"])
def test_png_grid_and_viewer_keep_black_to_white_range(mode: str) -> None:
    ramp = bytes(range(256))
    row = ramp if mode == "L" else struct.pack("<256H", *(sample << 8 for sample in ramp))
    source = BytesIO()
    Image.frombytes(mode, (256, 256), row * 256).save(source, format="PNG")
    preview, _, _ = image_media.make_preview(source, source_size=source.tell())
    thumbnail, _ = image_media.make_webp_thumbnail(source.getvalue(), thumb_size=384, thumb_quality=70)
    for data, tolerance in [(preview, 0), (thumbnail, 3)]:
        with Image.open(BytesIO(data)) as decoded:
            samples = decoded.convert("L").crop((0, 128, 256, 129)).tobytes()
            assert max(abs(a - b) for a, b in zip(ramp, samples)) <= tolerance


@pytest.mark.parametrize(
    ("original", "expected"),
    [
        ((1070, 535), (768, 384)),
        ((535, 1070), (384, 768)),
        ((13, 7), (13, 7)),
        ((17_070, 400), (16_383, 383)),
    ],
)
def test_thumbnail_keeps_aspect_ratio_without_upscaling_or_overflow(
    original: tuple[int, int],
    expected: tuple[int, int],
) -> None:
    thumb, dimensions = image_media.make_webp_thumbnail(
        _plain_png(original),
        thumb_size=image_media.DEFAULT_THUMB_SIZE,
        thumb_quality=image_media.DEFAULT_THUMB_QUALITY,
    )
    assert dimensions == original
    with Image.open(BytesIO(thumb)) as decoded:
        assert decoded.format == "WEBP"
        assert decoded.mode == "RGB"
        assert decoded.size == expected


@pytest.mark.parametrize(
    ("mode", "fmt"),
    [("RGBA", "PNG"), ("RGBA", "WEBP"), ("LA", "PNG"), ("P", "PNG"), ("RGB", "PNG")],
)
def test_resized_thumbnail_preserves_transparent_pixels(mode: str, fmt: str) -> None:
    # Opaque red in a preview would expose the hidden RGB of the first stripe.
    # Odd dimensions exercise both the initial averaging and the final filter.
    photo = Image.new("RGBA", (393, 131), (255, 0, 0, 0))
    photo.paste((0, 255, 0, 128), (131, 0, 262, 131))
    photo.paste((0, 0, 255, 255), (262, 0, 393, 131))
    output = BytesIO()
    if mode == "RGB":
        photo.convert(mode).save(output, format=fmt, transparency=(255, 0, 0))
    else:
        photo.convert(mode).save(output, format=fmt)
    thumb, _ = image_media.make_webp_thumbnail(output.getvalue(), thumb_size=20, thumb_quality=70)
    with Image.open(BytesIO(thumb)) as decoded:
        assert decoded.size == (60, 20)
        alpha = decoded.getchannel("A")
        assert [alpha.getpixel((x, 10)) for x in (10, 30, 50)] == [
            0, 255 if mode == "RGB" else 128, 255,
        ]


@pytest.mark.skipif(not features.check_module("littlecms2"), reason="Pillow lacks color management")
@pytest.mark.parametrize(("mode", "fmt"), [("RGB", "JPEG"), ("RGBA", "PNG"), ("RGBA", "WEBP")])
def test_preview_and_export_apply_the_source_rgb_profile(mode: str, fmt: str) -> None:
    # Give a generated profile exchanged red and blue primaries. This makes
    # a dropped profile obvious without shipping a camera profile fixture.
    rgb = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    swapped = rgb.replace(b"rXYZ", b"temp").replace(b"bXYZ", b"rXYZ").replace(b"temp", b"bXYZ")
    photo = Image.new("RGBA", (160, 80), (222, 53, 77, 128)).convert(mode)
    encoded = BytesIO()
    photo.save(encoded, format=fmt, quality=97, lossless=True, icc_profile=swapped)
    expected = (77, 53, 222, 128 if mode == "RGBA" else 255)
    with Image.open(BytesIO(encoded.getvalue())) as source:
        with image_media.copy_image_for_display(source) as exported:
            assert exported.convert("RGBA").getpixel((80, 40)) == pytest.approx(expected, abs=2)
        assert source.info["icc_profile"] == swapped
        assert source.getpixel((80, 40))[0] > 200

    thumb, _ = image_media.make_webp_thumbnail(encoded.getvalue(), thumb_size=40, thumb_quality=70)
    with Image.open(BytesIO(thumb)) as preview:
        assert "icc_profile" not in preview.info
        assert preview.convert("RGBA").getpixel((40, 20)) == pytest.approx(expected, abs=4)


def test_unreadable_or_mismatched_profiles_leave_the_photo_visible() -> None:
    photo = Image.new("RGB", (64, 32), (31, 202, 121))
    profiles = [b"", b"truncated", (128).to_bytes(4, "big") + bytes(124)]
    if features.check_module("littlecms2"):
        profiles.append(ImageCms.ImageCmsProfile(ImageCms.createProfile("LAB")).tobytes())
        rgb = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
        profiles.append(rgb[:16] + b"\xffRGB" + rgb[20:])  # Invalid color space signature.
    for profile in profiles:
        encoded = BytesIO()
        photo.save(encoded, format="PNG", icc_profile=profile)
        thumb, _ = image_media.make_webp_thumbnail(encoded.getvalue(), thumb_size=16, thumb_quality=70)
        with Image.open(BytesIO(thumb)) as preview:
            assert preview.getpixel((16, 8)) == pytest.approx((31, 202, 121), abs=4)
        with Image.open(BytesIO(encoded.getvalue())) as source:
            assert image_media.copy_image_for_display(source).tobytes() == photo.tobytes()


@pytest.mark.parametrize("suffix", ["jpg", "png", "webp"])
def test_header_thumbnail_and_export_match_displayed_orientation(tmp_path: Path, suffix: str) -> None:
    # Odd sides exercise JPEG draft decoding and its fractional crop.
    image = Image.new("RGB", (263, 131))
    for i, color in enumerate(_COLORS.values()):
        x, y = i % 2 * 131, i // 2 * 65
        image.paste(color, (x, y, x + 132, y + 66))
    path = tmp_path / f"photo.{suffix}"
    # Top-left, top-right, bottom-left, bottom-right for orientations 1 through 8.
    corners = ("rgby", "gryb", "ybgr", "byrg", "rbgy", "bryg", "ygbr", "gyrb")

    def check_corners(decoded: Image.Image, expected: str) -> None:
        for i, key in enumerate(expected):
            x = decoded.width * (1 + 2 * (i % 2)) // 4
            y = decoded.height * (1 + 2 * (i // 2)) // 4
            assert decoded.getpixel((x, y)) == pytest.approx(_COLORS[key], abs=12)

    for orientation, expected in enumerate(corners, start=1):
        tags = Image.Exif()
        tags[274] = orientation
        image.save(path, quality=95, exif=tags)
        raw = path.read_bytes()
        if suffix == "webp":
            expected = corners[0]
        swapped = orientation >= 5 and suffix != "webp"
        display_size = (131, 263) if swapped else (263, 131)
        assert image_media.read_dimensions_fast(str(path)) == display_size
        assert image_media.read_dimensions_from_bytes(raw, suffix) == display_size
        with Image.open(path) as source:
            assert image_media.image_display_dimensions(source) == display_size
            with image_media.copy_image_for_display(source) as exported:
                assert exported.size == display_size
                check_corners(exported, expected)
            assert source.getexif()[274] == orientation

        thumb, dimensions = image_media.make_webp_thumbnail(raw, thumb_size=32, thumb_quality=70)
        assert dimensions == display_size
        with Image.open(BytesIO(thumb)) as decoded:
            assert decoded.size == ((32, 64) if swapped else (64, 32))
            assert not decoded.getexif()
            check_corners(decoded, expected)


@pytest.mark.parametrize("progressive", [False, True])
def test_jpeg_dimensions_include_exif_between_frame_and_scan(progressive: bool) -> None:
    output = BytesIO()
    tags = Image.Exif()
    tags[274] = 6
    Image.new("RGB", (73, 51)).save(output, format="JPEG", exif=tags, progressive=progressive)
    raw = output.getvalue()
    start = raw.index(b"\xff\xe1")
    end = start + 2 + int.from_bytes(raw[start + 2:start + 4], "big")
    scan = raw.index(b"\xff\xda")
    frame = raw[:start] + raw[end:scan]
    header = frame + raw[start:end]
    photo = header + raw[scan:]

    # A partial remote read can end after the frame, before the scan starts.
    assert image_media.read_dimensions_from_bytes(frame, "jpg") == (73, 51)
    assert image_media.read_dimensions_from_bytes(header, "jpg") == (51, 73)
    with Image.open(BytesIO(photo)) as image:
        assert image_media.read_dimensions_from_bytes(photo, "jpg") == image_media.image_display_dimensions(image)


def test_malformed_exif_does_not_hide_a_readable_jpeg() -> None:
    output = BytesIO()
    Image.new("RGB", (73, 51)).save(output, format="JPEG", exif=b"Exif\0\0bad")
    raw = output.getvalue()
    assert image_media.read_dimensions_from_bytes(raw, "jpg") == (73, 51)
    thumb, dims = image_media.make_webp_thumbnail(raw, thumb_size=32, thumb_quality=70)
    assert dims == (73, 51)
    assert image_media.read_dimensions_from_bytes(thumb, "webp") == (45, 32)


@pytest.mark.parametrize("delta_ns", [0, 700_000_000])
def test_local_thumbnail_tracks_replaced_photo_live_and_on_reload(
    tmp_path: Path,
    delta_ns: int,
) -> None:
    source = tmp_path / "photo.png"
    rows = [{"path": name, "source": source.name} for name in ("shot.png", "alias.png")]
    options = TableStorageOptions(
        root=str(tmp_path),
        source_column="source",
        path_column="path",
    )

    def load() -> TableStorage:
        return TableStorage(rows, options=options)

    stamp = 1_700_000_000_150_000_000
    Image.new("RGB", (31, 23), "red").save(source, compress_level=0)
    os.utime(source, ns=(stamp, stamp))
    size = source.stat().st_size
    storage = load()
    first = storage.thumbnail_cache_key("/shot.png")
    assert first is not None
    assert load().thumbnail_cache_key("/shot.png") == first
    red = storage.get_or_build_thumbnail("/shot.png")
    assert storage.get_cached_thumbnail("/shot.png") is red
    assert storage.get_cached_thumbnail("shot.png") is red
    assert storage.get_cached_thumbnail("alias.png") is red
    assert storage.get_dimensions("alias.png") == (31, 23)

    # A replacement can share the previous file's exact timestamp and size.
    replacement = tmp_path / "replacement.png"
    Image.new("RGB", (31, 23), "blue").save(replacement, compress_level=0)
    stamp += delta_ns
    os.utime(replacement, ns=(stamp, stamp))
    os.replace(replacement, source)
    assert source.stat().st_size == size
    assert load().thumbnail_cache_key("/shot.png") not in (None, first)
    assert storage.get_cached_thumbnail("/shot.png") is None
    assert storage.get_cached_thumbnail("/alias.png") is None
    with Image.open(BytesIO(storage.get_or_build_thumbnail("/shot.png"))) as decoded:
        assert decoded.getpixel((0, 0))[2] > 200
