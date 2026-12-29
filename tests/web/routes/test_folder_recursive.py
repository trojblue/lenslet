from pathlib import Path

import pytest

from lenslet.server import LocalAppOptions, create_app, create_app_from_storage
from lenslet.storage.dataset import DatasetStorage
from lenslet.storage.memory import MemoryStorage
from lenslet.storage.table import TableStorage, TableStorageOptions
from tests.helpers import app_client, query_headers
from tests.web.folders import get_folder, make_photo

pytestmark = pytest.mark.anyio


async def test_indexed_child_kinds_match_across_folder_and_gallery_reads(tmp_path: Path) -> None:
    paths = ["shots/day/a.jpg", "shots/daylight/b.jpg", "shots/daylight/sub/c.jpg"]
    for path in paths:
        make_photo(tmp_path / path)
    table = TableStorage(
        [{"path": path} for path in paths],
        options=TableStorageOptions(root=str(tmp_path), source_column="path", skip_dimension_probe=True),
    )
    dataset = DatasetStorage({"shots": [str(tmp_path / path) for path in paths]})
    expected = [{"name": "day", "kind": "leaf"}, {"name": "daylight", "kind": "branch"}]

    for storage in (table, dataset):
        async with app_client(create_app_from_storage(storage), lifespan=False) as client:
            for revision, recursive in enumerate((False, True), start=1):
                scope = {"path": "/shots", "recursive": recursive}
                summary = await client.get("/folders", params={**scope, "count_only": 1})
                headers = query_headers("child-kinds", revision)
                gallery = await client.post("/folders/query", json=scope, headers=headers)
                for result in (summary, gallery):
                    assert result.status_code == 200, result.text
                    assert result.json()["folders"] == expected


async def test_memory_child_kind_does_not_trigger_an_unvisited_folder_read(tmp_path: Path) -> None:
    make_photo(tmp_path / "shots/day/a.jpg")
    storage = MemoryStorage(str(tmp_path))

    async with app_client(create_app_from_storage(storage), lifespan=False) as client:
        async def children() -> list[dict[str, str]]:
            response = await client.get("/folders", params={"path": "/shots", "count_only": 1})
            return response.json()["folders"]

        assert await children() == [{"name": "day", "kind": "branch"}]
        assert not storage._index_exists("shots/day")
        storage.load_recursive_index("/shots/day")
        assert await children() == [{"name": "day", "kind": "leaf"}]
        make_photo(tmp_path / "shots/day/late/b.jpg")
        storage.invalidate_subtree("/shots/day")
        assert await children() == [{"name": "day", "kind": "branch"}]


async def test_local_scopes_keep_significant_spaces_across_query_and_cache(tmp_path: Path) -> None:
    folders = ("Album", " Album", "Album\u00a0")
    for index, folder in enumerate(folders):
        make_photo(tmp_path / folder / "rain.jpg", (80 * index, 64, 128))
    app = create_app(str(tmp_path), options=LocalAppOptions(no_write=True))

    async with app_client(app, lifespan=False) as client:
        for revision, folder in enumerate((*folders, folders[0]), start=1):
            path = f"/{folder}"
            image_path = f"{path}/rain.jpg"
            scope = {"path": path, "recursive": True}
            listing = await client.get("/folders", params=scope)
            headers = query_headers("literal-paths", revision)
            query = await client.post("/folders/query", json=scope, headers=headers)
            for response in (listing, query):
                assert response.status_code == 200, response.text
                payload = response.json()
                assert payload["path"] == path
                assert [item["path"] for item in payload["items"]] == [image_path]
            original = await client.get("/file", params={"path": image_path})
            assert original.status_code == 200
            assert original.content == (tmp_path / folder / "rain.jpg").read_bytes()


async def test_recursive_returns_full_sorted_list(tmp_path: Path) -> None:
    for idx in range(42):
        branch = "alpha" if idx % 2 == 0 else "beta"
        make_photo(tmp_path / f"gallery/{branch}/img_{idx:03d}.jpg")

    async with app_client(create_app(str(tmp_path)), lifespan=False) as client:
        payload = await get_folder(client, "/gallery", recursive="1")

    assert payload["total_items"] is None
    assert isinstance(payload["generated_at"], str)
    assert payload["generated_at"]
    assert len(payload["items"]) == 42
    paths = [item["path"] for item in payload["items"]]
    assert paths == sorted(paths)
    assert set(paths) == {
        f"/gallery/alpha/img_{idx:03d}.jpg" if idx % 2 == 0 else f"/gallery/beta/img_{idx:03d}.jpg"
        for idx in range(42)
    }


async def test_recursive_cache_reuses_snapshot_between_calls(tmp_path: Path) -> None:
    for idx in range(12):
        branch = "north" if idx % 2 == 0 else "south"
        make_photo(tmp_path / f"dataset/{branch}/img_{idx:03d}.jpg")

    async with app_client(create_app(str(tmp_path))) as client:
        first = await get_folder(client, "/dataset", recursive="1")
        second = await get_folder(client, "/dataset", recursive="1")

    assert len(first["items"]) == 12
    assert len(second["items"]) == 12
    assert [item["path"] for item in first["items"]] == [item["path"] for item in second["items"]]


async def test_recursive_first_request_uses_lightweight_recursive_loader(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    make_photo(tmp_path / "gallery/alpha/one.jpg")
    make_photo(tmp_path / "gallery/beta/two.jpg")
    storage = MemoryStorage(str(tmp_path))
    app = create_app_from_storage(storage)

    def unexpected_load_index(_path: str) -> None:
        raise AssertionError("recursive folder requests should stay on the lightweight loader path")

    monkeypatch.setattr(storage, "load_index", unexpected_load_index)
    async with app_client(app) as client:
        payload = await get_folder(client, "/gallery", recursive="1")

    assert len(payload["items"]) == 2
    assert {item["path"] for item in payload["items"]} == {
        "/gallery/alpha/one.jpg",
        "/gallery/beta/two.jpg",
    }


async def test_recursive_count_only_avoids_snapshot_cache_work(tmp_path: Path) -> None:
    for idx in range(8):
        branch = "alpha" if idx % 2 == 0 else "beta"
        make_photo(tmp_path / f"gallery/{branch}/img_{idx:03d}.jpg")

    async with app_client(create_app(str(tmp_path))) as client:
        count = await get_folder(client, "/gallery", recursive="1", count_only="1")
        assert count["items"] == []
        assert count["total_items"] == 8
        after_count = (await client.get("/health")).json()["hotpath"]["counters"]
        listing = await get_folder(client, "/gallery", recursive="1")
        after_listing = (await client.get("/health")).json()["hotpath"]["counters"]

    assert len(listing["items"]) == 8
    misses = "folders_recursive_cache_miss_total"
    assert after_count.get(misses, 0) == 0
    assert after_listing.get(misses, 0) > after_count.get(misses, 0)


@pytest.mark.parametrize(("folder", "count_only"), [("huge", False), ("huge_count", True)])
async def test_recursive_large_listing_requires_a_bound_unless_counting(
    tmp_path: Path, folder: str, count_only: bool,
) -> None:
    # Exercise the true listing limit with independent files, encoding the JPEG just once.
    directory = tmp_path / folder
    first = directory / "img_00000.jpg"
    make_photo(first)
    photo = first.read_bytes()
    for idx in range(1, 10_001):
        (directory / f"img_{idx:05d}.jpg").write_bytes(photo)

    app = create_app_from_storage(MemoryStorage(str(tmp_path)))
    async with app_client(app, lifespan=False) as client:
        if count_only:
            payload = await get_folder(client, f"/{folder}", recursive="1", count_only="1")
            assert payload["items"] == []
            assert payload["total_items"] == 10_001
        else:
            response = await client.get("/folders", params={"path": f"/{folder}", "recursive": "1"})
            assert response.status_code == 413
            assert "safety limit" in response.json()["detail"]


async def test_recursive_window_returns_slice_and_total(tmp_path: Path) -> None:
    for idx in range(42):
        make_photo(tmp_path / f"paged/img_{idx:03d}.jpg")

    app = create_app_from_storage(MemoryStorage(str(tmp_path)))
    async with app_client(app, lifespan=False) as client:
        payload = await get_folder(client, "/paged", recursive="1", offset="7", limit="5")

    assert payload["total_items"] == 42
    assert payload["offset"] == 7
    assert payload["limit"] == 5
    assert [item["path"] for item in payload["items"]] == [
        f"/paged/img_{idx:03d}.jpg" for idx in range(7, 12)
    ]
