"""Dataset-backed browse app mode."""

from __future__ import annotations

from functools import partial

from fastapi import FastAPI

from ...storage.base import SourceSidecarStorage
from ...storage.dataset.storage import DatasetStorage
from ...workspace import Workspace
from ..browse import BrowseItemRecord, build_item_payload, categoricals_for_cached_item
from ..models import BrowseItemPayload
from .builder import BrowseAppContextInputs, finalize_browse_app
from .health import REFRESH_NOTE_DATASET_STATIC, build_health_payload
from .options import DatasetAppOptions
from .shared import (
    create_browse_app,
    mutation_policy_for_workspace,
    ready_indexing,
    register_static_refresh_route,
)


def create_dataset_app(
    datasets: dict[str, list[str]],
    *,
    options: DatasetAppOptions | None = None,
) -> FastAPI:
    """Create a browse app from named in-memory dataset path lists."""
    options = options or DatasetAppOptions()
    show_source = options.show_source
    storage = DatasetStorage(
        datasets=datasets,
        thumb_size=options.browse.thumb_size,
        thumb_quality=options.browse.thumb_quality,
        show_source=show_source,
        probe_remote_dimensions=options.probe_remote_dimensions,
    )
    workspace = Workspace.for_dataset(None, can_write=False)
    app, runtime = create_browse_app(
        storage,
        workspace,
        options.browse,
        description="Lightweight image gallery server (dataset mode)",
        mutation_policy=mutation_policy_for_workspace(workspace),
    )

    def to_item(storage: SourceSidecarStorage, cached: BrowseItemRecord) -> BrowseItemPayload:
        sidecar_state = storage.get_sidecar_readonly(cached.path)
        source = None
        if show_source:
            try:
                source = storage.get_source_path(cached.path)
            except (FileNotFoundError, LookupError, ValueError):
                pass
        return build_item_payload(
            cached,
            sidecar_state,
            source=source,
            show_source=show_source,
            categoricals=categoricals_for_cached_item(storage, cached),
        )

    return finalize_browse_app(
        app,
        BrowseAppContextInputs(
            storage=storage,
            workspace=workspace,
            runtime=runtime,
            indexing=ready_indexing(options.browse),
            storage_mode="dataset",
            storage_origin="dataset",
            og_preview=False,
        ),
        include_index_routes=False,
        to_item=to_item,
        health_payload=partial(
            build_health_payload,
            launch_session=options.launch_session,
            datasets=list(datasets),
            total_images=sum(len(paths) for paths in datasets.values()),
        ),
        register_refresh=partial(register_static_refresh_route, note=REFRESH_NOTE_DATASET_STATIC),
    )
