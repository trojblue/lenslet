import asyncio
import io
import json
import re
import sys
from contextlib import AbstractAsyncContextManager
from pathlib import Path
from threading import Event

import httpx
import pytest
from PIL import Image, ImageDraw

import lenslet.web.export.annotation_fonts as annotation_fonts
import lenslet.web.export.rendering as render_mod
import lenslet.web.export.response as response_mod
from lenslet.server import TableAppOptions, create_app, create_app_from_table
from lenslet.storage.table import TableStorage
from lenslet.web.metadata import read_png_info
from lenslet.web.models import MAX_EXPORT_COMPARISON_PATHS_V2, MAX_EXPORT_COMPARISON_PATHS_V2_GIF
from tests.api.import_probe import run_import_probe
from tests.helpers import app_client


def _make_png(
    path: Path, *, size: tuple[int, int] = (12, 8),
    color: tuple[int, ...] = (64, 64, 64), mode: str = "RGB",
) -> None:
    image = Image.new(mode, size, color=color)
    image.save(path, format="PNG")


THREE_IMAGES = {
    "paths": ["/a.png", "/b.png", "/c.png"],
    "labels": ["Prompt A", "Prompt B", "Prompt C"],
}


def _export_payload(**overrides: object) -> dict[str, object]:
    return {
        "v": 2,
        "paths": ["/a.png", "/b.png"],
        "labels": ["Prompt A", "Prompt B"],
        "embed_metadata": True,
        "reverse_order": False,
        **overrides,
    }


def _gallery(root: Path) -> AbstractAsyncContextManager[httpx.AsyncClient]:
    return app_client(create_app(str(root)), base_url="http://testserver", lifespan=False)


async def _export(root: Path, **options: object) -> httpx.Response:
    async with _gallery(root) as client:
        return await client.post("/export-comparison", json=_export_payload(**options))


def _read_comparison_metadata(raw: bytes) -> dict | None:
    parsed = read_png_info(io.BytesIO(raw))
    for chunk in parsed.get("found_text_chunks", []):
        if chunk.get("keyword") == response_mod.EXPORT_COMPARISON_METADATA_KEY:
            text = chunk.get("text", "")
            return json.loads(text) if text else None
    return None


def _read_gif_comparison_metadata(raw: bytes) -> dict | None:
    with Image.open(io.BytesIO(raw)) as image:
        comment = image.info.get("comment")
    if isinstance(comment, bytes):
        comment = comment.decode("utf-8")
    return json.loads(comment) if isinstance(comment, str) and comment else None


@pytest.mark.anyio
async def test_export_comparison_success_with_embedded_metadata(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setitem(sys.modules, "unibox", None)
    _make_png(tmp_path / "a.png", size=(20, 10), color=(255, 0, 0))
    _make_png(tmp_path / "b.png", size=(12, 10), color=(0, 255, 0))

    response = await _export(tmp_path)

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("image/png")
    disposition = response.headers["content-disposition"]
    assert re.search(r'attachment; filename="comparison_\d{8}_\d{6}\.png"', disposition)

    with Image.open(io.BytesIO(response.content)) as exported:
        assert exported.width == 32
        assert exported.height > 10

    metadata_payload = _read_comparison_metadata(response.content)
    assert metadata_payload is not None
    assert metadata_payload["paths"] == ["/a.png", "/b.png"]
    assert metadata_payload["labels"] == ["Prompt A", "Prompt B"]
    assert metadata_payload["reversed"] is False


def test_export_comparison_publishes_modeled_openapi_contract(tmp_path: Path) -> None:
    schema = create_app(str(tmp_path)).openapi()
    route = schema["paths"]["/export-comparison"]["post"]
    body_schema = route["requestBody"]["content"]["application/json"]["schema"]

    assert body_schema["$ref"].endswith("/ExportComparisonRequest")
    assert set(route["responses"]["200"]["content"]) >= {"image/png", "image/gif"}
    assert route["responses"]["400"]["content"]["application/json"]["schema"]["$ref"].endswith("/ErrorResponse")
    assert route["responses"]["404"]["content"]["application/json"]["schema"]["$ref"].endswith("/ErrorResponse")


@pytest.mark.anyio
async def test_export_comparison_reverse_swaps_order_and_labels(tmp_path: Path) -> None:
    _make_png(tmp_path / "a.png", size=(12, 8), color=(100, 10, 10))
    _make_png(tmp_path / "b.png", size=(18, 8), color=(10, 10, 100))

    response = await _export(tmp_path, reverse_order=True, labels=["Left", "Right"])

    assert response.status_code == 200
    disposition = response.headers["content-disposition"]
    assert re.search(r'attachment; filename="comparison_reverse_\d{8}_\d{6}\.png"', disposition)

    metadata_payload = _read_comparison_metadata(response.content)
    assert metadata_payload is not None
    assert metadata_payload["paths"] == ["/b.png", "/a.png"]
    assert metadata_payload["labels"] == ["Right", "Left"]
    assert metadata_payload["reversed"] is True


@pytest.mark.parametrize("fmt", ["png", "gif"])
@pytest.mark.anyio
async def test_comparison_keeps_one_image_column_during_switch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fmt: str,
) -> None:
    red, blue = (255, 0, 0), (0, 0, 255)
    _make_png(tmp_path / "red.png", size=(80, 60), color=red)
    _make_png(tmp_path / "blue.png", size=(80, 60), color=blue)
    app = create_app_from_table(
        [
            {"path": "a.png", "original": "red.png", "alternate": "blue.png"},
            {"path": "b.png", "original": "blue.png", "alternate": "red.png"},
        ],
        options=TableAppOptions(
            base_dir=str(tmp_path), source_column="original", path_column="path",
            trusted_write_origins=("http://test",),
        ),
    )
    started, release = Event(), Event()
    read_bytes = TableStorage.read_bytes
    reads: list[str] = []

    def pause_first_read(storage: TableStorage, path: str) -> bytes:
        reads.append(path)
        data = read_bytes(storage, path)
        if not started.is_set():
            started.set()
            assert release.wait(timeout=10)
        return data

    monkeypatch.setattr(TableStorage, "read_bytes", pause_first_read)

    async with app_client(app, headers={"Origin": "http://test"}) as client:
        payload = _export_payload(output_format=fmt)
        pending = asyncio.create_task(client.post("/export-comparison", json=payload))
        try:
            assert await asyncio.to_thread(started.wait, 3)
            switch = await client.post("/table/source-column", json={"source_column": "alternate"})
            switch.raise_for_status()
            current = await client.post("/export-comparison", json=payload)
        finally:
            release.set()
            previous = await pending
        for response, colors in ((previous, (red, blue)), (current, (blue, red))):
            response.raise_for_status()
            with Image.open(io.BytesIO(response.content)) as image:
                for i, color in enumerate(colors):
                    if fmt == "gif":
                        image.seek(i)
                    x = 40 if fmt == "gif" else 40 + 80 * i
                    assert image.convert("RGB").getpixel((x, image.height - 30)) == color
    # Neither measuring the canvas nor encoding additional frames may refetch an original.
    assert sorted(reads) == ["/a.png", "/a.png", "/b.png", "/b.png"]


@pytest.mark.anyio
async def test_export_comparison_omits_metadata_when_disabled(tmp_path: Path) -> None:
    _make_png(tmp_path / "a.png")
    _make_png(tmp_path / "b.png")

    response = await _export(tmp_path, embed_metadata=False)

    assert response.status_code == 200
    assert _read_comparison_metadata(response.content) is None


@pytest.mark.anyio
@pytest.mark.parametrize("high_quality", [False, True], ids=["standard", "high-quality"])
async def test_export_comparison_gif_slideshow(tmp_path: Path, high_quality: bool) -> None:
    if high_quality:
        sizes = (4200, 1100), (900, 3600)
        limit = response_mod.MAX_EXPORT_GIF_LONG_SIDE_HIGH_QUALITY
        duration = response_mod.EXPORT_GIF_FRAME_DURATION_MS_HIGH_QUALITY
    else:
        sizes = (2400, 900), (800, 1600)
        limit = response_mod.MAX_EXPORT_GIF_LONG_SIDE
        duration = response_mod.EXPORT_GIF_FRAME_DURATION_MS
    _make_png(tmp_path / "a.png", size=sizes[0], color=(230, 80, 80))
    _make_png(tmp_path / "b.png", size=sizes[1], color=(70, 90, 240))

    options = {"high_quality_gif": True} if high_quality else {}
    response = await _export(tmp_path, output_format="gif", **options)
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("image/gif")
    disposition = response.headers["content-disposition"]
    assert re.search(r'attachment; filename="comparison_\d{8}_\d{6}\.gif"', disposition)
    assert len(response.content) <= response_mod.MAX_EXPORT_GIF_MAX_BYTES

    with Image.open(io.BytesIO(response.content)) as exported:
        assert exported.format == "GIF" and exported.is_animated
        assert exported.n_frames == 2
        assert max(exported.size) <= limit
        assert exported.info.get("duration") == duration
        if high_quality:
            # The 4200px-wide photo is scaled down, but its title must still be legible.
            title = exported.crop((0, 0, exported.width, 40)).convert("L")
            bounds = title.point(lambda value: 255 if value < 100 else 0).getbbox()
            assert bounds and bounds[3] - bounds[1] >= 8

    metadata = _read_gif_comparison_metadata(response.content)
    assert metadata is not None
    assert metadata["paths"] == ["/a.png", "/b.png"]
    assert metadata["labels"] == ["Prompt A", "Prompt B"]
    assert metadata["reversed"] is False
    assert metadata["output_format"] == "gif"
    assert metadata["gif_high_quality"] is high_quality
    assert metadata["gif_max_long_side"] == limit
    assert metadata["gif_frame_duration_ms"] == duration


@pytest.mark.anyio
async def test_export_comparison_gif_enforces_size_limit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _make_png(tmp_path / "a.png", size=(600, 600), color=(255, 0, 0))
    _make_png(tmp_path / "b.png", size=(600, 600), color=(0, 0, 255))

    monkeypatch.setattr(response_mod, "MAX_EXPORT_GIF_MAX_BYTES", 100)
    response = await _export(tmp_path, output_format="gif")

    assert response.status_code == 400
    payload = response.json()
    assert payload["error"] == "export_too_large"


@pytest.mark.anyio
@pytest.mark.parametrize("paths", [
    ["../../etc/passwd", "/b.png"],
    ["/a.png", "/missing.png"],
], ids=["outside-gallery", "missing-source"])
async def test_export_comparison_rejects_unavailable_paths(tmp_path: Path, paths: list[str]) -> None:
    _make_png(tmp_path / "a.png")
    _make_png(tmp_path / "b.png")
    response = await _export(tmp_path, paths=paths)
    assert response.status_code == 404
    assert response.json()["error"] == "file_not_found"


@pytest.mark.anyio
@pytest.mark.parametrize(("options", "message"), [
    ({"v": 1}, "v:"),
    ({"output_format": "mp4"}, "output_format"),
    (
        {**THREE_IMAGES, "labels": ["A", "B", "C", "D"]},
        "comparison export v2 accepts at most one label per path",
    ),
], ids=["v1", "unknown-format", "extra-label"])
async def test_export_comparison_rejects_invalid_options(
    tmp_path: Path, options: dict[str, object], message: str,
) -> None:
    for name in ("a.png", "b.png", "c.png"):
        _make_png(tmp_path / name)
    response = await _export(tmp_path, **options)
    assert response.status_code == 400
    assert response.json()["error"] == "invalid_request"
    assert message in response.json()["message"]


@pytest.mark.anyio
async def test_export_comparison_v2_supports_multi_path_exports(tmp_path: Path) -> None:
    _make_png(tmp_path / "a.png", size=(10, 8), color=(255, 0, 0))
    _make_png(tmp_path / "b.png", size=(14, 8), color=(0, 255, 0))
    _make_png(tmp_path / "c.png", size=(18, 8), color=(0, 0, 255))

    response = await _export(tmp_path, **THREE_IMAGES)

    assert response.status_code == 200
    with Image.open(io.BytesIO(response.content)) as exported:
        assert exported.width == 42
        assert exported.height > 8
        assert [exported.getpixel((x, exported.height - 4)) for x in (5, 17, 33)] == [
            (255, 0, 0), (0, 255, 0), (0, 0, 255),
        ]

    metadata_payload = _read_comparison_metadata(response.content)
    assert metadata_payload is not None
    assert metadata_payload["paths"] == ["/a.png", "/b.png", "/c.png"]
    assert metadata_payload["labels"] == ["Prompt A", "Prompt B", "Prompt C"]
    assert metadata_payload["reversed"] is False


@pytest.mark.anyio
async def test_export_comparison_v2_gif_supports_more_than_png_limit(tmp_path: Path) -> None:
    path_count = MAX_EXPORT_COMPARISON_PATHS_V2 + 1
    paths: list[str] = []
    labels: list[str] = []
    for idx in range(path_count):
        name = f"f{idx}.png"
        _make_png(tmp_path / name, size=(24, 12), color=(idx % 255, 80, 160))
        paths.append(f"/{name}")
        labels.append(f"Prompt {idx}")

    response = await _export(tmp_path, paths=paths, labels=labels, output_format="gif")

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("image/gif")
    with Image.open(io.BytesIO(response.content)) as exported:
        assert exported.format == "GIF"
        assert bool(getattr(exported, "is_animated", False))
        assert exported.n_frames == path_count
        for idx in range(path_count):
            exported.seek(idx)
            assert exported.convert("RGB").getpixel((12, exported.height - 6)) == (idx, 80, 160)


@pytest.mark.anyio
async def test_export_comparison_v2_rejects_invalid_path_count(tmp_path: Path) -> None:
    for name in ("a.png", "b.png", "c.png"):
        _make_png(tmp_path / name)
    limit = MAX_EXPORT_COMPARISON_PATHS_V2
    async with _gallery(tmp_path) as client:
        for count, message in ((1, "between 2 and"), (limit + 1, str(limit))):
            payload = _export_payload(paths=["/a.png"] * count, labels=THREE_IMAGES["labels"])
            response = await client.post("/export-comparison", json=payload)
            assert response.status_code == 400
            assert response.json()["error"] == "invalid_request"
            assert message in response.json()["message"]


@pytest.mark.anyio
async def test_export_comparison_v2_gif_rejects_path_count_above_gif_limit(tmp_path: Path) -> None:
    for idx in range(3):
        _make_png(tmp_path / f"{idx}.png")
    limit = MAX_EXPORT_COMPARISON_PATHS_V2_GIF
    response = await _export(
        tmp_path, output_format="gif", paths=["/0.png"] * (limit + 1), labels=THREE_IMAGES["labels"],
    )
    assert response.status_code == 400
    assert response.json()["error"] == "invalid_request"
    assert str(limit) in response.json()["message"]


@pytest.mark.parametrize("output_format", ["png", "gif"])
@pytest.mark.parametrize("truncated", [False, True])
@pytest.mark.anyio
async def test_export_comparison_returns_422_for_undecodable_source_payload(
    tmp_path: Path, output_format: str, truncated: bool,
) -> None:
    _make_png(tmp_path / "a.png")
    bad = tmp_path / "bad.png"
    # Preindex skips corrupt files. Make an indexed file undecodable so
    # this exercises export decoding, independently of missing-file handling.
    _make_png(bad)
    async with _gallery(tmp_path) as client:
        if truncated:
            # The header is complete enough to plan a layout. Pixel decoding must still fail.
            raw = bad.read_bytes()
            bad.write_bytes(raw[:raw.index(b"IDAT") + 8])
            with Image.open(bad) as header:
                assert header.size == (12, 8)
        else:
            bad.write_bytes(b"not-an-image")
        payload = _export_payload(paths=["/a.png", "/bad.png"], output_format=output_format)
        response = await client.post("/export-comparison", json=payload)

    assert response.status_code == 422
    assert response.json()["error"] == "unsupported_source_format"


@pytest.mark.anyio
async def test_export_comparison_sanitizes_labels_and_rejects_overlong_labels(tmp_path: Path) -> None:
    _make_png(tmp_path / "a.png")
    _make_png(tmp_path / "b.png")

    async with _gallery(tmp_path) as client:
        payload = _export_payload(labels=["\u0000  Prompt A\u0007  ", "Prompt B"])
        sanitized = await client.post("/export-comparison", json=payload)
        assert sanitized.status_code == 200
        meta = _read_comparison_metadata(sanitized.content)
        assert meta is not None
        assert meta["labels"] == ["Prompt A", "Prompt B"]

        payload = _export_payload(labels=["x" * 121, "ok"])
        too_long = await client.post("/export-comparison", json=payload)
        assert too_long.status_code == 400
        assert too_long.json()["error"] == "invalid_labels"


@pytest.mark.anyio
async def test_export_comparison_enforces_pixel_bounds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _make_png(tmp_path / "a.png", size=(20, 20), color=(10, 10, 10))
    _make_png(tmp_path / "b.png", size=(20, 20), color=(20, 20, 20))

    def unexpected_decode(_source: Image.Image) -> Image.Image:
        pytest.fail("Oversized source or stitched canvas should be rejected from the headers")

    async with _gallery(tmp_path) as client:
        async def assert_too_large() -> None:
            response = await client.post("/export-comparison", json=_export_payload())
            assert response.status_code == 400
            assert response.json()["error"] == "export_too_large"

        monkeypatch.setattr(response_mod, "copy_image_for_display", unexpected_decode)
        monkeypatch.setattr(response_mod, "MAX_EXPORT_SOURCE_PIXELS", 200)
        await assert_too_large()

        monkeypatch.setattr(response_mod, "MAX_EXPORT_SOURCE_PIXELS", 64_000_000)
        monkeypatch.setattr(response_mod, "MAX_EXPORT_STITCHED_PIXELS", 500)
        await assert_too_large()

        # Pillow can reject exceptionally large headers before our dimensions check.
        monkeypatch.setattr(Image, "MAX_IMAGE_PIXELS", 100)
        await assert_too_large()


def test_comparison_export_package_init_stays_narrow() -> None:
    run_import_probe(
        """
        import lenslet.web.export as package
        assert not hasattr(package, "export_comparison_response")
        assert "lenslet.web.export.response" not in sys.modules
        assert "PIL" not in sys.modules
        import lenslet.web.export.response
        """,
        "unibox",
    )


@pytest.mark.parametrize(("label", "width"), [("x" * 120, 16), ("file\nname.jpg", 320)])
def test_export_comparison_annotation_layout_wraps_to_source_width(label: str, width: int) -> None:
    font, lines, padding = render_mod._annotation_text_layout(label, width)
    probe = Image.new("RGB", (1, 1))
    try:
        draw = ImageDraw.Draw(probe)
        max_width = width - (padding * 2)
        assert lines
        for line in lines:
            assert "\n" not in line
            left, _, right, _ = draw.textbbox((0, 0), line, font=font)
            assert right - left <= max_width
    finally:
        probe.close()


@pytest.mark.parametrize("output_format", ["png", "gif"])
@pytest.mark.anyio
async def test_titles_align_without_covering_tiny_photos(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, output_format: str,
) -> None:
    monkeypatch.setattr(annotation_fonts, "_font_files", lambda: ())
    size = (25, 10)
    colors = [(16, 190, 40), (30, 50, 180)]
    _make_png(tmp_path / "a.png", size=size, color=colors[0])
    _make_png(tmp_path / "b.png", size=size, color=colors[1])
    labels = ["pqj", "山と海"]
    response = await _export(tmp_path, output_format=output_format, labels=labels, reverse_order=True)
    assert response.status_code == 200
    read = _read_comparison_metadata if output_format == "png" else _read_gif_comparison_metadata
    metadata = read(response.content)
    assert metadata and metadata["labels"] == labels[::-1]
    with Image.open(io.BytesIO(response.content)) as exported:
        for i, color in enumerate(reversed(colors)):
            x = i * size[0] if output_format == "png" else 0
            if output_format == "gif":
                exported.seek(i)
            photo = exported.crop((x, exported.height - size[1], x + size[0], exported.height))
            assert photo.convert("RGB").getcolors() == [(size[0] * size[1], color)]


def test_annotation_font_prefers_coverage_and_ignores_unreadable_fonts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class Face:
        def __init__(self, path: Path, size: int) -> None:
            if path.name == "broken":
                raise OSError
            self.path = path

        def getmask(self, text: str) -> bytes:
            return text.encode() if text in self.path.name else b"missing"

    faces = (Path("broken"), Path("é"), Path("é海"))
    monkeypatch.setattr(annotation_fonts, "_font_files", lambda: faces)
    monkeypatch.setattr(annotation_fonts.ImageFont, "FreeTypeFont", Face)
    assert annotation_fonts.annotation_font("café", 14).path == faces[1]
    assert annotation_fonts.annotation_font("café 海", 14).path == faces[2]
    assert annotation_fonts.annotation_font("café 山海", 14).path == faces[2]


@pytest.mark.anyio
@pytest.mark.parametrize(("mode", "color", "options"), [
    ("RGBA", (255, 0, 0, 0), {}),
    ("LA", (0, 0), {}),
    ("RGB", (255, 0, 0), {"transparency": (255, 0, 0)}),
])
async def test_export_comparison_flattens_alpha_to_rgb(
    tmp_path: Path, mode: str, color: tuple[int, ...], options: dict[str, object],
) -> None:
    Image.new(mode, (8, 8), color=color).save(tmp_path / "a.png", format="PNG", **options)
    if mode == "RGBA":
        _make_png(tmp_path / "b.png", size=(8, 8), color=(0, 255, 0, 128), mode="RGBA")
    else:
        _make_png(tmp_path / "b.png", size=(8, 8), color=(0, 255, 0))

    response = await _export(tmp_path, embed_metadata=False)
    assert response.status_code == 200
    with Image.open(io.BytesIO(response.content)) as exported:
        assert exported.mode == "RGB"
        assert exported.getpixel((4, exported.height - 1)) == (255, 255, 255)
        expected_green = (127, 255, 127) if mode == "RGBA" else (0, 255, 0)
        assert exported.getpixel((12, exported.height - 1)) == expected_green
