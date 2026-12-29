from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
import logging
import os

from ..image_media import ImageMime


def indexing_reason(exc: BaseException) -> str:
    text = str(exc).strip()
    return text or type(exc).__name__


def local_index_worker_count(
    total: int,
    *,
    max_workers: int,
    cpu_count: Callable[[], int | None],
) -> int:
    if total <= 0:
        return 0
    cpu = cpu_count() or 1
    return max(1, min(max_workers, cpu, total))


class MemoryIndexBuildError(RuntimeError):
    """Raised when a folder index cannot represent its source files honestly."""

    def __init__(self, item_path: str, stage: str, reason: str) -> None:
        self.item_path = item_path
        self.stage = stage
        self.reason = reason
        super().__init__(f"failed to index {item_path} during {stage}: {reason}")

    @classmethod
    def from_exception(
        cls,
        item_path: str,
        stage: str,
        exc: BaseException,
    ) -> "MemoryIndexBuildError":
        return cls(item_path, stage, indexing_reason(exc))


@dataclass
class MemoryBrowseItem:
    """In-memory cached browse facts for an image."""

    path: str
    name: str
    mime: ImageMime
    width: int
    height: int
    size: int
    mtime: float
    url: str | None = None
    source: str | None = None
    metrics: dict[str, float] = field(default_factory=dict)


@dataclass
class MemoryBrowseIndex:
    """In-memory cached folder index."""

    path: str
    generated_at: str
    items: list[MemoryBrowseItem] = field(default_factory=list)
    dirs: list[str] = field(default_factory=list)


BuiltMemoryItem = tuple[int, MemoryBrowseItem, tuple[int, int] | None]


def root_entry_signature(entry: os.DirEntry[str]) -> str | None:
    if entry.name.startswith("."):
        return None
    try:
        stat = entry.stat(follow_symlinks=False)
        is_dir = entry.is_dir(follow_symlinks=False)
    except OSError as exc:
        logging.getLogger(__name__).debug(
            "Skipping unreadable root entry %s while computing browse signature: %s",
            entry.name,
            exc,
        )
        return None
    kind = "d" if is_dir else "f"
    return f"{kind}:{entry.name}:{stat.st_mtime_ns}:{stat.st_size}"
