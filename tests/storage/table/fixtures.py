"""Build small tables, Parquet requests, and low-level index inputs for storage tests."""

from pathlib import Path
from typing import Any

from lenslet.storage.source.backed import SourceBackedConfig
from lenslet.storage.table import TableInput, TableStorage, TableStorageOptions
from lenslet.storage.table.index import (
    TableIndexData,
    TableIndexInput,
    TableIndexPolicy,
    TableSourceResolver,
)
from lenslet.storage.table.launch import TableLaunchRequest

SOURCE_CONFIG = SourceBackedConfig(
    thumb_size=64,
    thumb_quality=70,
    include_source_in_search=True,
    remote_header_bytes=128,
    remote_dim_workers=1,
    remote_dim_workers_max=1,
)


def table_storage(
    rows: TableInput, *, skip_dimension_probe: bool = True, **options: Any,
) -> TableStorage:
    settings = TableStorageOptions(skip_dimension_probe=skip_dimension_probe, **options)
    return TableStorage(rows, options=settings)


def gallery_storage(
    rows: list[dict[str, object]],
    *,
    categorical_keys: tuple[str, ...] = (),
    include_source_in_search: bool = True,
) -> TableStorage:
    return table_storage(
        rows,
        source_column="source",
        path_column="path",
        allow_local=False,
        categorical_columns=categorical_keys,
        include_source_in_search=include_source_in_search,
    )


def gallery_request(path: Path, root: Path | None = None) -> TableLaunchRequest:
    """A Parquet table with separate source and logical path columns."""
    return TableLaunchRequest(
        parquet_path=path,
        base_dir=str(root) if root else None,
        source_column="source",
        path_column="path",
        cache_dimensions=False,
        skip_dimension_probe=True,
    )


def index_input(
    values: dict[str, list[Any]],
    *,
    source_column: str = "source",
    root: Path | None = None,
    allow_local: bool = True,
    probe_dimensions: bool = False,
    trust_extensionless: bool = False,
    image_exts: tuple[str, ...] = (".jpg", ".jpeg", ".png", ".webp"),
) -> TableIndexInput:
    def resolve(source: str) -> str:
        return str(root / source) if root else source

    data = TableIndexData(
        root=str(root) if root else None,
        row_count=len(values[source_column]),
        column_values=values,
        columns=list(values),
        source_column=source_column,
        path_column="path",
        name_column="name" if "name" in values else None,
        mime_column="mime" if "mime" in values else None,
        width_column="width" if "width" in values else None,
        height_column="height" if "height" in values else None,
        size_column="size" if "size" in values else None,
        mtime_column="mtime" if "mtime" in values else None,
        metrics_column="metrics" if "metrics" in values else None,
        categorical_columns=(),
        local_prefix=None,
        s3_prefixes={},
        s3_use_bucket=False,
        image_exts=image_exts,
        extensionless_source_all_trusted=trust_extensionless,
    )
    return TableIndexInput(
        table=data,
        policy=TableIndexPolicy(
            allow_local=allow_local,
            probe_local_dimensions=probe_dimensions,
            probe_remote_dimensions=probe_dimensions,
            skip_local_realpath_validation=True,
        ),
        source_resolver=TableSourceResolver(
            guess_mime=lambda _name: "image/jpeg",
            allows_extensionless_source_image=lambda _source: trust_extensionless,
            resolve_local_source=resolve,
            resolve_local_source_lexical=resolve,
        ),
        progress=lambda _done, _total, _label: None,
    )
