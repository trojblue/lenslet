"""Rating semantics shared by the gallery, filters and imported annotations."""

from __future__ import annotations

from collections.abc import Callable, Iterable
from typing import TypeVar

from .names import sort_by_filename

T = TypeVar("T")


def normalize_rating(value: object) -> int | None:
    """Read stored ratings without mistaking a boolean for a one-star vote."""
    if not isinstance(value, int) or isinstance(value, bool):
        return None
    return value if 0 <= value <= 5 else None


def rating_bucket(star: int | None) -> int:
    return normalize_rating(star) or 0


def rating_counts(stars: Iterable[int | None]) -> dict[str, int]:
    counts = [0] * 6
    for star in stars:
        counts[rating_bucket(star)] += 1
    return {str(star): count for star, count in enumerate(counts)}


def sort_by_rating(
    items: Iterable[T],
    path: Callable[[T], str],
    star: Callable[[T], int | None],
    *,
    descending: bool,
) -> list[T]:
    """Keep ties in filename order and unrated images last in both directions."""
    buckets: list[list[T]] = [[] for _ in range(6)]
    for item in items:
        buckets[rating_bucket(star(item))].append(item)
    order = (5, 4, 3, 2, 1, 0) if descending else (1, 2, 3, 4, 5, 0)
    return [item for i in order for item in sort_by_filename(buckets[i], path, descending=False)]
