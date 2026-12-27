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


def load_parquet_table(path: str, columns: list[str] | None = None) -> pa.Table:
    parquet = require_pyarrow_parquet()
    if not os.path.isfile(path):
        return parquet.read_table(path, columns=columns)
    # A single file owns its schema. Parent directories such as source=train
    # must not inject partition columns or conflict with real image sources.
    if columns is not None:
        # Keep Arrow's field validation and projected column order.
        return parquet.read_table(path, columns=columns, partitioning=None)
    with parquet.ParquetFile(path) as source:
        return source.read()


def load_parquet_schema(path: str) -> pa.Schema:
    return require_pyarrow_parquet().read_schema(path)
