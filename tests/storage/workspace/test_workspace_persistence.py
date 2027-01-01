from __future__ import annotations

import tempfile
from pathlib import Path

import pytest

from lenslet.web.app.factory import create_app
from lenslet.web.sync.labels import _load_label_state
from lenslet.workspace import Workspace
from tests.helpers import app_client, make_image


@pytest.fixture
def workspace(tmp_path: Path) -> Workspace:
    return Workspace(root=tmp_path / ".lenslet", can_write=True)


@pytest.fixture
def gallery(tmp_path: Path) -> Path:
    root = tmp_path / "gallery"
    make_image(root / "sample.jpg", (4, 4), (32, 64, 128))
    return root


def test_workspace_for_parquet_uses_sidecar_and_cache_paths(tmp_path: Path) -> None:
    parquet_path = tmp_path / "items.parquet"
    workspace = Workspace.for_parquet(parquet_path, can_write=True)

    assert workspace.views_path == Path(f"{parquet_path}.lenslet.json")
    assert workspace.thumb_cache_dir() == tmp_path / "items.parquet.cache" / "thumbs"
    assert workspace.browse_cache_dir() == tmp_path / "items.parquet.cache" / "browse-cache"
    assert workspace.embedding_cache_dir() == tmp_path / "items.parquet.cache" / "embeddings_cache"
    assert workspace.og_cache_dir() == tmp_path / "items.parquet.cache" / "og-cache"
    assert workspace.labels_log_path() == tmp_path / "items.parquet.lenslet.labels.log.jsonl"
    assert workspace.labels_snapshot_path() == tmp_path / "items.parquet.lenslet.labels.snapshot.json"


def test_workspace_views_round_trip(workspace: Workspace) -> None:
    assert workspace.load_views() == {"version": 1, "views": []}

    payload = {
        "version": 2,
        "views": [
            {"id": "alpha", "name": "Alpha", "pool": {"kind": "folder", "path": "/shots"}},
        ],
    }
    workspace.write_views(payload)

    assert workspace.views_path is not None and workspace.views_path.exists()
    assert workspace.load_views() == payload


def test_workspace_labels_snapshot_round_trip(workspace: Workspace) -> None:
    payload = {
        "version": 1,
        "last_event_id": 7,
        "mutations": {},
        "items": {
            "/shots/first.jpg": {
                "tags": ["picked"],
                "notes": "keep",
                "star": 5,
                "version": 3,
                "updated_at": "2026-03-17T00:00:00+00:00",
                "updated_by": "tester",
            }
        },
    }

    workspace.write_labels_snapshot(payload)

    assert workspace.labels_snapshot_path() is not None
    assert workspace.read_labels_snapshot() == payload


def test_log_retry_checks_the_whole_record_across_a_partial_write(workspace: Workspace) -> None:
    def event(index: int, note: str) -> dict:
        return {"id": index, "notes": note, "accepted_event": {"boot_epoch": "a", "event_id": index}}

    first = event(1, "first")
    long_note = event(2, "long" * 20_000)
    last = event(3, "last")
    workspace.append_labels_log_batch([first, long_note])
    with workspace.labels_log_path().open("ab") as stream:
        stream.write(b'{"id":3,"notes":')

    with pytest.raises(RuntimeError, match="retry identity"):
        workspace.append_labels_log_batch([event(2, "short"), last])
    workspace.append_labels_log_batch([long_note, last])
    with pytest.raises(RuntimeError, match="retry identity"):
        workspace.append_labels_log(event(3, "different and longer"))
    assert workspace.read_labels_log() == [first, long_note, last]


def test_workspace_labels_log_compaction_keeps_newer_entries(workspace: Workspace) -> None:
    workspace.append_labels_log({"id": 1, "path": "/shots/first.jpg", "version": 2})
    workspace.append_labels_log({"id": 2, "path": "/shots/second.jpg", "version": 4})

    assert [entry["id"] for entry in workspace.read_labels_log()] == [1, 2]
    assert workspace.compact_labels_log(last_event_id=1, max_bytes=1) is True
    assert workspace.read_labels_log() == [{"id": 2, "path": "/shots/second.jpg", "version": 4}]


def test_workspace_read_only_write_operations_raise_permission_error(tmp_path: Path) -> None:
    workspace = Workspace.for_dataset(str(tmp_path / "gallery"), can_write=False)

    with pytest.raises(PermissionError):
        workspace.write_views({"version": 1, "views": []})

    with pytest.raises(PermissionError):
        workspace.write_labels_snapshot({"version": 1, "last_event_id": 1, "items": {}})

    with pytest.raises(PermissionError):
        workspace.append_labels_log({"id": 1})


def test_temp_workspace_key_is_stable_for_same_dataset_root(tmp_path: Path) -> None:
    dataset_root = tmp_path / "dataset"
    stable_a = Workspace.for_temp_dataset(dataset_root)
    stable_b = Workspace.for_temp_dataset(dataset_root / ".." / "dataset")
    other = Workspace.for_temp_dataset(tmp_path / "other")

    assert stable_a.root == stable_b.root
    assert stable_a.root != other.root
    assert stable_a.is_temp_workspace() is True


def test_temp_workspace_root_resolves_gettempdir_lazily(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    temp_root = tmp_path / "runtime-temp"
    dataset_root = tmp_path / "dataset"

    monkeypatch.setattr(tempfile, "gettempdir", lambda: str(temp_root))

    workspace = Workspace.for_temp_dataset(dataset_root)

    assert workspace.root is not None
    assert workspace.root.parent == temp_root / "lenslet"
    assert workspace.is_temp_workspace() is True


def test_workspace_read_results_distinguish_missing_and_invalid_views(workspace: Workspace) -> None:
    missing = workspace.load_views_result()
    assert missing.status == "missing"
    assert missing.value == {"version": 1, "views": []}

    workspace.ensure()
    assert workspace.views_path is not None
    workspace.views_path.write_text("{invalid json", encoding="utf-8")

    invalid = workspace.load_views_result()
    assert invalid.status == "invalid"
    assert invalid.value == {"version": 1, "views": []}


@pytest.mark.parametrize(
    ("tail", "status", "ids"),
    [
        ('not-json\n{"id":2,"path":"/shots/second.jpg","version":3}\n', "partial", [1, 2]),
        ('{"id":2,"path":"/shots/second.jpg"', "recoverable_tail", [1]),
    ],
    ids=["corrupt-line", "unterminated-tail"],
)
def test_workspace_reads_valid_log_entries_around_corruption(
    workspace: Workspace, tail: str, status: str, ids: list[int],
) -> None:
    workspace.ensure()
    log_path = workspace.labels_log_path()
    assert log_path is not None
    first = '{"id":1,"path":"/shots/first.jpg","version":2}\n'
    log_path.write_text(first + tail, encoding="utf-8")

    result = workspace.read_labels_log_result()

    assert result.status == status
    if status == "partial":
        assert result.invalid_entries == 1
    assert [entry["id"] for entry in result.value] == ids


@pytest.mark.parametrize(
    "damaged", [b"{invalid json", b'{"items":"\xff"}', b'{"items":[]}'],
    ids=["json", "utf8", "schema"],
)
def test_unreadable_snapshot_is_not_an_empty_workspace(workspace: Workspace, damaged: bytes) -> None:
    missing = workspace.read_labels_snapshot_result()
    assert missing.status == "missing" and missing.value is None

    workspace.ensure()
    path = workspace.labels_snapshot_path()
    assert path is not None
    path.write_bytes(damaged)
    invalid = workspace.read_labels_snapshot_result()
    assert invalid.status == "invalid" and invalid.value is None

    class _Storage:
        def ensure_sidecar(self, _path: str) -> dict:
            return {"version": 1}

        def set_sidecar(self, _path: str, _meta: dict) -> None:
            return None

    with pytest.raises(RuntimeError, match="workspace labels snapshot is unreadable"):
        _load_label_state(_Storage(), workspace)
    assert path.read_bytes() == damaged


@pytest.mark.anyio
async def test_views_route_fails_when_workspace_views_are_corrupt(gallery: Path) -> None:
    views_path = gallery / ".lenslet" / "views.json"
    views_path.parent.mkdir(parents=True, exist_ok=True)
    views_path.write_text("{invalid json", encoding="utf-8")

    async with app_client(create_app(str(gallery)), lifespan=False) as client:
        response = await client.get("/views")

    assert response.status_code == 500
    assert response.json() == {
        "error": "views_unreadable",
        "message": "workspace views are unreadable",
    }


def test_views_routes_publish_error_response_contracts(gallery: Path) -> None:
    schema = create_app(str(gallery)).openapi()
    get_responses = schema["paths"]["/views"]["get"]["responses"]
    put_responses = schema["paths"]["/views"]["put"]["responses"]

    assert get_responses["500"]["content"]["application/json"]["schema"]["$ref"].endswith("/ErrorResponse")
    assert put_responses["403"]["content"]["application/json"]["schema"]["$ref"].endswith("/ErrorResponse")
