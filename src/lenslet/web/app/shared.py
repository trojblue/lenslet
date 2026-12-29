"""Shared app assembly helpers for Lenslet browse modes."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import replace
from pathlib import Path

from fastapi import FastAPI, HTTPException
from pyarrow.lib import ArrowException

from ...degraded import report_degraded_feature
from ...diagnostics import request_phase
from ...embeddings.cache import EmbeddingCache
from ...embeddings.config import EmbeddingConfig
from ...embeddings.detect import EmbeddingDetection, detect_embeddings
from ...embeddings.index import EmbeddingManager
from ...indexing_status import IndexingLifecycle
from ...storage.base import BrowseAppStorage, SidecarState
from ...storage.table import TableStorage, load_parquet_schema
from ...workspace import Workspace
from ..auth import (
    MutationPolicy,
    PUBLIC_WRITE_MUTATION_POLICY,
    READ_ONLY_MUTATION_POLICY,
    set_mutation_policy,
    trusted_local_mutation_policy,
)
from ..cache.thumbs import ThumbCache
from ..context import AppContext, get_app_context
from ..lifecycle import register_lifecycle_handlers
from ..media import thumb_worker_count
from ..models import RefreshResponse
from ..record_update import RecordUpdateFn, RecordUpdateResult
from ..runtime import AppRuntime, build_app_runtime
from ..sidecars import sidecar_payload
from ..sync.events import IdempotencyCache, SyncEventName
from ..sync.labels import LabelPersistenceError
from ..sync.persistence import LabelWriteBuffer
from .base import browse_workspace_id, create_api_app
from .options import BrowseAppOptions, EmbeddingAppOptions

_BYTES_PER_MIB = 1024 * 1024

_PARQUET_SCHEMA_ERRORS = (ArrowException, ImportError, OSError, ValueError)
_EMBEDDING_DETECTION_ERRORS = (ArrowException, AttributeError, TypeError, ValueError)
_EMBEDDING_MANAGER_ERRORS = (AttributeError, ImportError, OSError, TypeError, ValueError)


def mutation_policy_for_workspace(
    workspace: Workspace,
    *,
    trusted_write_origins: tuple[str, ...] = (),
    allow_remote_writes: bool = False,
) -> MutationPolicy:
    if workspace.can_write and allow_remote_writes:
        return PUBLIC_WRITE_MUTATION_POLICY
    if not trusted_write_origins:
        return READ_ONLY_MUTATION_POLICY
    local = trusted_local_mutation_policy(trusted_write_origins)
    if workspace.can_write:
        return local
    # Notebook owners can choose the displayed image column without opening
    # the workspace for annotations or starting a label writer.
    return replace(READ_ONLY_MUTATION_POLICY, trusted_origins=local.trusted_origins)


def resolve_embedding_detection(
    parquet_path: str,
    embedding_config: EmbeddingConfig | None,
) -> EmbeddingDetection:
    config = embedding_config or EmbeddingConfig()
    try:
        schema = load_parquet_schema(parquet_path)
    except _PARQUET_SCHEMA_ERRORS as exc:
        report_degraded_feature("embedding detection", exc, detail=f"failed to read schema: {exc}")
        return EmbeddingDetection.empty()
    try:
        return detect_embeddings(schema, config)
    except _EMBEDDING_DETECTION_ERRORS as exc:
        report_degraded_feature("embedding detection", exc, detail=f"failed to detect embeddings: {exc}")
        return EmbeddingDetection.empty()


def build_embedding_manager(
    parquet_path: str | None,
    storage: BrowseAppStorage,
    workspace: Workspace,
    options: EmbeddingAppOptions,
    detection: EmbeddingDetection | None = None,
) -> EmbeddingManager | None:
    if not parquet_path or not isinstance(storage, TableStorage):
        return None
    if detection is None:
        detection = resolve_embedding_detection(parquet_path, options.config)
    cache = embedding_cache_from_workspace(workspace, options.cache, options.cache_dir)
    try:
        manager = EmbeddingManager(
            parquet_path=parquet_path,
            detection=detection.available,
            rejected=detection.rejected,
            row_to_path=storage.row_index_map(),
            source_generation=storage.source_generation,
            cache=cache,
            source_guard=storage.ensure_source_current,
        )
        if options.preload:
            manager.preload()
        return manager
    except _EMBEDDING_MANAGER_ERRORS as exc:
        report_degraded_feature("embedding search", exc, detail=f"failed to initialize: {exc}")
        return None


def build_record_update(
    app: FastAPI,
) -> RecordUpdateFn:
    def _record_update(
        path: str,
        sidecar_state: SidecarState,
        event_type: SyncEventName,
        commit: Callable[[], None],
        *,
        mutation_id: str | None = None,
        mutation_fingerprint: str | None = None,
        changed_fields: tuple[str, ...] = (),
        mutation_sidecar_payload: dict | None = None,
    ) -> RecordUpdateResult:
        runtime = get_app_context(app).runtime
        payload = sidecar_payload(path, sidecar_state)
        if mutation_id is not None:
            payload["mutation_id"] = mutation_id
        payload["changed_fields"] = list(changed_fields)
        event_id = runtime.broker.reserve()
        accepted_event = runtime.label_writer.accepted_identity(event_id)
        watermark = runtime.label_writer.status()["durable_watermark"]

        def receipt() -> dict[str, object]:
            # The replay buffer and the mutation result have independent lifetimes.
            return {
                "accepted_event": dict(accepted_event),
                "persistence": "pending",
                "durable_watermark": dict(watermark),
            }

        mutation_payload = {
            "sidecar": dict(mutation_sidecar_payload or {}),
            "mutation_id": mutation_id or f"event:{event_id}",
            **receipt(),
        }
        payload.update(receipt())
        entry = {
            "id": event_id,
            "type": event_type,
            **payload,
            "mutation_result": {
                "status": 200,
                "payload": mutation_payload,
                "fingerprint": mutation_fingerprint,
            },
        }
        try:
            with request_phase("writer"):
                runtime.label_writer.accept(entry)
        except LabelPersistenceError:
            runtime.broker.cancel_reserved(event_id)
            raise
        try:
            commit()
            runtime.label_writer.mark_ready(event_id)
        except BaseException:
            runtime.label_writer.cancel(event_id)
            runtime.broker.cancel_reserved(event_id)
            raise
        runtime.broker.publish_reserved(event_id, event_type, payload)
        return RecordUpdateResult(
            event_id=event_id,
            accepted_event=accepted_event,
            persistence=runtime.label_writer.status(),
            mutation_payload=mutation_payload,
        )

    return _record_update


def runtime_for_workspace(
    app: FastAPI,
    runtime: AppRuntime,
    workspace: Workspace,
    storage: BrowseAppStorage,
    *,
    thumb_cache_mib: int,
) -> AppRuntime:
    runtime.label_writer.flush_all()
    thumb_cache = thumb_cache_from_workspace(workspace, thumb_cache_mib)
    idempotency_cache = IdempotencyCache()
    label_writer = LabelWriteBuffer.open(
        workspace,
        storage,
        broker=runtime.broker,
        idempotency_cache=idempotency_cache,
        migrate=True,
    )
    try:
        updated = replace(
            runtime,
            idempotency_cache=idempotency_cache,
            label_writer=label_writer,
            thumb_cache=thumb_cache,
        )
        label_writer.start()
        register_lifecycle_handlers(app, shutdown=label_writer.close)
        return updated
    except BaseException:
        label_writer.close()
        raise


def create_browse_app(
    storage: BrowseAppStorage,
    workspace: Workspace,
    options: BrowseAppOptions,
    *,
    description: str,
    mutation_policy: MutationPolicy,
    root_path: str | None = None,
) -> tuple[FastAPI, AppRuntime]:
    source = root_path if root_path is not None else storage
    app = create_api_app(description=description, workspace_id=browse_workspace_id(source, workspace))
    set_mutation_policy(app, mutation_policy)
    # Validate thumbnail settings before taking a writer lock. A failed
    # factory call never enters the lifespan that would release it.
    runtime = build_app_runtime(
        app,
        storage,
        workspace,
        options,
        thumb_workers=thumb_worker_count(),
        thumb_cache=thumb_cache_from_workspace(workspace, options.thumb_cache_mib),
    )
    return app, runtime


def ready_indexing(options: BrowseAppOptions) -> IndexingLifecycle:
    indexing = IndexingLifecycle.ready(scope="/")
    if options.indexing_listener is not None:
        indexing.subscribe(options.indexing_listener, emit_current=True)
    return indexing


def refresh_subtree(context: AppContext, path: str) -> RefreshResponse:
    refresh = getattr(context.storage, "refresh_subtree", None)
    if not callable(refresh):
        raise HTTPException(500, "storage does not support subtree refresh")
    try:
        refresh(path, preserve_sidecars=True)
    except ValueError as exc:
        raise HTTPException(400, "invalid path") from exc
    except FileNotFoundError as exc:
        raise HTTPException(404, "folder not found") from exc
    if context.recursive_browse_cache is not None:
        context.recursive_browse_cache.invalidate_path(path)
    return RefreshResponse(ok=True)


def register_static_refresh_route(app: FastAPI, note: str) -> None:
    @app.post("/refresh", response_model=RefreshResponse, response_model_exclude_none=True)
    def refresh(path: str = "/") -> RefreshResponse:
        _ = path
        return RefreshResponse(ok=True, note=note)


def thumb_cache_from_workspace(workspace: Workspace, budget_mib: int) -> ThumbCache | None:
    if budget_mib < 0:
        raise ValueError("Thumbnail disk budget cannot be negative.")
    if not budget_mib or not workspace.can_write:
        return None
    cache_dir = workspace.thumb_cache_dir()
    if cache_dir is None:
        return None
    return ThumbCache(cache_dir, max_disk_bytes=budget_mib * _BYTES_PER_MIB)


def embedding_cache_from_workspace(
    workspace: Workspace,
    enabled: bool,
    cache_dir: str | None,
) -> EmbeddingCache | None:
    if not enabled or not workspace.can_write:
        return None
    if cache_dir:
        root = Path(cache_dir).expanduser()
        if root.name != "embeddings_cache":
            root = root / "embeddings_cache"
        return EmbeddingCache(root, allow_write=workspace.can_write)
    root = workspace.embedding_cache_dir()
    if root is None:
        return None
    return EmbeddingCache(root, allow_write=workspace.can_write)
