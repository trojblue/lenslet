"""Bounded filesystem reads for indexes that must retain their input order."""

from __future__ import annotations

from collections import deque
from collections.abc import Callable, Iterable, Iterator
from concurrent.futures import ThreadPoolExecutor
from itertools import islice
import time
from typing import TypeVar

_Item = TypeVar("_Item")
_Result = TypeVar("_Result")
_SAMPLE_SIZE = 16
_SLOW_SAMPLE_SECONDS = 0.004
_MAX_WORKERS = 16


def map_local_io(
    read: Callable[[_Item], _Result],
    items: Iterable[_Item],
    *,
    batch_size: int = 8,
) -> Iterator[_Result]:
    """Overlap slow filesystem calls without taxing fast local or cached reads."""
    pending = iter(items)
    sample = list(islice(pending, _SAMPLE_SIZE))
    start = time.monotonic()
    first = list(map(read, sample))
    elapsed = time.monotonic() - start
    yield from first

    if len(sample) < _SAMPLE_SIZE or elapsed < _SLOW_SAMPLE_SECONDS:
        yield from map(read, pending)
        return

    def read_batch(batch: tuple[_Item, ...]) -> list[_Result]:
        return list(map(read, batch))

    # Keep two batches per worker in flight instead of allocating a future
    # for every image. Consume batches in order, even if a later one wins.
    batches = iter(lambda: tuple(islice(pending, batch_size)), ())
    with ThreadPoolExecutor(max_workers=_MAX_WORKERS) as pool:
        jobs = deque(pool.submit(read_batch, batch) for batch in islice(batches, 2 * _MAX_WORKERS))
        for batch in batches:
            yield from jobs.popleft().result()
            jobs.append(pool.submit(read_batch, batch))
        for job in jobs:
            yield from job.result()
