from __future__ import annotations

import json
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from typing import Any, BinaryIO

import pytest

import lenslet.workspace as workspace_module
from lenslet.storage.dataset import DatasetStorage
from lenslet.web.sync.events import EventBroker, IdempotencyCache
from lenslet.web.sync.labels import LabelPersistenceError, LoadedLabelState, load_label_state
from lenslet.web.sync.persistence import MAX_RESTORED_EPOCHS, LabelWriteBuffer
from lenslet.workspace import Workspace


@pytest.fixture
def workspace(tmp_path: Path) -> Workspace:
    return Workspace(root=tmp_path / ".lenslet", can_write=True)


def test_load_ratings_recovers_invalid_values_without_rewriting_labels(workspace: Workspace) -> None:
    invalid = [True, False, 6, -1, 2.5, "4"]
    values = [*invalid, None, 0, 5]
    items = {
        f"/img{i}.jpg": {"notes": "keep", "star": star, "version": 2}
        for i, star in enumerate(values)
    }
    items["/cleared.jpg"] = {"notes": "keep", "star": 3, "version": 2}
    snapshot = {"version": 1, "last_event_id": 1, "items": items, "mutations": {}}
    workspace.write_labels_snapshot(snapshot)
    cleared = {"id": 2, "path": "/cleared.jpg", "version": 3, "star": None, "notes": "keep"}
    workspace.append_labels_log(cleared)
    storage = DatasetStorage({})

    loaded = load_label_state(storage, workspace)

    for records in (dict(storage.sidecar_items()), loaded.items):
        assert [records[path]["star"] for path in items] == [None] * len(invalid) + [None, 0, 5, None]
        assert all(records[path]["notes"] == "keep" for path in items)
    assert workspace.read_labels_snapshot() == snapshot
    assert workspace.read_labels_log() == [cleared]


def test_replay_prefers_the_latest_journal_entry_after_a_path_is_reindexed(workspace: Workspace) -> None:
    path = "/photo.jpg"
    workspace.write_labels_snapshot({
        "last_event_id": 7, "items": {path: {"version": 5, "notes": "previous photo"}},
    })
    workspace.append_labels_log({"id": 9, "path": path, "version": 2, "notes": "current photo"})
    storage = DatasetStorage({})
    loaded = load_label_state(storage, workspace)
    assert loaded.items[path]["notes"] == storage.get_sidecar_readonly(path)["notes"] == "current photo"
    assert loaded.last_event_id == 9


def test_moving_a_workspace_keeps_preloaded_reviews_at_the_initial_revision(workspace: Workspace) -> None:
    path = "/run/photo.jpg"
    initial = DatasetStorage({})
    initial.set_sidecar(path, {"version": 1, "star": 4, "notes": "sample", "metrics": {"score": 81.0}})
    writer = LabelWriteBuffer.open(
        workspace, initial, broker=EventBroker(), idempotency_cache=IdempotencyCache(), migrate=True,
    )
    writer.close()

    reopened = DatasetStorage({})
    saved = load_label_state(reopened, workspace)
    assert reopened.get_sidecar_readonly(path) == saved.items[path]
    assert saved.items[path]["notes"] == "sample" and saved.items[path]["star"] == 4
    assert saved.items[path]["metrics"] == {"score": 81.0}


def _writer(
    workspace: Workspace, *,
    clock: Callable[[], float] = lambda: 0.0,
    state: LoadedLabelState | None = None,
    broker: EventBroker | None = None,
    **options: Any,
) -> LabelWriteBuffer:
    return LabelWriteBuffer(
        workspace,
        state if state is not None else LoadedLabelState(0, {}, {}),
        broker=broker if broker is not None else EventBroker(),
        idempotency_cache=IdempotencyCache(),
        clock=clock,
        background=False,
        **options,
    )


def _event(writer: LabelWriteBuffer, event_id: int, *, note: str = "saved") -> dict[str, object]:
    identity = writer.accepted_identity(event_id)
    sidecar = {
        "v": 1,
        "tags": [],
        "notes": note,
        "star": None,
        "version": event_id + 1,
        "updated_at": "2026-07-18T00:00:00Z",
        "updated_by": "test",
    }
    mutation_payload = {
        "sidecar": sidecar,
        "mutation_id": f"idem-{event_id}",
        "accepted_event": identity,
        "persistence": "pending",
        "durable_watermark": writer.status()["durable_watermark"],
    }
    return {
        "id": event_id,
        "type": "item-updated",
        "path": "/sample.jpg",
        **sidecar,
        "mutation_id": f"idem-{event_id}",
        "accepted_event": identity,
        "mutation_result": {"status": 200, "payload": mutation_payload},
    }


def _accept_ready(writer: LabelWriteBuffer, event_id: int, *, note: str = "saved") -> None:
    writer.accept(_event(writer, event_id, note=note))
    writer.mark_ready(event_id)


def test_idle_and_continuous_flush_use_monotonic_deadlines(workspace: Workspace) -> None:
    now = 0.0
    writer = _writer(workspace, clock=lambda: now)
    _accept_ready(writer, 1)

    now = 0.124
    assert writer.flush_due() is False
    now = 0.125
    assert writer.flush_due() is True
    assert writer.status()["durable_watermark"]["event_id"] == 1

    for event_id, now in enumerate((1.0, 1.1, 1.2), start=2):
        _accept_ready(writer, event_id, note=f"continuous-{event_id}")
        assert writer.flush_due() is False
    now = 1.249
    assert writer.flush_due() is False
    now = 1.250
    assert writer.flush_due() is True
    assert writer.status()["durable_watermark"]["event_id"] == 4
    writer.close()


def test_edit_during_sync_keeps_its_own_deadline_and_receipt(
    workspace: Workspace, monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = 0.0
    writer = _writer(workspace, clock=lambda: now)
    _accept_ready(writer, 1)
    sync = writer._log.sync

    def sync_while_editing() -> None:
        nonlocal now
        sync()
        now = 0.150
        _accept_ready(writer, 2)
        writer.append_pending()
        now = 0.250

    with closing(writer), monkeypatch.context() as patch:
        patch.setattr(writer._log, "sync", sync_while_editing)
        now = 0.125
        assert writer.flush_due()
        status = writer.status()
        assert status["durable_watermark"] == writer.accepted_identity(1)
        assert status["state"] == "pending" and status["pending_count"] == 1
        assert not writer.flush_due()
        patch.setattr(writer._log, "sync", sync)
        now = 0.275
        assert writer.flush_due()
        assert writer.status()["durable_watermark"] == writer.accepted_identity(2)
        assert [entry["id"] for entry in workspace.read_labels_log()] == [1, 2]


def test_journal_name_must_be_synced_once_before_reporting_saved(
    workspace: Workspace, monkeypatch: pytest.MonkeyPatch,
) -> None:
    sync = workspace_module.fsync_directory
    calls: list[Path] = []

    def fail_first(directory: Path) -> None:
        calls.append(directory)
        if len(calls) == 1:
            raise OSError("directory sync failed")
        sync(directory)

    monkeypatch.setattr(workspace_module, "fsync_directory", fail_first)
    with closing(_writer(workspace)) as writer:
        _accept_ready(writer, 1)
        assert not writer.flush_due(force=True)
        assert writer.status()["state"] == "failed"
        assert writer.status()["durable_watermark"]["event_id"] == 0
        assert writer.flush_due(force=True)
        _accept_ready(writer, 2)
        assert writer.flush_due(force=True)
        assert calls == [workspace.root, workspace.root]
        assert workspace.read_labels_snapshot() is None
        recovered = load_label_state(DatasetStorage({}), workspace)
        assert recovered.last_event_id == 2
        assert list(recovered.mutations) == ["idem-1", "idem-2"]
    assert workspace.read_labels_snapshot()["last_event_id"] == 2


def test_snapshot_directory_failure_preserves_the_replay_log(
    workspace: Workspace, monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail(_directory: Path) -> None:
        raise OSError("snapshot rename not synced")

    with closing(_writer(workspace)) as writer:
        writer._snapshotter._compact_threshold = 1
        _accept_ready(writer, 1)
        with monkeypatch.context() as patch:
            patch.setattr("lenslet.atomic_write.fsync_directory", fail)
            assert writer.flush_due(force=True)
        assert writer.status()["state"] == "saved"
        assert [entry["id"] for entry in workspace.read_labels_log()] == [1]
        # Simulate losing that rename. The synced journal still stands alone.
        workspace.labels_snapshot_path().unlink()
        assert load_label_state(DatasetStorage({}), workspace).last_event_id == 1
    assert workspace.read_labels_snapshot()["last_event_id"] == 1
    assert workspace.read_labels_log() == []


def test_admission_enforces_exact_count_and_byte_caps(workspace: Workspace) -> None:
    probe = _writer(workspace)
    encoded_size = len(
        (json.dumps(_event(probe, 1), separators=(",", ":")) + "\n").encode("utf-8")
    )

    count_writer = _writer(workspace, max_pending_events=2, max_pending_bytes=encoded_size * 10)
    count_writer.accept(_event(count_writer, 1))
    count_writer.accept(_event(count_writer, 2))
    with pytest.raises(LabelPersistenceError, match="queue is full"):
        count_writer.accept(_event(count_writer, 3))

    byte_writer = _writer(workspace, max_pending_events=2, max_pending_bytes=encoded_size)
    byte_writer.accept(_event(byte_writer, 1))
    with pytest.raises(LabelPersistenceError, match="byte capacity"):
        byte_writer.accept(_event(byte_writer, 2))


@pytest.mark.parametrize("torn_tail", [False, True], ids=["complete", "interrupted-writeback"])
def test_failure_retains_pending_state_and_retry_recovers(
    workspace: Workspace, monkeypatch: pytest.MonkeyPatch, torn_tail: bool,
) -> None:
    now = 0.0
    writer = _writer(workspace, clock=lambda: now)
    _accept_ready(writer, 1)
    _accept_ready(writer, 2)
    writer.append_pending()
    handle = writer._log._handle

    def fail_sync() -> None:
        if torn_tail:
            path = workspace.labels_log_path()
            assert path is not None
            with path.open("r+b") as stream:
                stream.truncate(len(stream.readline()) + 20)
        raise OSError("disk full")

    with monkeypatch.context() as patch:
        patch.setattr(writer._log, "sync", fail_sync)
        assert writer.flush_due(force=True) is False
    assert writer.status()["state"] == "failed"
    assert writer.status()["pending_count"] == 2
    with pytest.raises(LabelPersistenceError, match="unavailable"):
        writer.accept(_event(writer, 3))

    now = 1.0
    assert writer.flush_due(force=True) is True
    assert handle is not None and handle.closed
    status = writer.status()
    assert status["state"] == "saved"
    assert status["durable_watermark"]["event_id"] == 2
    assert [entry["id"] for entry in workspace.read_labels_log()] == [1, 2]
    writer.close()


@pytest.mark.parametrize("partial", [True, False])
def test_earlier_sync_cannot_clear_or_compact_a_later_append_failure(
    tmp_path: Path, monkeypatch, partial: bool,
) -> None:
    workspace = Workspace(root=tmp_path, can_write=True)
    writer = _writer(workspace)
    _accept_ready(writer, 1)
    writer.append_pending()
    sync = writer._log.sync

    def fail_write(handle: BinaryIO, payload: bytes) -> None:
        handle.write(payload[:20] if partial else payload)
        raise OSError("disk full")

    def sync_while_editing() -> None:
        _accept_ready(writer, 2)
        with monkeypatch.context() as patch:
            patch.setattr(workspace_module, "_append_label_bytes", fail_write)
            with pytest.raises(LabelPersistenceError, match="disk full"):
                writer.append_pending()
        sync()

    with monkeypatch.context() as patch:
        patch.setattr(writer._snapshotter, "_compact_threshold", 1)
        patch.setattr(writer._log, "sync", sync_while_editing)
        assert writer.flush_due(force=True)
    status = writer.status()
    assert status["state"] == "failed"
    assert status["pending_count"] == 1
    assert status["durable_watermark"]["event_id"] == 1
    log = workspace.read_labels_log_result()
    assert log.status == ("recoverable_tail" if partial else "ok")
    assert [event["id"] for event in log.value] == ([1] if partial else [1, 2])
    with pytest.raises(LabelPersistenceError, match="disk full"):
        writer.accept(_event(writer, 3))
    writer.close()
    assert [entry["id"] for entry in workspace.read_labels_log()] == [1, 2]


def test_slow_success_latches_deadline_breach_until_distinct_retry(
    workspace: Workspace,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = 0.0
    broker = EventBroker()
    writer = _writer(workspace, broker=broker, clock=lambda: now)
    _accept_ready(writer, 1)
    original_sync = writer._log.sync

    def slow_sync() -> None:
        nonlocal now
        original_sync()
        now += 2.1

    monkeypatch.setattr(writer._log, "sync", slow_sync)
    now = 0.250
    assert writer.flush_due() is False
    status = writer.status()
    assert status["state"] == "failed"
    assert status["pending_count"] == 1
    assert status["deadline_breach_total"] == 1
    states = [record["data"]["state"] for record in broker.replay(0)]
    assert states[-1:] == ["failed"]

    monkeypatch.setattr(writer._log, "sync", original_sync)
    assert writer.flush_due(force=True) is True
    assert writer.status()["state"] == "saved"
    assert [entry["id"] for entry in workspace.read_labels_log()] == [1]


def test_deadline_flush_completes_within_reserved_io_margin(
    workspace: Workspace, monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = 0.0
    writer = _writer(workspace, clock=lambda: now)
    _accept_ready(writer, 1)
    original_sync = writer._log.sync

    def bounded_sync() -> None:
        nonlocal now
        original_sync()
        now += 1.9

    monkeypatch.setattr(writer._log, "sync", bounded_sync)
    # Model a delayed worker with just the reserved I/O time left before 15 s.
    now = 13.0

    assert writer.flush_due() is True
    status = writer.status()
    assert status["durable_watermark"]["event_id"] == 1
    assert status["deadline_breach_total"] == 0
    assert now == pytest.approx(14.9)


def test_blocked_io_watchdog_rejects_admission_at_deadline(
    workspace: Workspace, monkeypatch: pytest.MonkeyPatch,
) -> None:
    writer = _writer(
        workspace,
        clock=time.monotonic,
        idle_flush_seconds=0.01,
        deadline_start_seconds=0.02,
        hard_deadline_seconds=0.1,
        io_margin_seconds=0.1,
        retry_seconds=0.01,
    )
    _accept_ready(writer, 1)
    original_sync = writer._log.sync
    entered = threading.Event()
    release = threading.Event()

    def blocked_sync() -> None:
        entered.set()
        assert release.wait(timeout=1.0)
        original_sync()

    monkeypatch.setattr(writer._log, "sync", blocked_sync)
    result: list[bool] = []
    thread = threading.Thread(target=lambda: result.append(writer.flush_due(force=True)), daemon=True)
    thread.start()
    assert entered.wait(timeout=1.0)
    deadline = time.monotonic() + 1.0
    while writer.status()["state"] != "failed" and time.monotonic() < deadline:
        time.sleep(0.005)
    assert writer.status()["state"] == "failed"
    with pytest.raises(LabelPersistenceError, match="unavailable"):
        writer.accept(_event(writer, 2))

    release.set()
    thread.join(timeout=1.0)
    assert result == [False]
    monkeypatch.setattr(writer._log, "sync", original_sync)
    assert writer.flush_due(force=True) is True
    assert writer.status()["state"] == "saved"
    assert [entry["id"] for entry in workspace.read_labels_log()] == [1]


@pytest.mark.parametrize(("partial", "ids"), [
    pytest.param(True, [1, 2], id="partial"),
    pytest.param(False, [1], id="complete"),
])
def test_retry_after_append_failure_recovers_each_event_once(
    workspace: Workspace, monkeypatch: pytest.MonkeyPatch, partial: bool, ids: list[int],
) -> None:
    writer = _writer(workspace)
    for event_id in ids:
        _accept_ready(writer, event_id)

    def fail_append(handle: BinaryIO, payload: bytes) -> None:
        if partial:
            # Leave one valid entry and an incomplete second line.
            first_line_end = payload.index(b"\n") + 1
            payload = payload[:first_line_end + 20]
        handle.write(payload)
        handle.flush()
        raise OSError("partial write" if partial else "error after last line")

    with monkeypatch.context() as patch:
        patch.setattr(workspace_module, "_append_label_bytes", fail_append)
        assert writer.flush_due(force=True) is False
    assert writer.flush_due(force=True) is True

    result = workspace.read_labels_log_result()
    assert result.status == "ok"
    assert [entry["id"] for entry in result.value] == ids


def test_restart_recovers_durable_prefix_and_repairs_crash_partial_tail(workspace: Workspace) -> None:
    writer = _writer(workspace)
    _accept_ready(writer, 1)
    writer.flush_all()
    log_path = workspace.labels_log_path()
    assert log_path is not None
    with log_path.open("ab") as handle:
        handle.write(b'{"id":2,"accepted_event":{"boot_epoch":"crashed"')

    storage = DatasetStorage({})
    loaded = load_label_state(storage, workspace)
    assert loaded.last_event_id == 1
    assert storage.get_sidecar_readonly("/sample.jpg")["notes"] == "saved"

    restarted = _writer(workspace, state=loaded)
    _accept_ready(restarted, 2, note="after-restart")
    restarted.flush_all()
    result = workspace.read_labels_log_result()
    assert result.status == "ok"
    assert [entry["id"] for entry in result.value] == [1, 2]


def test_restart_loads_only_durable_events_and_idempotency(workspace: Workspace) -> None:
    writer = _writer(workspace)
    _accept_ready(writer, 1, note="pending")

    before = load_label_state(DatasetStorage({}), workspace)
    assert before.last_event_id == 0
    assert before.items == {}
    assert before.mutations == {}

    writer.flush_all()
    storage = DatasetStorage({})
    after = load_label_state(storage, workspace)
    assert after.last_event_id == 1
    assert after.items["/sample.jpg"]["notes"] == "pending"
    assert after.mutations["idem-1"]["payload"]["mutation_id"] == "idem-1"
    assert after.mutations["idem-1"]["payload"]["persistence"] == "saved"
    assert storage.get_sidecar_readonly("/sample.jpg")["notes"] == "pending"


def test_restored_watermarks_cover_compacted_edits_and_complete_log_lines(tmp_path: Path) -> None:
    workspace = Workspace(root=tmp_path, can_write=True)
    first = _writer(workspace)
    first._snapshotter._compact_threshold = 1
    _accept_ready(first, 1)
    _accept_ready(first, 3)
    first.close()
    assert workspace.read_labels_log() == []

    # Simulate another boot that exited during its final append. Other
    # broker traffic can legitimately leave holes between label event IDs.
    second = _writer(workspace)
    workspace.append_labels_log(_event(second, 5))
    workspace.append_labels_log(_event(second, 7))
    path = workspace.labels_log_path()
    assert path is not None
    with path.open("ab") as stream:
        stream.write(json.dumps(_event(second, 8)).encode())
    second.close()

    with closing(LabelWriteBuffer.open(
        workspace, DatasetStorage({}), broker=EventBroker(), idempotency_cache=IdempotencyCache(),
    )) as writer:
        assert writer.restored_watermarks == (second.accepted_identity(7), first.accepted_identity(3))
        assert "restored_watermarks" not in writer.status()


def test_restored_watermarks_exclude_unknown_or_failed_acceptances(tmp_path: Path) -> None:
    workspace = Workspace(root=tmp_path, can_write=True)
    last = 2 * (MAX_RESTORED_EPOCHS + 2)
    accepted = [{"boot_epoch": f"{i:032x}", "event_id": i} for i in range(2, last + 1, 2)]
    mutations = {
        str(i): {"status": 200, "payload": {"mutation_id": str(i), "accepted_event": marker}}
        for i, marker in enumerate(accepted)
    }
    for key, status, epoch, event_id in (
        ("earlier", 200, accepted[-1]["boot_epoch"], last - 1),
        ("failed", 409, "e" * 32, last),
        ("future", 200, "f" * 32, last + 1),
        ("invalid", 200, "not a server identity", last),
    ):
        marker = {"boot_epoch": epoch, "event_id": event_id}
        mutations[key] = {"status": status, "payload": {"mutation_id": key, "accepted_event": marker}}
    workspace.write_labels_snapshot({"last_event_id": last, "items": {}, "mutations": mutations})
    with closing(LabelWriteBuffer.open(
        workspace, DatasetStorage({}), broker=EventBroker(), idempotency_cache=IdempotencyCache(),
    )) as reopened:
        assert list(reopened.restored_watermarks) == list(reversed(accepted[-MAX_RESTORED_EPOCHS:]))


def test_close_releases_append_waiters_and_flushes_both_batches(
    workspace: Workspace, monkeypatch: pytest.MonkeyPatch,
) -> None:
    writer = _writer(workspace, io_margin_seconds=10)
    started, release = threading.Event(), threading.Event()
    append = writer._log.append

    def paused_append(entries: list[bytes]) -> None:
        started.set()
        assert release.wait(5)
        append(entries)

    monkeypatch.setattr(writer._log, "append", paused_append)
    with closing(writer), ThreadPoolExecutor(max_workers=4) as pool:
        _accept_ready(writer, 1)
        first = pool.submit(writer.append_pending)
        try:
            assert started.wait(2)
            _accept_ready(writer, 2)
            others = [pool.submit(writer.append_pending) for _ in range(2)]
            closing_writer = pool.submit(writer.close)
            for request in (first, *others):
                with pytest.raises(LabelPersistenceError, match="closed|unavailable"):
                    request.result(timeout=2)
        finally:
            release.set()
        closing_writer.result(timeout=3)

    assert [row["id"] for row in workspace.read_labels_log()] == [1, 2]
    assert workspace.read_labels_snapshot()["last_event_id"] == 2


def test_save_is_announced_before_snapshot_and_restart_preserves_retry_order(
    workspace: Workspace, monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = EventBroker()
    writer = _writer(workspace, broker=broker)
    original = workspace.write_labels_snapshot
    notices: list[list[str]] = []

    def snapshot(payload: dict) -> None:
        notices.append([record["data"]["state"] for record in broker.replay(0)])
        original(payload)

    monkeypatch.setattr(workspace, "write_labels_snapshot", snapshot)
    for event_id in (9, 10):
        _accept_ready(writer, event_id)
    writer.flush_all()
    writer.close()

    assert notices == [["saved"]]
    assert list(load_label_state(DatasetStorage({}), workspace).mutations) == ["idem-9", "idem-10"]


def test_read_only_startup_keeps_saved_edits_during_log_compaction(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = Workspace(root=tmp_path, can_write=True)
    reader = Workspace(root=tmp_path, can_write=False)
    edit = {"version": 2, "notes": "keep"}
    workspace.append_labels_log({"id": 1, "path": "/sample.jpg", **edit})
    read = reader.read_labels_snapshot_result

    def compact_during_read() -> workspace_module.WorkspaceReadResult:
        result = read()
        workspace.write_labels_snapshot({"last_event_id": 1, "items": {"/sample.jpg": edit}})
        assert workspace.compact_labels_log(last_event_id=1, max_bytes=1)
        return result

    monkeypatch.setattr(reader, "read_labels_snapshot_result", compact_during_read)
    storage = DatasetStorage({})
    writer = LabelWriteBuffer.open(reader, storage, broker=EventBroker(), idempotency_cache=IdempotencyCache())
    with closing(writer):
        assert storage.get_sidecar_readonly("/sample.jpg")["notes"] == "keep"
        assert writer.status()["durable_watermark"]["event_id"] == 1
        assert not writer._durable_items


@pytest.mark.parametrize("interrupt", [None, "before", "after"])
def test_compaction_keeps_pending_edits_and_rotates_the_append_handle(
    tmp_path: Path, monkeypatch, interrupt: str | None,
) -> None:
    workspace = Workspace(root=tmp_path, can_write=True)
    writer = _writer(workspace)
    writer._snapshotter._compact_threshold = 1
    _accept_ready(writer, 1)
    writer.append_pending()
    handle = writer._log._handle
    write = workspace.write_labels_snapshot
    replace = Path.replace
    entered, release = threading.Event(), threading.Event()

    def edit_during_snapshot(payload: dict) -> None:
        write(payload)
        _accept_ready(writer, 2)
        writer.append_pending()

    def replace_log(source: Path, target: Path) -> Path:
        if target != workspace.labels_log_path():
            return replace(source, target)
        entered.set()
        assert release.wait(timeout=2.0)
        if interrupt == "before":
            raise OSError("interrupted before replace")
        result = replace(source, target)
        if interrupt == "after":
            raise OSError("interrupted after replace")
        return result

    with monkeypatch.context() as patch, ThreadPoolExecutor(max_workers=2) as pool:
        patch.setattr(workspace, "write_labels_snapshot", edit_during_snapshot)
        patch.setattr(Path, "replace", replace_log)
        flush = pool.submit(writer.flush_due, force=True)
        try:
            assert entered.wait(timeout=1.0)
            assert writer._log.append_lock.locked()
            _accept_ready(writer, 3, note="during compaction")
            pending = pool.submit(writer.append_pending)
        finally:
            release.set()
        assert flush.result(timeout=2.0)
        pending.result(timeout=2.0)
    assert handle is not None and handle.closed
    assert writer.status()["durable_watermark"]["event_id"] == 1
    ids = [1, 2, 3] if interrupt == "before" else [2, 3]
    assert [entry["id"] for entry in workspace.read_labels_log()] == ids
    restored = load_label_state(DatasetStorage({}), workspace)
    assert restored.items["/sample.jpg"]["notes"] == "during compaction"
    assert list(restored.mutations) == ["idem-1", "idem-2", "idem-3"]
    writer.close()
    assert workspace.read_labels_snapshot()["last_event_id"] == 3
    assert workspace.read_labels_log() == []


def test_large_snapshot_keeps_order_and_escaped_fields_across_batches(tmp_path: Path) -> None:
    workspace = Workspace(root=tmp_path, can_write=True)
    items = {f'/photos/"{i}".jpg': {"version": 2, "notes": f"Line {i}\n右 }},"} for i in range(2051)}
    mutations = {f"key-{i}": {"status": 200, "payload": {}} for i in reversed(range(1030))}
    snapshot = {"version": 2, "last_event_id": 2051, "items": items, "mutations": mutations}
    workspace.write_labels_snapshot(snapshot)
    restored = workspace.read_labels_snapshot()
    assert restored == snapshot
    assert list(restored["mutations"]) == list(mutations)


def test_failed_replay_releases_writer_lock_and_shutdown_retires_writer(
    workspace: Workspace, monkeypatch: pytest.MonkeyPatch,
) -> None:
    storage = DatasetStorage({})

    def open_writer() -> LabelWriteBuffer:
        return LabelWriteBuffer.open(
            workspace, storage, broker=EventBroker(), idempotency_cache=IdempotencyCache(),
        )

    workspace.write_labels_snapshot({"items": "invalid"})
    with pytest.raises(RuntimeError, match="snapshot is unreadable"):
        open_writer()
    workspace.write_labels_snapshot({"items": {}})
    workspace.append_labels_log({"id": 1, "path": "/first.jpg", "version": 2, "notes": "keep"})
    handles = []

    def fail_sync(log: workspace_module.LabelLog) -> None:
        handles.append(log._open())
        raise OSError("cannot sync recovered edits")

    with monkeypatch.context() as patch:
        patch.setattr(workspace_module.LabelLog, "sync", fail_sync)
        with pytest.raises(OSError, match="cannot sync recovered edits"):
            open_writer()
    assert handles[0].closed
    # Retry with the same caller-owned storage, already hydrated by replay.
    # The next checkpoint must still include the earlier log-only edit.
    writer = open_writer()
    handle = writer._log._handle
    _accept_ready(writer, 2)
    writer.close()
    assert handle is not None and handle.closed
    recovered = load_label_state(DatasetStorage({}), workspace)
    assert recovered.items["/first.jpg"]["notes"] == "keep"
    assert recovered.items["/sample.jpg"]["version"] == 3
    reopened = open_writer()
    try:
        with pytest.raises(LabelPersistenceError, match="closed"):
            writer.accept(_event(writer, 1))
        writer.close()
        with pytest.raises(RuntimeError, match="Another Lenslet server"):
            open_writer()
    finally:
        reopened.close()


def test_broker_reservations_publish_in_order_without_holding_the_lock() -> None:
    broker = EventBroker()
    first_id = broker.reserve()
    second_id = broker.publish("presence", {"gallery_id": "/", "viewing": 1, "editing": 0})
    assert broker.replay(0) == []

    broker.publish_reserved(first_id, "persistence", {"state": "pending"})

    assert [record["id"] for record in broker.replay(0)] == [first_id, second_id]


def test_cancelled_broker_reservation_releases_later_events() -> None:
    broker = EventBroker()
    cancelled_id = broker.reserve()
    published_id = broker.publish("presence", {"gallery_id": "/", "viewing": 1, "editing": 0})

    broker.cancel_reserved(cancelled_id)

    assert [record["id"] for record in broker.replay(0)] == [published_id]
