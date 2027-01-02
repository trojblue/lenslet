from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from functools import cached_property
from itertools import islice
from typing import Any

from ..source.paths import extract_name, is_supported_image
from .index_types import TableIndexInput
from .schema import DisplayColumns, coerce_dimension, iter_sample, numeric_metric_type
from .source_detection import (
    EXTENSIONLESS_IMAGE_SOURCE_COLUMNS,
    TABLE_IMAGE_EXTS,
    TableSourcePaths,
    is_remote_source,
    score_source_column_values,
    source_column_name_priority,
)


@dataclass(frozen=True, slots=True)
class TableSourceColumnStatus:
    name: str
    selected: bool
    sample_total: int
    sample_loadable: int
    sample_usable: int
    score: float

    @property
    def warning(self) -> str | None:
        if self.selected and self.sample_total > 0 and self.sample_usable == 0:
            return "The selected source column has no image-like values in the startup sample."
        return None


@dataclass(frozen=True, slots=True)
class TableSourceColumnState:
    enabled: bool
    current: str | None
    columns: tuple[TableSourceColumnStatus, ...]
    warning: str | None = None
    source_column_id: str | None = None
    source_publication: str | None = None


@dataclass(frozen=True)
class ImageColumns:
    """The table's candidates stay fixed as the active image column changes."""

    columns: list[str]
    data: dict[str, Any]
    display: DisplayColumns
    files: TableSourcePaths
    launch: str

    @cached_property
    def named(self) -> frozenset[str]:
        return frozenset(
            name for name in self.columns if name == self.launch or source_column_name_priority(name) > 0
        )

    @cached_property
    def choices(self) -> tuple[str, ...]:
        return tuple(name for name in self.columns if name in self.named or any(
            self.files.is_loadable(value) for value in iter_sample(self.sample(name))
        ))

    @property
    def multiple(self) -> bool:
        # Two named choices let health skip sampling unrelated table fields.
        return len(self.named) > 1 or len(self.choices) > 1

    def sample(self, name: str) -> Iterable[Any]:
        # Count rows here, even empty ones. Never materialize a full Arrow column.
        values = self.data.get(name, ())
        if numeric_metric_type(values) is not None:
            return ()
        return islice(values, 100)

    def preferred(self) -> str:
        current = self.status(self.launch, selected=True)
        if current.sample_usable or not current.sample_total:
            return self.launch
        choices = self.statuses(current)
        return next((item.name for item in choices if item.sample_usable), self.launch)

    def hidden(self, primary: str, projected: set[str]) -> frozenset[str]:
        # Keep ordinary document links. Named image fields can be sparse or loaded on demand.
        hidden = {primary}
        hidden.update(name for name in projected if name not in self.data and source_column_name_priority(name) >= 80)
        for name in set(self.choices) - hidden:
            named = source_column_name_priority(name) >= 80
            sample = list(iter_sample(self.sample(name)))
            if (named and not sample) or any(
                is_supported_image(extract_name(value), TABLE_IMAGE_EXTS) or (named and is_remote_source(value))
                for value in sample
            ):
                hidden.add(name)
        return frozenset(hidden)

    def _sample_dimension_present(self, row_idx: int) -> bool:
        width_column, height_column = self.display.width, self.display.height
        if width_column is None or height_column is None:
            return False
        try:
            width = self.data[width_column][row_idx]
            height = self.data[height_column][row_idx]
        except (IndexError, KeyError, TypeError):
            return False
        return coerce_dimension(width) > 0 and coerce_dimension(height) > 0

    def status(
        self, column: str, *, selected: bool, context: TableIndexInput | None = None,
    ) -> TableSourceColumnStatus:
        priority = source_column_name_priority(column)

        def allow_extensionless(row: int, value: str) -> bool:
            if not is_remote_source(value):
                return False
            if column.lower() in EXTENSIONLESS_IMAGE_SOURCE_COLUMNS:
                return True
            if context and column == context.table.source_column and (
                context.source_resolver.allows_extensionless_source_image(value)
            ):
                return True
            return priority >= 80 and self._sample_dimension_present(row)

        score = score_source_column_values(
            column,
            self.sample(column),
            is_loadable_value=self.files.is_loadable,
            loadable_threshold=0.0,
            allow_extensionless=allow_extensionless,
        )
        if score is None:
            return TableSourceColumnStatus(column, selected, 0, 0, 0, 0.0)
        return TableSourceColumnStatus(column, selected, score.total, score.matches, score.usable, score.score)

    def statuses(
        self, current: TableSourceColumnStatus, opened: frozenset[str] = frozenset(),
    ) -> tuple[TableSourceColumnStatus, ...]:
        choices = opened.union(self.choices)
        statuses = (
            current if name == current.name else self.status(name, selected=False)
            for name in self.columns if name in choices
        )
        return tuple(sorted(
            statuses,
            key=lambda status: (
                not status.selected,
                -status.sample_usable,
                -status.score,
                status.name.lower(),
            ),
        ))
