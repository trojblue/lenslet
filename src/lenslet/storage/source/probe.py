from __future__ import annotations

import os
import time
from collections import defaultdict
from collections.abc import Iterator
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from dataclasses import dataclass
from itertools import islice
from typing import Any, Callable, TypeAlias

from ...media_errors import RemoteMediaNotFoundError, RemoteMediaReadError
from .state import SourceBackedIndexState, SourceRowIndexState


_Header: TypeAlias = tuple[tuple[int, int] | None, int | None]

__all__ = [
    "RemoteDimensionProbeContext",
    "RemoteDimensionTask",
    "effective_remote_workers",
    "probe_remote_dimensions",
    "probe_remote_sources",
]


@dataclass(frozen=True, slots=True)
class RemoteDimensionProbeContext:
    effective_remote_workers: Callable[[int], int]
    get_header_info: Callable[[RemoteDimensionTask], _Header]
    progress: Callable[[int, int, str], None]


@dataclass(frozen=True, slots=True)
class RemoteDimensionTask:
    path: str
    source: str
    name: str


@dataclass(frozen=True, slots=True)
class RemoteProbeResult:
    path: str
    dims: tuple[int, int] | None
    total_size: int | None


def effective_remote_workers(
    total: int,
    *,
    baseline_workers: int,
    max_workers: int,
    cpu_count: Callable[[], int | None] = os.cpu_count,
) -> int:
    if total <= 0:
        return 0
    cpu = cpu_count() or 1
    cap = max(baseline_workers, cpu)
    cap = min(cap, max_workers)
    return max(1, min(cap, total))


def probe_remote_dimensions(
    context: RemoteDimensionProbeContext,
    index_state: SourceBackedIndexState[Any],
    row_index_state: SourceRowIndexState | None,
    tasks: list[RemoteDimensionTask],
) -> None:
    for result in probe_remote_sources(context, tasks):
        _apply_remote_probe_result(index_state, row_index_state, result)


def probe_remote_sources(
    context: RemoteDimensionProbeContext,
    tasks: list[RemoteDimensionTask],
) -> Iterator[RemoteProbeResult]:
    # Only share an exact URL (including the query) or S3 key within this
    # index build. Each row still receives its own update and progress credit.
    total = len(tasks)
    groups: dict[str, list[RemoteDimensionTask]] = defaultdict(list)
    for task in tasks:
        groups[task.source].append(task)
    if not groups:
        return
    workers = context.effective_remote_workers(len(groups))
    if workers <= 0:
        return

    done = 0
    last_print = 0.0
    for group, (dims, size) in _probe_groups(context, groups, workers):
        for task in group:
            yield RemoteProbeResult(task.path, dims, size)
            done += 1
            now = time.monotonic()
            if done == 1 or done == total or now - last_print > 0.1:
                context.progress(done, total, "remote headers")
                last_print = now


def _probe_groups(
    context: RemoteDimensionProbeContext,
    groups: dict[str, list[RemoteDimensionTask]],
    workers: int,
) -> Iterator[tuple[list[RemoteDimensionTask], _Header]]:
    remaining = iter(groups.values())
    first = next(remaining)
    # Fail fast on missing credentials before scheduling more remote work.
    yield first, _probe_remote_task(context, first[0])
    if len(groups) <= 2 or workers == 1:
        for group in remaining:
            yield group, _probe_remote_task(context, group[0])
        return

    # Limit outstanding futures even on tables with millions of unique URLs.
    with ThreadPoolExecutor(max_workers=workers) as executor:
        pending: dict[Future[_Header], list[RemoteDimensionTask]] = {}
        try:
            while True:
                for group in islice(remaining, 2 * workers - len(pending)):
                    pending[executor.submit(_probe_remote_task, context, group[0])] = group
                if not pending:
                    return
                completed, _ = wait(pending, return_when=FIRST_COMPLETED)
                for future in completed:
                    yield pending.pop(future), future.result()
        finally:
            for future in pending:
                future.cancel()


def _probe_remote_task(
    context: RemoteDimensionProbeContext,
    task: RemoteDimensionTask,
) -> _Header:
    try:
        return context.get_header_info(task)
    except RemoteMediaReadError as exc:
        if exc.category == "permission":
            raise
        return None, None
    except RemoteMediaNotFoundError:
        return None, None


def _apply_remote_probe_result(
    index_state: SourceBackedIndexState[Any],
    row_index_state: SourceRowIndexState | None,
    result: RemoteProbeResult,
) -> None:
    item = index_state.items[result.path]
    if result.dims:
        index_state.dimensions[result.path] = result.dims
        item.width, item.height = result.dims
    if result.total_size:
        item.size = result.total_size
    if row_index_state is None:
        return
    row_idx = row_index_state.path_to_row.get(result.path)
    if row_idx is not None:
        row_index_state.row_dimensions[row_idx] = (item.width, item.height)
