from __future__ import annotations

from pathlib import Path
from typing import Callable

import pytest
from fastapi import FastAPI

from lenslet.server import (
    TableAppOptions,
    create_app,
    create_app_from_datasets,
    create_app_from_table,
)
from lenslet.storage.base import PersistedSidecarRecord, SidecarState, SidecarStateStorage, Storage
from lenslet.storage.dataset import DatasetStorage
from lenslet.storage.local import LocalStorage
from lenslet.storage.memory import MemoryStorage
from lenslet.storage.sidecar_state import copy_sidecar_state, ensure_sidecar_fields
from lenslet.storage.table import TableStorage
from tests.helpers import app_client, make_image
from tests.storage.table.fixtures import table_storage

Gallery = tuple[MemoryStorage | TableStorage | DatasetStorage, str]


@pytest.fixture
def photo(tmp_path: Path) -> Path:
    path = tmp_path / "gallery" / "a.jpg"
    make_image(path, (12, 8), (48, 96, 144))
    return path


def _gallery(backend: str, root: Path, photo: Path) -> Gallery:
    if backend == "memory":
        return MemoryStorage(str(root)), "gallery/a.jpg"
    if backend == "table":
        rows = [{"path": "gallery/a.jpg", "source": str(photo)}]
        return table_storage(rows), "gallery/a.jpg"
    assert backend == "dataset"
    return DatasetStorage({"gallery": [str(photo)]}), "/gallery/a.jpg"


@pytest.fixture
def memory(tmp_path: Path, photo: Path) -> MemoryStorage:
    return MemoryStorage(str(tmp_path))


@pytest.fixture(params=["memory", "table", "dataset"])
def gallery(request: pytest.FixtureRequest, tmp_path: Path, photo: Path) -> Gallery:
    return _gallery(request.param, tmp_path, photo)


@pytest.fixture(params=["memory", "table", "dataset", "local"])
def storage(request: pytest.FixtureRequest, tmp_path: Path, photo: Path) -> Storage:
    if request.param == "local":
        return LocalStorage(str(tmp_path))
    return _gallery(request.param, tmp_path, photo)[0]


def _save_review(storage: SidecarStateStorage, path: str) -> None:
    sidecar = storage.get_sidecar_readonly(path)
    sidecar.update(notes="persisted", tags=["kept"], metrics={"score": 0.75})
    storage.set_sidecar(path, sidecar)


def test_sidecars_do_not_cross_whitespace_distinct_folders(tmp_path: Path) -> None:
    first, second = " Album/rain.jpg", "Album/rain.jpg"
    for relative in (first, second):
        make_image(tmp_path / relative, (12, 8), (48, 96, 144))
    rows = [{"path": path, "source": path} for path in (first, second)]
    table = table_storage(
        rows, root=str(tmp_path), source_column="source", path_column="path",
        skip_dimension_probe=False,
    )
    for storage in (table, MemoryStorage(str(tmp_path))):
        state = storage.get_sidecar_readonly(first)
        state["notes"] = "first only"
        storage.set_sidecar(first, state)
        assert storage.get_sidecar_readonly(f"/{first}")["notes"] == "first only"
        assert storage.get_sidecar_readonly(second)["notes"] == ""


def test_load_index_returns_none_for_missing_scope(gallery: Gallery) -> None:
    storage, _ = gallery
    assert storage.load_index("/missing") is None


def test_load_recursive_index_returns_none_for_missing_scope(gallery: Gallery) -> None:
    storage, _ = gallery
    assert storage.load_recursive_index("/missing") is None


def test_loaded_index_exposes_path_and_generation(gallery: Gallery) -> None:
    storage, _ = gallery
    for index in (storage.load_index("/gallery"), storage.load_recursive_index("/gallery")):
        assert index is not None
        assert index.path == "/gallery"
        assert isinstance(index.generated_at, str)
        assert index.generated_at


def test_memory_load_index_makes_lazy_building_explicit(memory: MemoryStorage) -> None:
    assert "gallery" not in memory._indexes
    index = memory.load_index("/gallery")

    assert index is not None
    assert index.path == "/gallery"
    assert "gallery" in memory._indexes


def test_get_sidecar_readonly_returns_detached_snapshot(gallery: Gallery) -> None:
    storage, item_path = gallery
    _save_review(storage, item_path)

    readonly = storage.get_sidecar_readonly(item_path)
    readonly["notes"] = "mutated outside storage"
    readonly["tags"].append("mutated")
    readonly["metrics"]["score"] = 0.1

    stored = storage.get_sidecar_readonly(item_path)
    assert stored["notes"] == "persisted"
    assert stored["tags"] == ["kept"]
    assert stored["metrics"] == {"score": 0.75}


def test_restoring_saved_reviews_is_detached_and_keeps_later_edits(gallery: Gallery) -> None:
    storage, path = gallery
    _save_review(storage, path)
    saved: PersistedSidecarRecord = {
        "tags": ["initial"], "notes": "restored", "star": 5, "version": 2, "updated_at": "", "updated_by": "server",
    }
    storage.restore_sidecars({path: saved})
    saved["tags"].append("other")
    state = storage.get_sidecar_readonly(path)
    assert state["tags"] == ["initial"] and state["metrics"] == {"score": 0.75}
    assert state["star"] == 5 and state["notes"] == "restored"
    storage.set_sidecar(path, {**state, "version": 3, "notes": "latest"})
    storage.restore_sidecars({path: saved})
    assert storage.get_sidecar_readonly(path)["notes"] == "latest"


def test_memory_sidecar_snapshot_accepts_path_iterables(memory: MemoryStorage) -> None:
    item_path = "gallery/a.jpg"
    _save_review(memory, item_path)

    snapshot = memory.sidecar_snapshot_for_paths(path for path in [item_path])
    snapshot["/gallery/a.jpg"]["tags"].append("mutated")
    snapshot["/gallery/a.jpg"]["metrics"]["score"] = 0.1

    assert set(snapshot) == {"/gallery/a.jpg"}
    assert snapshot["/gallery/a.jpg"]["notes"] == "persisted"
    stored = memory.get_sidecar_readonly(item_path)
    assert stored["tags"] == ["kept"]
    assert stored["metrics"] == {"score": 0.75}


def test_sidecar_state_helpers_copy_nested_typed_fields() -> None:
    sidecar_state: SidecarState = {"tags": ["kept"], "metrics": {"score": 0.75}}
    normalized = ensure_sidecar_fields(sidecar_state)

    copied = copy_sidecar_state(normalized)
    copied["tags"].append("mutated")
    copied["metrics"]["score"] = 0.1

    assert normalized["tags"] == ["kept"]
    assert normalized["metrics"] == {"score": 0.75}
    assert normalized["notes"] == ""
    assert normalized["version"] == 1


@pytest.mark.anyio
@pytest.mark.parametrize(
    "build_app",
    [
        pytest.param(lambda root, photo: create_app(str(root)), id="memory-app"),
        pytest.param(
            lambda root, photo: create_app_from_table(
                [{"path": "gallery/a.jpg", "source": str(photo)}],
                options=TableAppOptions(base_dir=None),
            ),
            id="table-app",
        ),
        pytest.param(
            lambda root, photo: create_app_from_datasets({"gallery": [str(photo)]}),
            id="dataset-app",
        ),
    ],
)
async def test_missing_folder_route_still_maps_absent_index_to_404(
    tmp_path: Path, photo: Path, build_app: Callable[[Path, Path], FastAPI],
) -> None:
    async with app_client(build_app(tmp_path, photo)) as client:
        response = await client.get("/folders", params={"path": "/missing"})

    assert response.status_code == 404
    assert response.json()["detail"] == "folder not found"


def test_join_returns_rooted_logical_paths(storage: Storage) -> None:
    assert storage.join("/gallery", "a.jpg") == "/gallery/a.jpg"


def test_total_items_matches_root_index_count(gallery: Gallery) -> None:
    storage, _ = gallery
    assert storage.total_items() == 1


def test_count_in_scope_matches_total_items_for_root(gallery: Gallery) -> None:
    storage, _ = gallery
    assert storage.count_in_scope("/") == storage.total_items()


def test_row_index_for_path_contract(gallery: Gallery) -> None:
    storage, item_path = gallery
    assert storage.row_index_for_path(item_path) == 0


def test_memory_row_index_for_path_uses_stable_global_item_order(tmp_path: Path) -> None:
    for name in ("b.jpg", "nested/c.jpg", "a.jpg"):
        make_image(tmp_path / "gallery" / name, (12, 8), (48, 96, 144))
    storage = MemoryStorage(str(tmp_path))

    assert storage.row_index_for_path("gallery/a.jpg") == 0
    assert storage.row_index_for_path("/gallery/b.jpg") == 1
    assert storage.row_index_for_path("gallery/nested/c.jpg") == 2
    assert storage.row_index_for_path("/gallery/missing.jpg") is None
    assert storage.row_index_for_path("/gallery/a.jpg") == storage.row_index_for_path("gallery/a.jpg")


def test_size_raises_for_missing_item(storage: Storage) -> None:
    with pytest.raises(FileNotFoundError):
        storage.size("/gallery/missing.jpg")


def test_memory_resolve_local_file_path_returns_none_for_missing_item(
    memory: MemoryStorage,
) -> None:
    assert memory.resolve_local_file_path("/gallery/missing.jpg") is None
