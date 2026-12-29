from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import Callable
from uuid import uuid4

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse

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
    ErrorResponse,
    ImageMetadataResponse,
    Sidecar,
    SidecarConflictResponse,
    SidecarMutationResponse,
    SidecarPatch,
    BrowseItemPayload,
)
from ..permissions import deny_if_mutation_forbidden
from ..record_update import RecordUpdateFn, RecordUpdateResult
from ..request_headers import parse_if_match
from ..sidecars import (
    apply_patch_to_sidecar,
    updated_by_from_request,
)
from ..sync.events import IdempotencyKeyConflict, IdempotencyPayload
from ..sync.persistence import LabelWriteBuffer
from ..time import now_iso
from ..sync.labels import LabelPersistenceError
from ...storage.base import ItemRouteStorage, SidecarState
from ...storage.sidecar_state import copy_sidecar_state, ensure_sidecar_fields
from ...diagnostics import mark_request_handler_started, request_phase

VersionError = tuple[int, IdempotencyPayload]


@dataclass(frozen=True, slots=True)
class PatchApplicationResult:
    status: int
    payload: IdempotencyPayload
    update: RecordUpdateResult | None = None

    @property
    def event_id(self) -> int | None:
        return self.update.event_id if self.update is not None else None


def _changed_sidecar_fields(before: SidecarState, after: SidecarState) -> tuple[str, ...]:
    return tuple(
        field
        for field in ("star", "notes", "tags")
        if before.get(field) != after.get(field)
    )


def _error_response(status: int, error: str, message: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={"error": error, "message": message})


def _label_persistence_error_response() -> JSONResponse:
    return _error_response(
        503,
        "label_persistence_unavailable",
        "label persistence is unavailable; retry after storage recovers",
    )


def _stale_context_response() -> JSONResponse:
    return _error_response(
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
) -> tuple[int | None, VersionError | None]:
    if_match = parse_if_match(if_match_header)
    if if_match_header is not None and if_match is None:
        return None, (400, {"error": "invalid_if_match", "message": "If-Match must be an integer version"})

    if isinstance(body, SidecarPatch):
        field, expected = "base_version", body.base_version
    else:
        # The Sidecar model's default version isn't a client precondition.
        field = "version"
        expected = body.version if field in body.model_fields_set else None
    if if_match is not None:
        if expected is not None and expected != if_match:
            return None, (400, {"error": "version_mismatch", "message": f"If-Match and {field} disagree"})
        expected = if_match

    if expected is None and isinstance(body, SidecarPatch):
        return None, (400, {"error": "missing_base_version", "message": "base_version or If-Match is required"})
    return expected, None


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
    storage: ItemRouteStorage, path: str, state: SidecarState, expected: int | None,
    patch: SidecarPatch | None = None,
) -> IdempotencyPayload | None:
    same_revision = expected is None or expected == state.get("version", 1)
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
    storage: ItemRouteStorage,
    path: str,
    body: SidecarPatch,
    expected_version: int,
    updated_by: str,
    record_update: RecordUpdateFn,
    *,
    mutation_id: str | None = None,
    mutation_fingerprint: str | None = None,
) -> PatchApplicationResult:
    current_sidecar_state = ensure_sidecar_fields(copy_sidecar_state(storage.get_sidecar_readonly(path)))
    if conflict := _version_conflict(storage, path, current_sidecar_state, expected_version, body):
        return PatchApplicationResult(409, conflict)

    next_sidecar_state = copy_sidecar_state(current_sidecar_state)
    updated = apply_patch_to_sidecar(next_sidecar_state, body)
    if not updated:
        payload = build_sidecar_from_state(storage, path, current_sidecar_state).model_dump()
        return PatchApplicationResult(200, payload)

    next_sidecar_state["version"] = next_sidecar_state.get("version", 1) + 1
    next_sidecar_state["updated_at"] = now_iso()
    next_sidecar_state["updated_by"] = updated_by
    sidecar_snapshot = copy_sidecar_state(next_sidecar_state)
    sidecar_payload = build_sidecar_from_state(storage, path, sidecar_snapshot).model_dump()
    update = record_update(
        path,
        sidecar_snapshot,
        "item-updated",
        lambda: storage.set_sidecar(path, copy_sidecar_state(sidecar_snapshot)),
        mutation_id=mutation_id,
        mutation_fingerprint=mutation_fingerprint,
        changed_fields=_changed_sidecar_fields(current_sidecar_state, sidecar_snapshot),
        mutation_sidecar_payload=sidecar_payload,
    )
    return PatchApplicationResult(200, sidecar_payload, update)


def _patch_response(result: PatchApplicationResult, key: str) -> IdempotencyPayload:
    if result.status != 200:
        return result.payload
    if result.update is not None:
        return result.update.mutation_payload
    return {"sidecar": result.payload, "mutation_id": key, "persistence": "pending"}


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
    record_update: RecordUpdateFn,
    to_item: ToItemFn,
) -> None:
    mutation_error_responses = {
        400: {"model": ErrorResponse},
        403: {"model": ErrorResponse},
        409: {"model": SidecarConflictResponse},
        500: {"model": ErrorResponse},
        503: {"model": ErrorResponse},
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
    def put_item(path: str, body: Sidecar, request: Request) -> Sidecar | JSONResponse:
        mark_request_handler_started()
        context = get_request_context(request)
        if denied := deny_if_mutation_forbidden(request, writes_enabled=context.workspace.can_write):
            return denied
        runtime = context.runtime
        expected, error = _resolve_item_version(body, request.headers.get("If-Match"))
        if error is not None:
            status, payload = error
            return JSONResponse(status_code=status, content=payload)
        updated_by = updated_by_from_request(request)
        with request_phase("mutation"):
            try:
                with runtime.sidecar_lock, resolve_image_edit(path, request) as (storage, path, _):
                    if get_app_context(request.app) is not context:
                        return _stale_context_response()
                    check_image_publication(storage, request)
                    previous_sidecar = storage.get_sidecar_readonly(path)
                    if conflict := _version_conflict(storage, path, previous_sidecar, expected):
                        return JSONResponse(status_code=409, content=conflict)
                    sidecar_snapshot = _put_item_sidecar_state(
                        previous_sidecar,
                        body,
                        updated_by,
                        ensure_sidecar_fields=ensure_sidecar_fields,
                        now_iso=now_iso,
                    )
                    sidecar = build_sidecar_from_state(storage, path, sidecar_snapshot)
                    record_update(
                        path,
                        sidecar_snapshot,
                        "item-updated",
                        lambda: storage.set_sidecar(path, copy_sidecar_state(sidecar_snapshot)),
                        mutation_id=f"put:{uuid4()}",
                        changed_fields=_changed_sidecar_fields(previous_sidecar, sidecar_snapshot),
                        mutation_sidecar_payload=sidecar.model_dump(),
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
            return _error_response(400, "missing_idempotency_key", "Idempotency-Key header required")
        expected, error = _resolve_item_version(body, request.headers.get("If-Match"))
        if error is not None:
            status, payload = error
            return JSONResponse(status_code=status, content=payload)
        if expected is None:
            return _error_response(400, "missing_base_version", "base_version or If-Match is required")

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
                        result = _apply_sidecar_patch(
                            storage,
                            path,
                            body,
                            expected,
                            updated_by_from_request(request),
                            record_update,
                            mutation_id=idem_key,
                            mutation_fingerprint=fingerprint,
                        )
                        status = result.status
                        payload = _patch_response(result, idem_key)
                    payload = _resolve_noop_persistence(payload, runtime.label_writer)
                    if cached is None or payload is not cached[1]:
                        idempotency_cache.set(idem_key, status, payload, fingerprint=fingerprint)
                # A retry or no-op can observe the in-memory commit before
                # its original request has appended the event.
                if payload.get("persistence") == "pending":
                    runtime.label_writer.append_pending()
            except IdempotencyKeyConflict:
                return _error_response(
                    400, "idempotency_key_reused", "Use a new Idempotency-Key for a different edit.",
                )
            except LabelPersistenceError:
                return _label_persistence_error_response()
            return JSONResponse(status_code=status, content=payload)
