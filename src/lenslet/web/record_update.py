from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Protocol

from ..diagnostics import request_phase
from ..storage.base import SidecarState
from .runtime import AppRuntime
from .sidecars import sidecar_payload
from .sync.labels import LabelPersistenceError
from .sync.events import IdempotencyPayload, SyncEventName
from .sync.persistence import AcceptedEventIdentity, LabelPersistenceStatus


@dataclass(frozen=True, slots=True)
class RecordUpdateResult:
    event_id: int
    accepted_event: AcceptedEventIdentity
    persistence: LabelPersistenceStatus
    mutation_payload: IdempotencyPayload


class RecordUpdateFn(Protocol):
    def __call__(
        self,
        path: str,
        sidecar_state: SidecarState,
        event_type: SyncEventName,
        commit: Callable[[], None],
        *,
        mutation_id: str | None = None,
        mutation_fingerprint: str | None = None,
        changed_fields: tuple[str, ...] = (),
        mutation_sidecar_payload: IdempotencyPayload | None = None,
    ) -> RecordUpdateResult: ...


def commit_update(
    runtime: AppRuntime,
    path: str,
    sidecar_state: SidecarState,
    event_type: SyncEventName,
    commit: Callable[[], None],
    *,
    mutation_id: str | None = None,
    mutation_fingerprint: str | None = None,
    changed_fields: tuple[str, ...] = (),
    mutation_sidecar_payload: IdempotencyPayload | None = None,
) -> RecordUpdateResult:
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
