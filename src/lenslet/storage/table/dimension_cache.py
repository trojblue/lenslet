from __future__ import annotations

import hashlib
import os
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from threading import Lock
from typing import Any, Iterable

from ...atomic_write import atomic_write_json
from ..image_media import local_image_identity, read_dimensions_fast
from ..source.paths import is_http_url
from .index_types import TableCachedRowDimensions
from .source_detection import normalized_source_text


_CACHE_VERSION = 3  # Display dimensions belong to a specific local file generation.


def _http_representation_key() -> str:
    from ..source.probe_headers import image_source_headers

    identity = repr(sorted(image_source_headers().items())).encode()
    return hashlib.blake2b(identity, digest_size=16).hexdigest()


def local_dimension_key(path: str, stat: os.stat_result) -> str:
    # A table without a base directory can use ./photo.jpg while the
    # original-file response has already made that path absolute.
    identity = local_image_identity(os.path.abspath(path), stat)
    return hashlib.blake2b(identity.encode(), digest_size=16).hexdigest()


class InspectedDimensions:
    """Reuse measured local photos across aliases and image columns in one table."""

    def __init__(self, capacity: int = 8192) -> None:
        self._capacity = capacity
        self._entries: OrderedDict[str, tuple[int, int]] = OrderedDict()
        self._lock = Lock()

    def snapshot(self) -> dict[str, tuple[int, int]]:
        with self._lock:
            return dict(self._entries)

    def remember(self, key: str, dimensions: tuple[int, int]) -> None:
        with self._lock:
            self._entries[key] = dimensions
            self._entries.move_to_end(key)
            if len(self._entries) > self._capacity:
                self._entries.popitem(last=False)

    def inspect(self, path: str, stat: os.stat_result) -> tuple[int, int] | None:
        key = local_dimension_key(path, stat)
        with self._lock:
            cached = self._entries.get(key)
            if cached:
                self._entries.move_to_end(key)
                return cached
        # Never hold the table-wide lock over filesystem I/O.
        dimensions = read_dimensions_fast(path)
        if not dimensions or min(dimensions) <= 0:
            return None
        self.remember(key, dimensions)
        return dimensions


@dataclass(frozen=True, slots=True)
class TableDimensionCacheRow:
    row_idx: int
    dimensions: TableCachedRowDimensions


def table_dimension_cache_identity(
    *,
    parquet_path: Path,
    schema: Any,
    row_count: int,
    source_column: str | None,
    path_column: str | None,
    root: str | None,
    base_dir: str | None,
    workspace_cache_dir: Path,
) -> dict[str, Any]:
    stat = parquet_path.stat()
    schema_text = str(schema)
    workspace_id = str(workspace_cache_dir.resolve())
    return {
        "version": _CACHE_VERSION,
        "parquet_path": str(parquet_path.resolve()),
        "parquet_size": stat.st_size,
        "parquet_mtime_ns": stat.st_mtime_ns,
        "schema_hash": hashlib.sha256(schema_text.encode("utf-8")).hexdigest(),
        "row_count": int(row_count),
        "source_column": source_column,
        "path_column": path_column,
        "root": root,
        "base_dir": base_dir,
        "workspace_id": workspace_id,
    }


def dimension_cache_path(cache_dir: Path, identity: dict[str, Any]) -> Path:
    digest = hashlib.sha256(
        repr(sorted(identity.items())).encode("utf-8")
    ).hexdigest()
    return cache_dir / digest[:2] / f"{digest}.json"


def load_dimension_cache(
    cache_dir: Path | None,
    identity: dict[str, Any] | None,
) -> dict[int, TableCachedRowDimensions]:
    if cache_dir is None or identity is None:
        return {}
    path = dimension_cache_path(cache_dir, identity)
    if not path.exists():
        return {}
    try:
        payload = path.read_text(encoding="utf-8")
        import json

        data = json.loads(payload)
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict) or data.get("version") != _CACHE_VERSION:
        return {}
    if data.get("identity") != identity:
        return {}
    rows = data.get("rows")
    if not isinstance(rows, list):
        return {}

    # A CDN may serve different image sizes for different client headers.
    # Check once per document and keep local and S3 measurements reusable.
    http_changed = data.get("http_representation") != _http_representation_key()
    loaded: dict[int, TableCachedRowDimensions] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        try:
            row_idx = int(row["row"])
            width = int(row["width"])
            height = int(row["height"])
        except (KeyError, TypeError, ValueError):
            continue
        source = normalized_source_text(row.get("source"))
        logical_path = normalized_source_text(row.get("path"))
        if row_idx < 0 or width <= 0 or height <= 0 or not source or not logical_path:
            continue
        if http_changed and is_http_url(source):
            continue
        loaded[row_idx] = TableCachedRowDimensions(
            source=source,
            logical_path=logical_path,
            width=width,
            height=height,
            local_key=row.get("local_key"),
        )
    return loaded


def write_dimension_cache(
    cache_dir: Path | None,
    identity: dict[str, Any] | None,
    rows: Iterable[TableDimensionCacheRow],
) -> int:
    if cache_dir is None or identity is None:
        return 0
    payload_rows = []
    for row in rows:
        dims = row.dimensions
        if dims.width <= 0 or dims.height <= 0:
            continue
        payload = {
            "row": row.row_idx,
            "source": dims.source,
            "path": dims.logical_path,
            "width": dims.width,
            "height": dims.height,
        }
        if dims.local_key is not None:
            payload["local_key"] = dims.local_key
        payload_rows.append(payload)
    if not payload_rows:
        return 0
    path = dimension_cache_path(cache_dir, identity)
    atomic_write_json(
        path,
        {
            "version": _CACHE_VERSION,
            "identity": identity,
            "http_representation": _http_representation_key(),
            "rows": payload_rows,
        },
        sort_keys=True,
    )
    return len(payload_rows)
