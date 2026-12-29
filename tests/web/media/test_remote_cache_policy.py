from __future__ import annotations

import asyncio
from io import BytesIO
from pathlib import Path

import httpx
import pytest
from PIL import Image
from PIL.PngImagePlugin import PngInfo

from lenslet.server import TableAppOptions, create_app_from_table
from lenslet.storage import thumbnail_cache
from lenslet.storage.source import cache_policy, media
from lenslet.storage.thumbnail_cache import DEFAULT_THUMBNAIL, ReducedImage
from lenslet.web.context import get_app_context
from lenslet.workspace import Workspace


def test_origin_cache_policy_accounts_for_age_and_invalid_directives(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(cache_policy, "time", lambda: 10)
    lifetime = cache_policy.remote_cache_lifetime
    assert lifetime({}) is None
    assert lifetime({"cache-control": "public, immutable"}) is None
    for policy in (
        "no-cache", 'No-Cache="ETag"', "private", "must-revalidate", "proxy-revalidate",
        "max-age=0", "max-age=25, s-maxage=0", "max-age=oops", "max-age=90, max-age=40",
    ):
        assert lifetime({"cache-control": policy}) == 0
    assert lifetime({"cache-control": "max-age=30", "age": "31"}) == 0
    assert lifetime({"cache-control": 'max-age="30", must-revalidate', "age": "15"}) == 15
    assert lifetime({"cache-control": "max-age=30", "date": "Thu, 01 Jan 1970 00:00:00 GMT"}) == 20
    assert lifetime({"expires": "Thu, 01 Jan 1970 00:00:15 GMT"}) == 5
    assert lifetime({"expires": "Thu, 01 Jan 1970 00:00:00 GMT"}) == 0
    assert lifetime({"expires": "0"}) == 0


def _photo(color: str, fmt: str = "PNG") -> bytes:
    data = BytesIO()
    info = PngInfo()
    info.add_text("prompt", color)
    Image.new("RGB", (800, 600), color).save(data, fmt, pnginfo=info)
    return data.getvalue()


@pytest.mark.parametrize("route", ["thumb", "preview", "og-image"])
def test_aliases_stop_using_remote_pixels_and_headers_at_expiry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, route: str,
) -> None:
    clock = [100.0]
    monkeypatch.setattr(media, "monotonic", lambda: clock[0])
    monkeypatch.setattr(thumbnail_cache, "monotonic", lambda: clock[0])
    source = "https://fixtures.test/original.png"
    app = create_app_from_table(
        [{"path": f"{folder}/frame.png", "source": source} for folder in ("A", "B")],
        options=TableAppOptions(
            path_column="path", source_column="source", skip_dimension_probe=True, og_preview=True,
            workspace=Workspace.for_dataset(str(tmp_path), can_write=True),
        ),
    )
    context = get_app_context(app)
    cache = context.runtime.thumb_cache
    assert cache is not None
    # An older unrestricted disk key must never bypass the origin policy.
    old_key = DEFAULT_THUMBNAIL.key(source)
    assert old_key and cache.set(old_key, ReducedImage(_photo("black", "WEBP")))
    replies = iter([
        ("red", {"Cache-Control": "public, max-age=20, s-maxage=5, must-revalidate", "Age": "3"}),
        ("blue", {"Cache-Control": "no-cache, max-age=0, must-revalidate"}),
        ("lime", {"Cache-Control": "private, max-age=600"}),
    ])
    reads = []

    def fetch(request: httpx.Request) -> httpx.Response:
        color, headers = next(replies)
        reads.append(color)
        return httpx.Response(200, content=_photo(color), headers=headers)

    async def check() -> None:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test",
        ) as client:
            for second, folder, channel in ((0, "A", 0), (1, "B", 0), (2, "B", 2), (3, "A", 1)):
                clock[0] = 100.0 + second
                path = f"/{folder}" if route == "og-image" else f"/{folder}/frame.png"
                params = {"path": path, "compact": 1} if route == "thumb" else {"path": path}
                response = await client.get("/" + route, params=params)
                response.raise_for_status()
                assert response.headers["cache-control"] == "no-store"
                assert "etag" not in response.headers
                with Image.open(BytesIO(response.content)) as displayed:
                    assert displayed.getchannel(channel).getextrema()[1] > 220
                if second == 1:
                    meta = await client.get("/metadata", params={"path": "/A/frame.png"})
                    assert meta.json()["meta"]["quick_fields"]["prompt"] == "red"
                    assert reads == ["red"]
                if second >= 2:
                    assert context.storage.cached_image_header("/A/frame.png") is None
        assert reads == ["red", "blue", "lime"]
        assert len(list(cache.root.rglob("*.thumb"))) == 1

    with httpx.Client(transport=httpx.MockTransport(fetch)) as upstream:
        monkeypatch.setattr(media.MediaReadService, "_ensure_http_client", lambda self: upstream)
        asyncio.run(check())
