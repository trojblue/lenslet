from __future__ import annotations

from typing import Literal

from fastapi import Request

from ...indexing_status import IndexingLifecycle, coerce_progress_count
from ...storage.base import BrowseGenerationStorage, BrowseStorage, IndexingProgressStorage
from ...workspace import Workspace
from ..auth import TRUSTED_LOCAL_MUTATION_DENIAL_MESSAGE, request_can_mutate, request_can_switch_table_source
from ..cache.browse import RecursiveBrowseCache
from ..context import AppContext
from .launch_session import workspace_detail_label
from .options import StorageMode, StorageRefreshMode
from ..generation import build_browse_generation_token
from ..models import (
    MAX_EXPORT_COMPARISON_PATHS_V2,
    MAX_EXPORT_COMPARISON_PATHS_V2_GIF,
    BrowseCacheHealthPayload,
    CompareExportHealthPayload,
    HealthResponse,
    IndexingHealthPayload,
    LabelsHealthPayload,
    PresenceHealthPayload,
    RefreshStatusPayload,
    TableDimensionCoveragePayload,
    TableLaunchStatusPayload,
    TableSourceRefreshPayload,
    TableSkippedRowsPayload,
    LaunchSessionPayload,
)
from ..presence_runtime import presence_runtime_payload
from ..runtime import AppRuntime

REFRESH_NOTE_DATASET_STATIC = "dataset mode is static"
REFRESH_NOTE_TABLE_STATIC = "table mode is static"
REFRESH_NOTE_PREINDEX_NO_WRITE = "preindex refresh disabled (no-write workspace)"


def _labels_health_payload(
    workspace: Workspace,
    runtime: AppRuntime,
    *,
    writes_enabled: bool,
) -> LabelsHealthPayload:
    if not writes_enabled:
        return LabelsHealthPayload(enabled=False)
    return LabelsHealthPayload(
        enabled=True,
        log=str(workspace.labels_log_path()),
        snapshot=str(workspace.labels_snapshot_path()),
        persistence=runtime.label_writer.status(),
    )


def build_health_payload(
    request: Request,
    context: AppContext,
    *,
    root: str | None = None,
    datasets: list[str] | None = None,
    total_images: int | None = None,
    launch_session: LaunchSessionPayload | None = None,
    refresh_mode: StorageRefreshMode | Literal["default"] = "default",
    static_refresh_note: str | None = None,
) -> HealthResponse:
    workspace = context.workspace
    storage = context.storage
    runtime = context.runtime
    writes_enabled = request_can_mutate(request, writes_enabled=workspace.can_write)
    hotpath = runtime.hotpath_metrics.snapshot(storage)
    hotpath.counters.update(runtime.query_coordinator.diagnostics())
    hotpath.counters.update(runtime.thumb_queue.diagnostics())
    hotpath.counters["thumbnail_disk_budget_bytes"] = (
        runtime.thumb_cache.max_disk_bytes if runtime.thumb_cache else 0
    )
    table_launch_status = _table_launch_status_payload(request, storage, workspace)
    if launch_session is not None and workspace.can_write and not writes_enabled:
        launch_session = launch_session.model_copy(update={"detail_label": workspace_detail_label("read-only")})
    refresh = _refresh_health_payload(
        mode=context.storage_mode,
        storage_origin=context.storage_origin,
        writes_enabled=writes_enabled,
        refresh_mode=refresh_mode,
        static_refresh_note=static_refresh_note,
    )
    source_refresh = table_launch_status.source_refresh if table_launch_status is not None else None
    if source_refresh is not None and source_refresh.state == "restart-required":
        refresh = RefreshStatusPayload(
            enabled=False,
            note=source_refresh.message or "Restart Lenslet to reload the table source.",
        )
    return HealthResponse(
        ok=True,
        mode=context.storage_mode,
        can_write=writes_enabled,
        workspace_id=request.app.state.workspace_id,
        storage_origin=context.storage_origin,
        root=root,
        datasets=datasets,
        total_images=total_images,
        refresh=refresh,
        browse_cache=_browse_cache_health_payload(context.recursive_browse_cache),
        compare_export=_compare_export_health_payload(),
        labels=_labels_health_payload(workspace, runtime, writes_enabled=writes_enabled),
        indexing=_indexing_health_payload(context.indexing, storage),
        presence=PresenceHealthPayload.model_validate(presence_runtime_payload(runtime)),
        hotpath=hotpath,
        table_launch_status=table_launch_status,
        launch_session=launch_session,
    )


def _workspace_mode(workspace: Workspace) -> str:
    if not workspace.can_write:
        return "read-only"
    if workspace.is_temp_workspace():
        return "temp"
    if workspace.views_override is not None:
        return "parquet-sidecar"
    if workspace.root is not None:
        return "workspace"
    return "memory"


def _table_launch_status_payload(
    request: Request,
    storage: BrowseStorage,
    workspace: Workspace,
) -> TableLaunchStatusPayload | None:
    status_fn = getattr(storage, "table_launch_status", None)
    if not callable(status_fn):
        return None
    status = status_fn(workspace_mode=_workspace_mode(workspace))
    return TableLaunchStatusPayload(
        source_column=status.source_column,
        source_column_id=status.source_column_id,
        source_publication=status.source_publication,
        can_switch_source=request_can_switch_table_source(request, writes_enabled=workspace.can_write),
        path_column=status.path_column,
        path_mode=status.path_mode,
        root_policy=status.root_policy,
        base_dir="[local path]" if status.base_dir else None,
        workspace_mode=status.workspace_mode,
        source_table_rows=status.source_table_rows,
        gallery_rows=status.gallery_rows,
        skipped_rows=TableSkippedRowsPayload.model_validate(status.skipped_rows, from_attributes=True),
        media_source_kind=status.media_source_kind,
        dimension_coverage=TableDimensionCoveragePayload.model_validate(
            status.dimension_coverage, from_attributes=True,
        ),
        dimension_cache_policy=status.dimension_cache_policy,
        dimension_write_policy=status.dimension_write_policy,
        original_media_policy=status.original_media_policy.to_payload(),
        warnings=list(status.warnings),
        source_refresh=(
            TableSourceRefreshPayload.model_validate(status.source_refresh, from_attributes=True)
            if status.source_refresh is not None
            else None
        ),
    )


def _refresh_health_payload(
    *,
    mode: StorageMode,
    storage_origin: str | None,
    writes_enabled: bool,
    refresh_mode: StorageRefreshMode | Literal["default"] = "default",
    static_refresh_note: str | None = None,
) -> RefreshStatusPayload:
    if refresh_mode == "static":
        return RefreshStatusPayload(enabled=False, note=static_refresh_note or "storage mode is static")
    if refresh_mode == "subtree":
        if not writes_enabled:
            return RefreshStatusPayload(enabled=False, note=TRUSTED_LOCAL_MUTATION_DENIAL_MESSAGE)
        return RefreshStatusPayload(enabled=True)
    if mode == "dataset":
        return RefreshStatusPayload(enabled=False, note=REFRESH_NOTE_DATASET_STATIC)
    if mode == "table":
        if storage_origin != "preindex":
            return RefreshStatusPayload(enabled=False, note=REFRESH_NOTE_TABLE_STATIC)
        if not writes_enabled:
            return RefreshStatusPayload(enabled=False, note=REFRESH_NOTE_PREINDEX_NO_WRITE)
    if not writes_enabled:
        return RefreshStatusPayload(enabled=False, note=TRUSTED_LOCAL_MUTATION_DENIAL_MESSAGE)
    return RefreshStatusPayload(enabled=True)


def _compare_export_health_payload() -> CompareExportHealthPayload:
    return CompareExportHealthPayload(
        supported_versions=[2],
        max_paths_v2=MAX_EXPORT_COMPARISON_PATHS_V2,
        max_paths_v2_gif=MAX_EXPORT_COMPARISON_PATHS_V2_GIF,
    )


def _browse_cache_health_payload(cache: RecursiveBrowseCache | None) -> BrowseCacheHealthPayload:
    if cache is None:
        return BrowseCacheHealthPayload(
            enabled=False,
            persisted=False,
            max_bytes=0,
            pending_warms=0,
        )
    return BrowseCacheHealthPayload(
        enabled=True,
        persisted=cache.persistence_enabled,
        path=str(cache.cache_dir) if cache.cache_dir is not None else None,
        max_bytes=cache.max_disk_bytes,
        pending_warms=cache.pending_warm_count(),
    )


def _storage_indexing_progress(storage: IndexingProgressStorage) -> tuple[int | None, int | None]:
    try:
        snapshot = storage.indexing_progress()
    except Exception:
        return None, None
    if not isinstance(snapshot, dict):
        return None, None
    done = coerce_progress_count(snapshot.get("done"))
    total = coerce_progress_count(snapshot.get("total"))
    if done is not None and total is not None and done > total:
        done = total
    return done, total


def _indexing_health_payload(
    indexing: IndexingLifecycle,
    storage: IndexingProgressStorage | BrowseGenerationStorage,
) -> IndexingHealthPayload:
    done, total = _storage_indexing_progress(storage)
    payload = indexing.snapshot(done=done, total=total)
    if payload.get("state") == "error" and isinstance(payload.get("error"), str):
        payload["error"] = "failed to build index"
    payload["generation"] = build_browse_generation_token(storage)
    return IndexingHealthPayload.model_validate(payload)
