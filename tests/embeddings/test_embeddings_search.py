import asyncio
import base64
import os
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path
from unittest.mock import Mock

import httpx
import pytest
import pyarrow as pa
import pyarrow.parquet as pq
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from lenslet.embeddings.config import EmbeddingConfig
from lenslet.embeddings.detect import columns_without_embeddings, detect_embeddings
from lenslet.embeddings.embedder import EmbedConfig
from lenslet.embeddings.index import EmbeddingMatch
from lenslet.indexing_status import IndexingLifecycle
from lenslet.web.browse import build_table_query_item_payload
from lenslet.web.context import AppContext, get_app_context, set_app_context
from lenslet.web.routes.embeddings import register_embedding_routes
from lenslet.web.runtime import AppRuntime
from lenslet.web.sync.events import EventBroker, IdempotencyCache
from lenslet.web.sync.presence import PresenceMetrics, PresenceTracker
from lenslet.web.thumbs import ThumbnailScheduler
from lenslet.storage.table import TableStorage, TableStorageOptions, load_parquet_table
from lenslet.storage.table.query_coordinator import TableQueryCoordinator
from lenslet.server import EmbeddingAppOptions, TableAppOptions, create_app, create_app_from_table
from lenslet.workspace import Workspace

np = pytest.importorskip("numpy")


def _make_image(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (8, 6), color=(20, 40, 60)).save(path, format="JPEG")


def _write_parquet(path: Path, table: pa.Table) -> None:
    pq.write_table(table, path)


def _encode_vec(vec) -> str:
    arr = np.asarray(vec, dtype="<f4")
    return base64.b64encode(arr.tobytes()).decode("ascii")


class _StubEmbeddingManager:
    available = [type("Spec", (), {"name": "clip", "dimension": 3, "dtype": "float32", "metric": "cosine"})()]
    rejected: list[object] = []

    def __init__(self) -> None:
        self.row_indices: list[int] = []
        self.paths: dict[int, str] = {}

    def for_source(
        self, _generation: object, row_index_map: Callable[[], dict[int, str]],
    ) -> "_StubEmbeddingManager":
        self.paths = row_index_map()
        return self

    @staticmethod
    def get_spec(name: str):
        return _StubEmbeddingManager.available[0] if name == "clip" else None

    def search_by_row_index(self, name: str, *, row_index: int, top_k: int, min_score: float | None):
        assert name == "clip"
        assert top_k == 1
        assert min_score is None
        self.row_indices.append(row_index)
        return [EmbeddingMatch(row_index=row_index, path="updated.jpg", score=1.0)]


def _runtime_stub(workspace: Workspace) -> AppRuntime:
    thumb_queue: ThumbnailScheduler[bytes] = ThumbnailScheduler(max_workers=1)
    return AppRuntime(
        sidecar_lock=None,
        broker=EventBroker(),
        idempotency_cache=IdempotencyCache(),
        label_writer=Mock(),
        presence=PresenceTracker(view_ttl=1.0, edit_ttl=1.0),
        presence_metrics=PresenceMetrics(),
        presence_prune_interval=1.0,
        thumb_queue=thumb_queue,
        thumb_cache=None,
        hotpath_metrics=type("Metrics", (), {"snapshot": lambda self, storage=None: {"counters": {}, "timers_ms": {}}})(),
        query_coordinator=Mock(spec=TableQueryCoordinator),
        table_source_monitor=Mock(),
    )


def test_embedding_detection_and_exclusion(tmp_path: Path):
    root = tmp_path
    _make_image(root / "a.jpg")
    _make_image(root / "b.jpg")

    embed_type = pa.list_(pa.float32(), 3)
    fixed = pa.array([[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]], type=embed_type)
    variable = pa.array([[1.0], [2.0, 3.0]], type=pa.list_(pa.float32()))

    table = pa.Table.from_arrays(
        [pa.array(["a.jpg", "b.jpg"]), fixed, variable],
        names=["path", "embed_fixed", "embed_var"],
    )
    parquet_path = root / "items.parquet"
    _write_parquet(parquet_path, table)

    schema = table.schema
    detection = detect_embeddings(schema, EmbeddingConfig())
    assert any(spec.name == "embed_fixed" for spec in detection.available)
    assert any(rej.name == "embed_var" for rej in detection.rejected)

    columns = columns_without_embeddings(schema, detection)
    table_loaded = load_parquet_table(str(parquet_path), columns=columns)
    storage = TableStorage(table_loaded, options=TableStorageOptions(root=str(root)))
    assert "embed_fixed" not in storage.sidecar_enrichment_for_path("a.jpg").get("table_fields", {})


def test_embedding_search_uses_current_request_context_storage(tmp_path: Path) -> None:
    old_image = tmp_path / "old.jpg"
    updated_image = tmp_path / "updated.jpg"
    _make_image(old_image)
    _make_image(updated_image)

    initial_storage = TableStorage(
        [{"path": "old.jpg", "source": str(old_image)}],
        options=TableStorageOptions(skip_dimension_probe=True),
    )
    updated_storage = TableStorage(
        [{"path": "updated.jpg", "source": str(updated_image)}],
        options=TableStorageOptions(skip_dimension_probe=True),
    )
    workspace = Workspace(root=tmp_path / ".lenslet", can_write=False)
    runtime = _runtime_stub(workspace)
    context = AppContext(
        storage=initial_storage,
        workspace=workspace,
        runtime=runtime,
        recursive_browse_cache=None,
        og_cache=None,
        storage_mode="table",
        storage_origin="test",
        indexing=IndexingLifecycle.ready(scope="/"),
    )
    app = FastAPI()
    manager = _StubEmbeddingManager()
    set_app_context(app, context)
    register_embedding_routes(
        app, manager, lambda _storage, row: build_table_query_item_payload(row, show_source=False),
    )
    set_app_context(app, replace(context, storage=updated_storage))

    try:
        with TestClient(app) as client:
            response = client.post(
                "/embeddings/search",
                json={"embedding": "clip", "query": {"kind": "path", "path": "/updated.jpg"}, "top_k": 1},
            )
    finally:
        runtime.thumb_queue.close()

    assert response.status_code == 200
    assert response.json()["items"][0]["path"] == "/updated.jpg"
    assert manager.row_indices == [0]
    assert manager.paths == {0: "updated.jpg"}


def test_embedding_search_by_path_and_vector(tmp_path: Path):
    root = tmp_path
    _make_image(root / "a.jpg")
    _make_image(root / "b.jpg")
    _make_image(root / "c.jpg")

    embed_type = pa.list_(pa.float32(), 3)
    embeds = pa.array(
        [
            [1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [0.0, 0.0, 1.0],
        ],
        type=embed_type,
    )
    table = pa.Table.from_arrays(
        [pa.array(["a.jpg", "b.jpg", "c.jpg"]), embeds],
        names=["path", "clip"],
    )
    parquet_path = root / "items.parquet"
    _write_parquet(parquet_path, table)

    app = create_app(str(root))
    client = TestClient(app)

    resp = client.get("/embeddings")
    assert resp.status_code == 200
    payload = resp.json()
    assert any(item["name"] == "clip" for item in payload["embeddings"])

    resp = client.post(
        "/embeddings/search",
        json={"embedding": "clip", "query": {"kind": "path", "path": "/a.jpg"}, "top_k": 2},
    )
    assert resp.status_code == 200
    items = resp.json()["items"]
    assert items[0]["path"] == "/a.jpg"
    assert items[0]["score"] == pytest.approx(1.0, rel=1e-5)

    vec_b64 = _encode_vec([0.0, 1.0, 0.0])
    resp = client.post(
        "/embeddings/search",
        json={"embedding": "clip", "query": {"kind": "vector", "vector_b64": vec_b64}, "top_k": 2},
    )
    assert resp.status_code == 200
    items = resp.json()["items"]
    assert items[0]["path"] == "/b.jpg"

    resp = client.post(
        "/embeddings/search",
        json={"embedding": "clip", "query": {"kind": "vector", "vector_b64": "not-base64"}},
    )
    assert resp.status_code == 400
    assert resp.json()["error"] == "invalid_embedding_query"

    bad_vec = _encode_vec([0.0, 1.0])
    resp = client.post(
        "/embeddings/search",
        json={"embedding": "clip", "query": {"kind": "vector", "vector_b64": bad_vec}},
    )
    assert resp.status_code == 400

    nan_vec = np.array([np.nan, 0.0, 1.0], dtype="<f4")
    resp = client.post(
        "/embeddings/search",
        json={
            "embedding": "clip",
            "query": {"kind": "vector", "vector_b64": base64.b64encode(nan_vec.tobytes()).decode("ascii")},
        },
    )
    assert resp.status_code == 400


def test_lazy_embedding_load_rejects_changed_table_source(tmp_path: Path) -> None:
    _make_image(tmp_path / "a.jpg")
    _make_image(tmp_path / "b.jpg")
    embed_type = pa.list_(pa.float32(), 2)
    source = tmp_path / "items.parquet"
    _write_parquet(
        source,
        pa.table({
            "path": ["a.jpg", "b.jpg"],
            "clip": pa.array([[1.0, 0.0], [0.0, 1.0]], type=embed_type),
        }),
    )
    app = create_app(str(tmp_path))
    replacement = tmp_path / "replacement.parquet"
    _write_parquet(
        replacement,
        pa.table({
            "path": ["a.jpg", "b.jpg"],
            "clip": pa.array([[0.0, 1.0], [1.0, 0.0]], type=embed_type),
        }),
    )
    os.replace(replacement, source)

    with TestClient(app) as client:
        response = client.post(
            "/embeddings/search",
            json={
                "embedding": "clip",
                "query": {"kind": "vector", "vector_b64": _encode_vec([1.0, 0.0])},
                "top_k": 1,
            },
        )

    assert response.status_code == 409
    assert response.json() == {
        "error": "table_source_changed",
        "message": "The source table changed; restart Lenslet to load the new snapshot.",
    }


def test_similarity_uses_current_paths_and_visible_rows_after_switch_and_restart(tmp_path: Path) -> None:
    for image in ("a.jpg", "b.jpg", "c.jpg", "d.jpg"):
        _make_image(tmp_path / image)
    vectors = np.eye(3, dtype=np.float32).tolist()
    table = pa.table({
        "original": ["a.jpg", "b.jpg", None],
        "alternate": [None, "c.jpg", "d.jpg"],
        "clip": pa.array(vectors, type=pa.list_(pa.float32(), 3)),
    })
    source = tmp_path / "images.parquet"
    _write_parquet(source, table)
    workspace = Workspace.for_dataset(str(tmp_path), can_write=True)
    workspace.ensure()
    options = TableAppOptions(
        trusted_write_origins=("http://test",),
        base_dir=str(tmp_path),
        embedding_table_path=str(source),
        embedding=EmbeddingAppOptions(preload=True),
        workspace=workspace,
    )

    async def check(initial: str, switched: str) -> None:
        app = create_app_from_table(table, options=replace(options, source_column=initial))
        transport = httpx.ASGITransport(app=app)
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=transport, base_url="http://test", headers={"Origin": "http://test"},
        ) as client:
            headers = {"X-Lenslet-Image-Column": (await client.get("/table/source-columns")).json()["source_column_id"]}

            async def verify(column: str) -> None:
                visible = {i: f"/{name}" for i, name in enumerate(table[column].to_pylist()) if name}
                for row, path in visible.items():
                    for query in (
                        {"kind": "path", "path": path},
                        {"kind": "vector", "vector_b64": _encode_vec(vectors[row])},
                    ):
                        reply = await client.post(
                            "/embeddings/search", json={"embedding": "clip", "query": query}, headers=headers,
                        )
                        assert reply.status_code == 200
                        matches = reply.json()["items"]
                        assert matches[0]["path"] == path
                        assert {item["row_index"]: item["path"] for item in matches} == visible

            await verify(initial)
            change = await client.post("/table/source-column", json={"source_column": switched})
            assert change.status_code == 200
            for query in (
                {"kind": "path", "path": "/a.jpg"},
                {"kind": "vector", "vector_b64": _encode_vec(vectors[0])},
            ):
                stale = await client.post(
                    "/embeddings/search", json={"embedding": "clip", "query": query}, headers=headers,
                )
                assert stale.status_code == 409
                assert stale.json() == {"detail": "image_column_changed"}
            headers["X-Lenslet-Image-Column"] = change.json()["source_column_id"]
            await verify(switched)

    asyncio.run(check("original", "alternate"))
    asyncio.run(check("alternate", "original"))


@pytest.mark.parametrize("show_source", [False, True])
def test_similarity_projects_ranked_browse_items_across_folders(tmp_path: Path, show_source: bool) -> None:
    for name in ("a.jpg", "b.jpg", "c.jpg"):
        _make_image(tmp_path / "originals" / name)
    table = pa.table({
        "source": ["originals/a.jpg", "originals/b.jpg", "originals/c.jpg"],
        "path": ["Coast/seed.jpg", "Forest/low.jpg", "Lake/high.jpg"],
        "sharpness": [81.71, 6.0, 70.07],
        "lighting": ["soft", "dark", "soft"],
        "description": ["private caption"] * 3,
        "clip": pa.array([[1, 0], [0, 1], [1, 0.1]], type=pa.list_(pa.float32(), 2)),
    })
    source = tmp_path / "similar.parquet"
    _write_parquet(source, table)
    app = create_app_from_table(table, options=TableAppOptions(
        base_dir=str(tmp_path), source_column="source", path_column="path",
        embedding_table_path=str(source), show_source=show_source,
    ))

    async def check() -> None:
        transport = httpx.ASGITransport(app=app)
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=transport, base_url="http://test",
        ) as client:
            storage = get_app_context(app).storage
            sidecar = storage.ensure_sidecar("/Lake/high.jpg")
            sidecar.update(star=4, notes="Keep", tags=["blue"], metrics={"review": 7.5})
            storage.set_sidecar("/Lake/high.jpg", sidecar)
            reply = await client.post("/embeddings/search", json={
                "embedding": "clip", "query": {"kind": "path", "path": "/Coast/seed.jpg"}, "top_k": 2,
            })
            assert reply.status_code == 200
            seed, other = reply.json()["items"]
            assert seed["path"] == "/Coast/seed.jpg"
            assert other["path"] == "/Lake/high.jpg"
            assert seed["score"] > other["score"]
            assert (other["width"], other["height"]) == (8, 6)
            assert other["metrics"] == {"sharpness": 70.07, "review": 7.5}
            assert other["mutable_metric_keys"] == ["review"]
            assert other["categoricals"] == {"lighting": "soft"}
            assert (other["star"], other["notes"], other["tags"]) == (4, "Keep", ["blue"])
            assert other.get("source") == ("originals/c.jpg" if show_source else None)
            assert "private caption" not in reply.text
            assert "table_fields" not in reply.text

    asyncio.run(check())


def test_embedding_search_requires_discriminated_query_payload() -> None:
    app = FastAPI()
    register_embedding_routes(app, _StubEmbeddingManager(), Mock())

    with TestClient(app) as client:
        legacy_response = client.post(
            "/embeddings/search",
            json={"embedding": "clip", "query_path": "/a.jpg", "top_k": 1},
        )
        missing_kind_response = client.post(
            "/embeddings/search",
            json={"embedding": "clip", "query": {"path": "/a.jpg"}, "top_k": 1},
        )

    assert legacy_response.status_code == 422
    assert missing_kind_response.status_code == 422


def test_embedding_search_app_failures_use_error_response_envelope() -> None:
    app = FastAPI()
    register_embedding_routes(app, None, Mock())

    schema = app.openapi()
    responses = schema["paths"]["/embeddings/search"]["post"]["responses"]
    assert responses["400"]["content"]["application/json"]["schema"]["$ref"].endswith("/ErrorResponse")
    assert responses["404"]["content"]["application/json"]["schema"]["$ref"].endswith("/ErrorResponse")

    with TestClient(app) as client:
        response = client.post(
            "/embeddings/search",
            json={"embedding": "clip", "query": {"kind": "vector", "vector_b64": _encode_vec([1, 0, 0])}},
        )

    assert response.status_code == 404
    assert response.json() == {
        "error": "embedding_search_unavailable",
        "message": "embedding search unavailable",
    }


def test_embedding_generation_defaults_to_fail_fast_load_errors() -> None:
    assert EmbedConfig().error_policy == "raise"
