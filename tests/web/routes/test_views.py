from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import httpx
from fastapi import FastAPI
from PIL import Image

from lenslet.server import LocalAppOptions, create_app, create_app_from_datasets
from lenslet.web.context import get_app_runtime


ORIGIN = "http://localhost:7070"


def _folder(name: str) -> dict[str, Any]:
    return {
        "id": name.lower(),
        "name": name,
        "pool": {"kind": "folder", "path": "/"},
        "view": {"filters": {"and": []}, "sort": {"kind": "builtin", "key": "random", "dir": "asc"}},
        "randomSeed": 12345,
    }


def _app(root: Path, *, read_only: bool = False) -> FastAPI:
    image = root / "one.jpg"
    Image.new("RGB", (4, 4)).save(image)
    if read_only:
        return create_app_from_datasets({"demo": [str(image)]})
    return create_app(str(root), options=LocalAppOptions(trusted_write_origins=(ORIGIN,)))


def _client(app: FastAPI) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers={"Origin": ORIGIN},
    )


def test_create_view_preserves_concurrent_saves_and_retries(tmp_path: Path) -> None:
    async def run() -> None:
        app = _app(tmp_path)
        async with _client(app) as client:
            folders = [_folder(f"Trip {i}") for i in range(6)]
            results = await asyncio.gather(*(client.post("/views", json=v) for v in folders))
            assert sorted(len(response.json()["views"]) for response in results) == list(range(1, 7))
            retry = await client.post("/views", json=folders[0])
            stored = retry.json()["views"]
            assert sorted(stored, key=lambda v: v["id"]) == folders

            for conflict in [
                {**folders[0], "query": "changed"},
                {**folders[0], "name": "Renamed"},
                {**folders[0], "id": "other", "name": " TRIP 0 "},
            ]:
                response = await client.post("/views", json=conflict)
                assert response.status_code == 409
                assert response.json()["error"] == "view_conflict"
            assert (await client.get("/views")).json()["views"] == stored
            assert (await client.put("/views", json={"views": []})).is_success
            events = get_app_runtime(app).broker.replay(0)
            assert [(event["event"], event["data"]) for event in events] == [
                ("views-updated", {"state": "current"})
            ] * (len(folders) + 1)

    asyncio.run(run())


def test_shared_views_preserve_search_terms_but_reject_embedded_credentials(tmp_path: Path) -> None:
    async def run() -> None:
        app = _app(tmp_path)
        async with _client(app) as client:
            for url in (
                "https://example.invalid/p?token=private-abc",
                "s3://example.invalid/p?X-Amz-Signature=private-abc",
                "https%3A%2F%2Fexample.invalid%2Fp%3Fpassword%3Dprivate-abc",
                "https://me:private-abc@example.invalid/p",
                "https://private-abc@example.invalid/p",
            ):
                view = {**_folder("Trip"), "query": url}
                nested = {**_folder("Trip"), "view": {"filters": {"and": [{"urlContains": {"value": url}}]}}}
                for response in (
                    await client.post("/views", json=view),
                    await client.put("/views", json={"views": [nested]}),
                ):
                    assert response.status_code == 400
                    assert response.json()["error"] == "view_credentials"
                    assert "private-abc" not in response.text
            assert get_app_runtime(app).broker.replay(0) == []
            note = {"notesContains": {"value": "token portraits"}}
            saved = {**_folder("Signature"), "query": "https://example.invalid/p?part=2"}
            saved["view"]["filters"]["and"].append(note)
            assert (await client.post("/views", json=saved)).is_success
            assert (await client.get("/views")).json()["views"] == [saved]
            assert get_app_runtime(app).broker.replay(0)[0]["data"] == {"state": "current"}

    asyncio.run(run())


def test_create_view_does_not_replace_an_unreadable_workspace(tmp_path: Path) -> None:
    async def run() -> None:
        async with _client(_app(tmp_path)) as client:
            views = tmp_path / ".lenslet" / "views.json"
            views.parent.mkdir(exist_ok=True)
            invalid = [
                {"views": [{"id": "broken", "name": "No path"}]},
                {"views": [{**_folder("Old"), "randomSeed": True}]},
                {"views": [{**_folder("Old"), "view": {"filters": [{"min": float("nan")}]}}]},
                {"version": True, "views": []},
                {"views": [], "unknown": "keep this value"},
            ]
            for raw in (b"{", b"\xff", *(json.dumps(data).encode() for data in invalid)):
                views.write_bytes(raw)
                for response in (
                    await client.get("/views"),
                    await client.post("/views", json=_folder("Trip")),
                ):
                    assert response.status_code == 500
                    assert response.json()["error"] == "views_unreadable"
                assert views.read_bytes() == raw

    asyncio.run(run())


def test_create_view_respects_read_only_workspaces(tmp_path: Path) -> None:
    async def run() -> None:
        app = _app(tmp_path, read_only=True)
        async with _client(app) as client:
            response = await client.post("/views", json=_folder("Trip"))
            assert response.status_code == 403
            assert (await client.get("/views")).json()["views"] == []
            assert get_app_runtime(app).broker.replay(0) == []
            assert not (tmp_path / ".lenslet").exists()

    asyncio.run(run())
