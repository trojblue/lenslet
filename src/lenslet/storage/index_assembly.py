from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field
from typing import Any, Callable

from .image_media import ImageMime


@dataclass
class CachedBrowseItem:
    """In-memory cached browse facts for an image."""

    path: str
    name: str
    mime: ImageMime
    width: int
    height: int
    size: int
    mtime: float
    url: str | None = None
    source: str | None = None
    metrics: dict[str, float] = field(default_factory=dict)


@dataclass(slots=True)
class ScannedRow:
    row_idx: int
    logical_path: str
    source: str
    folder_norm: str
    item: Any
    discovered_dims: tuple[int, int] | None = None


@dataclass(slots=True)
class IndexAssemblyResult:
    indexes: dict[str, Any]
    items: dict[str, Any]
    source_paths: dict[str, str]
    row_dimensions: list[tuple[int, int] | None]
    path_to_row: dict[str, int]
    row_to_path: dict[int, str] | list[str | None]
    dimensions: dict[str, tuple[int, int]]
    skipped_local_disabled: int = 0
    skipped_local_outside_root: int = 0
    skipped_local_resolved_outside_root: int = 0
    skipped_local_missing: int = 0


def assemble_indexes(
    rows: list[ScannedRow],
    *,
    generated_at: str,
    row_count: int,
    index_factory: Callable[..., Any],
) -> IndexAssemblyResult:
    indexes: dict[str, Any] = {}
    items: dict[str, Any] = {}
    source_paths: dict[str, str] = {}
    row_dimensions: list[tuple[int, int] | None] = [None] * row_count
    path_to_row: dict[str, int] = {}
    row_to_path: dict[int, str] = {}
    dimensions: dict[str, tuple[int, int]] = {}
    dir_children: dict[str, set[str]] = defaultdict(set)

    def create_index(norm: str) -> Any:
        index = index_factory(path="/" + norm, generated_at=generated_at, items=[], dirs=[])
        indexes[norm] = index
        return index

    for row in rows:
        path, idx, item = row.logical_path, row.row_idx, row.item
        items[path] = item
        source_paths[path] = row.source
        row_dimensions[idx] = (item.width, item.height)
        path_to_row[path] = idx
        row_to_path[idx] = path
        if row.discovered_dims:
            dimensions[path] = row.discovered_dims

        index = indexes.get(row.folder_norm)
        if index is None:
            index = create_index(row.folder_norm)
            parts = row.folder_norm.split("/") if row.folder_norm else []
            for depth, child in enumerate(parts):
                parent = "/".join(parts[:depth])
                dir_children[parent].add(child)
        index.items.append(item)

    if "" not in indexes:
        create_index("")
    for parent, children in dir_children.items():
        index = indexes.get(parent)
        if index is None:
            index = create_index(parent)
        index.dirs = sorted(children)

    return IndexAssemblyResult(
        indexes=indexes,
        items=items,
        source_paths=source_paths,
        row_dimensions=row_dimensions,
        path_to_row=path_to_row,
        row_to_path=row_to_path,
        dimensions=dimensions,
    )
