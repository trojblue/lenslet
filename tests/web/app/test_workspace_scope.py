from __future__ import annotations

from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from fastapi import FastAPI
from PIL import Image

from lenslet.server import LocalAppOptions, TableAppOptions, create_app, create_app_from_table
from lenslet.storage.table import TableStorage
from lenslet.web.app.launch_session import build_launch_session_payload
from lenslet.workspace import Workspace
from tests.helpers import LOCAL_ORIGIN, local_client


@pytest.mark.anyio
async def test_reopening_a_temporary_folder_cannot_write_into_the_permanent_workspace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = tmp_path / "gallery"
    root.mkdir()
    Image.new("RGB", (12, 8)).save(root / "one.jpg")
    monkeypatch.setattr(Workspace, "temp_root", staticmethod(lambda: tmp_path / "temp"))

    def launch(no_write: bool) -> FastAPI:
        return create_app(
            str(root),
            options=LocalAppOptions(no_write=no_write, trusted_write_origins=(LOCAL_ORIGIN,)),
        )

    async with local_client(launch(no_write=True)) as client:
        temporary = (await client.get("/health")).json()["workspace_id"]
    async with local_client(launch(no_write=False)) as client:
        permanent = (await client.get("/health")).json()["workspace_id"]
        assert permanent != temporary
        client.headers["X-Lenslet-Workspace"] = temporary
        folder = {"id": "one", "name": "One", "pool": {"kind": "folder", "path": "/"}, "view": {}}
        stale = await client.post("/views", json=folder)
        assert stale.status_code == 409 and stale.json()["error"] == "workspace_changed"
        assert not (root / ".lenslet" / "views.json").exists()
        client.headers["X-Lenslet-Workspace"] = permanent
        Image.new("RGB", (12, 8)).save(root / "two.jpg")
        assert (await client.post("/refresh")).status_code == 200
        assert (await client.get("/health")).json()["workspace_id"] == permanent
    async with local_client(launch(no_write=False)) as client:
        assert (await client.get("/health")).json()["workspace_id"] == permanent
    # Indexing may need its own writable temporary directory even when
    # the owner explicitly disabled mutations on the requested workspace.
    read_only = create_app(str(root), options=LocalAppOptions(
        workspace=Workspace.for_dataset(str(root), can_write=False),
        trusted_write_origins=(LOCAL_ORIGIN,),
    ))
    async with local_client(read_only) as client:
        health = (await client.get("/health")).json()
        assert health["workspace_id"] != permanent
        assert health["can_write"] is False
        assert (await client.post("/views", json=folder)).status_code == 403


@pytest.mark.anyio
async def test_changing_directories_keeps_refresh_and_writes_on_the_open_album(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    first, other = tmp_path / "work", tmp_path / "elsewhere"
    for parent, photo in ((first, "one"), (other, "two")):
        folder = parent / "album"
        folder.mkdir(parents=True)
        Image.new("RGB", (12, 8)).save(folder / f"{photo}.jpg")
    monkeypatch.chdir(first)
    options = LocalAppOptions(trusted_write_origins=(LOCAL_ORIGIN,))
    async with local_client(create_app("album", options=options)) as client:
        scope = (await client.get("/health")).json()["workspace_id"]
        client.headers["X-Lenslet-Workspace"] = scope
        monkeypatch.chdir(other)
        view = {"id": "crop", "name": "Crop", "pool": {"kind": "folder", "path": "/"}, "view": {}}
        (await client.post("/views", json=view)).raise_for_status()
        (await client.patch(
            "/item?path=/one.jpg", headers={"Idempotency-Key": "rate"}, json={"base_version": 1, "set_star": 4},
        )).raise_for_status()
        (await client.post("/refresh")).raise_for_status()
        assert [i["path"] for i in (await client.get("/folders?path=/")).json()["items"]] == ["/one.jpg"]

    assert not (other / "album" / ".lenslet").exists()
    async with local_client(create_app(str(first / "album"), options=options)) as client:
        assert (await client.get("/health")).json()["workspace_id"] == scope
        assert (await client.get("/item?path=/one.jpg")).json()["star"] == 4
        assert (await client.get("/views")).json()["views"][0]["id"] == "crop"


@pytest.mark.parametrize("on_disk", [False, True], ids=["in-memory", "items.parquet"])
@pytest.mark.anyio
async def test_replacing_a_table_rejects_stale_edits_to_the_same_logical_path(
    tmp_path: Path, on_disk: bool,
) -> None:
    Image.new("RGB", (8, 6), "red").save(tmp_path / "red.png")
    Image.new("RGB", (8, 6), "blue").save(tmp_path / "blue.png")
    # Put the replacement outside the metadata sample at either end.
    middle = TableStorage.BROWSE_SIGNATURE_SAMPLE_SIZE
    rows = [
        {"path": f"{idx:04}.png", "source": "red.png", "alternate": "blue.png"}
        for idx in range(2 * middle + 1)
    ]
    path = "/" + rows[middle]["path"]

    def launch(token: str) -> FastAPI:
        if on_disk:
            return create_app(str(tmp_path), options=LocalAppOptions(
                source_column="source", path_column="path", trusted_write_origins=(LOCAL_ORIGIN,),
            ))
        return create_app_from_table(rows, options=TableAppOptions(
            source_column="source", path_column="path", base_dir=str(tmp_path),
            workspace=Workspace.for_dataset(str(tmp_path), can_write=True),
            trusted_write_origins=(LOCAL_ORIGIN,),
            launch_session=build_launch_session_payload(
                kind="remote_parquet", loaded_from_label="Table",
                raw_target=f"https://example.test/items.parquet?token={token}",
            ),
        ))

    if on_disk:
        pq.write_table(pa.Table.from_pylist(rows), tmp_path / "items.parquet")
    async with local_client(launch("one")) as client:
        first = (await client.get("/health")).json()["workspace_id"]
        client.headers["X-Lenslet-Workspace"] = first
        switch = await client.post("/table/source-column", json={"source_column": "alternate"})
        assert switch.status_code == 200
        assert (await client.get("/health")).json()["workspace_id"] == first
    async with local_client(launch("two")) as client:
        assert (await client.get("/health")).json()["workspace_id"] == first
    rows[middle]["source"] = "blue.png"
    if on_disk:
        pq.write_table(pa.Table.from_pylist(rows), tmp_path / "items.parquet")
    async with local_client(launch("two")) as client:
        current = (await client.get("/health")).json()["workspace_id"]
        assert current != first
        stale = await client.patch(
            "/item", params={"path": path}, json={"base_version": 1, "set_notes": "red"},
            headers={"X-Lenslet-Workspace": first, "Idempotency-Key": "earlier-tab"},
        )
        assert stale.status_code == 409 and stale.json()["error"] == "workspace_changed"
        assert (await client.get("/item", params={"path": path})).json()["notes"] == ""
