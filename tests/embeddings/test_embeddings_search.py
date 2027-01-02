import asyncio
import os
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path
from unittest.mock import Mock

import pytest
import pyarrow as pa
import pyarrow.parquet as pq
from fastapi import FastAPI

from lenslet.embeddings.config import EmbeddingConfig
from lenslet.embeddings.detect import EmbeddingSpec, columns_without_embeddings, detect_embeddings
from lenslet.embeddings.embedder import EmbedConfig
from lenslet.embeddings.index import EmbeddingMatch
from lenslet.indexing_status import IndexingLifecycle
from lenslet.web.browse import build_table_query_item_payload
from lenslet.web.context import AppContext, get_app_context, set_app_context
from lenslet.web.routes.embeddings import register_embedding_routes
from lenslet.web.runtime import AppRuntime
from lenslet.storage.table import TableStorage, TableStorageOptions, load_parquet_table
from lenslet.server import EmbeddingAppOptions, TableAppOptions, create_app, create_app_from_table
from lenslet.workspace import Workspace
from tests.embeddings.fixtures import embedding_table, encode_vector
from tests.helpers import app_client, make_image
from tests.storage.table.fixtures import table_storage

np = pytest.importorskip("numpy")


class _StubEmbeddingManager:
    available = [EmbeddingSpec("clip", 3, "float32", "cosine")]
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
    def get_spec(name: str) -> EmbeddingSpec | None:
        return _StubEmbeddingManager.available[0] if name == "clip" else None

    def search_by_row_index(
        self, name: str, *, row_index: int, top_k: int, min_score: float | None,
    ) -> list[EmbeddingMatch]:
        assert name == "clip"
        assert top_k == 1
        assert min_score is None
        self.row_indices.append(row_index)
        return [EmbeddingMatch(row_index=row_index, path="updated.jpg", score=1.0)]


def test_embedding_detection_and_exclusion(tmp_path: Path) -> None:
    make_image(tmp_path / "a.jpg")
    make_image(tmp_path / "b.jpg")

    embed_type = pa.list_(pa.float32(), 3)
    fixed = pa.array([[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]], type=embed_type)
    variable = pa.array([[1.0], [2.0, 3.0]], type=pa.list_(pa.float32()))

    table = pa.Table.from_arrays(
        [pa.array(["a.jpg", "b.jpg"]), fixed, variable],
        names=["path", "embed_fixed", "embed_var"],
    )
    parquet_path = tmp_path / "items.parquet"
    pq.write_table(table, parquet_path)

    schema = table.schema
    detection = detect_embeddings(schema, EmbeddingConfig())
    assert any(spec.name == "embed_fixed" for spec in detection.available)
    assert any(rej.name == "embed_var" for rej in detection.rejected)

    columns = columns_without_embeddings(schema, detection)
    table_loaded = load_parquet_table(str(parquet_path), columns=columns)
    storage = TableStorage(table_loaded, options=TableStorageOptions(root=str(tmp_path)))
    assert "embed_fixed" not in storage.sidecar_enrichment_for_path("a.jpg").get("table_fields", {})


@pytest.mark.anyio
async def test_embedding_search_uses_current_request_context_storage(tmp_path: Path) -> None:
    def storage_for(name: str) -> TableStorage:
        image = tmp_path / name
        make_image(image)
        return table_storage([{"path": name, "source": str(image)}])

    context = AppContext(
        storage=storage_for("old.jpg"),
        workspace=Workspace(root=tmp_path / ".lenslet", can_write=False),
        runtime=Mock(spec_set=AppRuntime),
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
    set_app_context(app, replace(context, storage=storage_for("updated.jpg")))

    async with app_client(app) as client:
        response = await client.post("/embeddings/search", json={
            "embedding": "clip", "query": {"kind": "path", "path": "/updated.jpg"}, "top_k": 1,
        })

    assert response.status_code == 200
    assert response.json()["items"][0]["path"] == "/updated.jpg"
    assert manager.row_indices == [0]
    assert manager.paths == {0: "updated.jpg"}


@pytest.mark.anyio
async def test_embedding_search_by_path_and_vector(tmp_path: Path) -> None:
    paths = ["a.jpg", "b.jpg", "c.jpg"]
    for name in paths:
        make_image(tmp_path / name)
    table = embedding_table(paths, np.eye(3, dtype=np.float32).tolist())
    pq.write_table(table, tmp_path / "items.parquet")
    async with app_client(create_app(str(tmp_path)), lifespan=False) as client:
        response = await client.get("/embeddings")
        assert response.status_code == 200
        assert any(item["name"] == "clip" for item in response.json()["embeddings"])

        path = {"kind": "path", "path": "/a.jpg"}
        vector = {"kind": "vector", "vector_b64": encode_vector([0.0, 1.0, 0.0])}
        for query, expected in ((path, "/a.jpg"), (vector, "/b.jpg")):
            response = await client.post(
                "/embeddings/search", json={"embedding": "clip", "query": query, "top_k": 2},
            )
            assert response.status_code == 200
            first = response.json()["items"][0]
            assert first["path"] == expected
            assert first["score"] == pytest.approx(1.0, rel=1e-5)

        for invalid in ("not-base64", encode_vector([0.0, 1.0]), encode_vector([np.nan, 0.0, 1.0])):
            query = {"kind": "vector", "vector_b64": invalid}
            response = await client.post(
                "/embeddings/search", json={"embedding": "clip", "query": query},
            )
            assert response.status_code == 400, invalid
            assert response.json()["error"] == "invalid_embedding_query"


@pytest.mark.anyio
async def test_lazy_embedding_load_rejects_changed_table_source(tmp_path: Path) -> None:
    paths = ["a.jpg", "b.jpg"]
    for name in paths:
        make_image(tmp_path / name)
    vectors = [[1.0, 0.0], [0.0, 1.0]]
    source = tmp_path / "items.parquet"
    pq.write_table(embedding_table(paths, vectors), source)
    app = create_app(str(tmp_path))
    replacement = tmp_path / "replacement.parquet"
    pq.write_table(embedding_table(paths, vectors[::-1]), replacement)
    os.replace(replacement, source)

    async with app_client(app) as client:
        query = {"kind": "vector", "vector_b64": encode_vector([1.0, 0.0])}
        response = await client.post(
            "/embeddings/search", json={"embedding": "clip", "query": query, "top_k": 1},
        )

    assert response.status_code == 409
    assert response.json() == {
        "error": "table_source_changed",
        "message": "The source table changed; restart Lenslet to load the new snapshot.",
    }


def test_similarity_uses_current_paths_and_visible_rows_after_switch_and_restart(tmp_path: Path) -> None:
    for image in ("a.jpg", "b.jpg", "c.jpg", "d.jpg"):
        make_image(tmp_path / image)
    vectors = np.eye(3, dtype=np.float32).tolist()
    table = pa.table({
        "original": ["a.jpg", "b.jpg", None],
        "alternate": [None, "c.jpg", "d.jpg"],
        "clip": pa.array(vectors, type=pa.list_(pa.float32(), 3)),
    })
    source = tmp_path / "images.parquet"
    pq.write_table(table, source)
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
        async with app_client(app, headers={"Origin": "http://test"}) as client:
            columns = await client.get("/table/source-columns")
            assert columns.status_code == 200
            headers = {"X-Lenslet-Image-Column": columns.json()["source_column_id"]}

            async def verify(column: str) -> None:
                visible = {i: f"/{name}" for i, name in enumerate(table[column].to_pylist()) if name}
                for row, path in visible.items():
                    for query in (
                        {"kind": "path", "path": path},
                        {"kind": "vector", "vector_b64": encode_vector(vectors[row])},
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
                {"kind": "vector", "vector_b64": encode_vector(vectors[0])},
            ):
                stale = await client.post(
                    "/embeddings/search", json={"embedding": "clip", "query": query}, headers=headers,
                )
                assert stale.status_code == 409
                assert stale.json() == {"detail": "image_column_changed"}
            headers["X-Lenslet-Image-Column"] = change.json()["source_column_id"]
            await verify(switched)

    # Reopen the workspace in a fresh event loop, as a restart would.
    asyncio.run(check("original", "alternate"))
    asyncio.run(check("alternate", "original"))


@pytest.mark.anyio
@pytest.mark.parametrize("show_source", [False, True])
async def test_similarity_projects_ranked_browse_items_across_folders(
    tmp_path: Path, show_source: bool,
) -> None:
    for name in ("a.jpg", "b.jpg", "c.jpg"):
        make_image(tmp_path / "originals" / name)
    table = pa.table({
        "source": ["originals/a.jpg", "originals/b.jpg", "originals/c.jpg"],
        "path": ["Coast/seed.jpg", "Forest/low.jpg", "Lake/high.jpg"],
        "sharpness": [81.71, 6.0, 70.07],
        "lighting": ["soft", "dark", "soft"],
        "description": ["private caption"] * 3,
        "clip": pa.array([[1, 0], [0, 1], [1, 0.1]], type=pa.list_(pa.float32(), 2)),
    })
    source = tmp_path / "similar.parquet"
    pq.write_table(table, source)
    app = create_app_from_table(table, options=TableAppOptions(
        base_dir=str(tmp_path), source_column="source", path_column="path",
        embedding_table_path=str(source), show_source=show_source,
    ))

    async with app_client(app) as client:
        storage = get_app_context(app).storage
        sidecar = storage.get_sidecar_readonly("/Lake/high.jpg")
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


@pytest.mark.anyio
async def test_embedding_search_requires_discriminated_query_payload() -> None:
    app = FastAPI()
    register_embedding_routes(app, _StubEmbeddingManager(), Mock())

    async with app_client(app) as client:
        legacy_response = await client.post(
            "/embeddings/search",
            json={"embedding": "clip", "query_path": "/a.jpg", "top_k": 1},
        )
        missing_kind_response = await client.post(
            "/embeddings/search",
            json={"embedding": "clip", "query": {"path": "/a.jpg"}, "top_k": 1},
        )

    assert legacy_response.status_code == 422
    assert missing_kind_response.status_code == 422


@pytest.mark.anyio
async def test_embedding_search_app_failures_use_error_response_envelope() -> None:
    app = FastAPI()
    register_embedding_routes(app, None, Mock())

    schema = app.openapi()
    responses = schema["paths"]["/embeddings/search"]["post"]["responses"]
    assert responses["400"]["content"]["application/json"]["schema"]["$ref"].endswith("/ErrorResponse")
    assert responses["404"]["content"]["application/json"]["schema"]["$ref"].endswith("/ErrorResponse")

    async with app_client(app) as client:
        query = {"kind": "vector", "vector_b64": encode_vector([1, 0, 0])}
        response = await client.post(
            "/embeddings/search", json={"embedding": "clip", "query": query},
        )

    assert response.status_code == 404
    assert response.json() == {
        "error": "embedding_search_unavailable",
        "message": "embedding search unavailable",
    }


def test_embedding_generation_defaults_to_fail_fast_load_errors() -> None:
    assert EmbedConfig().error_policy == "raise"
