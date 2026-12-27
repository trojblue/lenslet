import base64
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from lenslet.embeddings.cache import EmbeddingCache
from lenslet.embeddings.detect import EmbeddingSpec
from lenslet.embeddings.index import EmbeddingIndex, EmbeddingIndexError
from lenslet.embeddings.io import decode_base64_vector

np = pytest.importorskip("numpy")


@pytest.fixture(params=[False, True], ids=["numpy", "faiss"])
def prefer_faiss(request: pytest.FixtureRequest) -> bool:
    if request.param:
        pytest.importorskip("faiss")
    return request.param


def _write_vectors(path: Path, vectors: np.ndarray) -> EmbeddingSpec:
    column = pa.FixedSizeListArray.from_arrays(pa.array(vectors.ravel()), vectors.shape[1])
    pq.write_table(pa.table({"clip": column}), path)
    return EmbeddingSpec("clip", vectors.shape[1], "float", "cosine")


def test_exact_cosine_threshold_respects_hidden_rows_and_near_duplicates(
    tmp_path: Path, prefer_faiss: bool,
) -> None:
    # These distinct directions round to identical float32 unit vectors.
    seed = np.array([3, 21], dtype=np.float32)
    near = seed.copy()
    near[0] = np.nextafter(near[0], np.float32(np.inf))
    vectors = np.array([
        seed, seed * 0, near, seed, seed * 2, -seed, seed, -near, [21, -3], [1, 0],
    ], dtype=np.float32)
    path = tmp_path / "images.parquet"
    spec = _write_vectors(path, vectors)
    cache = EmbeddingCache(tmp_path / "cache")
    visible = {i: f"row-{i}.jpg" for i in range(1, len(vectors))}
    for _ in range(2):  # Both the new index and its disk cache must keep these distinctions.
        index = EmbeddingIndex(str(path), spec, visible, cache=cache, prefer_faiss=prefer_faiss)
        assert (index._faiss_index is not None) == prefer_faiss
        for invalid in (0, 1):
            with pytest.raises(EmbeddingIndexError, match="no embedding"):
                index.search_by_row_index(invalid, top_k=1)
        with pytest.raises(EmbeddingIndexError, match="zero magnitude"):
            index.search_by_vector(np.zeros(2), top_k=1)

        for k, expected in ((1, [6]), (2, [6, 3]), (10, [6, 3, 4])):
            matches = index.search_by_row_index(6, top_k=k, min_score=1.0)
            assert [(m.row_index, m.score) for m in matches] == [(row, 1.0) for row in expected]
        matches = index.search_by_vector(seed, top_k=10, min_score=1.0)
        assert [m.row_index for m in matches] == [3, 4, 6]
        assert not index.search_by_row_index(6, top_k=3, min_score=np.nextafter(1.0, 2.0))
        all_scores = {m.row_index: m.score for m in index.search_by_vector(seed, top_k=10, min_score=-1.0)}
        assert len(all_scores) == 8
        assert all_scores[5] == -1.0
        assert 0.999999 < all_scores[2] < 1.0
        assert -1.0 < all_scores[7] < -0.999999
        assert all_scores[8] == 0.0

    cached = cache.load(str(path), spec)
    assert cached is not None
    matrix, rows = cached
    np.testing.assert_array_equal(rows, np.flatnonzero(vectors.any(axis=1)))
    np.testing.assert_array_equal(matrix, vectors[rows])


def test_cosine_search_agrees_with_double_precision_on_nontrivial_vectors(
    tmp_path: Path, prefer_faiss: bool,
) -> None:
    vectors = np.random.default_rng(27).standard_normal((127, 32), dtype=np.float32)
    path = tmp_path / "images.parquet"
    spec = _write_vectors(path, vectors)
    visible = {i: f"{i}.jpg" for i in range(len(vectors)) if i % 5 != 0}
    index = EmbeddingIndex(str(path), spec, visible, prefer_faiss=prefer_faiss)
    assert (index._faiss_index is not None) == prefer_faiss
    unit = vectors.astype(np.float64)
    unit /= np.linalg.norm(unit, axis=1)[:, None]
    for row in (1, 13, 76, 119):
        [own] = index.search_by_vector(vectors[row], top_k=1, min_score=1)
        assert (own.row_index, own.score) == (row, 1.0)
        matches = index.search_by_row_index(row, top_k=9)
        scores = unit @ unit[row]
        expected = sorted(visible, key=lambda i: -scores[i])[:9]
        assert [m.row_index for m in matches] == expected
        assert [m.score for m in matches] == pytest.approx(scores[expected], abs=1e-12)
        assert matches[0].score == 1.0


def test_extreme_float32_vectors_keep_their_direction(tmp_path: Path, prefer_faiss: bool) -> None:
    path = tmp_path / "images.parquet"
    vectors = np.array([[1e-35, 1e-35], [1e35, -1e35], [0, 0], [-3, -3]], dtype=np.float32)
    spec = _write_vectors(path, vectors)
    visible = {i: f"{i}.jpg" for i in range(len(vectors))}
    index = EmbeddingIndex(str(path), spec, visible, prefer_faiss=prefer_faiss)
    assert [m.row_index for m in index.search_by_row_index(0, top_k=1, min_score=1.0)] == [0]
    encoded = base64.b64encode(vectors[0].astype("<f4").tobytes()).decode("ascii")
    query = decode_base64_vector(encoded, dimension=2)
    assert [m.score for m in index.search_by_vector(query, top_k=4)] == [1.0, 0.0, -1.0]
    assert index.search_by_vector(vectors[1], top_k=1)[0].row_index == 1
