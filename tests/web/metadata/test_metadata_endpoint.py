import io
from pathlib import Path
from typing import Any

import pytest
from PIL import Image, PngImagePlugin

from lenslet.server import create_app
from lenslet.web.metadata import read_png_info
from tests.helpers import app_client, make_image

REPO_ROOT = Path(__file__).resolve().parents[3]


async def _metadata(path: Path) -> dict[str, Any]:
    app = create_app(str(path.parent))
    async with app_client(app, base_url="http://testserver", lifespan=False) as client:
        response = await client.get("/metadata", params={"path": f"/{path.name}"})
    assert response.status_code == 200
    return response.json()


@pytest.mark.anyio
async def test_metadata_endpoint_reads_png_text_chunks(tmp_path: Path) -> None:
    path = tmp_path / "sample.png"
    info = PngImagePlugin.PngInfo()
    info.add_text("parameters", "steps=20, cfg=7.0")
    Image.new("RGB", (4, 4), color=(128, 20, 20)).save(path, pnginfo=info)

    payload = await _metadata(path)
    assert payload["format"] == "png"
    assert payload["path"].endswith("sample.png")
    meta = payload["meta"]
    assert meta["quick_fields"]["parameters"] == "steps=20, cfg=7.0"
    assert any(chunk.get("keyword") == "parameters" for chunk in meta["found_text_chunks"])
    assert meta["quick_view_defaults"] == {"prompt": "steps=20, cfg=7.0", "model": "", "lora": ""}


@pytest.mark.anyio
async def test_metadata_endpoint_reads_quick_view_defaults_from_fixture_qfty_meta(
    tmp_path: Path,
) -> None:
    path = tmp_path / "test_meta.png"
    path.write_bytes((REPO_ROOT / "docs" / path.name).read_bytes())

    payload = await _metadata(path)
    defaults = payload["meta"]["quick_view_defaults"]
    assert defaults["prompt"].startswith("character: isekaijoucho.")
    assert defaults["model"] == "Qwen/Qwen-Image"
    assert defaults["lora"] == "ai_cls_s110.safetensors (2.0)"


@pytest.mark.anyio
async def test_metadata_endpoint_handles_invalid_qfty_meta_quick_view_defaults(tmp_path: Path) -> None:
    path = tmp_path / "broken_qfty.png"
    info = PngImagePlugin.PngInfo()
    info.add_itxt("qfty_meta", "{not-json}")
    Image.new("RGB", (4, 4), color=(128, 20, 20)).save(path, pnginfo=info)

    payload = await _metadata(path)
    assert payload["meta"]["quick_view_defaults"] == {"prompt": "", "model": "", "lora": ""}


@pytest.mark.anyio
async def test_metadata_endpoint_accepts_jpeg(tmp_path: Path) -> None:
    path = tmp_path / "sample.jpg"
    make_image(path, (4, 4), (0, 0, 0))
    payload = await _metadata(path)
    assert payload["format"] == "jpeg"


def test_metadata_reader_rejects_text_file_like_input() -> None:
    with pytest.raises(TypeError, match="file-like input must return bytes"):
        read_png_info(io.StringIO("not bytes"))
