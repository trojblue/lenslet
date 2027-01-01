"""Local browse app adapter and indexing wiring."""

from __future__ import annotations

import threading
from dataclasses import dataclass, replace
from functools import partial
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pyarrow.lib import ArrowException

from ...degraded import report_degraded_feature
from ...embeddings.config import EmbeddingConfig
from ...embeddings.detect import EmbeddingDetection
from ...indexing_status import IndexingLifecycle
from ...storage.local.preindex import (
    PREINDEX_PATH_COLUMN,
    PREINDEX_SOURCE_COLUMN,
    ScannedFiles,
    compute_signature,
    ensure_local_preindex,
    load_preindex_meta,
    load_preindex_table,
    preindex_paths,
    scan_local_images,
)
from ...storage.base import BrowseAppStorage
from ...storage.memory.storage import MemoryStorage
from ...storage.table.storage import TableStorage, TableStorageOptions
from ...storage.table.launch import TableLaunchRequest, TableLaunchResult, prepare_table_launch
from ...workspace import Workspace
from ..browse import build_browse_item
from ..context import AppContext, get_app_context, get_request_context, set_app_context
from ..lifecycle import register_lifecycle_handlers
from ..models import ErrorResponse, RefreshResponse
from ..permissions import deny_if_mutation_forbidden
from ..paths import canonical_path
from ..runtime import AppRuntime
from ..sync.labels import LabelPersistenceError
from .builder import BrowseAppContextInputs, build_runtime_context, finalize_browse_app
from .health import REFRESH_NOTE_TABLE_STATIC, build_health_payload
from .options import BrowseAppOptions, EmbeddingAppOptions, LocalAppOptions, StorageMode
from .shared import (
    build_embedding_manager,
    create_browse_app,
    mutation_policy_for_workspace,
    refresh_subtree,
    runtime_for_workspace,
)

IndexWarmupErrors = tuple[type[Exception], ...]
_PREINDEX_SIGNATURE_ERRORS = (OSError, RuntimeError, ValueError)
_PREINDEX_BUILD_ERRORS = (ArrowException, ImportError, OSError, RuntimeError, TypeError, ValueError)
_TABLE_STORAGE_ERRORS = (ArrowException, ImportError, OSError, TypeError, ValueError)
_INDEX_WARMUP_ERRORS = (OSError, RuntimeError, TypeError, ValueError)


class PreindexStartupError(RuntimeError):
    """Raised when a preindex-backed startup path fails unexpectedly."""


@dataclass(frozen=True, slots=True)
class LocalStartupState:
    storage: BrowseAppStorage
    workspace: Workspace
    storage_mode: StorageMode
    storage_origin: str
    embedding_detection: EmbeddingDetection
    table_parquet_path: str | None = None
    preindex_signature: str | None = None


def resolve_local_workspace(root_path: str, options: LocalAppOptions) -> Workspace:
    workspace = options.workspace
    if workspace is None:
        if options.no_write:
            workspace = Workspace.for_temp_dataset(root_path)
        else:
            workspace = Workspace.for_dataset(root_path, can_write=True)
    try:
        workspace.ensure()
    except OSError as exc:
        raise RuntimeError(f"failed to initialize workspace: {exc}") from exc
    return workspace


def resolve_local_storage_startup(
    root_path: str,
    workspace: Workspace,
    *,
    options: LocalAppOptions,
    browse_options: BrowseAppOptions,
    embedding_options: EmbeddingAppOptions,
    table_launch: TableLaunchResult | None = None,
) -> LocalStartupState:
    items_path = Path(root_path) / "items.parquet"
    if table_launch is not None or items_path.is_file():
        if table_launch is None:
            table_launch = _prepare_items_table_launch(
                root_path,
                items_path,
                workspace=workspace,
                options=options,
                browse_options=browse_options,
                embedding_options=embedding_options,
            )
        return LocalStartupState(
            storage=table_launch.storage,
            workspace=workspace,
            storage_mode="table",
            storage_origin="parquet",
            embedding_detection=table_launch.embedding_detection or EmbeddingDetection.empty(),
            table_parquet_path=str(items_path) if items_path.is_file() else None,
            preindex_signature=options.preindex_signature,
        )

    preindex_storage, workspace, preindex_signature = ensure_preindex_storage(
        root_path,
        workspace,
        thumb_size=browse_options.thumb_size,
        thumb_quality=browse_options.thumb_quality,
        skip_dimension_probe=options.skip_dimension_probe,
        preindex_signature=options.preindex_signature,
    )
    if preindex_storage is not None:
        return LocalStartupState(
            storage=preindex_storage,
            workspace=workspace,
            storage_mode="table",
            storage_origin="preindex",
            embedding_detection=EmbeddingDetection.empty(),
            preindex_signature=preindex_signature,
        )

    return LocalStartupState(
        storage=MemoryStorage(
            root=root_path,
            thumb_size=browse_options.thumb_size,
            thumb_quality=browse_options.thumb_quality,
        ),
        workspace=workspace,
        storage_mode="memory",
        storage_origin="memory",
        embedding_detection=EmbeddingDetection.empty(),
        preindex_signature=preindex_signature,
    )


def _prepare_items_table_launch(
    root_path: str,
    items_path: Path,
    *,
    workspace: Workspace,
    options: LocalAppOptions,
    browse_options: BrowseAppOptions,
    embedding_options: EmbeddingAppOptions,
) -> TableLaunchResult:
    try:
        return prepare_table_launch(
            TableLaunchRequest(
                parquet_path=items_path,
                base_dir=root_path,
                source_column=options.source_column,
                path_column=options.path_column,
                cache_dimensions=False,
                dimension_cache_dir=workspace.dimension_cache_dir(),
                skip_dimension_probe=options.skip_dimension_probe,
                embedding_config=embedding_options.config or EmbeddingConfig(),
                thumb_size=browse_options.thumb_size,
                thumb_quality=browse_options.thumb_quality,
            )
        )
    except _TABLE_STORAGE_ERRORS as exc:
        raise RuntimeError(f"failed to initialize table dataset '{items_path}': {exc}") from exc


def load_preindex_storage(
    root_path: str,
    workspace: Workspace,
    *,
    thumb_size: int,
    thumb_quality: int,
    skip_dimension_probe: bool,
    preindex_signature: str | None = None,
    scanned_files: ScannedFiles | None = None,
) -> TableStorage | None:
    """Load a reusable preindex table.

    Returns `None` only when no compatible preindex payload is available.
    Unexpected validation/load/initialization failures raise instead of
    silently downgrading startup into a different storage mode.
    """
    paths = preindex_paths(workspace)
    if paths is None:
        return None
    meta = load_preindex_meta(paths.meta_path)
    if meta is None:
        return None
    expected_root = str(Path(root_path).resolve())
    meta_root = str(meta.get("root", "")).strip()
    if meta_root and meta_root != expected_root:
        print("[lenslet] Warning: preindex root mismatch; rebuilding.")
        return None
    signature = str(meta.get("signature", "")).strip()
    if preindex_signature:
        if signature != preindex_signature:
            print("[lenslet] Warning: preindex signature mismatch; rebuilding.")
            return None
    elif signature:
        try:
            entries, scanned_files = scan_local_images(Path(root_path))
            current = compute_signature(Path(root_path), entries)
        except _PREINDEX_SIGNATURE_ERRORS as exc:
            raise PreindexStartupError(f"failed to validate preindex signature: {exc}") from exc
        if current != signature:
            print("[lenslet] Warning: preindex signature mismatch; rebuilding.")
            return None
    try:
        table, scanned_paths = load_preindex_table(paths, scanned_files=scanned_files)
    except FileNotFoundError:
        return None
    except _PREINDEX_BUILD_ERRORS as exc:
        raise PreindexStartupError(f"failed to load preindex data: {exc}") from exc

    try:
        return TableStorage(
            table=table,
            _scanned_paths=scanned_paths,
            options=TableStorageOptions(
                root=root_path,
                thumb_size=thumb_size,
                thumb_quality=thumb_quality,
                source_column=PREINDEX_SOURCE_COLUMN,
                browse_signature_seed=signature,
                path_column=PREINDEX_PATH_COLUMN,
                skip_dimension_probe=skip_dimension_probe,
            ),
        )
    except _TABLE_STORAGE_ERRORS as exc:
        raise PreindexStartupError(f"failed to initialize preindex storage: {exc}") from exc


def ensure_preindex_storage(
    root_path: str,
    workspace: Workspace,
    *,
    thumb_size: int,
    thumb_quality: int,
    skip_dimension_probe: bool,
    preindex_signature: str | None = None,
) -> tuple[TableStorage | None, Workspace, str | None]:
    """Return preindex storage when available.

    `storage is None` is reserved for the intentional "no local images" path.
    Any unexpected preindex bootstrap failure raises.
    """
    if preindex_signature:
        storage = load_preindex_storage(
            root_path,
            workspace,
            thumb_size=thumb_size,
            thumb_quality=thumb_quality,
            skip_dimension_probe=skip_dimension_probe,
            preindex_signature=preindex_signature,
        )
        if storage is not None:
            return storage, workspace, preindex_signature

    try:
        preindex_result = ensure_local_preindex(Path(root_path), workspace)
    except _PREINDEX_BUILD_ERRORS as exc:
        raise PreindexStartupError(f"preindex build failed: {exc}") from exc

    if preindex_result is None:
        return None, workspace, preindex_signature

    if preindex_result.workspace.root != workspace.root:
        workspace = preindex_result.workspace

    storage = load_preindex_storage(
        root_path,
        workspace,
        thumb_size=thumb_size,
        thumb_quality=thumb_quality,
        skip_dimension_probe=skip_dimension_probe,
        preindex_signature=preindex_result.signature,
        scanned_files=preindex_result.scanned_files,
    )
    if storage is None:
        raise PreindexStartupError("preindex build completed but produced no readable storage")
    return storage, workspace, preindex_result.signature


def refresh_preindex_storage(
    app: FastAPI,
    context: AppContext,
    *,
    path: str,
    root_path: str,
    options: LocalAppOptions,
) -> dict[str, bool]:
    current_storage = context.storage
    browse_options = options.browse
    try:
        preindex_storage, updated_workspace, _signature = ensure_preindex_storage(
            root_path,
            context.workspace,
            thumb_size=browse_options.thumb_size,
            thumb_quality=browse_options.thumb_quality,
            skip_dimension_probe=options.skip_dimension_probe,
        )
    except PreindexStartupError as exc:
        raise HTTPException(500, str(exc)) from exc
    if preindex_storage is None:
        raise HTTPException(500, "failed to rebuild preindex table")

    workspace_rebound = (
        updated_workspace.root != context.workspace.root
        or updated_workspace.views_override != context.workspace.views_override
        or updated_workspace.can_write != context.workspace.can_write
    )

    def _stage_context(updated_runtime: AppRuntime) -> AppContext:
        return build_runtime_context(
            BrowseAppContextInputs(
                storage=preindex_storage,
                workspace=updated_workspace,
                runtime=updated_runtime,
                storage_mode=context.storage_mode,
                storage_origin=context.storage_origin,
                indexing=context.indexing,
                og_preview=options.og_preview,
            ),
        )

    def _transfer_sidecars() -> None:
        if isinstance(current_storage, TableStorage) and isinstance(preindex_storage, TableStorage):
            if workspace_rebound:
                paths = preindex_storage.row_index_map().values()
                annotations = current_storage.sidecar_snapshot_for_paths(paths)
            else:
                # As on restart, a missing path stays annotated in this
                # workspace. Only current rows participate in gallery queries.
                annotations = dict(current_storage.sidecar_items())
            preindex_storage.replace_sidecars(annotations)

    if not workspace_rebound:
        # The cache belongs to the workspace. Keep unrelated folders warm.
        updated_context = replace(context, storage=preindex_storage, workspace=updated_workspace)
        with context.runtime.sidecar_lock:
            if get_app_context(app) is not context:
                raise HTTPException(409, "application context changed during refresh; retry")
            _transfer_sidecars()
            set_app_context(app, updated_context)
    else:
        with context.runtime.sidecar_lock:
            if get_app_context(app) is not context:
                raise HTTPException(409, "application context changed during refresh; retry")
            _transfer_sidecars()
            try:
                context.runtime.label_writer.pause_admission(
                    "label persistence is changing workspaces; retry"
                )
            except LabelPersistenceError as exc:
                raise HTTPException(409, str(exc)) from exc

        updated_runtime = context.runtime
        try:
            updated_runtime = runtime_for_workspace(
                context.runtime,
                updated_workspace,
                preindex_storage,
                thumb_cache_mib=browse_options.thumb_cache_mib,
            )
            updated_context = _stage_context(updated_runtime)
            with context.runtime.sidecar_lock:
                if get_app_context(app) is not context:
                    raise HTTPException(409, "application context changed during refresh; retry")
                set_app_context(app, updated_context)
                updated_runtime.label_writer.publish_status()
        except BaseException:
            try:
                if updated_runtime is not context.runtime:
                    updated_runtime.label_writer.close()
            finally:
                context.runtime.label_writer.resume_admission()
            raise
        try:
            context.runtime.label_writer.close()
        except LabelPersistenceError as exc:
            print(f"[lenslet] Warning: failed to stop replaced label writer: {exc}")
        context.close_browse_cache()
    if updated_context.recursive_browse_cache is not None:
        updated_context.recursive_browse_cache.invalidate_path(path)
    # A rebuilt index has a new image publication even when the paths and
    # column name are unchanged. All editors need the new one for their next edit.
    updated_context.runtime.broker.publish("table-source", {"state": "current"})
    return {"ok": True}


def create_local_app(
    root_path: str,
    *,
    options: LocalAppOptions | None = None,
    table_launch: TableLaunchResult | None = None,
) -> FastAPI:
    """Create a browse app for a local image directory or local items.parquet."""
    root_path = str(Path(root_path).absolute())
    options = options or LocalAppOptions()
    browse_options = options.browse
    embedding_options = options.embedding

    requested_workspace = resolve_local_workspace(root_path, options)
    startup = resolve_local_storage_startup(
        root_path,
        requested_workspace,
        options=options,
        browse_options=browse_options,
        embedding_options=embedding_options,
        table_launch=table_launch,
    )
    storage = startup.storage
    workspace = startup.workspace
    app, runtime = create_browse_app(
        storage,
        workspace,
        browse_options,
        description="Lightweight image gallery server",
        root_path=None if startup.storage_origin == "parquet" else root_path,
        # A temporary indexing workspace must not grant writes to a read-only launch.
        mutation_policy=mutation_policy_for_workspace(
            requested_workspace,
            trusted_write_origins=options.trusted_write_origins,
            allow_remote_writes=options.allow_remote_writes,
        ),
    )
    manager = build_embedding_manager(
        startup.table_parquet_path, storage, workspace, embedding_options, startup.embedding_detection,
    )
    return finalize_browse_app(
        app,
        BrowseAppContextInputs(
            storage=storage,
            workspace=workspace,
            runtime=runtime,
            indexing=initialize_local_indexing(app, browse_options),
            storage_mode=startup.storage_mode,
            storage_origin=startup.storage_origin,
            og_preview=options.og_preview,
        ),
        to_item=build_browse_item,
        health_payload=partial(build_health_payload, root=root_path, launch_session=options.launch_session),
        register_refresh=partial(register_local_refresh_route, root_path=root_path, options=options),
        embedding_manager=manager,
    )


def initialize_local_indexing(
    app: FastAPI,
    browse_options: BrowseAppOptions,
) -> IndexingLifecycle:
    indexing = IndexingLifecycle(scope="/")
    if browse_options.indexing_listener is not None:
        indexing.subscribe(browse_options.indexing_listener)
    started = False

    def _start_indexing() -> None:
        nonlocal started
        if started:
            return
        started = True
        indexing.start(scope="/")
        _start_index_warmup(get_app_context(app).storage, indexing, warmup_errors=_INDEX_WARMUP_ERRORS)

    register_lifecycle_handlers(app, startup=_start_indexing)
    return indexing


def _start_index_warmup(
    storage: BrowseAppStorage,
    indexing: IndexingLifecycle,
    *,
    warmup_errors: IndexWarmupErrors,
) -> None:
    def _warm_index() -> None:
        try:
            storage.load_index("/")
            indexing.mark_ready()
        except warmup_errors as exc:
            report_degraded_feature("index warmup", exc, detail=f"failed to build index: {exc}")
            indexing.mark_error(str(exc) or "failed to build index")

    threading.Thread(target=_warm_index, daemon=True).start()


def register_local_refresh_route(app: FastAPI, *, root_path: str, options: LocalAppOptions) -> None:
    # Launch options may own notebook callbacks. Keep them on the app,
    # out of FastAPI's process-wide cache of route callables.
    app.state.local_options = options

    @app.post(
        "/refresh",
        response_model=RefreshResponse,
        response_model_exclude_none=True,
        responses={403: {"model": ErrorResponse}},
    )
    def refresh(request: Request, path: str = "/") -> dict[str, Any] | RefreshResponse | JSONResponse:
        context = get_request_context(request)
        if denied := deny_if_mutation_forbidden(request, writes_enabled=context.workspace.can_write):
            return denied
        if context.storage_mode != "table":
            return refresh_subtree(context, canonical_path(path))
        if context.storage_origin != "preindex":
            return RefreshResponse(ok=True, note=REFRESH_NOTE_TABLE_STATIC)
        return refresh_preindex_storage(
            request.app, context, path=canonical_path(path), root_path=root_path,
            options=request.app.state.local_options,
        )
