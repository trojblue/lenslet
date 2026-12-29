import asyncio
import sys
import threading
import types
from concurrent.futures import Future
from contextlib import closing
from pathlib import Path
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from lenslet.server import create_app
from lenslet.storage.dataset import DatasetStorage
from lenslet.storage.memory import MemoryStorage
from lenslet.storage.source import media
from lenslet.storage.table import TableStorage, TableStorageOptions
from lenslet.web.hotpath import HotpathTelemetry
from lenslet.web.media import thumb_response_async
from lenslet.web.thumbs import ThumbnailScheduler
from tests.helpers import make_image
from tests.web.thumbnail_helpers import ThumbnailRequest


def _install_fake_boto(monkeypatch):
    counts = {"session": 0, "client": 0, "presign": 0}

    class FakeBotoCoreError(Exception):
        pass

    class FakeS3Client:
        def generate_presigned_url(self, operation_name, Params, ExpiresIn):
            counts["presign"] += 1
            assert operation_name == "get_object"
            return f"https://example.invalid/{Params['Bucket']}/{Params['Key']}?exp={ExpiresIn}"

    class FakeSession:
        def __init__(self) -> None:
            counts["session"] += 1

        def client(self, name: str):
            assert name == "s3"
            counts["client"] += 1
            return FakeS3Client()

    fake_boto3 = types.ModuleType("boto3")
    fake_boto3.session = types.SimpleNamespace(Session=FakeSession)

    # Client creation imports boto3 lazily. The exception types have already
    # been resolved when the storage module was imported, even without [s3].
    monkeypatch.setitem(sys.modules, "boto3", fake_boto3)
    monkeypatch.setattr(media, "_S3_CLIENT_EXCEPTIONS", (FakeBotoCoreError,))
    return counts


@pytest.mark.parametrize(("kind", "keys"), [
    ("dataset", ["a.jpg", "b.jpg"]),
    ("table", ["c.jpg", "d.jpg"]),
])
def test_storage_reuses_s3_client_per_instance(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str, keys: list[str],
) -> None:
    counts = _install_fake_boto(monkeypatch)
    if kind == "dataset":
        storage = DatasetStorage({"demo": []})
    else:
        seed = tmp_path / "seed.jpg"
        make_image(seed, (16, 12), (40, 90, 140))
        storage = TableStorage([{"source": str(seed)}], options=TableStorageOptions(root=None))

    for key in keys:
        assert f"bucket/{key}" in storage.remote_access_url(f"s3://bucket/{key}")
    assert counts == {"session": 1, "client": 1, "presign": 2}
    assert storage.s3_client_creations() == 1
    assert HotpathTelemetry().snapshot(storage).counters["s3_client_create_total"] == 1


def _occupy_worker(queue: ThumbnailScheduler, release: threading.Event) -> Future[bytes]:
    started = threading.Event()

    def block() -> bytes:
        started.set()
        release.wait(timeout=2.0)
        return b"block"

    future = queue.submit("__block__", block)
    assert started.wait(timeout=1.0)
    return future


async def _wait_for_waiters(queue: ThumbnailScheduler, count: int) -> None:
    for _ in range(100):
        if queue.stats()["waiters"] == count:
            break
        await asyncio.sleep(0.01)
    assert queue.stats()["waiters"] == count


@pytest.mark.anyio
async def test_thumb_disconnect_cancels_queued_work_and_updates_metrics() -> None:
    release, disconnected = threading.Event(), threading.Event()
    disconnected.set()
    metrics = HotpathTelemetry()
    storage = types.SimpleNamespace(get_or_build_thumbnail=Mock(return_value=b"thumb"))
    with closing(ThumbnailScheduler(max_workers=1)) as queue:
        blocked = _occupy_worker(queue, release)
        response = await thumb_response_async(
            storage, "/queued.jpg", ThumbnailRequest(disconnected), queue, hotpath_metrics=metrics,
        )
        release.set()
        assert blocked.result(timeout=1.0) == b"block"
        assert response.status_code == 204
        storage.get_or_build_thumbnail.assert_not_called()
        counters = metrics.snapshot().counters
        assert counters["thumb_disconnect_cancel_total"] == 1
        assert counters["thumb_disconnect_cancel_queued_total"] == 1
        assert queue.stats()["inflight"] == 0


@pytest.mark.anyio
async def test_thumb_disconnect_keeps_shared_generation_for_connected_waiter() -> None:
    release, disconnect = threading.Event(), threading.Event()
    metrics = HotpathTelemetry()
    storage = types.SimpleNamespace(get_or_build_thumbnail=Mock(return_value=b"thumb"))
    with closing(ThumbnailScheduler(max_workers=1)) as queue:
        blocked = _occupy_worker(queue, release)

        def request(tab: ThumbnailRequest) -> asyncio.Task:
            return asyncio.create_task(thumb_response_async(
                storage, "/shared.jpg", tab, queue, hotpath_metrics=metrics,
            ))

        first = request(ThumbnailRequest(disconnect))
        second = request(ThumbnailRequest())
        await _wait_for_waiters(queue, 3)
        disconnect.set()
        await _wait_for_waiters(queue, 2)
        release.set()
        disconnected, connected = await asyncio.gather(first, second)

        assert blocked.result(timeout=1.0) == b"block"
        assert disconnected.status_code == 204
        assert connected.status_code == 200
        assert connected.body == b"thumb"
        storage.get_or_build_thumbnail.assert_called_once_with("/shared.jpg")
        counters = metrics.snapshot().counters
        assert counters["thumb_disconnect_cancel_total"] == 1
        assert counters.get("thumb_disconnect_cancel_queued_total", 0) == 0
        assert counters.get("thumb_disconnect_cancel_inflight_total", 0) == 0
        assert queue.stats()["inflight"] == 0


@pytest.mark.anyio
async def test_thumb_disconnect_cancels_inflight_work_and_worker_stays_healthy() -> None:
    started, release = threading.Event(), threading.Event()
    metrics = HotpathTelemetry()

    def generate(_path: str) -> bytes:
        started.set()
        release.wait(timeout=2.0)
        return b"thumb"

    storage = types.SimpleNamespace(get_or_build_thumbnail=Mock(side_effect=generate))
    with closing(ThumbnailScheduler(max_workers=1)) as queue:
        response = await thumb_response_async(
            storage, "/inflight.jpg", ThumbnailRequest(started), queue, hotpath_metrics=metrics,
        )
        assert response.status_code == 204
        release.set()
        await asyncio.sleep(0.05)
        probe = queue.submit("__probe__", lambda: b"ok")
        assert probe.result(timeout=1.0) == b"ok"
        storage.get_or_build_thumbnail.assert_called_once_with("/inflight.jpg")
        counters = metrics.snapshot().counters
        assert counters["thumb_disconnect_cancel_total"] == 1
        assert counters["thumb_disconnect_cancel_inflight_total"] == 1
        assert queue.stats()["inflight"] == 0


def test_health_exposes_hotpath_metrics(tmp_path: Path) -> None:
    make_image(tmp_path / "sample.jpg", (16, 12), (40, 90, 140))
    app = create_app(str(tmp_path))
    client = TestClient(app)

    folders = client.get("/folders", params={"path": "/", "recursive": 1})
    assert folders.status_code == 200

    file_default = client.get("/file", params={"path": "/sample.jpg"})
    assert file_default.status_code == 200
    file_prefetch = client.get(
        "/file",
        params={"path": "/sample.jpg"},
        headers={"x-lenslet-prefetch": "viewer"},
    )
    assert file_prefetch.status_code == 200

    health = client.get("/health")
    assert health.status_code == 200
    payload = health.json()
    hotpath = payload["hotpath"]
    counters = hotpath["counters"]
    timers = hotpath["timers_ms"]

    assert counters["folders_recursive_requests_total"] >= 1
    assert counters["folders_recursive_items_total"] >= 1
    assert counters["file_response_local_stream_total"] >= 2
    assert counters["file_prefetch_viewer_total"] >= 1
    assert timers["folders_recursive_traversal_ms"]["count"] >= 1


def test_memory_storage_omits_s3_metric_from_hotpath_snapshot(tmp_path: Path) -> None:
    make_image(tmp_path / "sample.jpg", (16, 12), (40, 90, 140))
    storage = MemoryStorage(str(tmp_path))

    assert "s3_client_create_total" not in HotpathTelemetry().snapshot(storage).counters
