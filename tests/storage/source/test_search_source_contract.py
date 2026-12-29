from __future__ import annotations

from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI

from lenslet.server import (
    DatasetAppOptions,
    StorageAppOptions,
    create_app_from_datasets,
    create_app_from_storage,
)
from lenslet.storage.dataset import DatasetStorage
from tests.helpers import app_client, make_image
from tests.storage.table.fixtures import table_storage


async def _search_paths(client: httpx.AsyncClient, query: str, path: str = "/") -> set[str]:
    response = await client.get("/search", params={"q": query, "path": path})
    assert response.status_code == 200
    return {item["path"] for item in response.json()["items"]}


@pytest.mark.anyio
@pytest.mark.parametrize("backend", ["table", "dataset"])
async def test_search_route_source_token_contract(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, backend: str,
) -> None:
    if backend == "dataset":
        monkeypatch.setattr(DatasetStorage, "_probe_remote_dimensions", lambda self, tasks: None)

    def build_app(root: Path, show_source: bool) -> FastAPI:
        local = root / "source-token" / "local.jpg"
        make_image(local, (10, 8), (40, 88, 132))
        remote = "https://cdn.example.com/media/remote.jpg"
        if backend == "dataset":
            return create_app_from_datasets(
                {"gallery": [str(local), remote]},
                options=DatasetAppOptions(show_source=show_source),
            )
        rows = [
            {"path": "gallery/local.jpg", "source": str(local)},
            {"path": "gallery/remote.jpg", "source": remote},
        ]
        storage = table_storage(rows, include_source_in_search=show_source)
        return create_app_from_storage(storage, options=StorageAppOptions(show_source=show_source))

    enabled = build_app(tmp_path / "enabled", True)
    disabled = build_app(tmp_path / "disabled", False)
    async with app_client(enabled) as client:
        assert "/gallery/local.jpg" in await _search_paths(client, "source-token")
        assert "/gallery/remote.jpg" in await _search_paths(client, "cdn.example.com")
        assert "/gallery/local.jpg" in await _search_paths(client, "source-token", "/gallery")
        assert "/gallery/local.jpg" not in await _search_paths(client, "source-token", "/outside")

    async with app_client(disabled) as client:
        assert "/gallery/local.jpg" not in await _search_paths(client, "source-token")
        assert "/gallery/remote.jpg" not in await _search_paths(client, "cdn.example.com")
        assert "/gallery/local.jpg" in await _search_paths(client, "gallery/local.jpg")
