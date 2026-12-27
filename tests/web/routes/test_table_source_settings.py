from __future__ import annotations

import asyncio
import os
from io import BytesIO
from pathlib import Path
from threading import Event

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
from lenslet.storage.table.launch import TableLaunchRequest, prepare_table_launch
from lenslet.web.context import get_app_context
from lenslet.web.models import LaunchSessionPayload
from lenslet.workspace import Workspace


def _make_image(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (8, 6), color=(20, 40, 60)).save(path, format="JPEG")


def _write_parquet(path: Path, data: dict) -> None:
    table = pa.table(data)
    pq.write_table(table, path)


def _same_path_table(tmp_path: Path) -> FastAPI:
    return create_app_from_table(
        [{"path": "photo.png", "original": "red.png", "alternate": "blue.png"}],
        options=TableAppOptions(
            base_dir=str(tmp_path),
            source_column="original",
            path_column="path",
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
        "columns": [],
        "warning": None,
    }


def test_single_image_column_needs_no_link_identifier(tmp_path: Path) -> None:
    _make_image(tmp_path / "a.jpg")
    app = create_app_from_table(
        [{"source": "a.jpg", "caption": "Dune", "rating": 3}],
        options=TableAppOptions(base_dir=str(tmp_path), source_column="source", skip_dimension_probe=True),
    )
    client = TestClient(app)
    assert "source_column_id" not in client.get("/health").json()["table_launch_status"]
    assert client.get("/table/source-columns").json()["source_column_id"] is None


def test_health_can_identify_named_image_choices_without_sampling_metadata(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _make_image(tmp_path / "a.jpg")
    app = create_app_from_table(
        [{"source": "a.jpg", "path": "first.jpg", "caption": "Dune"}],
        options=TableAppOptions(
            base_dir=str(tmp_path), source_column="source", path_column="path", skip_dimension_probe=True,
        ),
    )
    storage = get_app_context(app).storage
    monkeypatch.setattr(storage, "_sample_column_values", lambda name: pytest.fail(f"Sampled {name} on health"))
    assert TestClient(app).get("/health").json()["table_launch_status"]["source_column_id"]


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
            ),
        )
    )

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


def test_stale_column_cannot_read_or_export_a_different_image_at_the_same_path(tmp_path: Path) -> None:
    for color in ("red", "blue"):
        Image.new("RGB", (8, 6), color=color).save(tmp_path / f"{color}.png")
    app = _same_path_table(tmp_path)

    async def check() -> None:
        transport = httpx.ASGITransport(app=app)
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=transport, base_url="http://test",
        ) as client:
            params = {"path": "/photo.png"}
            column = (await client.get("/table/source-columns")).json()["source_column_id"]
            headers = {
                "X-Lenslet-Image-Column": column,
                "X-Lenslet-Client-Session": "column-read",
                "X-Lenslet-Query-Revision": "1",
            }
            query = {"path": "/", "recursive": True, "limit": 1}
            red = await client.get("/file", params=params, headers=headers)
            assert red.content == (tmp_path / "red.png").read_bytes()
            switch = await client.post("/table/source-column", json={"source_column": "alternate"})
            assert switch.status_code == 200
            export = {"v": 2, "paths": ["/photo.png", "/photo.png"]}
            for stale in (
                await client.get("/file", params=params, headers=headers),
                await client.get("/thumb", params=params, headers=headers),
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
            assert blue.content == (tmp_path / "blue.png").read_bytes()
            assert (await client.get("/thumb", params=params, headers=headers)).status_code == 200
            assert (await client.get("/metadata", params=params, headers=headers)).status_code == 200
            assert (await client.get("/item/detail", params=params, headers=headers)).status_code == 200
            assert (await client.get("/item", params=params)).status_code == 200
            assert (await client.post("/export-comparison", json=export, headers=headers)).status_code == 200
            assert (await client.get("/folders", params={"recursive": "1"}, headers=headers)).status_code == 200
            assert (await client.post("/folders/query", json=query, headers=headers)).status_code == 200
            assert (await client.post("/folders/facets", json=query, headers=headers)).status_code == 200

    asyncio.run(check())


def test_same_path_media_revalidates_after_an_image_column_switch(tmp_path: Path) -> None:
    # Ordinary stat-based ETags collide for two equally sized images with
    # the same timestamp, even when the actual files are different.
    for color in ("red", "blue"):
        path = tmp_path / f"{color}.png"
        Image.new("RGB", (8, 6), color=color).save(path, compress_level=0)
        os.utime(path, (1_700_000_000, 1_700_000_000))
    assert (tmp_path / "red.png").stat().st_size == (tmp_path / "blue.png").stat().st_size
    app = _same_path_table(tmp_path)

    async def check() -> None:
        transport = httpx.ASGITransport(app=app)
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=transport, base_url="http://test",
        ) as client:
            params = {"path": "/photo.png"}
            original = {route: await client.get(route, params=params) for route in ("/file", "/thumb")}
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

    asyncio.run(check())


@pytest.mark.parametrize(("path", "alternate"), [
    ("sample.jpg", "alternate.png"),
    ("sample.png", "alternate.asset"),
])
def test_media_and_metadata_follow_the_source_format_when_the_gallery_name_stays_fixed(
    tmp_path: Path, path: str, alternate: str,
) -> None:
    _make_image(tmp_path / "original.jpg")
    info = PngInfo()
    info.add_itxt("qfty_meta", '{"prompt":"beta prompt","model":"beta-model"}')
    Image.new("RGB", (16, 8), "blue").save(tmp_path / alternate, format="PNG", pnginfo=info)
    app = create_app_from_table(
        [dict(path=path, name="legacy.jpg", original="original.jpg", alternate=alternate)],
        options=TableAppOptions(base_dir=str(tmp_path), source_column="original", path_column="path"),
    )

    async def check() -> None:
        transport = httpx.ASGITransport(app=app)
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=transport, base_url="http://test",
        ) as client:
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

    asyncio.run(check())


@pytest.mark.parametrize("pause_at", ["queued", "after_read"])
def test_delayed_thumbnail_cannot_replace_new_image_or_dimensions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, pause_at: str,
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
        make_thumbnail = TableStorage.get_or_build_thumbnail

        def pause_before_read(owner: TableStorage, path: str) -> bytes:
            pause_first()
            return make_thumbnail(owner, path)

        monkeypatch.setattr(TableStorage, "get_or_build_thumbnail", pause_before_read)
    else:
        read_bytes = MediaReadService.read_bytes

        def pause_after_read(owner: MediaReadService, path: str, source: str) -> bytes:
            data = read_bytes(owner, path, source)
            pause_first()
            return data

        monkeypatch.setattr(MediaReadService, "read_bytes", pause_after_read)

    async def check() -> None:
        transport = httpx.ASGITransport(app=app)
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=transport, base_url="http://test",
        ) as client:
            params = {"path": "/photo.png"}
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
            assert original_snapshot.get_cached_thumbnail("/photo.png") == previous.content
            assert (await client.get("/thumb", params=params)).content == current.content
            assert storage.get_dimensions("/photo.png") == (29, 35)
            folder = await client.get("/folders", params={"path": "/", "recursive": "1"})
            [item] = folder.json()["items"]
            assert (item["width"], item["height"]) == (29, 35)

    asyncio.run(check())


def test_denied_column_leaves_the_live_table_intact_during_and_after_the_probe(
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
        _make_image(tmp_path / name)
    app = create_app_from_table(
        [
            {"path": "photo.jpg", "original": "red.jpg", "candidate": "s3://bucket/one.jpg"},
            {"path": "sibling.jpg", "original": "blue.jpg", "candidate": None},
        ],
        options=TableAppOptions(base_dir=str(tmp_path), source_column="original", path_column="path"),
    )

    async def check() -> None:
        transport = httpx.ASGITransport(app=app)
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=transport, base_url="http://test",
        ) as client:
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

    asyncio.run(check())


def test_health_exposes_redacted_table_launch_status(tmp_path: Path) -> None:
    _make_image(tmp_path / "media" / "a.jpg")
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
    assert status["source_table_rows"] == 2
    assert status["gallery_rows"] == 1
    assert status["skipped_rows"]["total"] == 1
    assert status["skipped_rows"]["local_missing"] == 1
    assert status["dimension_coverage"] == {"known": 1, "missing": 0, "total": 1}
    assert status["original_media_policy"]["mode"] == "local_streaming"
    assert status["original_media_policy"]["source_kind"] == "local"
    assert status["original_media_policy"]["redacted_origin"] == "[local path]"

    folder = client.get("/folders", params={"path": "/", "recursive": "1"})
    assert folder.status_code == 200
    [item] = folder.json()["items"]
    assert item["original_media"]["mode"] == "local_streaming"
    assert item["original_media"]["redacted_origin"] == "[local path]"

    query = client.post("/folders/query", headers={
        "X-Lenslet-Client-Session": "source-policy-test",
        "X-Lenslet-Query-Revision": "1",
    }, json={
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
    _make_image(tmp_path / "unused.jpg")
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
            ),
        )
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
