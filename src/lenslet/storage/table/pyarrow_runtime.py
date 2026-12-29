from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache
import os
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    import pyarrow as pa

PYARROW_REQUIRED = "pyarrow is required for Parquet datasets. Install with: pip install pyarrow"


@dataclass(frozen=True, slots=True)
class PyArrowRuntime:
    pyarrow: Any
    parquet: Any
    arrow_errors: tuple[type[BaseException], ...]


@lru_cache(maxsize=1)
def load_pyarrow_runtime() -> PyArrowRuntime:
    try:
        import pyarrow as pyarrow
        import pyarrow.parquet as parquet
        from pyarrow.lib import ArrowException
    except ImportError as exc:  # pragma: no cover - pyarrow is a project dependency
        raise ImportError(PYARROW_REQUIRED) from exc
    return PyArrowRuntime(
        pyarrow=pyarrow,
        parquet=parquet,
        arrow_errors=(ArrowException,),
    )


def require_pyarrow() -> tuple[Any, Any]:
    runtime = load_pyarrow_runtime()
    return runtime.pyarrow, runtime.parquet


def require_pyarrow_parquet() -> Any:
    return load_pyarrow_runtime().parquet


def pyarrow_exception_types() -> tuple[type[BaseException], ...]:
    try:
        return load_pyarrow_runtime().arrow_errors
    except ImportError:
        return ()


def row_field_read_errors() -> tuple[type[BaseException], ...]:
    return pyarrow_exception_types() + (IndexError, KeyError, OSError, ValueError)


def numeric_buffer(values: pa.Array | pa.ChunkedArray, code: str) -> memoryview:
    """Expose the selected slice of a null-free fixed-width column."""
    if not len(values):
        return memoryview(b"").cast(code)
    if hasattr(values, "num_chunks"):
        values = values.chunk(0) if values.num_chunks == 1 else values.combine_chunks()
    width = values.type.byte_width
    start = values.offset * width
    raw = memoryview(values.buffers()[1])
    return raw[start:start + len(values) * width].cast(code).toreadonly()


def load_parquet_table(path: str, columns: list[str] | None = None) -> pa.Table:
    parquet = require_pyarrow_parquet()
    if not os.path.isfile(path):
        return parquet.read_table(path, columns=columns)
    # A single file owns its schema. Parent directories such as source=train
    # must not inject partition columns or conflict with real image sources.
    with parquet.ParquetFile(path) as source:
        if columns is None:
            return source.read()
        names = source.schema_arrow.names
        # A simple projection can use the file reader without importing the
        # dataset scanner. Let Arrow resolve ambiguous or nested selections.
        if (
            len(names) == len(set(names)) and len(columns) == len(set(columns))
            and set(columns) <= set(names) and not any("." in name for name in names)
        ):
            return source.read(columns=columns).select(columns)
    return parquet.read_table(path, columns=columns, partitioning=None)


def load_parquet_schema(path: str) -> pa.Schema:
    return require_pyarrow_parquet().read_schema(path)
