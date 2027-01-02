from __future__ import annotations

import asyncio
import os
from io import BytesIO
from pathlib import Path
from threading import Event
from unittest.mock import patch

import httpx
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image
from PIL.PngImagePlugin import PngInfo

from lenslet.media_errors import RemoteMediaReadError
from lenslet.server import (
    LocalAppOptions,
    StorageAppOptions,
    TableAppOptions,
    create_app,
    create_app_from_datasets,
    create_app_from_storage,
    create_app_from_table,
)
from lenslet.storage.source.media import MediaReadService
from lenslet.storage.table import TableStorage
from lenslet.storage.table import storage as table_module
from lenslet.storage.table.launch import TableLaunchRequest, prepare_table_launch
from lenslet.storage.thumbnail_cache import (
    ReadThumbnail,
    ReducedImage,
    ThumbnailProfile,
    ThumbnailResult,
)
from lenslet.web.context import get_app_context
from lenslet.web.models import LaunchSessionPayload
from lenslet.workspace import Workspace
from tests.helpers import app_client, local_client, make_image, query_headers

ORIGIN = "http://test"


def _write_parquet(path: Path, data: dict) -> None:
    table = pa.table(data)
    pq.write_table(table, path)


def _same_path_table(tmp_path: Path, *, writable: bool = False) -> FastAPI:
    return create_app_from_table(
        [{"path": "photo.png", "original": "red.png", "alternate": "blue.png"}],
        options=TableAppOptions(
            base_dir=str(tmp_path),
            source_column="original",
            path_column="path",
            trusted_write_origins=(ORIGIN,),
            workspace=Workspace.for_dataset(str(tmp_path), can_write=True) if writable else None,
            skip_dimension_probe=True,
        ),
    )


def test_table_source_columns_disabled_outside_table_mode() -> None:
    client = TestClient(create_app_from_datasets({"demo": []}))

    response = client.get("/table/source-columns")

    assert response.status_code == 200
    assert response.json() == {
        "enabled": False,
        "current": None,
        "source_column_id": None,
        "source_publication": None,
        "columns": [],
        "warning": None,
    }


def test_single_image_column_needs_no_link_identifier(tmp_path: Path) -> None:
    make_image(tmp_path / "a.jpg")
    app = create_app_from_table(
        [{"source": "a.jpg", "caption": "Dune", "rating": 3}],
        options=TableAppOptions(base_dir=str(tmp_path), source_column="source", skip_dimension_probe=True),
    )
    client = TestClient(app)
    assert "source_column_id" not in client.get("/health").json()["table_launch_status"]
    assert client.get("/table/source-columns").json()["source_column_id"] is None


def test_source_samples_stay_with_their_publication(tmp_path: Path) -> None:
    for name in ("red.png", "blue.png"):
        make_image(tmp_path / name)
    with TestClient(_same_path_table(tmp_path, writable=True), headers={"Origin": ORIGIN}) as client:
        original = client.get("/table/source-columns").json()
        assert next(col for col in original["columns"] if col["name"] == "alternate")["sample_loadable"] == 1
        (tmp_path / "blue.png").unlink()
        assert client.get("/table/source-columns").json() == original
        alternate = client.post("/table/source-column", json={"source_column": "alternate"}).json()
        assert alternate["source_publication"] != original["source_publication"]
        assert alternate["columns"][0]["name"] == "alternate"
        assert alternate["columns"][0]["sample_loadable"] == 0
        assert client.get("/table/source-columns").json() == alternate


def test_sparse_alternate_stays_in_the_picker_without_changing_earlier_edit_keys(tmp_path: Path) -> None:
    rows = [
        {"source": f"https://a.test/{i}.jpg", "comparison": "https://b.test/last.jpg" if i == 124 else None}
        for i in range(125)
    ]
    app = create_app_from_table(
        rows,
        options=TableAppOptions(
            source_column="source", allow_local=False, skip_dimension_probe=True, trusted_write_origins=(ORIGIN,),
            workspace=Workspace.for_dataset(str(tmp_path), can_write=True),
        ),
    )
    with TestClient(app, headers={"Origin": ORIGIN}) as client:
        path = get_app_context(app).storage.items_in_scope("/")[0].path

        def save() -> str:
            result = client.patch(
                "/item", params={"path": path}, headers={"Idempotency-Key": "first-save"},
                json={"base_version": 1, "set_notes": "First view"},
            )
            assert result.status_code == 200
            return result.json()["mutation_id"]

        original = save()
        for name in ("comparison", "source"):
            changed = client.post("/table/source-column", json={"source_column": name})
            assert changed.status_code == 200
            state = client.get("/table/source-columns").json()
            assert state == changed.json()
            assert sorted(option["name"] for option in state["columns"]) == ["comparison", "source"]
            assert [option["name"] for option in state["columns"] if option["selected"]] == [name]
            health = client.get("/health").json()["table_launch_status"]
            assert health.get("source_column_id") == state["source_column_id"]
            assert bool(state["source_column_id"]) == (name == "comparison")
        assert save() == original


def test_health_can_identify_named_image_choices_without_sampling_metadata(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    make_image(tmp_path / "a.jpg")
    app = create_app_from_table(
        [{"source": "a.jpg", "path": "first.jpg", "caption": "Dune"}],
        options=TableAppOptions(
            base_dir=str(tmp_path), source_column="source", path_column="path", skip_dimension_probe=True,
        ),
    )
    storage = get_app_context(app).storage
    monkeypatch.setattr(type(storage._images), "sample", lambda self, name: pytest.fail(f"Sampled {name} on health"))
    assert TestClient(app).get("/health").json()["table_launch_status"]["source_column_id"]


@pytest.mark.parametrize("writable,public,trusted,allowed", [
    (False, False, True, False),
    (False, True, True, False),
    (True, False, True, False),
    (True, False, False, False),
    (True, True, False, True),
])
@pytest.mark.anyio
async def test_table_source_access_follows_request_permissions(
    tmp_path: Path, writable: bool, public: bool, trusted: bool, allowed: bool,
) -> None:
    make_image(tmp_path / "a.jpg")
    make_image(tmp_path / "b.jpg")
    session = LaunchSessionPayload(
        kind="local_parquet", loaded_from_label="Local Parquet",
        target_label=".../images.parquet", title_label="images.parquet",
        detail_label="Changes saved alongside the table",
    )
    app = create_app_from_table(
        [{"original": "a.jpg", "alternate": "b.jpg"}],
        options=TableAppOptions(
            base_dir=str(tmp_path), source_column="original", skip_dimension_probe=True,
            workspace=Workspace.for_dataset(str(tmp_path), can_write=writable),
            trusted_write_origins=(ORIGIN,) if trusted else (),
            allow_remote_writes=public, launch_session=session if writable else None,
        ),
    )

    async with app_client(app, base_url=ORIGIN) as client:
        for headers in ({"Origin": "https://review.example.test"}, {}):
            health = (await client.get("/health", headers=headers)).json()
            assert health["table_launch_status"]["can_switch_source"] is allowed
            if writable:
                expected = session.detail_label if allowed else "Read-only session"
                assert health["launch_session"]["detail_label"] == expected
            change = await client.post("/table/source-column", headers=headers, json={"source_column": "alternate"})
            assert change.status_code == (200 if allowed else 403)
            active = (await client.get("/table/source-columns", headers=headers)).json()
            assert active["current"] == ("alternate" if allowed else "original")
        if trusted:
            owner = (await client.get("/health", headers={"Referer": ORIGIN + "/"})).json()
            assert owner["table_launch_status"]["can_switch_source"] is True
            assert owner["can_write"] is writable
            if writable:
                assert owner["launch_session"]["detail_label"] == session.detail_label
        events = get_app_context(app).runtime.broker.replay(0)
        assert sum(event["event"] == "table-source" for event in events) == int(allowed)


def test_table_source_column_route_switches_read_only_table_source(
    monkeypatch,
) -> None:
    monkeypatch.setattr(TableStorage, "_source_header_is_image", lambda self, source: False)
    rows = [
        {
            "image_url": "https://pages.example.test/report-a",
            "candidate": "https://images.example.test/a.jpg",
            "q1": 0.25,
            "q2": None,
        },
        {
            "image_url": "https://pages.example.test/report-b",
            "candidate": "https://images.example.test/b.jpg",
            "q1": 0.75,
            "q2": None,
        },
    ]
    client = TestClient(
        create_app_from_table(
            rows,
            options=TableAppOptions(
                source_column="image_url",
                allow_local=False,
                skip_dimension_probe=True,
                trusted_write_origins=(ORIGIN,),
            ),
        ),
        headers={"Origin": ORIGIN},
    )

    health = client.get("/health").json()
    assert health["can_write"] is False
    assert health["table_launch_status"]["can_switch_source"] is True
    current = client.get("/table/source-columns")
    assert current.status_code == 200
    current_payload = current.json()
    assert current_payload["current"] == "image_url"
    original_id = current_payload["source_column_id"]
    assert len(original_id) == 16 and bytes.fromhex(original_id)
    assert client.get("/health").json()["table_launch_status"]["source_column_id"] == original_id
    assert current_payload["warning"] == "The selected source column produced no loadable gallery entries."

    switched = client.post("/table/source-column", json={"source_column": "candidate"})

    assert switched.status_code == 200
    switched_payload = switched.json()
    assert switched_payload["current"] == "candidate"
    assert switched_payload["warning"] is None
    status = client.get("/health").json()["table_launch_status"]
    assert status["source_column"] == "candidate"
    assert status["source_column_id"] == switched_payload["source_column_id"] != original_id
    assert client.get("/table/source-columns").json()["source_column_id"] == status["source_column_id"]

    # Every open tab uses the same table. Only a change of image identity
    # should prompt it to retire its cached thumbnails and originals.
    assert client.post("/table/source-column", json={"source_column": "candidate"}).status_code == 200
    assert client.post("/table/source-column", json={"source_column": "absent"}).status_code == 400
    events = get_app_context(client.app).runtime.broker.replay(0)
    assert [event["data"] for event in events if event["event"] == "table-source"] == [
        {"state": "current"},
    ]

    folder = client.get("/folders", params={"path": "/", "recursive": "1"})
    assert folder.status_code == 200
    folder_payload = folder.json()
    assert len(folder_payload["items"]) == 2
    assert folder_payload["metric_keys"] == ["q1"]
    assert folder_payload["items"][0]["metrics"] == {"q1": 0.25}
    assert folder_payload["items"][1]["metrics"] == {"q1": 0.75}
    restored = client.post("/table/source-column", json={"source_column": "image_url"})
    assert restored.json()["source_column_id"] == original_id


@pytest.fixture
def photo_pair(tmp_path: Path) -> Path:
    for color in ("red", "blue"):
        Image.new("RGB", (8, 6), color=color).save(tmp_path / f"{color}.png")
    return tmp_path


@pytest.mark.anyio
async def test_stale_column_cannot_read_or_export_a_different_image_at_the_same_path(
    photo_pair: Path,
) -> None:
    app = _same_path_table(photo_pair)

    async with local_client(app, origin=ORIGIN) as client:
        params = {"path": "/photo.png"}
        column = (await client.get("/table/source-columns")).json()["source_column_id"]
        headers = {"X-Lenslet-Image-Column": column, **query_headers("column-read")}
        query = {"path": "/", "recursive": True, "limit": 1}
        red = await client.get("/file", params=params, headers=headers)
        assert red.content == (photo_pair / "red.png").read_bytes()
        switch = await client.post("/table/source-column", json={"source_column": "alternate"})
        assert switch.status_code == 200
        export = {"v": 2, "paths": ["/photo.png", "/photo.png"]}
        for stale in (
            await client.get("/file", params=params, headers=headers),
            await client.get("/thumb", params=params, headers=headers),
            await client.get("/preview", params=params, headers=headers),
            await client.get("/item/detail", params=params, headers=headers),
            await client.get("/item", params=params, headers=headers),
            await client.get("/metadata", params=params, headers=headers),
            await client.post("/export-comparison", json=export, headers=headers),
            await client.get("/folders", params={"recursive": "1"}, headers=headers),
            await client.get("/folders/fields", headers=headers),
            await client.get("/folders/paths", headers=headers),
            await client.get("/folders/facets", headers=headers),
            await client.post("/folders/facets", json=query, headers=headers),
            await client.post("/folders/query", json=query, headers=headers),
            await client.post("/folders/query", json={**query, "window_paths": ["/photo.png"]}, headers=headers),
            await client.get("/search", params={"q": "photo"}, headers=headers),
        ):
            assert stale.status_code == 409
            assert stale.json() == {"detail": "image_column_changed"}
        headers["X-Lenslet-Image-Column"] = switch.json()["source_column_id"]
        blue = await client.get("/file", params=params, headers=headers)
        assert blue.content == (photo_pair / "blue.png").read_bytes()
        assert (await client.get("/thumb", params=params, headers=headers)).status_code == 200
        assert (await client.get("/metadata", params=params, headers=headers)).status_code == 200
        assert (await client.get("/item/detail", params=params, headers=headers)).status_code == 200
        assert (await client.get("/item", params=params)).status_code == 200
        assert (await client.post("/export-comparison", json=export, headers=headers)).status_code == 200
        assert (await client.get("/folders", params={"recursive": "1"}, headers=headers)).status_code == 200
        assert (await client.post("/folders/query", json=query, headers=headers)).status_code == 200
        assert (await client.post("/folders/facets", json=query, headers=headers)).status_code == 200


@pytest.mark.anyio
async def test_stale_image_column_cannot_edit_or_replay_another_columns_write(photo_pair: Path) -> None:
    params = {"path": "/photo.png"}
    patch = {"base_version": 1, "set_notes": "red photo"}
    event = None
    # Check the live cache and its durable replay after restarting.
    for _ in range(2):
        app = _same_path_table(photo_pair, writable=True)
        async with local_client(app, origin=ORIGIN) as client:
            column = (await client.get("/table/source-columns")).json()["source_column_id"]
            headers = {"X-Lenslet-Image-Column": column, "Idempotency-Key": "red-note"}
            accepted = await client.patch("/item", params=params, json=patch, headers=headers)
            assert accepted.status_code == 200
            if event is None:
                event = accepted.json()["accepted_event"]
            assert event == accepted.json()["accepted_event"]

            switch = await client.post("/table/source-column", json={"source_column": "alternate"})
            assert switch.status_code == 200
            for stale in (
                await client.patch("/item", params=params, json=patch, headers=headers),
                await client.patch("/item", params=params, json={"base_version": 2, "set_star": 5},
                                   headers={**headers, "Idempotency-Key": "late-rating"}),
                await client.put("/item", params=params, json={"version": 2, "tags": ["late"]}, headers=headers),
            ):
                assert stale.status_code == 409
                assert stale.json() == {"detail": "image_column_changed"}
            headers["X-Lenslet-Image-Column"] = switch.json()["source_column_id"]
            wrong_key = await client.patch("/item", params=params, json=patch, headers=headers)
            assert wrong_key.status_code == 400
            assert wrong_key.json()["error"] == "idempotency_key_reused"
            assert (await client.get("/item", params=params)).json()["version"] == 2


@pytest.mark.anyio
async def test_delayed_edits_expire_when_the_same_column_returns(photo_pair: Path) -> None:
    params = {"path": "/photo.png"}
    original = None
    accepted = None
    for _ in range(2):
        app = _same_path_table(photo_pair, writable=True)
        async with local_client(app, origin=ORIGIN) as client:
            state = (await client.get("/table/source-columns")).json()
            publication = state["source_publication"]
            status = (await client.get("/health")).json()["table_launch_status"]
            assert publication and status["source_publication"] == publication
            if original is None:
                original = publication
            else:
                assert publication != original
            headers = {
                "X-Lenslet-Image-Column": state["source_column_id"],
                "X-Lenslet-Image-Publication": original,
                "Idempotency-Key": "accepted",
            }
            patch = {"base_version": 1, "set_notes": "saved"}
            response = await client.patch("/item", params=params, json=patch, headers=headers)
            assert response.status_code == 200
            if accepted is None:
                accepted = response.json()["accepted_event"]
            assert accepted == response.json()["accepted_event"]
            for name in ("original", "alternate", "original"):
                switch = await client.post("/table/source-column", json={"source_column": name})
                current = switch.json()
                assert (current["source_publication"] == publication) == (state["current"] == name)
                state, publication = current, current["source_publication"]
            assert state["source_column_id"] == headers["X-Lenslet-Image-Column"]
            assert publication != original
            replay = await client.patch("/item", params=params, json=patch, headers=headers)
            assert replay.json()["accepted_event"] == accepted
            headers["Idempotency-Key"] = "withdrawn"
            for late in (
                await client.put("/item", params=params, json={"version": 2, "notes": "late"}, headers=headers),
                await client.patch("/item", params=params, json={"base_version": 2, "set_star": 5}, headers=headers),
            ):
                assert late.status_code == 409
                assert late.json() == {"detail": "image_column_changed"}
            assert (await client.get("/item", params=params)).json()["version"] == 2


@pytest.mark.anyio
async def test_failed_table_projection_leaves_the_original_revision_retryable(photo_pair: Path) -> None:
    app = _same_path_table(photo_pair, writable=True)
    async with local_client(app, origin=ORIGIN) as client:
        params = {"path": "/photo.png"}
        before = (await client.get("/item", params=params)).json()
        edit = {"base_version": before["version"], "set_notes": "new note"}
        headers = {"Idempotency-Key": "retry"}
        with patch("lenslet.storage.table.query_columns._sidecar_columns", side_effect=ValueError("rejected")):
            with pytest.raises(ValueError, match="rejected"):
                await client.patch("/item", params=params, json=edit, headers=headers)
        assert (await client.get("/item", params=params)).json() == before
        saved = await client.patch("/item", params=params, json=edit, headers=headers)
        assert saved.status_code == 200 and saved.json()["sidecar"]["notes"] == "new note"


@pytest.mark.anyio
async def test_patch_checks_only_edited_fields_even_if_a_revision_is_reused(photo_pair: Path) -> None:
    app = _same_path_table(photo_pair, writable=True)
    async with local_client(app, origin=ORIGIN) as client:
        async def patch(key: str, version: int, **changes: object) -> httpx.Response:
            return await client.patch(
                "/item", params={"path": "/photo.png"}, headers={"Idempotency-Key": key},
                json={"base_version": version, **changes},
            )

        assert (await patch("seed", 1, set_notes="peer", set_tags=["private", "sky"], set_star=2)).status_code == 200
        for key, before, changes in (
            ("note", {"notes": "missing"}, {"set_notes": "mine"}),
            ("rating", {"star": None}, {"set_star": 5}),
            ("list", {"tags": ["other"]}, {"set_tags": ["boat"]}),
            ("clear", {"tags": []}, {"set_tags": None}),
            ("group", {"tags": []}, {"remove_tags": [" sky "]}),
        ):
            conflict = await patch(key, 2, before=before, **changes)
            assert conflict.status_code == 409
            assert conflict.json()["current"]["notes"] == "peer"
            assert conflict.json()["current"]["version"] == 2
        group = await patch("member", 2, before={"tags": ["sky"]}, remove_tags=["sky"])
        assert group.json()["sidecar"]["tags"] == ["private"]
        note = await patch("resolved", 3, before={"notes": "peer"}, set_notes="mine")
        assert note.json()["sidecar"]["star"] == 2


@pytest.mark.anyio
async def test_same_path_media_revalidates_after_an_image_column_switch(tmp_path: Path) -> None:
    # Ordinary stat-based ETags collide for two equally sized images with
    # the same timestamp, even when the actual files are different.
    for color in ("red", "blue"):
        path = tmp_path / f"{color}.png"
        Image.new("RGB", (8, 6), color=color).save(path, compress_level=0)
        os.utime(path, (1_700_000_000, 1_700_000_000))
    assert (tmp_path / "red.png").stat().st_size == (tmp_path / "blue.png").stat().st_size
    app = _same_path_table(tmp_path)

    async with local_client(app, origin=ORIGIN) as client:
        params = {"path": "/photo.png"}
        routes = ("/file", "/thumb", "/preview")
        original = {route: await client.get(route, params=params) for route in routes}
        for route, response in original.items():
            assert response.status_code == 200
            assert response.headers["cache-control"] == "private, no-cache"
            headers = {"If-None-Match": f'"old", W/{response.headers["etag"]}'}
            cached = await client.get(route, params=params, headers=headers)
            assert cached.status_code == 304
            assert cached.headers["etag"] == response.headers["etag"]
            assert cached.headers["cache-control"] == "private, no-cache"
            assert not cached.content
        change = await client.post("/table/source-column", json={"source_column": "alternate"})
        assert change.status_code == 200
        for route, response in original.items():
            headers = {"If-None-Match": response.headers["etag"]}
            updated = await client.get(route, params=params, headers=headers)
            assert updated.status_code == 200
            assert updated.content != response.content
            assert updated.headers["etag"] != response.headers["etag"]
        part = await client.get("/file", params=params, headers={"Range": "bytes=0-7"})
        assert part.status_code == 206
        assert part.content == (tmp_path / "blue.png").read_bytes()[:8]


@pytest.mark.parametrize(("path", "alternate"), [
    ("sample.jpg", "alternate.png"),
    ("sample.png", "alternate.asset"),
])
@pytest.mark.anyio
async def test_media_and_metadata_follow_the_source_format_when_the_gallery_name_stays_fixed(
    tmp_path: Path, path: str, alternate: str,
) -> None:
    make_image(tmp_path / "original.jpg")
    info = PngInfo()
    info.add_itxt("qfty_meta", '{"prompt":"beta prompt","model":"beta-model"}')
    Image.new("RGB", (16, 8), "blue").save(tmp_path / alternate, format="PNG", pnginfo=info)
    app = create_app_from_table(
        [dict(path=path, name="legacy.jpg", original="original.jpg", alternate=alternate)],
        options=TableAppOptions(
            base_dir=str(tmp_path), source_column="original", path_column="path",
            trusted_write_origins=(ORIGIN,),
        ),
    )

    async with local_client(app, origin=ORIGIN) as client:
        params = {"path": f"/{path}"}
        for column, fmt in (("alternate", "png"), ("original", "jpeg")):
            change = await client.post("/table/source-column", json={"source_column": column})
            assert change.status_code == 200
            [item] = (await client.get("/folders")).json()["items"]
            media = await client.get("/file", params=params)
            metadata = await client.get("/metadata", params=params)
            assert item["mime"] == media.headers["content-type"] == f"image/{fmt}"
            assert metadata.json()["format"] == fmt
            if fmt == "png":
                assert metadata.json()["meta"]["quick_view_defaults"]["prompt"] == "beta prompt"


@pytest.mark.parametrize("pause_at", ["queued", "after_decode"])
@pytest.mark.parametrize("compact", [False, True])
@pytest.mark.anyio
async def test_delayed_thumbnail_cannot_replace_new_image_or_dimensions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, pause_at: str, compact: bool,
) -> None:
    Image.new("RGB", (34, 16), "red").save(tmp_path / "red.png")
    Image.new("RGB", (29, 35), "blue").save(tmp_path / "blue.png")
    monkeypatch.setattr("lenslet.web.app.shared.thumb_worker_count", lambda: 2)
    app = _same_path_table(tmp_path)
    storage = get_app_context(app).storage
    original_snapshot = storage.query_snapshot()
    started, release = Event(), Event()

    def pause_first() -> None:
        if not started.is_set():
            started.set()
            assert release.wait(timeout=10)

    if pause_at == "queued":
        resolve = TableStorage.resolve_thumbnail

        def pause_before_read(
            owner: TableStorage, path: str, read_disk: ReadThumbnail | None = None,
            *, profile: ThumbnailProfile | None = None,
        ) -> ThumbnailResult:
            pause_first()
            return resolve(owner, path, read_disk, profile=profile)

        monkeypatch.setattr(TableStorage, "resolve_thumbnail", pause_before_read)
    else:
        render_thumbnail = TableStorage._render_thumbnail

        def pause_after_decode(
            owner: TableStorage, path: str, source: str, local_file: tuple[str, os.stat_result] | None,
            profile: ThumbnailProfile,
        ) -> ReducedImage:
            image = render_thumbnail(owner, path, source, local_file, profile)
            pause_first()
            return image

        monkeypatch.setattr(TableStorage, "_render_thumbnail", pause_after_decode)

    async with local_client(app, origin=ORIGIN) as client:
        params = {"path": "/photo.png", "compact": compact}
        first = asyncio.create_task(client.get("/thumb", params=params))
        try:
            assert await asyncio.to_thread(started.wait, 3)
            change = await client.post("/table/source-column", json={"source_column": "alternate"})
            assert change.status_code == 200
            current = await asyncio.wait_for(client.get("/thumb", params=params), timeout=3)
        finally:
            release.set()
            previous = await first

        with Image.open(BytesIO(previous.content)) as original, Image.open(BytesIO(current.content)) as updated:
            assert original.size == (34, 16)
            assert updated.size == (29, 35)
        assert original_snapshot.get_dimensions("/photo.png") == (34, 16)
        assert previous.headers.get("X-Lenslet-Thumbnail") == ("compact" if compact else None)
        assert original_snapshot.get_cached_thumbnail("/photo.png") == (None if compact else previous.content)
        assert (await client.get("/thumb", params=params)).content == current.content
        assert storage.get_dimensions("/photo.png") == (29, 35)
        folder = await client.get("/folders", params={"path": "/", "recursive": "1"})
        [item] = folder.json()["items"]
        assert (item["width"], item["height"]) == (29, 35)


@pytest.mark.anyio
async def test_denied_column_leaves_the_live_table_intact_during_and_after_the_probe(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    started, release = Event(), Event()

    def deny(
        _self: MediaReadService, source: str, _name: str, *, path: str | None = None,
    ) -> None:
        started.set()
        assert release.wait(timeout=10)
        raise RemoteMediaReadError(path or source, source, "permission", "AccessDenied")

    monkeypatch.setattr(MediaReadService, "remote_header_info", deny)
    for name in ("red.jpg", "blue.jpg"):
        make_image(tmp_path / name)
    app = create_app_from_table(
        [
            {"path": "photo.jpg", "original": "red.jpg", "candidate": "s3://bucket/one.jpg"},
            {"path": "sibling.jpg", "original": "blue.jpg", "candidate": None},
        ],
        options=TableAppOptions(
            base_dir=str(tmp_path), source_column="original", path_column="path",
            trusted_write_origins=(ORIGIN,),
        ),
    )

    async with local_client(app, origin=ORIGIN) as client:
        async def check_current() -> None:
            status = (await client.get("/health")).json()["table_launch_status"]
            assert status["source_column"] == "original"
            sibling = await client.get("/file", params={"path": "/sibling.jpg"})
            assert sibling.content == (tmp_path / "blue.jpg").read_bytes()

        payload = {"source_column": "candidate"}
        pending = asyncio.create_task(client.post("/table/source-column", json=payload))
        try:
            assert await asyncio.to_thread(started.wait, 3)
            await check_current()
        finally:
            release.set()
            response = await pending
        assert response.status_code == 403
        assert (await client.post("/table/source-column", json=payload)).status_code == 403
        assert (await client.get("/table/source-columns")).json()["current"] == "original"
        await check_current()


@pytest.mark.anyio
async def test_health_counts_follow_one_source_during_a_switch() -> None:
    photo = "https://images.example.test/a.jpg"
    app = create_app_from_table(
        [{"source": photo, "alt": photo, "path": "a.jpg"}, {"source": photo, "alt": None, "path": "b.jpg"}],
        options=TableAppOptions(source_column="source", path_column="path", skip_dimension_probe=True),
    )
    storage = get_app_context(app).storage
    build = table_module.build_original_media_policy

    def switch(*args: object, **kwargs: object) -> object:
        storage.switch_source_column("alt")
        return build(*args, **kwargs)

    async with app_client(app) as client:
        with patch.object(table_module, "build_original_media_policy", side_effect=switch):
            original = (await client.get("/health")).raise_for_status().json()
        current = (await client.get("/health")).raise_for_status().json()
    for health, column, count in ((original, "source", 2), (current, "alt", 1)):
        report = health["table_launch_status"]
        assert report["source_column"] == column
        assert health["total_images"] == report["gallery_rows"] == report["dimension_coverage"]["total"] == count
        assert report["skipped_rows"]["total"] == 2 - count


def test_health_exposes_redacted_table_launch_status(tmp_path: Path) -> None:
    make_image(tmp_path / "media" / "a.jpg")
    client = TestClient(
        create_app_from_table(
            [
                {
                    "source": "media/a.jpg",
                    "path": "media/a.jpg",
                    "width": 8,
                    "height": 6,
                },
                {
                    "source": "missing.jpg",
                    "path": "missing.jpg",
                    "width": 0,
                    "height": 0,
                },
                {"source": None, "path": "empty.jpg", "width": 0, "height": 0},
            ],
            options=TableAppOptions(
                base_dir=str(tmp_path),
                source_column="source",
                path_column="path",
                skip_dimension_probe=True,
                show_source=False,
            ),
        )
    )

    response = client.get("/health")

    assert response.status_code == 200
    status = response.json()["table_launch_status"]
    assert status["source_column"] == "source"
    assert status["path_column"] == "path"
    assert status["path_mode"] == "explicit"
    assert status["root_policy"] == "base-dir"
    assert status["base_dir"] == "[local path]"
    assert status["source_table_rows"] == 3
    assert status["gallery_rows"] == 1
    assert status["skipped_rows"]["total"] == 2
    assert status["skipped_rows"]["local_missing"] == 1
    assert status["skipped_rows"]["other"] == 1
    assert status["dimension_coverage"] == {"known": 1, "missing": 0, "total": 1}
    assert status["original_media_policy"]["mode"] == "local_streaming"
    assert status["original_media_policy"]["source_kind"] == "local"
    assert status["original_media_policy"]["redacted_origin"] == "[local path]"

    folder = client.get("/folders", params={"path": "/", "recursive": "1"})
    assert folder.status_code == 200
    [item] = folder.json()["items"]
    assert item["original_media"]["mode"] == "local_streaming"
    assert item["original_media"]["redacted_origin"] == "[local path]"

    query = client.post("/folders/query", headers=query_headers("source-policy-test"), json={
        "path": "/",
        "recursive": True,
        "offset": 0,
        "limit": 1,
        "filters": {"and": []},
        "sort": {"kind": "builtin", "key": "name", "dir": "asc"},
        "projection": {"metric_keys": [], "categorical_keys": []},
    })
    assert query.status_code == 200
    [query_item] = query.json()["items"]
    assert query_item["source"] is None
    assert query_item["original_media"]["mode"] == "local_streaming"


def test_local_table_source_change_publishes_one_restart_transition(tmp_path: Path) -> None:
    source = tmp_path / "items.parquet"
    _write_parquet(source, {
        "source": ["https://example.test/a.jpg"],
        "path": ["a.jpg"],
    })
    launch = prepare_table_launch(
        TableLaunchRequest(
            parquet_path=source,
            base_dir=None,
            source_column="source",
            path_column="path",
            cache_dimensions=False,
            skip_dimension_probe=True,
        )
    )
    launch_session = LaunchSessionPayload(
        kind="local_parquet",
        loaded_from_label="Local Parquet",
        target_label=".../items.parquet",
        title_label="items.parquet",
        detail_label="Table · read-only",
    )
    app = create_app_from_storage(
        launch.storage,
        options=StorageAppOptions(
            workspace=Workspace.for_dataset(None, can_write=False),
            storage_mode="table",
            storage_origin="parquet",
            refresh="static",
            launch_session=launch_session,
        ),
    )

    with TestClient(app) as client:
        context = get_app_context(app)
        client.portal.call(context.runtime.table_source_monitor.close)
        initial = client.get("/health").json()
        replacement = tmp_path / "replacement.parquet"
        _write_parquet(replacement, {
            "source": ["https://example.test/b.jpg", "https://example.test/c.jpg"],
            "path": ["b.jpg", "c.jpg"],
        })
        os.replace(replacement, source)

        assert client.portal.call(context.runtime.table_source_monitor.poll_once) is True
        assert client.portal.call(context.runtime.table_source_monitor.poll_once) is False
        changed = client.get("/health").json()

    assert initial["table_launch_status"]["source_refresh"]["state"] == "current"
    assert changed["table_launch_status"]["source_refresh"] == {
        "state": "restart-required",
        "generation": initial["table_launch_status"]["source_refresh"]["generation"],
        "message": "The source table changed; restart Lenslet to load the new snapshot.",
    }
    assert changed["table_launch_status"]["source_table_rows"] == 1
    assert changed["table_launch_status"]["gallery_rows"] == 1
    assert changed["total_images"] == 1
    assert changed["launch_session"] == initial["launch_session"] == launch_session.model_dump(
        exclude_none=True
    )
    assert changed["refresh"] == {
        "enabled": False,
        "note": "The source table changed; restart Lenslet to load the new snapshot.",
    }
    source_events = [
        event
        for event in context.runtime.broker.replay(0)
        if event["event"] == "table-source"
    ]
    assert len(source_events) == 1
    assert str(tmp_path) not in str(source_events[0])


def test_unversioned_table_source_reports_restart_required() -> None:
    client = TestClient(
        create_app_from_table(
            [{"source": "https://example.test/a.jpg", "path": "a.jpg"}],
            options=TableAppOptions(
                source_column="source",
                path_column="path",
                skip_dimension_probe=True,
                source_refresh="restart-required",
            ),
        )
    )

    health = client.get("/health").json()

    assert health["table_launch_status"]["source_refresh"] == {
        "state": "restart-required",
        "message": "This table source cannot be checked safely; restart Lenslet to reload it.",
    }
    assert health["refresh"]["note"] == (
        "This table source cannot be checked safely; restart Lenslet to reload it."
    )


def test_projected_parquet_source_column_switch_keeps_q_metric_keys(
    tmp_path: Path,
    monkeypatch,
) -> None:
    monkeypatch.setattr(TableStorage, "_source_header_is_image", lambda self, source: False)
    make_image(tmp_path / "unused.jpg")
    _write_parquet(
        tmp_path / "items.parquet",
        {
            "image_url": [
                "https://pages.example.test/report-a",
                "https://pages.example.test/report-b",
            ],
            "candidate": [
                "https://images.example.test/a.jpg",
                "https://images.example.test/b.jpg",
            ],
            "q1": [0.2, 0.8],
            "q2": [None, 0.0],
        },
    )
    client = TestClient(
        create_app(
            str(tmp_path),
            options=LocalAppOptions(
                source_column="image_url",
                skip_dimension_probe=True,
                trusted_write_origins=(ORIGIN,),
            ),
        ),
        headers={"Origin": ORIGIN},
    )

    current = client.get("/table/source-columns")
    assert current.status_code == 200
    assert {column["name"] for column in current.json()["columns"]} >= {"image_url", "candidate"}

    switched = client.post("/table/source-column", json={"source_column": "candidate"})
    assert switched.status_code == 200
    assert switched.json()["current"] == "candidate"

    folder = client.get("/folders", params={"path": "/", "recursive": "1"})
    assert folder.status_code == 200
    folder_payload = folder.json()
    assert len(folder_payload["items"]) == 2
    assert folder_payload["metric_keys"] == ["q1", "q2"]
    assert folder_payload["items"][0]["metrics"] == {"q1": 0.2}
    assert folder_payload["items"][1]["metrics"] == {"q1": 0.8, "q2": 0.0}
