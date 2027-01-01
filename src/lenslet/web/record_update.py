from __future__ import annotations

from ..diagnostics import request_phase
from ..storage.base import ItemRouteStorage, SidecarState
from .runtime import AppRuntime
from .sidecars import sidecar_payload
from .sync.events import IdempotencyPayload

ANNOTATION_FIELDS = ("star", "notes", "tags")


def commit_update(
    runtime: AppRuntime,
    storage: ItemRouteStorage,
    path: str,
    previous: SidecarState,
    updated: SidecarState,
    sidecar: IdempotencyPayload,
    *,
    mutation_id: str,
    fingerprint: str | None = None,
) -> IdempotencyPayload:
    """Reserve, store and publish one edit under the caller's sidecar lock."""
    payload = sidecar_payload(path, updated)
    payload["mutation_id"] = mutation_id
    payload["changed_fields"] = [
        field for field in ANNOTATION_FIELDS if previous.get(field) != updated.get(field)
    ]
    writer = runtime.label_writer
    watermark = writer.status()["durable_watermark"]
    event_id = runtime.broker.reserve()
    try:
        identity = writer.accepted_identity(event_id)
        # The replay buffer and the mutation result have independent lifetimes.
        payload.update(accepted_event=identity, persistence="pending", durable_watermark=watermark)
        result: IdempotencyPayload = {
            "sidecar": sidecar,
            "mutation_id": mutation_id,
            "accepted_event": dict(identity),
            "persistence": "pending",
            "durable_watermark": dict(watermark),
        }
        entry = {
            "id": event_id,
            "type": "item-updated",
            **payload,
            "mutation_result": {"status": 200, "payload": result, "fingerprint": fingerprint},
        }
        with request_phase("writer"):
            writer.accept(entry)
        try:
            storage.set_sidecar(path, updated)
            writer.mark_ready(event_id)
        except BaseException:
            writer.cancel(event_id)
            raise
    except BaseException:
        # Even a serialization error must release the next event in the stream.
        runtime.broker.cancel_reserved(event_id)
        raise
    runtime.broker.publish_reserved(event_id, "item-updated", payload)
    return result
