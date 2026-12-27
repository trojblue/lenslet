from __future__ import annotations

import asyncio
from dataclasses import dataclass
from io import BytesIO

import httpx
import pytest
from PIL import Image

from lenslet.cli.browse_args import _build_browse_parser
from lenslet.server import TableAppOptions, create_app_from_table
from lenslet.storage.source.media import MediaReadService
from lenslet.web.models import BROWSE_QUERY_DEFAULT_LIMIT, BROWSE_QUERY_MAX_LIMIT


@dataclass(frozen=True, slots=True)
class Phase1BaselineFixture:
    rows: tuple[dict[str, object], ...]
    local_source: str
    http_source: str
    direct_failure_path: str
    large_metric_row_count: int


def phase1_baseline_fixture() -> Phase1BaselineFixture:
    return Phase1BaselineFixture(
        rows=(
            {
                "source_a": "gallery/local-a.jpg",
                "source_b": "https://cdn.example.test/media/a.jpg?sig=secret",
                "path": "gallery/a.jpg",
                "width": None,
                "height": None,
                "score": 0.8,
            },
            {
                "source_a": "gallery/local-b.jpg",
                "source_b": "https://cdn.example.test/media/b.jpg?sig=secret",
                "path": "gallery/b.jpg",
                "width": 8,
                "height": 6,
                "score": 0.2,
            },
        ),
        local_source="/data/private/gallery/local-a.jpg",
        http_source="https://cdn.example.test/media/a.jpg?sig=secret",
        direct_failure_path="/gallery/a.jpg",
        large_metric_row_count=50_000,
    )


def test_phase1_baseline_fixture_covers_source_media_and_metric_cases() -> None:
    fixture = phase1_baseline_fixture()

    assert any(row["width"] is None and row["height"] is None for row in fixture.rows)
    assert {"source_a", "source_b", "path"} <= set(fixture.rows[0])
    assert fixture.local_source.startswith("/")
    assert fixture.http_source.startswith("https://")
    assert fixture.direct_failure_path == "/gallery/a.jpg"
    assert fixture.large_metric_row_count > BROWSE_QUERY_DEFAULT_LIMIT


def test_source_parquet_dimension_cache_default_is_workspace_backed() -> None:
    args = _build_browse_parser().parse_args(["items.parquet"])

    assert args.cache_dimensions is False
    assert args.dimension_cache == "workspace"


def test_direct_http_original_remains_available_through_file_proxy(monkeypatch: pytest.MonkeyPatch) -> None:
    fixture = phase1_baseline_fixture()
    image = BytesIO()
    Image.new("RGB", (8, 6), "green").save(image, format="JPEG")
    requests: list[str] = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(str(request.url))
        return httpx.Response(200, content=image.getvalue(), headers={"content-type": "image/jpeg"})

    async def check() -> None:
        app = create_app_from_table(
            [fixture.rows[0]],
            options=TableAppOptions(source_column="source_b", path_column="path", skip_dimension_probe=True),
        )
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
            headers={"X-Lenslet-Client-Session": "fallback", "X-Lenslet-Query-Revision": "1"},
        ) as client:
            listing = await client.post("/folders/query", json={"path": "/", "recursive": True})
            [item] = listing.raise_for_status().json()["items"]
            assert item["path"] == fixture.direct_failure_path
            assert item["url"] == fixture.http_source
            assert item["original_media"]["mode"] == "browser_direct_preferred_with_proxy_fallback"
            assert item["original_media"]["proxy_available"]
            assert not requests

            response = await client.get("/file", params={"path": item["path"]})
            assert response.status_code == 200
            assert response.headers["content-type"] == "image/jpeg"
            assert response.content == image.getvalue()
            assert requests == [fixture.http_source]

    with httpx.Client(transport=httpx.MockTransport(respond)) as remote:
        monkeypatch.setattr(MediaReadService, "_ensure_http_client", lambda self: remote)
        asyncio.run(check())


def test_large_metric_sort_first_payload_stays_near_normal_page_size() -> None:
    assert BROWSE_QUERY_MAX_LIMIT <= BROWSE_QUERY_DEFAULT_LIMIT
