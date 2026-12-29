from __future__ import annotations

import asyncio
import json

import httpx
import pytest
from scripts.perf.warm_thumbnails import parse_args, warm


@pytest.mark.parametrize("remote_limit", [0, 2])
def test_window_bounds_remote_rows_across_pages(
    remote_limit: int, capsys: pytest.CaptureFixture[str],
) -> None:
    kinds = ["local", "s3", "unknown", "http", "s3", "local"]
    requested: list[str] = []
    pending = 0

    def handle(request: httpx.Request) -> httpx.Response:
        nonlocal pending
        if request.url.path == "/health":
            pending = max(0, pending - 1)
            return httpx.Response(200, json={
                "workspace_id": "collection",
                "table_launch_status": {"source_column_id": "photos"},
                "hotpath": {"counters": {
                    "thumbnail_disk_budget_bytes": 2**20, "thumbnail_inflight_entries": pending,
                }},
            })
        assert request.headers["X-Lenslet-Workspace"] == "collection"
        assert request.headers["X-Lenslet-Image-Column"] == "photos"
        if request.url.path == "/folders/query":
            assert not pending, "Wait for thumbnail writes before another page"
            query = json.loads(request.content)
            start = query["offset"] - 15
            assert query["limit"] == len(kinds) - start
            assert query["path"] == "/private" and query["recursive"]
            return httpx.Response(200, json={
                "filtered_total": 250_000,
                "items": [
                    {"path": f"/private/{n}", "original_media": {"source_kind": kind}}
                    for n, kind in enumerate(kinds[start:start + 3], start)
                ],
            })
        assert request.method == "GET" and request.url.path == "/thumb"
        path = request.url.params["path"]
        requested.append(path)
        if path.endswith("/5"):
            return httpx.Response(413, text="private failure detail")
        headers = {"content-type": "image/webp"}
        if path.endswith("/3"):
            headers["cache-control"] = "no-store"
        else:
            pending = 2
        return httpx.Response(200, headers=headers)

    async def run() -> None:
        argv = ["--limit", "6", "--folder", "/private", "--offset", "15"]
        if remote_limit:
            argv.extend(["--remote-limit", str(remote_limit)])
        async with httpx.AsyncClient(
            base_url="http://test", transport=httpx.MockTransport(handle),
        ) as client:
            progress = await warm(client, parse_args(argv))
        assert progress.rows == 6 and progress.unknown == 1
        assert progress.received == 1 + remote_limit
        assert progress.no_store == int(bool(remote_limit))
        assert progress.failures == {413: 1}

    asyncio.run(run())
    expected = [0, 1, 3, 5] if remote_limit else [0, 5]
    assert sorted(requested) == [f"/private/{n}" for n in expected]
    output = capsys.readouterr().out
    assert "413" in output and "private" not in output


def test_disabled_disk_cache_stops_before_browse_or_remote_reads() -> None:
    def disabled(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/health"
        counters = {"thumbnail_disk_budget_bytes": 0}
        return httpx.Response(200, json={"hotpath": {"counters": counters}})

    async def run() -> None:
        async with httpx.AsyncClient(
            base_url="http://test", transport=httpx.MockTransport(disabled),
        ) as client:
            await warm(client, parse_args(["--limit", "5", "--remote-limit", "5"]))

    with pytest.raises(RuntimeError, match="no thumbnail disk cache"):
        asyncio.run(run())
