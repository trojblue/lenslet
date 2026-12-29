from __future__ import annotations

import asyncio
import json
import threading
from collections import OrderedDict, deque
from collections.abc import Mapping
from time import monotonic
from typing import Literal, TypeAlias, TypedDict
from uuid import uuid4

from ...storage.base import SidecarPayload


SyncEventName: TypeAlias = Literal[
    "item-updated",
    "metrics-updated",
    "persistence",
    "presence",
    "table-source",
    "views-updated",
    "sync-required",
]
JsonPrimitive: TypeAlias = str | int | float | bool | None
JsonValue: TypeAlias = JsonPrimitive | list["JsonValue"] | dict[str, "JsonValue"]
IdempotencyPayload: TypeAlias = dict[str, JsonValue]


class PresenceEventData(TypedDict):
    gallery_id: str
    viewing: int
    editing: int


SyncEventData: TypeAlias = SidecarPayload | PresenceEventData | dict[str, JsonValue]


class SyncEventRecord(TypedDict):
    id: int
    event: SyncEventName
    data: SyncEventData


StreamQueue: TypeAlias = asyncio.Queue[SyncEventRecord | None]


class EventBrokerDiagnostics(TypedDict):
    replay_miss_total: int
    dropped_client_event_total: int
    buffer_size: int
    buffer_capacity: int
    oldest_event_id: int | None
    newest_event_id: int | None
    connected_sse_clients: int


def format_sse(record: SyncEventRecord) -> str:
    data = json.dumps(record["data"], separators=(",", ":"))
    return f"event: {record['event']}\nid: {record['id']}\ndata: {data}\n\n"


class EventBroker:
    def __init__(self, buffer_size: int = 500) -> None:
        self.epoch = uuid4().hex
        self._buffer: deque[SyncEventRecord] = deque(maxlen=buffer_size)
        self._evicted_through = 0
        self._next_id = 1
        self._next_publish_id = 1
        self._reservations: dict[int, SyncEventRecord | None | object] = {}
        self._clients: set[StreamQueue] = set()
        self._streams_closed = False
        self._lock = threading.Lock()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._replay_miss_total = 0
        self._dropped_client_event_total = 0

    def ensure_loop(self) -> None:
        if self._loop is not None:
            return
        try:
            self._loop = asyncio.get_running_loop()
        except RuntimeError:
            self._loop = None

    def set_next_id(self, next_id: int) -> None:
        with self._lock:
            self._next_id = max(self._next_id, next_id)
            self._next_publish_id = max(self._next_publish_id, next_id)

    def reserve(self) -> int:
        with self._lock:
            event_id = self._next_id
            self._next_id += 1
            self._reservations[event_id] = None
            return event_id

    def publish(self, event: SyncEventName, data: SyncEventData) -> int:
        event_id = self.reserve()
        self.publish_reserved(event_id, event, data)
        return event_id

    def publish_reserved(
        self,
        event_id: int,
        event: SyncEventName,
        data: SyncEventData,
    ) -> None:
        with self._lock:
            record: SyncEventRecord = {"id": event_id, "event": event, "data": data}
            if event_id not in self._reservations:
                raise RuntimeError(f"event {event_id} was not reserved")
            self._reservations[event_id] = record
            self._drain_reservations_locked()

    def cancel_reserved(self, event_id: int) -> None:
        with self._lock:
            if event_id not in self._reservations:
                return
            self._reservations[event_id] = _CANCELLED_RESERVATION
            self._drain_reservations_locked()

    def _drain_reservations_locked(self) -> None:
        while self._next_publish_id in self._reservations:
            record = self._reservations[self._next_publish_id]
            if record is None:
                break
            self._reservations.pop(self._next_publish_id)
            self._next_publish_id += 1
            if record is _CANCELLED_RESERVATION:
                continue
            if not isinstance(record, dict):
                raise RuntimeError("invalid event reservation")
            # Restored and cancelled IDs can leave holes without any lost event.
            if self._buffer and len(self._buffer) == self._buffer.maxlen:
                self._evicted_through = self._buffer[0]["id"]
            self._buffer.append(record)
            # Queue callbacks in the same order as replay. Releasing the lock
            # first would let another writer broadcast a later ID mid-batch.
            if self._loop is not None:
                self._loop.call_soon_threadsafe(self._broadcast, record)

    def _broadcast(self, record: SyncEventRecord) -> None:
        for queue in list(self._clients):
            if queue.full():
                # Reconnect from the last delivered event instead of silently
                # skipping updates on a slow connection.
                self._dropped_client_event_total += queue.qsize() + 1
                self.unregister(queue)
                self._end_stream(queue)
                continue
            queue.put_nowait(record)

    @staticmethod
    def _end_stream(queue: StreamQueue) -> None:
        while not queue.empty():
            queue.get_nowait()
        queue.put_nowait(None)

    def register(self) -> StreamQueue:
        queue: StreamQueue = asyncio.Queue(maxsize=200)
        with self._lock:
            if self._streams_closed:
                queue.put_nowait(None)
            else:
                self._clients.add(queue)
        return queue

    def unregister(self, queue: StreamQueue) -> None:
        with self._lock:
            self._clients.discard(queue)

    def close_streams(self) -> None:
        """Wake idle streams on the serving loop, even during a late registration."""
        with self._lock:
            self._streams_closed = True
            for queue in self._clients:
                self._end_stream(queue)
            self._clients.clear()

    def replay(self, last_id: int | None, *, epoch: str | None = None) -> list[SyncEventRecord]:
        if last_id is None:
            return []
        with self._lock:
            newest_id = self._buffer[-1]["id"] if self._buffer else 0
            restarted = epoch is not None and epoch != self.epoch
            if restarted or not self._evicted_through <= last_id <= newest_id:
                self._replay_miss_total += 1
                return [{"id": newest_id, "event": "sync-required", "data": {"epoch": self.epoch}}]
            return [item for item in self._buffer if item["id"] > last_id]

    def diagnostics(self) -> EventBrokerDiagnostics:
        with self._lock:
            oldest = self._buffer[0]["id"] if self._buffer else None
            newest = self._buffer[-1]["id"] if self._buffer else None
            return {
                "replay_miss_total": self._replay_miss_total,
                "dropped_client_event_total": self._dropped_client_event_total,
                "buffer_size": len(self._buffer),
                "buffer_capacity": int(self._buffer.maxlen or 0),
                "oldest_event_id": oldest,
                "newest_event_id": newest,
                "connected_sse_clients": len(self._clients),
            }


class IdempotencyKeyConflict(ValueError):
    """The key already belongs to a different conditional edit."""


class IdempotencyCache:
    def __init__(self, ttl_seconds: int = 600, max_entries: int = 10_000) -> None:
        self._ttl = ttl_seconds
        self._max_entries = max_entries
        # A durable result refreshes the original request's TTL while
        # preserving its place in the first-in eviction order.
        self._results: OrderedDict[str, tuple[int, IdempotencyPayload, str | None]] = OrderedDict()
        self._updated_at: OrderedDict[str, float] = OrderedDict()
        self._lock = threading.Lock()

    def _record(
        self, key: str, status: int, payload: IdempotencyPayload, fingerprint: str | None, now: float,
    ) -> None:
        self._results[key] = status, payload, fingerprint
        self._updated_at[key] = now
        self._updated_at.move_to_end(key)

    def _prune(self, now: float) -> None:
        while self._updated_at:
            key, updated_at = next(iter(self._updated_at.items()))
            if now - updated_at <= self._ttl:
                break
            del self._updated_at[key]
            del self._results[key]
        while len(self._results) > self._max_entries:
            key, _ = self._results.popitem(last=False)
            del self._updated_at[key]

    def get(self, key: str, *, fingerprint: str | None = None) -> tuple[int, IdempotencyPayload] | None:
        with self._lock:
            self._prune(monotonic())
            result = self._results.get(key)
            if result is None:
                return None
            status, payload, original = result
            if original != fingerprint:
                raise IdempotencyKeyConflict
            return status, payload

    def set(
        self, key: str, status: int, payload: IdempotencyPayload, *, fingerprint: str | None = None,
    ) -> None:
        with self._lock:
            now = monotonic()
            self._prune(now)
            existing = self._results.get(key)
            if existing is not None and _would_regress_durable_result(existing[1], payload):
                return
            self._record(key, status, payload, fingerprint, now)
            self._prune(now)

    def seed(
        self,
        entries: Mapping[str, Mapping[str, object]],
        *,
        replace: bool = False,
    ) -> None:
        with self._lock:
            now = monotonic()
            if replace:
                self._results.clear()
                self._updated_at.clear()
            for key, entry in entries.items():
                status = entry.get("status")
                payload = entry.get("payload")
                fingerprint = entry.get("fingerprint")
                if not isinstance(key, str) or not isinstance(status, int) or not isinstance(payload, dict):
                    continue
                self._record(key, status, dict(payload), fingerprint if isinstance(fingerprint, str) else None, now)
            self._prune(now)


_CANCELLED_RESERVATION = object()


def _would_regress_durable_result(
    existing: Mapping[str, object],
    incoming: Mapping[str, object],
) -> bool:
    if existing.get("persistence") != "saved" or incoming.get("persistence") != "pending":
        return False
    existing_identity = existing.get("accepted_event")
    incoming_identity = incoming.get("accepted_event")
    return (
        isinstance(existing_identity, dict)
        and isinstance(incoming_identity, dict)
        and existing_identity == incoming_identity
    )
