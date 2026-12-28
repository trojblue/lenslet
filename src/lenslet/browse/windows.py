"""Resolve pages in an already filtered and ordered gallery."""

from __future__ import annotations

from bisect import bisect_left
from collections.abc import Callable, Iterable, Sequence
import math
from typing import TYPE_CHECKING, TypeVar

if TYPE_CHECKING:
    from .query import BrowseQuerySpec

T = TypeVar("T")


def nearest_metric_index(
    ordered: Sequence[T],
    target: float,
    *,
    descending: bool,
    score: Callable[[T], float | None],
) -> int | None:
    """Find the first closest score in gallery order, skipping the missing tail."""

    def key(row: T) -> float:
        value = score(row)
        if value is None or not math.isfinite(value):
            return math.inf
        return -value if descending else value

    target = -target if descending else target
    right = bisect_left(ordered, target, key=key)
    after = key(ordered[right]) if right < len(ordered) else math.inf
    if right == 0:
        return None if after == math.inf else 0
    before = key(ordered[right - 1])
    if after - target < target - before:
        return right
    # The predecessor may be the last of many equal scores, even at an endpoint.
    return bisect_left(ordered, before, hi=right, key=key)


def selected_window_positions(ordered: Iterable[T], wanted: set[T], limit: int) -> tuple[int, ...]:
    """Locate a selection after filtering and sorting, without changing the query population."""
    if not wanted or limit <= 0:
        return ()
    positions: list[int] = []
    for index, value in enumerate(ordered):
        if value in wanted:
            positions.append(index)
            if len(positions) >= min(limit, len(wanted)):
                break
    return tuple(positions)


def resolve_browse_window_offset(
    spec: BrowseQuerySpec,
    filtered_total: int,
    anchor_index: int | None,
) -> int:
    """Restore the given row alignment or center the requested photo."""
    offset = max(0, spec.offset)
    if spec.limit <= 0:
        return offset
    last = max(0, filtered_total - spec.limit)
    if anchor_index is not None:
        # Restoring a grid preserves the number of preceding photos so
        # the row starts in the same column, even on a partial final page.
        if spec.anchor_before is not None:
            return max(0, anchor_index - spec.anchor_before)
        return min(max(0, anchor_index - spec.limit // 2), last)
    # Preserve even a partial final page unless the anchored page vanished entirely.
    if spec.anchor_path is not None and offset >= filtered_total:
        return last
    return offset
