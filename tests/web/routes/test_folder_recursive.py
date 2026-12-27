import asyncio
from pathlib import Path

from fastapi.testclient import TestClient
import httpx
from PIL import Image

from lenslet.server import LocalAppOptions, create_app, create_app_from_storage
from lenslet.storage.dataset import DatasetStorage
from lenslet.storage.memory import MemoryStorage
from lenslet.storage.table import TableStorage, TableStorageOptions


def _make_image(path: Path, color: tuple[int, int, int] = (32, 64, 128)) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (4, 4), color=color).save(path, format="JPEG")


def _folders_request(client: TestClient, path: str, **params):
    query = {"path": path, **params}
    return client.get("/folders", params=query)


def _recursive(client: TestClient, path: str) -> dict:
    resp = _folders_request(client, path, recursive="1")
    assert resp.status_code == 200
    return resp.json()


def test_indexed_child_kinds_match_across_folder_and_gallery_reads(tmp_path: Path) -> None:
    paths = ["shots/day/a.jpg", "shots/daylight/b.jpg", "shots/daylight/sub/c.jpg"]
    for path in paths:
        _make_image(tmp_path / path)
    table = TableStorage(
        [{"path": path} for path in paths],
        options=TableStorageOptions(root=str(tmp_path), source_column="path", skip_dimension_probe=True),
    )
    dataset = DatasetStorage({"shots": [str(tmp_path / path) for path in paths]})
    expected = [{"name": "day", "kind": "leaf"}, {"name": "daylight", "kind": "branch"}]

    async def check() -> None:
        for storage in (table, dataset):
            transport = httpx.ASGITransport(app=create_app_from_storage(storage))
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                for revision, recursive in enumerate((False, True), start=1):
                    scope = {"path": "/shots", "recursive": recursive}
                    summary = await client.get("/folders", params={**scope, "count_only": 1})
                    headers = {
                        "X-Lenslet-Client-Session": "child-kinds",
                        "X-Lenslet-Query-Revision": str(revision),
                    }
                    gallery = await client.post("/folders/query", json=scope, headers=headers)
                    for result in (summary, gallery):
                        assert result.status_code == 200, result.text
                        assert result.json()["folders"] == expected

    asyncio.run(check())


def test_memory_child_kind_does_not_trigger_an_unvisited_folder_read(tmp_path: Path) -> None:
    _make_image(tmp_path / "shots/day/a.jpg")
    storage = MemoryStorage(str(tmp_path))

    async def check() -> None:
        transport = httpx.ASGITransport(app=create_app_from_storage(storage))
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            async def children() -> list[dict[str, str]]:
                response = await client.get("/folders", params={"path": "/shots", "count_only": 1})
                return response.json()["folders"]

            assert await children() == [{"name": "day", "kind": "branch"}]
            assert not storage._index_exists("shots/day")
            storage.load_recursive_index("/shots/day")
            assert await children() == [{"name": "day", "kind": "leaf"}]
            _make_image(tmp_path / "shots/day/late/b.jpg")
            storage.invalidate_subtree("/shots/day")
            assert await children() == [{"name": "day", "kind": "branch"}]

    asyncio.run(check())


def test_local_scopes_keep_significant_spaces_across_query_and_cache(tmp_path: Path) -> None:
    folders = ("Album", " Album", "Album\u00a0")
    for index, folder in enumerate(folders):
        _make_image(tmp_path / folder / "rain.jpg", (80 * index, 64, 128))
    app = create_app(str(tmp_path), options=LocalAppOptions(no_write=True))

    async def check() -> None:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            for revision, folder in enumerate((*folders, folders[0]), start=1):
                path = f"/{folder}"
                image_path = f"{path}/rain.jpg"
                scope = {"path": path, "recursive": True}
                listing = await client.get("/folders", params=scope)
                headers = {
                    "X-Lenslet-Client-Session": "literal-paths",
                    "X-Lenslet-Query-Revision": str(revision),
                }
                query = await client.post("/folders/query", json=scope, headers=headers)
                for response in (listing, query):
                    assert response.status_code == 200, response.text
                    payload = response.json()
                    assert payload["path"] == path
                    assert [item["path"] for item in payload["items"]] == [image_path]
                original = await client.get("/file", params={"path": image_path})
                assert original.status_code == 200
                assert original.content == (tmp_path / folder / "rain.jpg").read_bytes()

    asyncio.run(check())


def test_recursive_returns_full_sorted_list(tmp_path: Path) -> None:
    root = tmp_path
    for idx in range(42):
        branch = "alpha" if idx % 2 == 0 else "beta"
        _make_image(root / f"gallery/{branch}/img_{idx:03d}.jpg")

    client = TestClient(create_app(str(root)))
    payload = _recursive(client, "/gallery")

    assert payload["total_items"] is None
    assert isinstance(payload["generated_at"], str)
    assert payload["generated_at"]
    assert len(payload["items"]) == 42

    item_paths = [item["path"] for item in payload["items"]]
    assert item_paths == sorted(item_paths)
    assert set(item_paths) == {
        f"/gallery/alpha/img_{idx:03d}.jpg" if idx % 2 == 0 else f"/gallery/beta/img_{idx:03d}.jpg"
        for idx in range(42)
    }


def test_recursive_cache_reuses_snapshot_between_calls(
    tmp_path: Path,
) -> None:
    root = tmp_path
    for idx in range(12):
        branch = "north" if idx % 2 == 0 else "south"
        _make_image(root / f"dataset/{branch}/img_{idx:03d}.jpg")

    app = create_app(str(root))
    with TestClient(app) as client:
        first = _recursive(client, "/dataset")
        second = _recursive(client, "/dataset")

    assert len(first["items"]) == 12
    assert len(second["items"]) == 12
    assert [item["path"] for item in first["items"]] == [item["path"] for item in second["items"]]


def test_recursive_first_request_uses_lightweight_recursive_loader(
    tmp_path: Path,
    monkeypatch,
) -> None:
    root = tmp_path
    _make_image(root / "gallery" / "alpha" / "one.jpg")
    _make_image(root / "gallery" / "beta" / "two.jpg")

    storage = MemoryStorage(str(root))
    app = create_app_from_storage(storage)
    original_recursive = storage.load_recursive_index

    def _unexpected_load_index(_path: str):
        raise AssertionError("recursive folder requests should stay on the lightweight loader path")

    monkeypatch.setattr(storage, "load_index", _unexpected_load_index)
    monkeypatch.setattr(storage, "load_recursive_index", original_recursive)

    with TestClient(app) as client:
        payload = _recursive(client, "/gallery")

    assert len(payload["items"]) == 2
    assert {item["path"] for item in payload["items"]} == {
        "/gallery/alpha/one.jpg",
        "/gallery/beta/two.jpg",
    }


def test_recursive_count_only_avoids_snapshot_cache_work(tmp_path: Path) -> None:
    root = tmp_path
    for idx in range(8):
        branch = "alpha" if idx % 2 == 0 else "beta"
        _make_image(root / f"gallery/{branch}/img_{idx:03d}.jpg")

    app = create_app(str(root))
    with TestClient(app) as client:
        count_response = _folders_request(
            client,
            "/gallery",
            recursive="1",
            count_only="1",
        )
        assert count_response.status_code == 200
        count_payload = count_response.json()
        assert count_payload["items"] == []
        assert count_payload["total_items"] == 8

        counters_after_count = client.get("/health").json()["hotpath"]["counters"]
        payload_response = _recursive(client, "/gallery")
        counters_after_payload = client.get("/health").json()["hotpath"]["counters"]

    assert len(payload_response["items"]) == 8
    assert counters_after_count.get("folders_recursive_cache_miss_total", 0) == 0
    assert (
        counters_after_payload.get("folders_recursive_cache_miss_total", 0)
        > counters_after_count.get("folders_recursive_cache_miss_total", 0)
    )


def test_recursive_rejects_unbounded_large_listing(tmp_path: Path) -> None:
    root = tmp_path
    for idx in range(10_001):
        _make_image(root / f"huge/img_{idx:05d}.jpg")

    client = TestClient(create_app_from_storage(MemoryStorage(str(root))))
    resp = _folders_request(client, "/huge", recursive="1")

    assert resp.status_code == 413
    assert "safety limit" in resp.json()["detail"]


def test_recursive_count_only_still_handles_large_listing(tmp_path: Path) -> None:
    root = tmp_path
    for idx in range(10_001):
        _make_image(root / f"huge_count/img_{idx:05d}.jpg")

    client = TestClient(create_app_from_storage(MemoryStorage(str(root))))
    resp = _folders_request(client, "/huge_count", recursive="1", count_only="1")

    assert resp.status_code == 200
    payload = resp.json()
    assert payload["items"] == []
    assert payload["total_items"] == 10_001


def test_recursive_window_returns_slice_and_total(tmp_path: Path) -> None:
    root = tmp_path
    for idx in range(42):
        _make_image(root / f"paged/img_{idx:03d}.jpg")

    client = TestClient(create_app_from_storage(MemoryStorage(str(root))))
    resp = _folders_request(
        client,
        "/paged",
        recursive="1",
        offset="7",
        limit="5",
    )

    assert resp.status_code == 200
    payload = resp.json()
    assert payload["total_items"] == 42
    assert payload["offset"] == 7
    assert payload["limit"] == 5
    assert [item["path"] for item in payload["items"]] == [
        f"/paged/img_{idx:03d}.jpg"
        for idx in range(7, 12)
    ]
