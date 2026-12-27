from __future__ import annotations

from dataclasses import dataclass
from threading import Lock
from typing import TYPE_CHECKING, Any, Callable, Iterable

if TYPE_CHECKING:
    import faiss
    import numpy as np

from .detect import EmbeddingSpec
from .cache import EmbeddingCache
from .dependencies import load_faiss, load_numpy
from .io import EmbeddingIOError, decode_base64_vector, load_embedding_matrix
from ..degraded import report_degraded_feature


class EmbeddingIndexError(ValueError):
    pass


def _require_numpy() -> Any:
    try:
        return load_numpy()
    except ImportError as exc:  # pragma: no cover - optional embeddings dependency
        raise EmbeddingIndexError("numpy is required for embedding search") from exc


@dataclass(frozen=True)
class EmbeddingMatch:
    row_index: int
    path: str
    score: float


class EmbeddingIndex:
    def __init__(
        self,
        parquet_path: str,
        spec: EmbeddingSpec,
        row_to_path: dict[int, str],
        cache: EmbeddingCache | None = None,
        prefer_faiss: bool = True,
    ) -> None:
        np = _require_numpy()
        if spec.metric != "cosine":
            raise EmbeddingIndexError(f"Unsupported embedding metric '{spec.metric}'")
        matrix, row_indices, dtype = _load_embedding_data(
            parquet_path=parquet_path,
            spec=spec,
            cache=cache,
        )
        matrix, row_indices = _visible_rows(matrix, row_indices, row_to_path)

        self.name = spec.name
        self.metric = spec.metric
        self.dimension = spec.dimension
        self.dtype = dtype
        self._matrix = matrix.astype(np.float32, copy=False)
        # Accumulate lengths in double precision without copying the matrix.
        self._norms = np.sqrt(np.einsum("ij,ij->i", self._matrix, self._matrix, dtype=np.float64))
        self._row_indices = row_indices
        row_indices_list = [int(row) for row in row_indices.tolist()]
        self._row_index_to_pos = {row: idx for idx, row in enumerate(row_indices_list)}
        self._paths = [row_to_path[row] for row in row_indices_list]
        self._faiss_index = _build_faiss_index(self._matrix, self._norms) if prefer_faiss else None

    def search_by_vector(
        self,
        vector: "np.ndarray",
        top_k: int,
        min_score: float | None = None,
    ) -> list[EmbeddingMatch]:
        np = _require_numpy()
        if vector.size != self.dimension:
            raise EmbeddingIndexError("query vector dimension mismatch")
        vec = vector.astype(np.float32, copy=False).reshape(-1)
        if not np.isfinite(vec).all():
            raise EmbeddingIndexError("query vector contains NaN or infinity")
        return self._search(vec, top_k, min_score, seed=None)

    def search_by_row_index(
        self,
        row_index: int,
        top_k: int,
        min_score: float | None = None,
    ) -> list[EmbeddingMatch]:
        pos = self._row_index_to_pos.get(int(row_index))
        if pos is None:
            raise EmbeddingIndexError("query path has no embedding vector")
        return self._search(self._matrix[pos], top_k, min_score, seed=pos)

    def _search(
        self, vector: "np.ndarray", top_k: int, min_score: float | None, *, seed: int | None,
    ) -> list[EmbeddingMatch]:
        np = _require_numpy()
        query = vector.astype(np.float64)
        norm = float(np.linalg.norm(query))
        if not norm:
            raise EmbeddingIndexError("query vector has zero magnitude")
        k = min(top_k, len(self._paths))
        if k <= 0 or (min_score is not None and min_score > 1):
            return []

        candidates = self._candidates((query / norm).astype(np.float32), k)
        matrix = self._matrix if candidates is None else self._matrix[candidates]
        lengths = self._norms if candidates is None else self._norms[candidates]
        scores = _cosine_scores(matrix, lengths, query, norm)

        cutoff = np.partition(scores, -k)[-k] if k < len(scores) else -1.0
        if min_score is not None:
            cutoff = max(cutoff, min_score)
        selected = np.flatnonzero(scores >= cutoff)
        positions = selected if candidates is None else candidates[selected]
        rows = self._row_indices[positions]
        # Prefer the selected image among identical vectors, then table order.
        order = np.lexsort((rows, positions != seed, -scores[selected]))[:k]
        return [
            EmbeddingMatch(int(rows[i]), self._paths[positions[i]], float(scores[selected[i]]))
            for i in order
        ]

    def _candidates(self, unit: "np.ndarray", k: int) -> "np.ndarray | None":
        """Shortlist with float32 inner products. None requests an exact scan."""
        np = _require_numpy()
        total = len(self._paths)
        if k * 2 >= total:
            return None
        # Allow for rounding in both the kth dot product and any challenger.
        # This margin controls extra work only. It never changes a score.
        fp = np.finfo(np.float32)
        margin = 4 * (self.dimension + 2) * fp.eps
        if self._faiss_index is not None:
            scores, positions = self._faiss_index.search(unit[None, :], 2 * k)
            if scores[0, k - 1] - scores[0, -1] <= margin:
                return None
            return positions[0]

        # Tiny or huge raw magnitudes could underflow or overflow the fast dot.
        if self._norms.min() < fp.tiny or self._norms.max() > fp.max / 2:
            return None
        scores = (self._matrix @ unit) / self._norms
        cutoff = np.partition(scores, -k)[-k]
        positions = np.flatnonzero(scores >= cutoff - margin)
        return positions if len(positions) <= 2 * k else None


class EmbeddingManager:
    def __init__(
        self,
        parquet_path: str,
        detection: Iterable[EmbeddingSpec],
        rejected: Iterable,
        row_to_path: dict[int, str],
        cache: EmbeddingCache | None = None,
        prefer_faiss: bool = True,
        source_guard: Callable[[], None] | None = None,
        source_generation: object | None = None,
    ) -> None:
        self.parquet_path = parquet_path
        self._specs = {spec.name: spec for spec in detection}
        self._rejected = list(rejected)
        self._row_to_path = row_to_path
        self._cache = cache
        self._prefer_faiss = prefer_faiss
        self._source_guard = source_guard
        self._source_generation = source_generation
        self._index_lock = Lock()
        self._indexes: dict[str, EmbeddingIndex] = {}

    def for_source(
        self, generation: object, row_index_map: Callable[[], dict[int, str]],
    ) -> EmbeddingManager:
        if self._source_generation is generation:
            return self
        rows = row_index_map()
        if rows == self._row_to_path:
            # A shared logical path column often keeps the same row mapping.
            self._source_generation = generation
            return self
        # Keep the old index usable by any request already searching it.
        return EmbeddingManager(
            self.parquet_path, self.available, self.rejected, rows,
            cache=self._cache, prefer_faiss=self._prefer_faiss,
            source_guard=self._source_guard, source_generation=generation,
        )

    @property
    def available(self) -> list[EmbeddingSpec]:
        return list(self._specs.values())

    @property
    def rejected(self) -> list:
        return list(self._rejected)

    def get_spec(self, name: str) -> EmbeddingSpec | None:
        return self._specs.get(name)

    def index_for(self, name: str) -> EmbeddingIndex:
        spec = self._specs.get(name)
        if spec is None:
            raise EmbeddingIndexError("embedding not found")
        with self._index_lock:
            if name not in self._indexes:
                self._indexes[name] = self._build_index(spec)
            return self._indexes[name]

    def _build_index(self, spec: EmbeddingSpec) -> EmbeddingIndex:
        if self._source_guard is not None:
            self._source_guard()
        try:
            return EmbeddingIndex(
                self.parquet_path,
                spec,
                self._row_to_path,
                cache=self._cache,
                prefer_faiss=self._prefer_faiss,
            )
        except EmbeddingIOError as exc:
            raise EmbeddingIndexError(str(exc)) from exc
        finally:
            if self._source_guard is not None:
                self._source_guard()

    def preload(self) -> None:
        for name in self._specs:
            try:
                _ = self.index_for(name)
            except EmbeddingIndexError as exc:
                report_degraded_feature(
                    "embedding preload",
                    exc,
                    detail=f"failed to preload '{name}': {exc}",
                )

    def search_by_row_index(
        self,
        name: str,
        row_index: int,
        top_k: int,
        min_score: float | None,
    ) -> list[EmbeddingMatch]:
        index = self.index_for(name)
        return index.search_by_row_index(row_index=row_index, top_k=top_k, min_score=min_score)

    def search_by_vector(
        self,
        name: str,
        vector_b64: str,
        top_k: int,
        min_score: float | None,
    ) -> list[EmbeddingMatch]:
        index = self.index_for(name)
        try:
            vector = decode_base64_vector(vector_b64, index.dimension)
        except EmbeddingIOError as exc:
            raise EmbeddingIndexError(str(exc)) from exc
        return index.search_by_vector(vector, top_k=top_k, min_score=min_score)


def _load_embedding_data(
    parquet_path: str,
    spec: EmbeddingSpec,
    cache: EmbeddingCache | None,
) -> tuple["np.ndarray", "np.ndarray", str]:
    np = _require_numpy()
    target = cache.cache_path(parquet_path, spec) if cache is not None else None
    if cache is not None:
        cached = cache.load(parquet_path, spec)
        if cached is not None:
            matrix, row_indices = cached
            return matrix, row_indices, spec.dtype

    matrix, dtype = load_embedding_matrix(parquet_path, spec.name)
    if matrix.ndim != 2:
        raise EmbeddingIndexError("embedding matrix must be 2D")
    if matrix.shape[1] != spec.dimension:
        raise EmbeddingIndexError("embedding dimension mismatch")
    if not np.isfinite(matrix).all():
        raise EmbeddingIndexError("embedding matrix contains NaN or infinity")

    # A row without an image in this column can be visible in another.
    # Cache all nonzero vectors independently of the selected images.
    row_indices = np.flatnonzero(matrix.any(axis=1))
    if row_indices.size == 0:
        raise EmbeddingIndexError("embedding matrix has no valid rows")
    if row_indices.size != len(matrix):
        matrix = matrix[row_indices]
    if cache is not None and target is not None:
        try:
            cache.save(parquet_path, spec, matrix, row_indices, expected_path=target)
        except Exception as exc:
            report_degraded_feature("embedding cache", exc, detail=f"failed to write cache: {exc}")
    return matrix, row_indices, dtype


def _visible_rows(
    matrix: "np.ndarray",
    row_indices: "np.ndarray",
    row_to_path: dict[int, str],
) -> tuple["np.ndarray", "np.ndarray"]:
    keep_positions: list[int] = []
    for pos, row in enumerate(row_indices.tolist()):
        if int(row) in row_to_path:
            keep_positions.append(pos)
    if not keep_positions:
        raise EmbeddingIndexError("embedding matrix has no valid rows")
    if len(keep_positions) != row_indices.shape[0]:
        matrix = matrix[keep_positions]
        row_indices = row_indices[keep_positions]
    return matrix, row_indices


def _build_faiss_index(matrix: "np.ndarray", norms: "np.ndarray") -> "faiss.Index | None":
    faiss = load_faiss()
    if faiss is None:  # pragma: no cover - optional dependency
        return None
    np = _require_numpy()
    try:
        index = faiss.IndexFlatIP(matrix.shape[1])
        # FAISS retains its own copy. Normalize in batches to limit peak memory.
        batch_size = (len(matrix) + 15) // 16
        for start in range(0, len(matrix), batch_size):
            section = slice(start, start + batch_size)
            unit = np.empty_like(matrix[section], order="C")
            np.divide(matrix[section], norms[section, None], out=unit)
            index.add(unit)
        return index
    except Exception as exc:  # pragma: no cover - optional dependency
        report_degraded_feature("embedding faiss index", exc, detail=f"failed to build FAISS index: {exc}")
        return None


def _cosine_scores(
    matrix: "np.ndarray", lengths: "np.ndarray", query: "np.ndarray", query_norm: float,
) -> "np.ndarray":
    np = _require_numpy()
    scores = np.einsum("ij,j->i", matrix, query, dtype=np.float64)
    scores /= lengths * query_norm

    # Even double precision can round distinct directions to exactly ±1.
    # Only collinear rows qualify. Each product of two float32 coordinates
    # is exactly representable in float64, so the equality check needs no tolerance.
    error = 4 * (query.size + 2) * np.finfo(np.float64).eps
    near = np.flatnonzero(np.abs(scores) >= 1.0 - error)
    if near.size:
        pivot = int(np.argmax(np.abs(query)))
        bound = np.nextafter(1.0, 0.0)
        np.clip(scores, -bound, bound, out=scores)
        # Bound scratch space even for a table made entirely of duplicates.
        batch_size = max(1, 1_048_576 // query.size)
        for start in range(0, near.size, batch_size):
            positions = near[start:start + batch_size]
            rows = matrix[positions]
            left = np.multiply(rows, query[pivot], dtype=np.float64)
            parallel = np.all(left == rows[:, pivot, None] * query, axis=1)
            exact = positions[parallel]
            scores[exact] = np.copysign(1.0, scores[exact])
    return scores
