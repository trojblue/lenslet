from __future__ import annotations

import re
import threading
import time
from collections import OrderedDict, deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass, replace
from heapq import nlargest
from typing import BinaryIO, Literal, TypedDict
from uuid import uuid4

from ...storage.base import PersistedSidecarRecord, SidecarInventoryStorage
from ...workspace import LabelLog, Workspace, encode_label_event
from .events import EventBroker, IdempotencyCache, MutationResult
from .labels import (
    LabelPersistenceError,
    LoadedLabelState,
    SnapshotWriter,
    coerce_durable_mutation_result,
    load_label_state,
    persistable_sidecar,
    should_persist_sidecar,
)

MAX_PENDING_EVENTS = 10_000
MAX_PENDING_BYTES = 16 * 1024 * 1024
MAX_RESTORED_EPOCHS = 8
_STORAGE_ERRORS = (OSError, RuntimeError, TypeError, ValueError)


class AcceptedEventIdentity(TypedDict):
    boot_epoch: str
    event_id: int


def _restored_watermarks(loaded: LoadedLabelState) -> tuple[AcceptedEventIdentity, ...]:
    # The writer persists an ordered prefix. A restored success covers all
    # earlier accepted edits in its own boot, even if a peer has undone them.
    latest: dict[str, int] = {}
    for key, result in reversed(loaded.mutations.items()):
        payload = result["payload"]
        if result["status"] != 200 or payload.get("mutation_id") != key:
            continue
        accepted = payload.get("accepted_event")
        if not isinstance(accepted, dict):
            continue
        epoch, event_id = accepted.get("boot_epoch"), accepted.get("event_id")
        if not isinstance(epoch, str) or type(event_id) is not int:
            continue
        if not latest.get(epoch, 0) < event_id <= loaded.last_event_id:
            continue
        if re.fullmatch("[0-9a-f]{32}", epoch):
            latest[epoch] = event_id
    # The broker resumes above the last restored ID. Use that ordering to
    # bound the history without relying on the order of keys in a snapshot.
    recent = nlargest(MAX_RESTORED_EPOCHS, latest, key=latest.__getitem__)
    return tuple({"boot_epoch": epoch, "event_id": latest[epoch]} for epoch in recent)


class LabelPersistenceStatus(TypedDict):
    enabled: bool
    boot_epoch: str
    state: Literal["disabled", "saved", "pending", "failed"]
    durable_watermark: AcceptedEventIdentity
    pending_count: int
    pending_bytes: int
    max_pending_count: int
    max_pending_bytes: int
    oldest_pending_age_ms: float | None
    error: str | None
    failure_total: int
    deadline_breach_total: int


@dataclass(slots=True)
class _PendingLabelEvent:
    event_id: int
    path: str
    sidecar: PersistedSidecarRecord
    mutation_id: str
    result: MutationResult
    accepted_at: float
    line: bytes
    ready: bool = False
    appended: bool = False


@dataclass(slots=True)
class _FlushAttempt:
    token: int
    recovery: bool
    failure_total: int
    deadline_breached: bool = False


class LabelWriteBuffer:
    """Bounded annotation log with immediate append and batched fsync.

    Requests commit in memory and publish under the sidecar lock, then
    append before replying. The flush thread alone advances the durable
    watermark. No sidecar, broker or queue lock is held across disk I/O.
    """

    @classmethod
    def open(
        cls,
        workspace: Workspace,
        storage: SidecarInventoryStorage,
        *,
        broker: EventBroker,
        idempotency_cache: IdempotencyCache,
        migrate: bool = False,
    ) -> LabelWriteBuffer:
        # Independent brokers can allocate the same ID. A lock around each
        # append would still let one writer snapshot over the other's edits.
        lock = workspace.acquire_labels_lock() if workspace.can_write else None
        writer = None
        try:
            loaded = load_label_state(storage, workspace)
            if migrate:
                items = {
                    path: persistable_sidecar(sidecar)
                    for path, sidecar in storage.sidecar_items()
                    if should_persist_sidecar(sidecar)
                }
                loaded = replace(loaded, items=items)
            writer = cls(workspace, loaded, broker=broker, idempotency_cache=idempotency_cache)
            writer._workspace_lock = lock
            if lock is not None:
                writer._log.sync_recovered()
                writer.restored_watermarks = _restored_watermarks(loaded)
            if migrate and not writer._write_snapshot(force=True):
                raise LabelPersistenceError("failed to persist replacement label state")
            broker.set_next_id(loaded.last_event_id + 1)
            idempotency_cache.seed(loaded.mutations)
            return writer
        except BaseException:
            try:
                if writer is not None:
                    writer._log.close()
            finally:
                if lock is not None:
                    lock.close()
            raise

    def __init__(
        self,
        workspace: Workspace,
        loaded: LoadedLabelState,
        *,
        broker: EventBroker,
        idempotency_cache: IdempotencyCache,
        clock: Callable[[], float] = time.monotonic,
        idle_flush_seconds: float = 0.125,
        deadline_start_seconds: float = 0.250,
        hard_deadline_seconds: float = 15.0,
        io_margin_seconds: float = 2.0,
        retry_seconds: float = 1.0,
        background: bool = True,
        max_pending_events: int = MAX_PENDING_EVENTS,
        max_pending_bytes: int = MAX_PENDING_BYTES,
    ) -> None:
        self._workspace = workspace
        self._workspace_lock: BinaryIO | None = None
        self._broker = broker
        self._idempotency_cache = idempotency_cache
        self._clock = clock
        self._idle_flush_seconds = idle_flush_seconds
        self._deadline_start_seconds = deadline_start_seconds
        self._hard_deadline_seconds = hard_deadline_seconds
        self._io_margin_seconds = io_margin_seconds
        self._retry_seconds = retry_seconds
        self._background = background
        self._max_pending_events = max_pending_events
        self._max_pending_bytes = max_pending_bytes
        self._boot_epoch = uuid4().hex
        self.restored_watermarks: tuple[AcceptedEventIdentity, ...] = ()
        # The queue has three independent waiters. A request only needs to
        # wake the appender. Completing an append only wakes HTTP requests.
        self._queue_lock = threading.RLock()
        self._progress = threading.Condition(self._queue_lock)
        self._append_work = threading.Condition(self._queue_lock)
        self._sync_schedule = threading.Condition(self._queue_lock)
        self._flush_lock = threading.Lock()
        self._pending: deque[_PendingLabelEvent] = deque()
        self._pending_bytes = 0
        self._durable_event_id = loaded.last_event_id
        # Storage already owns the restored reviews. A reader has no
        # checkpoints to write and needs only the journal position.
        if not workspace.can_write:
            loaded = LoadedLabelState(loaded.last_event_id, {}, {})
        self._durable_items = dict(loaded.items)
        self._durable_mutations = OrderedDict(loaded.mutations)
        self._failure: str | None = None
        self._failure_total = 0
        self._deadline_breach_total = 0
        self._next_retry_at = 0.0
        self._admission_pause: str | None = None
        self._flush_attempt_sequence = 0
        self._active_flush_attempt: _FlushAttempt | None = None
        self._thread: threading.Thread | None = None
        self._append_thread: threading.Thread | None = None
        self._append_requested = False
        self._stopping = False
        self._log = LabelLog(workspace)
        self._snapshotter = SnapshotWriter(workspace, self._log)
        self._snapshot_pending = False

    @property
    def boot_epoch(self) -> str:
        return self._boot_epoch

    def accepted_identity(self, event_id: int) -> AcceptedEventIdentity:
        return {"boot_epoch": self._boot_epoch, "event_id": event_id}

    def start(self) -> None:
        if not self._background or not self._workspace.can_write:
            return
        with self._queue_lock:
            if self._stopping:
                raise LabelPersistenceError("label writer is closed")
            if self._thread is not None and self._thread.is_alive():
                return
            self._thread = self._start_worker(self._run, "lenslet-label-writer")

    @staticmethod
    def _start_worker(target: Callable[[], None], name: str) -> threading.Thread:
        thread = threading.Thread(target=target, name=name, daemon=True)
        try:
            thread.start()
        except RuntimeError as exc:
            raise LabelPersistenceError(f"failed to start {name}") from exc
        return thread

    def accept(self, event: dict[str, object]) -> None:
        self.start()
        line = encode_label_event(event)
        event_id = event.get("id")
        accepted = event.get("accepted_event")
        if not isinstance(event_id, int) or not isinstance(accepted, Mapping):
            raise TypeError("label event requires an integer id and accepted_event")
        if accepted.get("boot_epoch") != self._boot_epoch or accepted.get("event_id") != event_id:
            raise ValueError("label event identity does not match the active writer epoch")
        # Prepare each checkpoint entry alongside its journal line, avoiding
        # a burst of conversion work when a large batch finishes syncing.
        path = event.get("path")
        mutation_id = event.get("mutation_id")
        sidecar = persistable_sidecar(event)
        result = coerce_durable_mutation_result(event.get("mutation_result"))
        if not isinstance(path, str) or sidecar["version"] <= 1:
            raise ValueError("a label edit requires a path and an updated revision")
        if not isinstance(mutation_id, str) or result is None:
            raise ValueError("a label edit requires a retry result")
        with self._queue_lock:
            if self._stopping:
                raise LabelPersistenceError("label writer is closed")
            if not self._workspace.can_write:
                raise LabelPersistenceError("label persistence is disabled")
            if self._admission_pause is not None:
                raise LabelPersistenceError(self._admission_pause)
            if self._failure is not None:
                raise LabelPersistenceError(f"label persistence unavailable: {self._failure}")
            if len(self._pending) >= self._max_pending_events:
                raise LabelPersistenceError("label persistence queue is full")
            if self._pending_bytes + len(line) > self._max_pending_bytes:
                raise LabelPersistenceError("label persistence byte capacity is full")
            self._pending.append(
                _PendingLabelEvent(
                    event_id=event_id,
                    path=path,
                    sidecar=sidecar,
                    mutation_id=mutation_id,
                    result=result,
                    accepted_at=self._clock(),
                    line=line,
                )
            )
            self._pending_bytes += len(line)

    def mark_ready(self, event_id: int) -> None:
        with self._queue_lock:
            pending = self._pending_event(event_id)
            if pending is None:
                raise RuntimeError(f"label event {event_id} is not pending")
            pending.ready = True
            # Only a new head can bring the next sync forward. Later edits
            # can extend idle time, which the worker rechecks on waking.
            if pending is self._pending[0]:
                self._sync_schedule.notify()

    def cancel(self, event_id: int) -> None:
        with self._queue_lock:
            for pending in self._pending:
                if pending.event_id != event_id:
                    continue
                if pending.ready:
                    raise RuntimeError("cannot cancel a committed label event")
                self._pending.remove(pending)
                self._pending_bytes -= len(pending.line)
                self._sync_schedule.notify()
                return

    def append_pending(self) -> None:
        """Make committed edits survive process exit before a pending reply."""
        with self._queue_lock:
            if self._failure is not None or self._stopping:
                raise LabelPersistenceError("label persistence unavailable")
            target = next((item for item in reversed(self._pending) if item.ready), None)
            if target is None or target.appended:
                return
            if self._append_thread is None:
                self._append_thread = self._start_worker(self._run_appender, "lenslet-label-append")
            self._append_requested = True
            self._append_work.notify()
            # Opening or writing a file can stall on a remote mount. Keep
            # the record for recovery but bound the HTTP worker's wait.
            if self._progress.wait_for(
                lambda: target.appended or self._failure is not None or self._stopping,
                timeout=self._io_margin_seconds,
            ):
                if target.appended and self._failure is None:
                    return
                raise LabelPersistenceError(self._failure or "label writer is closed")
            self._deadline_breach_total += 1
            self._record_failure_locked(TimeoutError("annotation log append deadline exceeded"))
            status = self._status_locked(self._clock())
        self._emit_status(status)
        raise LabelPersistenceError(status["error"] or "failed to append label updates")

    def _run_appender(self) -> None:
        # One writer for all waiters. Use the existing bounded queue so a
        # stalled append cannot spawn more threads or accumulate jobs.
        while True:
            with self._queue_lock:
                self._append_work.wait_for(lambda: self._append_requested or self._stopping)
                if self._stopping:
                    return
                self._append_requested = False
            with self._log.append_lock:
                with self._queue_lock:
                    if self._failure is not None or self._stopping:
                        continue
                try:
                    self._append_ready_locked()
                    continue
                except _STORAGE_ERRORS as exc:
                    with self._queue_lock:
                        self._record_failure_locked(exc)
                        status = self._status_locked(self._clock())
            self._emit_status(status)

    def _append_ready_locked(self, *, recovering: bool = False) -> None:
        # Most requests have one new line and many already appended edits.
        # Work backwards to the first appended line, keeping only the ready
        # prefix. A concurrent request can still be preparing its commit.
        pending: list[_PendingLabelEvent] = []
        with self._queue_lock:
            for item in reversed(self._pending):
                if item.appended and not recovering:
                    break
                if item.ready:
                    pending.append(item)
                else:
                    pending.clear()
        if pending:
            self._log.append([item.line for item in reversed(pending)])
            with self._queue_lock:
                for item in pending:
                    item.appended = True
                self._progress.notify_all()

    def status(self) -> LabelPersistenceStatus:
        with self._queue_lock:
            return self._status_locked(self._clock())

    def pause_admission(self, reason: str) -> None:
        with self._queue_lock:
            if self._admission_pause is not None:
                raise LabelPersistenceError(self._admission_pause)
            self._admission_pause = reason

    def resume_admission(self) -> None:
        with self._queue_lock:
            self._admission_pause = None

    def publish_status(self) -> None:
        self._emit_status(self.status())

    def flush_due(self, *, force: bool = False, now: float | None = None) -> bool:
        with self._flush_lock:
            if self._stopping:
                return False
            current = self._clock() if now is None else now
            batch = self._ready_batch(current, force=force)
            if not batch:
                return False
            return self._flush_batch(batch)

    def flush_all(self, *, retries: int = 2) -> None:
        # Shutdown and workspace replacement must wait for any previous
        # snapshot and compaction before publishing the final snapshot.
        with self._flush_lock:
            if not self._stopping:
                self._flush_all_locked(retries)

    def _flush_all_locked(self, retries: int) -> None:
        attempts = 0
        while batch := self._ready_batch(self._clock(), force=True):
            if self._flush_batch(batch):
                attempts = 0
                continue
            attempts += 1
            if attempts > retries:
                raise LabelPersistenceError(self.status()["error"] or "failed to flush label updates")
        with self._queue_lock:
            if self._pending:
                raise LabelPersistenceError("cannot flush an uncommitted label reservation")
        if self._snapshot_pending:
            self._write_snapshot(force=True)

    def _write_snapshot(self, *, force: bool = False) -> bool:
        saved = self._snapshotter.maybe_write(
            self._durable_items, self._durable_mutations, self._durable_event_id,
            pending_lines=self._pending_lines, force=force,
        )
        self._snapshot_pending = not saved
        return saved

    def _pending_lines(self) -> list[bytes] | None:
        # Called with the flush and append locks held. Only complete appends
        # can be present after the snapshot's durable watermark.
        with self._queue_lock:
            if self._failure is not None:
                return None
            return [item.line for item in self._pending if item.appended]

    def close(self) -> None:
        with self._queue_lock:
            if self._stopping:
                return
            self._stopping = True
            self._append_work.notify()
            self._sync_schedule.notify()
            self._progress.notify_all()
            threads = self._thread, self._append_thread
        try:
            with self._flush_lock:
                try:
                    self._flush_all_locked(retries=2)
                finally:
                    self._log.close()
        finally:
            if self._workspace_lock is not None:
                self._workspace_lock.close()
            for thread in threads:
                if thread is None or thread is threading.current_thread():
                    continue
                thread.join(timeout=max(5.0, self._io_margin_seconds + 1.0))
                if thread.is_alive():
                    raise LabelPersistenceError("label writer did not stop")

    def _run(self) -> None:
        while True:
            with self._queue_lock:
                if self._stopping:
                    return
                wait_seconds = self._wait_seconds_locked(self._clock())
                if wait_seconds != 0:
                    self._sync_schedule.wait(timeout=wait_seconds)
                    continue
            self.flush_due()

    def _wait_seconds_locked(self, now: float) -> float | None:
        if not self._pending or not self._pending[0].ready:
            return None
        if self._failure is not None and now < self._next_retry_at:
            return self._next_retry_at - now
        latest = next(item for item in reversed(self._pending) if item.ready)
        due_at = min(
            latest.accepted_at + self._idle_flush_seconds,
            self._pending[0].accepted_at + self._deadline_start_seconds,
        )
        return max(0.0, due_at - now)

    def _ready_batch(self, now: float, *, force: bool) -> tuple[_PendingLabelEvent, ...]:
        with self._queue_lock:
            # Recheck the same schedule after waking. Another edit can reset
            # the idle timer while we wait for a previous flush to finish.
            if not force and self._wait_seconds_locked(now) != 0:
                return ()
            ready: list[_PendingLabelEvent] = []
            for item in self._pending:
                if not item.ready:
                    break
                ready.append(item)
            return tuple(ready)

    def _flush_batch(self, batch: tuple[_PendingLabelEvent, ...]) -> bool:
        started_at = self._clock()
        attempt, watchdog = self._begin_flush_attempt(batch, started_at)
        try:
            # Even a complete append can be followed by a writeback error.
            # Reopen and match the entire pending prefix before retrying.
            if attempt.recovery:
                self._log.close()
            with self._log.append_lock:
                self._append_ready_locked(recovering=attempt.recovery)
            self._log.sync()
        except _STORAGE_ERRORS as exc:
            watchdog.cancel()
            with self._queue_lock:
                if self._active_flush_attempt is attempt:
                    self._active_flush_attempt = None
                if not attempt.deadline_breached:
                    self._record_failure_locked(exc)
                status = self._status_locked(self._clock())
            self._emit_status(status)
            return False

        completed_at = self._clock()
        watchdog.cancel()
        if (
            not attempt.deadline_breached
            and (
                (
                    not attempt.recovery
                    and completed_at - batch[0].accepted_at > self._hard_deadline_seconds
                )
                or completed_at - started_at > self._io_margin_seconds
            )
        ):
            self._mark_deadline_breach(attempt)
        with self._queue_lock:
            self._active_flush_attempt = None
            if attempt.deadline_breached:
                self._next_retry_at = completed_at + self._retry_seconds
                self._sync_schedule.notify()
                return False

        # Only the flush lock owns the durable dictionaries. Requests can
        # keep admitting edits while a large batch updates the retry cache.
        self._apply_durable_batch(batch)
        with self._queue_lock:
            for expected in batch:
                current = self._pending.popleft()
                if current is not expected:
                    raise RuntimeError("label persistence queue order changed during flush")
                self._pending_bytes -= len(current.line)
            self._durable_event_id = batch[-1].event_id
            # A later append can fail while this earlier fsync is in flight.
            if not self._pending or self._failure_total == attempt.failure_total:
                self._failure = None
                self._next_retry_at = 0.0
            status = self._status_locked(completed_at)
            self._sync_schedule.notify()
        self._emit_status(status)
        self._write_snapshot()
        return True

    def _record_failure_locked(self, exc: Exception) -> None:
        self._failure = str(exc) or type(exc).__name__
        self._failure_total += 1
        self._next_retry_at = self._clock() + self._retry_seconds
        self._sync_schedule.notify()
        self._progress.notify_all()

    def _begin_flush_attempt(
        self,
        batch: tuple[_PendingLabelEvent, ...],
        started_at: float,
    ) -> tuple[_FlushAttempt, threading.Timer]:
        with self._queue_lock:
            recovering = self._failure is not None
            self._flush_attempt_sequence += 1
            attempt = _FlushAttempt(self._flush_attempt_sequence, recovering, self._failure_total)
            self._active_flush_attempt = attempt
        remaining = self._io_margin_seconds
        if not recovering:
            remaining = min(
                remaining,
                batch[0].accepted_at + self._hard_deadline_seconds - started_at,
            )
        watchdog = threading.Timer(
            max(0.0, remaining),
            self._mark_deadline_breach,
            args=(attempt,),
        )
        watchdog.name = "lenslet-label-writer-deadline"
        watchdog.daemon = True
        watchdog.start()
        return attempt, watchdog

    def _mark_deadline_breach(self, attempt: _FlushAttempt) -> None:
        with self._queue_lock:
            if self._active_flush_attempt is not attempt or attempt.deadline_breached:
                return
            attempt.deadline_breached = True
            self._deadline_breach_total += 1
            self._failure_total += 1
            self._failure = "label persistence deadline exceeded"
            self._next_retry_at = self._clock() + self._retry_seconds
            status = self._status_locked(self._clock())
            self._progress.notify_all()
        self._emit_status(status)

    def _apply_durable_batch(self, batch: tuple[_PendingLabelEvent, ...]) -> None:
        mutations: dict[str, MutationResult] = {}
        for item in batch:
            self._durable_items[item.path] = item.sidecar
            mutations[item.mutation_id] = item.result
        self._durable_mutations.update(mutations)
        while len(self._durable_mutations) > MAX_PENDING_EVENTS:
            self._durable_mutations.popitem(last=False)
        self._idempotency_cache.seed(mutations)

    def _pending_event(self, event_id: int) -> _PendingLabelEvent | None:
        for pending in reversed(self._pending):
            if pending.event_id == event_id:
                return pending
        return None

    def _status_locked(self, now: float) -> LabelPersistenceStatus:
        enabled = self._workspace.can_write
        oldest_age = None
        if self._pending:
            oldest_age = max(0.0, now - self._pending[0].accepted_at) * 1000.0
        if not enabled:
            state: Literal["disabled", "saved", "pending", "failed"] = "disabled"
        elif self._failure is not None:
            state = "failed"
        elif self._pending:
            state = "pending"
        else:
            state = "saved"
        return {
            "enabled": enabled,
            "boot_epoch": self._boot_epoch,
            "state": state,
            "durable_watermark": self.accepted_identity(self._durable_event_id),
            "pending_count": len(self._pending),
            "pending_bytes": self._pending_bytes,
            "max_pending_count": self._max_pending_events,
            "max_pending_bytes": self._max_pending_bytes,
            "oldest_pending_age_ms": oldest_age,
            "error": self._failure,
            "failure_total": self._failure_total,
            "deadline_breach_total": self._deadline_breach_total,
        }

    def _emit_status(self, status: LabelPersistenceStatus) -> None:
        try:
            self._broker.publish("persistence", dict(status))
        except Exception as exc:
            print(f"[lenslet] Warning: failed to publish label persistence status: {exc}")
