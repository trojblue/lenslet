from pathlib import Path
import os

import pytest
import pyarrow as pa
import pyarrow.parquet as pq

from lenslet.embeddings.cache import EmbeddingCache
from lenslet.embeddings.config import EmbeddingConfig
from lenslet.embeddings.detect import detect_embeddings
from lenslet.embeddings import index
from lenslet.embeddings.index import EmbeddingManager
from lenslet.storage.table import TableStorage, TableStorageOptions
from lenslet.workspace import Workspace
from tests.embeddings.fixtures import embedding_table, encode_vector
from tests.helpers import make_image

np = pytest.importorskip("numpy")


def _workspace_cache(root: Path, *, allow_write: bool = True) -> EmbeddingCache:
    workspace = Workspace.for_dataset(str(root), can_write=True)
    workspace.ensure()
    cache_dir = workspace.embedding_cache_dir()
    assert cache_dir is not None
    return EmbeddingCache(cache_dir, allow_write=allow_write)


def _build_manager(root: Path, table: pa.Table, cache: EmbeddingCache) -> tuple[EmbeddingManager, str]:
    parquet_path = root / "items.parquet"
    pq.write_table(table, parquet_path)
    storage = TableStorage(table, options=TableStorageOptions(root=str(root)))
    detection = detect_embeddings(table.schema, EmbeddingConfig())
    manager = EmbeddingManager(
        parquet_path=str(parquet_path),
        detection=detection.available,
        rejected=detection.rejected,
        row_to_path=storage.row_index_map(),
        cache=cache,
    )
    return manager, str(parquet_path)


def _search_two_images(
    root: Path, *, allow_write: bool,
) -> tuple[EmbeddingManager, str, EmbeddingCache]:
    paths = ["a.jpg", "b.jpg"]
    for name in paths:
        make_image(root / name)
    vectors = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]]
    cache = _workspace_cache(root, allow_write=allow_write)
    manager, source = _build_manager(root, embedding_table(paths, vectors), cache)
    manager.search_by_vector("clip", encode_vector(vectors[0]), top_k=1, min_score=None)
    return manager, source, cache


def test_embedding_cache_write_and_invalidate(tmp_path: Path) -> None:
    root = tmp_path / "clip=training"
    manager, parquet_path, cache = _search_two_images(root, allow_write=True)
    cache_files = list(cache.root.glob("*.npz"))
    assert cache_files

    cached = cache.load(parquet_path, manager.available[0])
    assert cached is not None

    original_cache_path = cache.cache_path(parquet_path, manager.available[0])
    assert original_cache_path is not None

    make_image(root / "c.jpg")
    table_updated = embedding_table(
        ["a.jpg", "b.jpg", "c.jpg"],
        [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
    )
    pq.write_table(table_updated, parquet_path)
    updated_cache_path = cache.cache_path(parquet_path, manager.available[0])
    assert updated_cache_path is not None
    assert updated_cache_path != original_cache_path


@pytest.mark.parametrize("during_read", [False, True])
def test_replaced_table_does_not_inherit_cached_vectors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, during_read: bool,
) -> None:
    paths = ["a.jpg", "b.jpg"]
    for path in paths:
        make_image(tmp_path / path)
    vectors = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]]
    cache = EmbeddingCache(tmp_path / "cache")
    manager, source = _build_manager(tmp_path, embedding_table(paths, vectors), cache)
    replacement = tmp_path / "next.parquet"
    pq.write_table(embedding_table(paths, list(reversed(vectors))), replacement)
    original = os.stat(source)
    assert replacement.stat().st_size == original.st_size
    os.utime(replacement, ns=(original.st_atime_ns, original.st_mtime_ns))
    read = index.load_embedding_matrix

    def replace_after_read(path: str, name: str) -> tuple[np.ndarray, str]:
        data = read(path, name)
        os.replace(replacement, source)
        return data

    query = encode_vector(vectors[0])
    with monkeypatch.context() as patch:
        if during_read:
            patch.setattr(index, "load_embedding_matrix", replace_after_read)
        manager.search_by_vector("clip", query, top_k=1, min_score=None)
    if not during_read:
        os.replace(replacement, source)

    refreshed = EmbeddingManager(source, manager.available, [], dict(enumerate(paths)), cache=cache)
    best = refreshed.search_by_vector("clip", query, top_k=1, min_score=None)
    assert best[0].path == "b.jpg"


def test_embedding_cache_reports_corrupt_load_failure(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    make_image(tmp_path / "a.jpg")
    table = embedding_table(["a.jpg"], [[1.0, 0.0, 0.0]])
    cache = _workspace_cache(tmp_path)
    manager, parquet_path = _build_manager(tmp_path, table, cache)
    cache_path = cache.cache_path(parquet_path, manager.available[0])
    assert cache_path is not None
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    cache_path.write_bytes(b"not an npz cache")

    assert cache.load(parquet_path, manager.available[0]) is None
    warning = capsys.readouterr().err
    assert "embedding cache degraded: failed to load cache:" in warning
    assert "startup continues without it" in warning


def test_embedding_cache_respects_no_write(tmp_path: Path) -> None:
    _, _, cache = _search_two_images(tmp_path, allow_write=False)
    assert list(cache.root.glob("*.npz")) == []
