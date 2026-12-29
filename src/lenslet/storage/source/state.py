from __future__ import annotations

from dataclasses import dataclass, field
from typing import Generic, TypeVar

from ..base import BrowseItem


ItemT = TypeVar("ItemT", bound=BrowseItem)


@dataclass
class SourceBackedIndexState(Generic[ItemT]):
    items: dict[str, ItemT] = field(default_factory=dict)
    source_paths: dict[str, str] = field(default_factory=dict)
    dimensions: dict[str, tuple[int, int]] = field(default_factory=dict)


@dataclass
class SourceRowIndexState:
    row_dimensions: list[tuple[int, int] | None] = field(default_factory=list)
    path_to_row: dict[str, int] = field(default_factory=dict)
    row_to_path: dict[int, str] | list[str | None] = field(default_factory=dict)
