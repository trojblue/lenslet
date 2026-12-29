from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from io import BytesIO
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from PIL import Image

from lenslet.server import (
    DatasetAppOptions,
    StorageAppOptions,
    TableAppOptions,
    create_app_from_datasets,
    create_app_from_storage,
    create_app_from_table,
)
from lenslet.storage.dataset import DatasetStorage
from lenslet.storage.source.media import MediaReadService
from lenslet.storage.table import TableStorage, TableStorageOptions
from lenslet.web.context import get_app_context


@asynccontextmanager
async def _client(app: FastAPI) -> AsyncIterator[httpx.AsyncClient]:
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://test",
        headers={"X-Lenslet-Client-Session": "visibility", "X-Lenslet-Query-Revision": "1"},
    ) as client:
        yield client


async def _query(client: httpx.AsyncClient, **fields: Any) -> list[dict[str, Any]]:
    response = await client.post("/folders/query", json={"path": "/", "recursive": True, "limit": 10, **fields})
    return response.raise_for_status().json()["items"]


async def _verify_hidden(
    client: httpx.AsyncClient, path: str, name: str, media_mode: str, token: str,
) -> None:
    detail = await client.get("/item/detail", params={"path": path})
    items = [detail.raise_for_status().json(), *(await _query(client))]
    for route, params in (
        ("/folders", {"path": path.rsplit("/", 1)[0] or "/"}),
        ("/folders", {"path": "/", "recursive": "1"}),
        ("/search", {"q": path.rsplit("/", 1)[-1]}),
    ):
        response = await client.get(route, params=params)
        items.extend(response.raise_for_status().json()["items"])
    assert len(items) == 5
    for item in items:
        assert (item["path"], item["name"]) == (path, name)
        assert item["source"] is None and item["url"] is None
        assert item["original_media"]["mode"] == media_mode
        assert item["original_media"]["proxy_available"]
        assert token not in str(item)
    assert (await client.get("/search", params={"q": token})).json()["items"] == []
    assert await _query(client, text_query=token) == []
    for clause, needle in [("urlContains", token), ("urlNotContains", "different")]:
        assert await _query(client, filters={"and": [{clause: {"value": needle}}]}) == []


@pytest.mark.parametrize("prebuilt", [False, True])
def test_hidden_table_image_columns_keep_gallery_names_and_legitimate_fields(
    tmp_path: Path, prebuilt: bool,
) -> None:
    private = tmp_path / "private-location"
    private.mkdir()
    for name, color in [("photo.png", "red"), ("mask.png", "green")]:
        Image.new("RGB", (40, 20), color).save(private / name)
    rows = [{
        "path": "Run 2/reference.png", "source": "private-location/photo.png",
        "alternate": "private-location/mask.png", "class": "bird", "score": 0.4,
    }]
    if prebuilt:
        storage = TableStorage(rows, options=TableStorageOptions(
            root=str(tmp_path), path_column="path", source_column="source", skip_dimension_probe=True,
        ))
        app = create_app_from_storage(
            storage, options=StorageAppOptions(show_source=False, trusted_write_origins=("http://test",)),
        )
    else:
        app = create_app_from_table(rows, options=TableAppOptions(
            trusted_write_origins=("http://test",),
            base_dir=str(tmp_path), source_column="source", path_column="path",
            skip_dimension_probe=True, show_source=False,
        ))

    async def check() -> None:
        path = "/Run 2/reference.png"
        async with _client(app) as client:
            client.headers["Origin"] = "http://test"
            for column, name in [("source", "photo.png"), ("alternate", "mask.png")]:
                state = (await client.post("/table/source-column", json={"source_column": column})).json()
                assert state["current"] == column
                client.headers["X-Lenslet-Image-Column"] = state["source_column_id"]
                await _verify_hidden(client, path, name, "local_streaming", "private-location")
                params = {"path": path}
                sidecar = (await client.get("/item", params=params)).json()
                assert sidecar["table_fields"] == {"class": "bird"}
                assert (await client.get("/file", params=params)).content == (private / name).read_bytes()
                data = (await client.get("/folders/facets")).json()
                assert "private-location" not in str(data)
                [item] = await _query(client, projection={"metric_keys": ["score"], "categorical_keys": [
                    "source", "alternate", "class",
                ]})
                assert item["categoricals"] == {"class": "bird"}
                assert item["metrics"] == {"score": 0.4}

    asyncio.run(check())
    if prebuilt:
        assert storage.table_source_column_state().current == "source"
        assert storage.search("private-location")


def test_hidden_table_keeps_sparse_image_fields_private_without_hiding_document_links() -> None:
    link = "https://docs.example.test/labels.pdf"
    source = "https://images.example.test/photo.jpg?signature=private-token"
    rows = [
        {"path": f"frame-{i}.jpg", "source": source, "image_url": None, "guide": link} for i in range(101)
    ]
    rows[-1]["image_url"] = "https://images.example.test/mask.jpg?signature=private-token"
    storage = TableStorage(rows, options=TableStorageOptions(
        source_column="source", path_column="path", show_source=False, skip_dimension_probe=True,
    ))
    app = create_app_from_storage(storage, options=StorageAppOptions(trusted_write_origins=("http://test",)))

    async def check() -> None:
        async with _client(app) as client:
            client.headers["Origin"] = "http://test"
            for column in ("source", "image_url", "source"):
                response = await client.post("/table/source-column", json={"source_column": column})
                assert response.raise_for_status().json()["current"] == column
                path = "/frame-100.jpg"
                detail = await client.get("/item/detail", params={"path": path})
                assert "private-token" not in detail.raise_for_status().text
                sidecar = await client.get("/item", params={"path": path})
                assert sidecar.raise_for_status().json()["table_fields"] == {"guide": link}

    asyncio.run(check())


@pytest.mark.parametrize("mode", ["table", "dataset", "prebuilt-dataset"])
def test_hidden_signed_urls_use_the_proxy_across_redirects(
    monkeypatch: pytest.MonkeyPatch, mode: str,
) -> None:
    source = "https://images.example.test/download/frame.jpg?signature=private-token"
    target = "https://cdn.example.test/stream?signature=private-token"
    image = BytesIO()
    Image.new("RGB", (30, 20), "green").save(image, format="JPEG")
    calls = []

    def respond(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        if str(request.url) == source:
            return httpx.Response(302, headers={"location": target})
        assert str(request.url) == target
        return httpx.Response(200, content=image.getvalue(), headers={
            "content-type": "image/jpeg", "content-location": target, "location": target,
        })

    async def check(app: FastAPI, path: str) -> None:
        async with _client(app) as client:
            storage = get_app_context(app).storage
            state = storage.ensure_sidecar(path)
            storage.set_sidecar(path, {**state, "source_url": source, "notes": "reviewed"})
            await _verify_hidden(client, path, "frame.jpg", "backend_proxy_required", "private-token")
            assert len(await _query(client, text_query="reviewed")) == 1
            status = (await client.get("/health")).json().get("table_launch_status")
            if status:
                assert status["original_media_policy"]["mode"] == "backend_proxy_required"
                assert status["original_media_policy"].get("redacted_origin") is None
            assert not calls
            response = await client.get("/file", params={"path": path})
            assert response.content == image.getvalue()
            assert "private-token" not in str(response.headers)
            assert calls == [source, target]

    with httpx.Client(transport=httpx.MockTransport(respond), follow_redirects=True) as remote:
        monkeypatch.setattr(MediaReadService, "_ensure_http_client", lambda self: remote)
        monkeypatch.setattr(DatasetStorage, "_probe_remote_dimensions", lambda self, tasks: None)
        if mode == "table":
            app = create_app_from_table(
                [{"path": "reference.jpg", "source": source}],
                options=TableAppOptions(
                    source_column="source", path_column="path", show_source=False, skip_dimension_probe=True,
                ),
            )
            asyncio.run(check(app, "/reference.jpg"))
        else:
            datasets = {"Run": [source]}
            if mode == "dataset":
                app = create_app_from_datasets(datasets, options=DatasetAppOptions(show_source=False))
            else:
                app = create_app_from_storage(DatasetStorage(datasets), options=StorageAppOptions(show_source=False))
            asyncio.run(check(app, "/Run/frame.jpg"))
