from __future__ import annotations

import asyncio
from io import BytesIO
from pathlib import Path

import httpx
import pytest
from PIL import ExifTags, Image

from lenslet.server import create_app


@pytest.mark.parametrize("damaged_interop_ifd", [False, True])
def test_gallery_and_comparison_exports_use_the_same_oriented_pixels(
    tmp_path: Path, damaged_interop_ifd: bool,
) -> None:
    photo = Image.new("RGB", (76, 128), "red")
    photo.paste("blue", (0, 64, 76, 128))
    sources = {}
    for name, orientation in (("right.jpg", 6), ("left.png", 8)):
        exif = Image.Exif()
        exif[ExifTags.Base.Orientation] = orientation
        if damaged_interop_ifd and name.endswith(".jpg"):
            # The orientation is intact, but the camera's Interop IFD pointer
            # was mislabeled as UNDEFINED (7) instead of LONG (4).
            exif[ExifTags.IFD.Interop] = {1: "R98"}
            encoded = exif.tobytes().replace(b"\xa0\x05\x00\x04", b"\xa0\x05\x00\x07")
        else:
            encoded = exif.tobytes()
        path = tmp_path / name
        photo.save(path, quality=95, exif=encoded)
        sources[f"/{name}"] = path.read_bytes()
    # Rotating the horizontal halves in opposite directions puts blue on
    # the left in the first picture and red on the left in the second.
    left_colors = [(0, 0, 255), (255, 0, 0)]
    app = create_app(str(tmp_path))

    async def check() -> None:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test",
        ) as client:
            folder = await client.get("/folders", params={"path": "/"})
            items = folder.json()["items"]
            assert [(item["width"], item["height"]) for item in items] == [(128, 76)] * 2
            for path, color in zip(sources, left_colors, strict=True):
                thumb = await client.get("/thumb", params={"path": path})
                thumb.raise_for_status()
                with Image.open(BytesIO(thumb.content)) as decoded:
                    assert decoded.size == (128, 76)
                    assert decoded.getpixel((32, 38)) == pytest.approx(color, abs=8)
                original = await client.get("/file", params={"path": path})
                assert original.content == sources[path]

            for fmt in ("png", "gif"):
                response = await client.post("/export-comparison", json={
                    "v": 2, "paths": list(sources), "labels": ["Right", "Left"], "output_format": fmt,
                })
                response.raise_for_status()
                with Image.open(BytesIO(response.content)) as exported:
                    assert exported.width == (256 if fmt == "png" else 128)
                    for i, color in enumerate(left_colors):
                        if fmt == "gif":
                            exported.seek(i)
                        x = 32 + (i * 128 if fmt == "png" else 0)
                        pixel = exported.convert("RGB").getpixel((x, exported.height - 38))
                        assert pixel == pytest.approx(color, abs=8)

    asyncio.run(check())
