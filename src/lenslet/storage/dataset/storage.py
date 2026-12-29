"""In-memory dataset storage for programmatic API."""
from __future__ import annotations

import hashlib
import os
import time
from copy import copy
from dataclasses import dataclass, field
from datetime import datetime, timezone

from ..base import join_storage_path
from .paths import (
    clean_dataset_sources,
    dataset_folder_norm,
    dataset_logical_relative_path,
    dataset_relative_path,
    dataset_source_prefixes,
)
from ..index_assembly import ScannedRow, assemble_indexes
from ..progress import ProgressBar
from ..source.backed import SourceBackedConfig, SourceBackedServices, SourceBackedStorageBase
from ..source.probe import RemoteDimensionTask
from ..source.state import SourceBackedIndexState, SourceRowIndexState
from ..image_media import (
    DEFAULT_THUMB_QUALITY,
    DEFAULT_THUMB_SIZE,
    ImageMime,
    read_dimensions_from_bytes,
)
from ..source.paths import (
    canonical_sidecar_key,
    dedupe_path,
    extract_name,
    is_http_url,
    is_s3_uri,
    is_supported_image,
    normalize_item_path,
    normalize_path,
)


@dataclass
class DatasetBrowseItem:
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


@dataclass
class DatasetBrowseIndex:
    """In-memory cached folder index."""

    path: str
    generated_at: str
    items: list[DatasetBrowseItem] = field(default_factory=list)
    dirs: list[str] = field(default_factory=list)


class DatasetStorage(SourceBackedStorageBase[DatasetBrowseItem]):
    """
    In-memory storage for programmatic datasets.
    Supports local file paths, S3 URIs, and HTTP/HTTPS URLs.
    """

    IMAGE_EXTS = (".jpg", ".jpeg", ".png", ".webp")
    REMOTE_HEADER_BYTES = 65536
    REMOTE_DIM_WORKERS = 16
    REMOTE_DIM_WORKERS_MAX = 16

    def __init__(
        self,
        datasets: dict[str, list[str]],
        thumb_size: int = DEFAULT_THUMB_SIZE,
        thumb_quality: int = DEFAULT_THUMB_QUALITY,
        include_source_in_search: bool = True,
        *,
        show_source: bool = True,
        probe_remote_dimensions: bool = True,
    ) -> None:
        self.datasets = datasets
        self.show_source = show_source
        self._probe_remote_headers = probe_remote_dimensions
        self._initialize_source_backed_state(
            config=SourceBackedConfig(
                thumb_size=thumb_size,
                thumb_quality=thumb_quality,
                include_source_in_search=include_source_in_search and show_source,
                remote_header_bytes=self.REMOTE_HEADER_BYTES,
                remote_dim_workers=self.REMOTE_DIM_WORKERS,
                remote_dim_workers_max=self.REMOTE_DIM_WORKERS_MAX,
            ),
            services=SourceBackedServices(
                normalize_item_path=self._normalize_item_path,
                canonical_sidecar_key=canonical_sidecar_key,
                is_s3_uri=is_s3_uri,
                is_http_url=is_http_url,
                resolve_local_source=self._resolve_local_source,
                read_dimensions_from_bytes=read_dimensions_from_bytes,
                progress=self._progress,
            ),
        )
        self._progress_bar = ProgressBar()

        self._build_all_indexes()
        self._browse_signature = self._compute_browse_signature()

    def with_hidden_sources(self) -> DatasetStorage:
        if not self.show_source:
            return self
        view = copy(self)
        view.show_source = False
        view._include_source_in_search = False
        return view

    def _compute_browse_signature(self) -> str:
        digest = hashlib.sha256()
        for dataset in sorted(self.datasets):
            digest.update(dataset.encode("utf-8"))
            for source in sorted(self.datasets[dataset]):
                digest.update(source.encode("utf-8"))
        return digest.hexdigest()

    def _normalize_item_path(self, path: str) -> str:
        return "/" + normalize_item_path(path)

    def _resolve_local_source(self, source: str) -> str:
        if not source:
            raise ValueError("empty path")
        return os.path.abspath(source)

    def s3_client_creations(self) -> int:
        return self._media_reads.s3_client_creations

    def _scan_sources(self) -> tuple[list[ScannedRow], list[RemoteDimensionTask]]:
        rows: list[ScannedRow] = []
        remote_tasks: list[RemoteDimensionTask] = []
        for dataset, raw_paths in self.datasets.items():
            sources = clean_dataset_sources(raw_paths)
            prefixes = dataset_source_prefixes(sources)
            seen: set[str] = set()
            next_suffix: dict[str, int] = {}
            for source in sources:
                name = extract_name(source)
                if not is_supported_image(name, self.IMAGE_EXTS):
                    continue
                relative = dataset_logical_relative_path(dataset, dataset_relative_path(source, prefixes))
                if not relative:
                    continue
                # Reserve the path even if a local file is currently unavailable.
                relative = dedupe_path(relative, seen, next_suffix=next_suffix)
                seen.add(relative)
                path = self._normalize_item_path(relative)
                url = source if is_http_url(source) else None
                if url or is_s3_uri(source):
                    size, mtime = 0, time.time()
                    if self._probe_remote_headers:
                        remote_tasks.append(RemoteDimensionTask(path, source, name))
                else:
                    resolved = self._resolve_local_source(source)
                    try:
                        stat = os.stat(resolved)
                    except (OSError, ValueError):
                        print(f"[lenslet] Warning: File not found: {resolved}")
                        continue
                    size, mtime = stat.st_size, stat.st_mtime

                item = DatasetBrowseItem(
                    path=path,
                    name=name,
                    mime=self.guess_mime(name),
                    width=0,
                    height=0,
                    size=size,
                    mtime=mtime,
                    url=url,
                    source=source,
                )
                rows.append(ScannedRow(
                    row_idx=len(rows),
                    logical_path=path,
                    source=source,
                    folder_norm=dataset_folder_norm(path),
                    item=item,
                ))
        return rows, remote_tasks

    def _build_all_indexes(self) -> None:
        generated_at = datetime.now(timezone.utc).isoformat()
        rows, remote_tasks = self._scan_sources()
        index_result = assemble_indexes(
            rows,
            generated_at=generated_at,
            row_count=len(rows),
            index_factory=DatasetBrowseIndex,
        )
        self._indexes: dict[str, DatasetBrowseIndex] = index_result.indexes
        self._bind_source_state(
            SourceBackedIndexState(
                items=index_result.items,
                source_paths=index_result.source_paths,
                dimensions=index_result.dimensions,
            )
        )
        self._bind_row_index_state(
            SourceRowIndexState(
                row_dimensions=index_result.row_dimensions,
                path_to_row=index_result.path_to_row,
                row_to_path=index_result.row_to_path,
            )
        )

        # Empty datasets still appear at the root.
        root_index = self._indexes[""]
        root_dirs = set(root_index.dirs)
        for dataset in self.datasets:
            norm = normalize_path(dataset)
            if norm:
                root_dirs.add(norm)
                if norm not in self._indexes:
                    self._indexes[norm] = DatasetBrowseIndex(
                        path=self._normalize_item_path(norm),
                        generated_at=generated_at,
                    )
        root_index.dirs = sorted(root_dirs)

        if remote_tasks:
            self._probe_remote_dimensions(remote_tasks)

    def is_known_leaf_folder(self, path: str) -> bool:
        index = self._indexes.get(normalize_path(path))
        return index is not None and not index.dirs

    def load_index(self, path: str) -> DatasetBrowseIndex | None:
        return self._indexes.get(normalize_path(path))

    def validate_image_path(self, path: str) -> None:
        norm = self._normalize_item_path(path)
        if not path or norm not in self._items:
            raise FileNotFoundError(path)

    def join(self, *parts: str) -> str:
        return join_storage_path(*parts)
