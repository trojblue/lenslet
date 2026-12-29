"""Presence route registration and lifecycle helpers for Lenslet."""

from __future__ import annotations

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

from ..auth import request_client_id
from ..context import get_request_context
from ..models import (
    ErrorResponse,
    PresenceCountPayload,
    PresenceInvalidLeaseResponse,
    PresenceLeavePayload,
    PresenceLeaveResponse,
    PresenceMovePayload,
    PresenceMoveResponse,
    PresencePayload,
    PresenceScopeMismatchResponse,
    PresenceSessionResponse,
)
from ..permissions import deny_if_mutation_forbidden
from ..presence_runtime import PresenceRuntimePayload, presence_count_payload, presence_runtime_payload
from ..paths import canonical_path
from ..runtime import AppRuntime
from ..sync.events import EventBroker
from ..sync.presence import (
    PresenceCount,
    PresenceLeaseError,
    PresenceMetrics,
    PresenceScopeError,
)


def presence_count_for_gallery(counts: list[PresenceCount], gallery_id: str) -> PresenceCount:
    for count in counts:
        if count.gallery_id == gallery_id:
            return count
    return PresenceCount(gallery_id=gallery_id, viewing=0, editing=0)


def publish_presence_counts(broker: EventBroker, counts: list[PresenceCount]) -> None:
    for count in counts:
        broker.publish("presence", presence_count_payload(count))


def _presence_conflict(
    exc: PresenceLeaseError | PresenceScopeError,
    metrics: PresenceMetrics,
    gallery_id: str,
    client_id: str,
) -> JSONResponse:
    if isinstance(exc, PresenceLeaseError):
        metrics.record_invalid_lease()
        payload = PresenceInvalidLeaseResponse(
            error="invalid_lease", gallery_id=gallery_id, client_id=client_id,
        )
    else:
        payload = PresenceScopeMismatchResponse(
            error="scope_mismatch",
            requested_gallery_id=gallery_id,
            actual_gallery_id=exc.actual_gallery_id,
            client_id=client_id,
        )
    return JSONResponse(status_code=409, content=payload.model_dump())


def _presence_mutation_context(request: Request) -> tuple[AppRuntime, str] | JSONResponse:
    context = get_request_context(request)
    if denied := deny_if_mutation_forbidden(request, writes_enabled=context.workspace.can_write):
        return denied
    client_id = request_client_id(request)
    if not client_id:
        raise HTTPException(500, "presence identity unavailable")
    return context.runtime, client_id


def register_presence_routes(app: FastAPI) -> None:
    mutation_denial_response = {403: {"model": ErrorResponse}}
    invalid_lease_response = {
        **mutation_denial_response,
        409: {"model": PresenceInvalidLeaseResponse},
    }
    scoped_conflict_response = {
        **mutation_denial_response,
        409: {"model": PresenceInvalidLeaseResponse | PresenceScopeMismatchResponse},
    }

    @app.get("/presence/diagnostics")
    def presence_diagnostics(request: Request) -> PresenceRuntimePayload:
        return presence_runtime_payload(get_request_context(request).runtime)

    @app.post(
        "/presence/join",
        response_model=PresenceSessionResponse,
        responses=invalid_lease_response,
    )
    def presence_join(body: PresencePayload, request: Request) -> PresenceSessionResponse | JSONResponse:
        context = _presence_mutation_context(request)
        if isinstance(context, JSONResponse):
            return context
        runtime, client_id = context
        gallery_id = canonical_path(body.gallery_id)
        try:
            lease_id, counts = runtime.presence.join(gallery_id, client_id, lease_id=body.lease_id)
        except PresenceLeaseError as exc:
            return _presence_conflict(exc, runtime.presence_metrics, gallery_id, client_id)
        publish_presence_counts(runtime.broker, counts)
        current = presence_count_for_gallery(counts, gallery_id)
        return PresenceSessionResponse(client_id=client_id, lease_id=lease_id, **presence_count_payload(current))

    @app.post(
        "/presence/move",
        response_model=PresenceMoveResponse,
        responses=scoped_conflict_response,
    )
    def presence_move(body: PresenceMovePayload, request: Request) -> PresenceMoveResponse | JSONResponse:
        context = _presence_mutation_context(request)
        if isinstance(context, JSONResponse):
            return context
        runtime, client_id = context
        from_gallery_id = canonical_path(body.from_gallery_id)
        to_gallery_id = canonical_path(body.to_gallery_id)
        try:
            counts = runtime.presence.move(
                from_gallery_id=from_gallery_id,
                to_gallery_id=to_gallery_id,
                client_id=client_id,
                lease_id=body.lease_id,
            )
        except (PresenceLeaseError, PresenceScopeError) as exc:
            return _presence_conflict(exc, runtime.presence_metrics, from_gallery_id, client_id)
        publish_presence_counts(runtime.broker, counts)
        from_scope = presence_count_for_gallery(counts, from_gallery_id)
        to_scope = presence_count_for_gallery(counts, to_gallery_id)
        return PresenceMoveResponse(
            client_id=client_id,
            lease_id=body.lease_id,
            from_scope=PresenceCountPayload.model_validate(from_scope, from_attributes=True),
            to_scope=PresenceCountPayload.model_validate(to_scope, from_attributes=True),
        )

    @app.post(
        "/presence/leave",
        response_model=PresenceLeaveResponse,
        responses=scoped_conflict_response,
    )
    def presence_leave(body: PresenceLeavePayload, request: Request) -> PresenceLeaveResponse | JSONResponse:
        context = _presence_mutation_context(request)
        if isinstance(context, JSONResponse):
            return context
        runtime, client_id = context
        gallery_id = canonical_path(body.gallery_id)
        try:
            removed, counts = runtime.presence.leave(
                gallery_id=gallery_id,
                client_id=client_id,
                lease_id=body.lease_id,
                pending_gallery_id=canonical_path(body.pending_gallery_id) if body.pending_gallery_id else None,
            )
        except (PresenceLeaseError, PresenceScopeError) as exc:
            return _presence_conflict(exc, runtime.presence_metrics, gallery_id, client_id)
        publish_presence_counts(runtime.broker, counts)
        current = presence_count_for_gallery(counts, gallery_id)
        return PresenceLeaveResponse(
            client_id=client_id, lease_id=body.lease_id, removed=removed, **presence_count_payload(current),
        )
