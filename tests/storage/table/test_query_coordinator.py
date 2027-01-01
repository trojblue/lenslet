from __future__ import annotations

import asyncio
import threading
import weakref
from collections.abc import AsyncIterator, Callable
from typing import TypeVar

import pytest

from lenslet.storage.table.query_coordinator import (
    MAX_QUEUED_ANALYSES,
    MAX_SESSION_ENTRIES,
    SESSION_TTL_SECONDS,
    AnalysisBusy,
    AnalysisKind,
    AnalysisLease,
    AnalysisSuperseded,
    TableQueryCoordinator,
)

pytestmark = pytest.mark.anyio
T = TypeVar("T")


@pytest.fixture
async def coordinator() -> AsyncIterator[TableQueryCoordinator]:
    instance = TableQueryCoordinator()
    try:
        yield instance
    finally:
        await instance.close()


def _submit(
    coordinator: TableQueryCoordinator,
    kind: AnalysisKind,
    key: str,
    operation: Callable[[Callable[[], bool]], T],
    session: str,
    revision: int = 1,
) -> asyncio.Task[AnalysisLease[T]]:
    return asyncio.create_task(coordinator.acquire(
        kind, key, operation, client_session=session, query_revision=revision,
    ))


async def test_identical_subscribers_join_one_execution(coordinator: TableQueryCoordinator) -> None:
    started = threading.Event()
    release = threading.Event()
    calls = 0

    def operation(cancel: Callable[[], bool]) -> str:
        nonlocal calls
        calls += 1
        started.set()
        assert release.wait(timeout=2)
        assert not cancel()
        return "shared"

    first = _submit(coordinator, "filter", "same", operation, "session-a")
    assert await asyncio.to_thread(started.wait, 2)
    second = _submit(coordinator, "filter", "same", operation, "session-b")
    release.set()
    first_lease, second_lease = await asyncio.gather(first, second)

    assert calls == 1
    assert first_lease.value == second_lease.value == "shared"
    assert {first_lease.joined, second_lease.joined} == {False, True}
    assert coordinator.diagnostics()["analysis_queued_work"] == 0


async def test_queue_cache_and_session_state_are_exactly_bounded() -> None:
    clock = 0.0
    coordinator = TableQueryCoordinator(clock=lambda: clock)
    started = threading.Event()
    release = threading.Event()

    def blocking(_cancel: Callable[[], bool]) -> str:
        started.set()
        assert release.wait(timeout=2)
        return "active"

    active = _submit(coordinator, "request", "active", blocking, "active-session")
    assert await asyncio.to_thread(started.wait, 2)
    queued = [
        _submit(
            coordinator, "request", f"queued-{index}",
            lambda _cancel, value=index: value, f"queued-session-{index}",
        )
        for index in range(40)
    ]
    await asyncio.sleep(0)
    assert coordinator.diagnostics()["analysis_queued_work"] == MAX_QUEUED_ANALYSES
    release.set()
    await active
    contention_results = await asyncio.gather(*queued, return_exceptions=True)
    assert sum(isinstance(result, AnalysisBusy) for result in contention_results) == 8

    for index in range(10):
        for kind in ("filter", "order"):
            await coordinator.acquire(
                kind, f"{kind}-{index}", lambda _cancel, value=index: value,
                client_session="cache-session", query_revision=1,
            )
    diagnostics = coordinator.diagnostics()
    assert diagnostics["analysis_filter_cache_entries"] == 8
    assert diagnostics["analysis_order_cache_entries"] == 8

    async def join_cached(session: str) -> None:
        await coordinator.acquire(
            "filter", "filter-9", lambda _cancel: 9, client_session=session, query_revision=1,
        )

    for index in range(MAX_SESSION_ENTRIES + 20):
        await join_cached(f"hostile-{index}")
    assert coordinator.diagnostics()["analysis_session_entries"] == MAX_SESSION_ENTRIES
    clock = SESSION_TTL_SECONDS + 1
    await join_cached("after-ttl")
    assert coordinator.diagnostics()["analysis_session_entries"] == 1
    await coordinator.close()
    assert not any(coordinator.diagnostics().values())


async def test_idle_worker_releases_the_last_window(coordinator: TableQueryCoordinator) -> None:
    class Window:
        pass

    lease = await coordinator.acquire(
        "request", "window", lambda _cancel: Window(), client_session="gallery", query_revision=1,
    )
    released = threading.Event()
    weakref.finalize(lease.value, released.set)
    del lease
    # The executor thread can still be returning from its completion callback.
    assert await asyncio.to_thread(released.wait, 2)


async def test_close_resolves_active_joined_and_queued_subscribers(coordinator: TableQueryCoordinator) -> None:
    started = threading.Event()
    release = threading.Event()

    def blocking(cancel: Callable[[], bool]) -> None:
        started.set()
        while not release.wait(0.001):
            if cancel():
                release.set()

    active = _submit(coordinator, "filter", "inflight", blocking, "a")
    assert await asyncio.to_thread(started.wait, 2)
    joined = _submit(coordinator, "filter", "inflight", blocking, "b")
    queued = _submit(coordinator, "order", "next", lambda _cancel: None, "c")
    await asyncio.sleep(0)
    try:
        await asyncio.wait_for(coordinator.close(), 2)
        assert release.is_set()
        for task in (active, joined, queued):
            with pytest.raises(AnalysisSuperseded):
                await task
        assert not any(coordinator.diagnostics().values())
    finally:
        release.set()


async def test_ten_rapid_revisions_execute_only_active_and_latest_work(
    coordinator: TableQueryCoordinator,
) -> None:
    started = threading.Event()
    release = threading.Event()
    executions: list[int] = []

    def submit_revision(revision: int) -> asyncio.Task[AnalysisLease[int]]:
        def run(cancel: Callable[[], bool]) -> int:
            executions.append(revision)
            if revision == 1:
                started.set()
                assert release.wait(timeout=2)
                if cancel():
                    raise RuntimeError("superseded")
            return revision

        return _submit(
            coordinator, "filter", f"revision-{revision}", run, "typing-session", revision,
        )

    tasks = [submit_revision(1)]
    assert await asyncio.to_thread(started.wait, 2)
    for revision in range(2, 11):
        tasks.append(submit_revision(revision))
        await asyncio.sleep(0)
    release.set()
    results = await asyncio.gather(*tasks, return_exceptions=True)

    assert executions == [1, 10]
    assert sum(getattr(result, "value", None) == 10 for result in results) == 1
    assert coordinator.diagnostics()["analysis_queued_work"] == 0


async def test_newer_revision_cancels_only_obsolete_session_subscribers(
    coordinator: TableQueryCoordinator,
) -> None:
    started = threading.Event()
    cancelled = threading.Event()
    release = threading.Event()

    def slow(cancel: Callable[[], bool]) -> str:
        started.set()
        while not release.wait(timeout=0.001):
            if cancel():
                cancelled.set()
                raise RuntimeError("cancelled at checkpoint")
        return "old"

    old_a = _submit(coordinator, "filter", "old", slow, "session-a")
    old_b = _submit(coordinator, "filter", "old", slow, "session-b")
    assert await asyncio.to_thread(started.wait, 2)
    new_a = _submit(coordinator, "filter", "new", lambda _cancel: "new", "session-a", revision=2)
    await asyncio.sleep(0)
    with pytest.raises(AnalysisSuperseded):
        await old_a
    assert not old_b.done()
    release.set()

    assert (await old_b).value == "old"
    assert (await new_a).value == "new"
    assert not cancelled.is_set()
    assert coordinator.diagnostics()["analysis_active_work"] == 0


async def test_unsubscribed_running_work_observes_cancellation_probe(
    coordinator: TableQueryCoordinator,
) -> None:
    started = threading.Event()
    observed = threading.Event()

    def slow(cancel: Callable[[], bool]) -> None:
        started.set()
        while not cancel():
            pass
        observed.set()

    task = _submit(coordinator, "filter", "cancel-me", slow, "session-a")
    assert await asyncio.to_thread(started.wait, 2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert await asyncio.to_thread(observed.wait, 1)


async def test_admitted_sessions_are_scheduled_round_robin(
    coordinator: TableQueryCoordinator,
) -> None:
    started = threading.Event()
    release = threading.Event()
    order: list[str] = []

    def gate(_cancel: Callable[[], bool]) -> None:
        started.set()
        assert release.wait(timeout=2)

    def record(value: str) -> Callable[[Callable[[], bool]], str]:
        def operation(_cancel: Callable[[], bool]) -> str:
            order.append(value)
            return value

        return operation

    active = _submit(coordinator, "request", "gate", gate, "gate")
    assert await asyncio.to_thread(started.wait, 2)
    # Reusing a canceled key must not give the replacement the abandoned
    # session's earlier place in the queue.
    stale = _submit(coordinator, "request", "b1", record("stale"), "old")
    await asyncio.sleep(0)
    stale.cancel()
    with pytest.raises(asyncio.CancelledError):
        await stale
    tasks = [
        _submit(coordinator, "request", key, record(key), session)
        for key, session in (("a1", "a"), ("a2", "a"), ("b1", "b"))
    ]
    await asyncio.sleep(0)
    release.set()
    await active
    await asyncio.gather(*tasks)

    assert order == ["a1", "b1", "a2"]
