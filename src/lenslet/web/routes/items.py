from __future__ import annotations

import hashlib
import json
from typing import Annotated, Callable
from uuid import uuid4

from fastapi import Body, FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse

from ..auth import request_actor_id
from ..browse import (
    ToItemFn,
    build_image_metadata,
    build_sidecar,
    build_sidecar_from_state,
    check_image_publication,
    resolve_image_edit,
    resolve_image_request,
)
from ..context import get_app_context, get_request_context
from ..models import (
    ImageMetadataResponse,
    Sidecar,
    SidecarConflictResponse,
    SidecarMutationResponse,
    SidecarPatch,
    BrowseItemPayload,
)
from ..permissions import deny_if_mutation_forbidden
from ..record_update import ANNOTATION_FIELDS, commit_update
from ..runtime import AppRuntime
from ..request_headers import parse_if_match
from ..responses import error_response, error_response_models
from ..sidecars import apply_patch_to_sidecar
from ..sync.events import IdempotencyKeyConflict, IdempotencyPayload
from ..sync.persistence import LabelWriteBuffer
from ..time import now_iso
from ..sync.labels import LabelPersistenceError
from ...storage.base import ItemRouteStorage, SidecarState
from ...storage.sidecar_state import copy_sidecar_state, ensure_sidecar_fields
from ...diagnostics import mark_request_handler_started, request_phase


def _label_persistence_error_response() -> JSONResponse:
    return error_response(
        503,
        "label_persistence_unavailable",
        "label persistence is unavailable; retry after storage recovers",
    )


def _stale_context_response() -> JSONResponse:
    return error_response(
        503,
        "application_context_changed",
        "the dataset refreshed while the mutation was waiting; retry",
    )


def _put_item_sidecar_state(
    base_sidecar_state: SidecarState,
    body: Sidecar,
    updated_by: str,
    *,
    ensure_sidecar_fields: Callable[[SidecarState], SidecarState],
    now_iso: Callable[[], str],
) -> SidecarState:
    sidecar_state = ensure_sidecar_fields(copy_sidecar_state(base_sidecar_state))
    sidecar_state["tags"] = list(body.tags)
    sidecar_state["notes"] = body.notes
    sidecar_state["star"] = body.star
    sidecar_state["version"] = sidecar_state.get("version", 1) + 1
    sidecar_state["updated_at"] = now_iso()
    sidecar_state["updated_by"] = updated_by
    return sidecar_state


def _resolve_item_version(
    body: SidecarPatch | Sidecar,
    if_match_header: str | None,
) -> int | JSONResponse:
    if_match = parse_if_match(if_match_header)
    if if_match_header is not None and if_match is None:
        return error_response(400, "invalid_if_match", "If-Match must be an integer version")

    if isinstance(body, SidecarPatch):
        field, expected = "base_version", body.base_version
    else:
        # The Sidecar model's default version isn't a client precondition.
        field = "version"
        expected = body.version if field in body.model_fields_set else None
    if if_match is not None:
        if expected is not None and expected != if_match:
            return error_response(400, "version_mismatch", f"If-Match and {field} disagree")
        return if_match

    if expected is None:
        return error_response(400, f"missing_{field}", f"{field} or If-Match is required")
    return expected


def _baseline_changed(state: SidecarState, patch: SidecarPatch) -> bool:
    # After a lost journal suffix a new edit can reuse an old revision.
    # Compare the values the reviewer actually edited under the same lock.
    before = patch.before
    if before is None:
        return False
    fields = before.model_fields_set
    if "notes" in fields and before.notes != state.get("notes", ""):
        return True
    if "star" in fields and before.star != state.get("star"):
        return True
    if "tags" not in fields:
        return False
    tags = state.get("tags", [])
    if "set_tags" in patch.model_fields_set:
        return tags != before.tags
    # A group edit sends only the original membership of touched tags.
    touched = {tag.strip() for tag in (*patch.add_tags, *patch.remove_tags)}
    return touched.intersection(tags) != touched.intersection(before.tags)


def _version_conflict(
    storage: ItemRouteStorage, path: str, state: SidecarState, expected: int,
    patch: SidecarPatch | None = None,
) -> IdempotencyPayload | None:
    same_revision = expected == state.get("version", 1)
    if same_revision and (patch is None or not _baseline_changed(state, patch)):
        return None
    current = build_sidecar_from_state(storage, path, copy_sidecar_state(state)).model_dump()
    return {"error": "version_conflict", "current": current}


def _patch_fingerprint(path: str, column: str | None, version: int, body: SidecarPatch) -> str:
    # Bind retries to the resolved photo and edit without journaling a second
    # copy of the note. Omitting a field is different from clearing it.
    fields = body.model_dump(exclude_unset=True, exclude={"base_version"})
    request = json.dumps([path, column, version, fields], sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(request.encode()).hexdigest()


def _apply_sidecar_patch(
    runtime: AppRuntime,
    storage: ItemRouteStorage,
    path: str,
    body: SidecarPatch,
    expected_version: int,
    updated_by: str,
    *,
    mutation_id: str,
    fingerprint: str,
) -> tuple[int, IdempotencyPayload]:
    previous = ensure_sidecar_fields(copy_sidecar_state(storage.get_sidecar_readonly(path)))
    if conflict := _version_conflict(storage, path, previous, expected_version, body):
        return 409, conflict

    updated = copy_sidecar_state(previous)
    if not apply_patch_to_sidecar(updated, body):
        return 200, {
            "sidecar": build_sidecar_from_state(storage, path, previous).model_dump(),
            "mutation_id": mutation_id,
            "persistence": "pending",
        }

    updated["version"] = previous["version"] + 1
    updated["updated_at"] = now_iso()
    updated["updated_by"] = updated_by
    return 200, commit_update(
        runtime, storage, path, previous, updated,
        build_sidecar_from_state(storage, path, updated).model_dump(),
        mutation_id=mutation_id, fingerprint=fingerprint,
    )


def _resolve_noop_persistence(payload: IdempotencyPayload, writer: LabelWriteBuffer) -> IdempotencyPayload:
    # A no-op has no event to promote its cached result when the writer flushes.
    if payload.get("persistence") != "pending" or "accepted_event" in payload:
        return payload
    persistence = writer.status()
    if persistence["state"] == "failed":
        raise LabelPersistenceError("label persistence is unavailable")
    if persistence["state"] != "saved" and "durable_watermark" in payload:
        return payload
    return {
        **payload,
        "persistence": "saved" if persistence["state"] == "saved" else "pending",
        "durable_watermark": persistence["durable_watermark"],
    }


def register_item_routes(
    app: FastAPI,
    *,
    to_item: ToItemFn,
) -> None:
    mutation_error_responses = {
        **error_response_models(400, 403, 500, 503),
        409: {"model": SidecarConflictResponse},
    }

    @app.get("/item")
    def get_item(path: str, request: Request) -> Sidecar:
        storage, path = resolve_image_request(path, request)
        return build_sidecar(storage, path)

    @app.get("/item/detail", response_model=BrowseItemPayload)
    def get_item_detail(path: str, request: Request) -> BrowseItemPayload:
        storage, path = resolve_image_request(path, request)
        try:
            item = storage.get_browse_item(path)
        except FileNotFoundError as exc:
            raise HTTPException(404, "file not found") from exc
        return to_item(storage, item)

    @app.get("/metadata", response_model=ImageMetadataResponse)
    def get_metadata(path: str, request: Request, response: Response) -> ImageMetadataResponse:
        # EXIF can be private and the same URL can name a new image column.
        response.headers["Cache-Control"] = "no-store"
        storage, path = resolve_image_request(path, request)
        return build_image_metadata(storage, path)

    @app.put("/item", response_model=Sidecar, responses=mutation_error_responses)
    def put_item(
        path: str,
        body: Annotated[Sidecar, Body(json_schema_extra={"required": list(ANNOTATION_FIELDS)})],
        request: Request,
    ) -> Sidecar | JSONResponse:
        """Replace star, notes and tags together using the original version or If-Match."""
        mark_request_handler_started()
        context = get_request_context(request)
        if denied := deny_if_mutation_forbidden(request, writes_enabled=context.workspace.can_write):
            return denied
        runtime = context.runtime
        expected = _resolve_item_version(body, request.headers.get("If-Match"))
        if isinstance(expected, JSONResponse):
            return expected
        updated_by = request_actor_id(request)
        with request_phase("mutation"):
            try:
                with runtime.sidecar_lock, resolve_image_edit(path, request) as (storage, path, _):
                    if get_app_context(request.app) is not context:
                        return _stale_context_response()
                    check_image_publication(storage, request)
                    previous_sidecar = storage.get_sidecar_readonly(path)
                    if conflict := _version_conflict(storage, path, previous_sidecar, expected):
                        return JSONResponse(status_code=409, content=conflict)
                    if not body.model_fields_set.issuperset(ANNOTATION_FIELDS):
                        return error_response(
                            400, "incomplete_replacement",
                            "Include star, notes and tags or use PATCH to edit individual fields",
                        )
                    sidecar_snapshot = _put_item_sidecar_state(
                        previous_sidecar,
                        body,
                        updated_by,
                        ensure_sidecar_fields=ensure_sidecar_fields,
                        now_iso=now_iso,
                    )
                    sidecar = build_sidecar_from_state(storage, path, sidecar_snapshot)
                    commit_update(
                        runtime, storage, path, previous_sidecar, sidecar_snapshot,
                        sidecar.model_dump(), mutation_id=f"put:{uuid4()}",
                    )
                runtime.label_writer.append_pending()
            except LabelPersistenceError:
                return _label_persistence_error_response()
            return sidecar

    @app.patch(
        "/item",
        response_model=SidecarMutationResponse,
        responses=mutation_error_responses,
    )
    def patch_item(path: str, body: SidecarPatch, request: Request) -> JSONResponse:
        mark_request_handler_started()
        context = get_request_context(request)
        if denied := deny_if_mutation_forbidden(request, writes_enabled=context.workspace.can_write):
            return denied
        runtime = context.runtime
        idempotency_cache = runtime.idempotency_cache
        idem_key = request.headers.get("Idempotency-Key")
        if not idem_key:
            return error_response(400, "missing_idempotency_key", "Idempotency-Key header required")
        expected = _resolve_item_version(body, request.headers.get("If-Match"))
        if isinstance(expected, JSONResponse):
            return expected

        with request_phase("mutation"):
            try:
                with runtime.sidecar_lock, resolve_image_edit(path, request) as (storage, path, column):
                    if get_app_context(request.app) is not context:
                        return _stale_context_response()
                    fingerprint = _patch_fingerprint(path, column, expected, body)
                    # Publish the result before a concurrent retry can read the
                    # incremented version and mistake its own edit for a conflict.
                    cached = idempotency_cache.get(idem_key, fingerprint=fingerprint)
                    if cached is not None:
                        status, payload = cached
                    else:
                        # A recorded success remains a valid acknowledgement.
                        # Only a fresh write needs the original publication.
                        check_image_publication(storage, request)
                        status, payload = _apply_sidecar_patch(
                            runtime, storage, path, body, expected, request_actor_id(request),
                            mutation_id=idem_key, fingerprint=fingerprint,
                        )
                    payload = _resolve_noop_persistence(payload, runtime.label_writer)
                    if cached is None or payload is not cached[1]:
                        idempotency_cache.set(idem_key, status, payload, fingerprint=fingerprint)
                # A retry or no-op can observe the in-memory commit before
                # its original request has appended the event.
                if payload.get("persistence") == "pending":
                    runtime.label_writer.append_pending()
            except IdempotencyKeyConflict:
                return error_response(
                    400, "idempotency_key_reused", "Use a new Idempotency-Key for a different edit.",
                )
            except LabelPersistenceError:
                return _label_persistence_error_response()
            return JSONResponse(status_code=status, content=payload)
