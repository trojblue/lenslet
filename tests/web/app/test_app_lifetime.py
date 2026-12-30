import asyncio
import gc
from pathlib import Path
from unittest.mock import Mock
from weakref import ReferenceType, ref

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from lenslet.server import (
    BrowseAppOptions,
    DatasetAppOptions,
    LocalAppOptions,
    StorageAppOptions,
    TableAppOptions,
    create_app,
    create_app_from_datasets,
    create_app_from_storage,
    create_app_from_table,
)
from lenslet.web.context import get_app_context
from lenslet.workspace import Workspace
from tests.helpers import app_client, make_image
from tests.storage.table.fixtures import gallery_storage


def test_invalid_refresh_does_not_claim_the_annotation_writer(tmp_path: Path) -> None:
    workspace = Workspace(root=tmp_path, can_write=True)
    storage = gallery_storage([{"path": "item.jpg", "source": "https://example.test/item.jpg"}])
    options = StorageAppOptions(workspace=workspace, allow_remote_writes=True, refresh="subtree")
    # A notebook can keep the failed factory's traceback alive across retries.
    with pytest.raises(ValueError, match="refresh_subtree") as _error:
        create_app_from_storage(storage, options=options)
    with workspace.acquire_labels_lock() as lease:
        assert not lease.closed


@pytest.mark.parametrize("source", ["folder", "dataset", "table", "parquet"])
def test_closing_a_gallery_releases_its_storage(tmp_path: Path, source: str) -> None:
    # Cached route handlers outlive their app. A reference to the app here
    # would keep every row in a closed gallery alive in a notebook.
    make_image(tmp_path / "item.jpg")
    rows = [{"source": "item.jpg", "width": 8, "height": 6}]

    async def visit() -> ReferenceType[object]:
        listener = Mock()
        browse = BrowseAppOptions(indexing_listener=listener)
        if source == "table":
            app = create_app_from_table(
                rows,
                options=TableAppOptions(browse=browse, base_dir=str(tmp_path), source_column="source"),
            )
        elif source == "parquet":
            pq.write_table(pa.Table.from_pylist(rows), tmp_path / "items.parquet")
            app = create_app(str(tmp_path), options=LocalAppOptions(browse=browse, source_column="source"))
        elif source == "dataset":
            app = create_app_from_datasets(
                {"gallery": [str(tmp_path / "item.jpg")]}, options=DatasetAppOptions(browse=browse),
            )
        else:
            app = create_app(str(tmp_path), options=LocalAppOptions(browse=browse))
        # A notebook callback can itself own the gallery it observes.
        listener.gallery = app
        async with app_client(app) as client:
            (await client.get("/health")).raise_for_status()
            (await client.get("/embeddings")).raise_for_status()
            return ref(get_app_context(app).storage)

    storage = asyncio.run(visit())
    gc.collect()
    assert storage() is None
