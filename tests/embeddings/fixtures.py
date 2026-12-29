"""Parquet columns and API payloads for fixed-length float32 embeddings."""

import base64
from collections.abc import Sequence

import pyarrow as pa
import pytest

np = pytest.importorskip("numpy")


def encode_vector(vector: Sequence[float] | np.ndarray) -> str:
    data = np.asarray(vector, dtype="<f4").tobytes()
    return base64.b64encode(data).decode("ascii")


def embedding_table(paths: list[str], vectors: list[list[float]]) -> pa.Table:
    vector_type = pa.list_(pa.float32(), len(vectors[0]))
    return pa.table({"path": paths, "clip": pa.array(vectors, type=vector_type)})
