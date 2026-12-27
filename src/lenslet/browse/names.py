"""Locale-independent ordering for the gallery and the folder tree."""

from __future__ import annotations

from collections.abc import Callable, Iterable
import re
from typing import TypeVar
import unicodedata

T = TypeVar("T")
_DIGITS = re.compile(r"(\d+)")
_NumberKey = tuple[int, str, int]
_NameKey = tuple[tuple[str | _NumberKey, ...], str]


def _number_key(text: str) -> _NumberKey:
    # Magnitude first, then shorter padding. Comparing digits avoids integer
    # conversion limits and precision loss for arbitrarily long sample IDs.
    if not text.isascii():
        text = "".join(str(unicodedata.decimal(char)) for char in text)
    digits = text.lstrip("0")
    return len(digits), digits, len(text)


def natural_name_key(name: str) -> _NameKey:
    folded = unicodedata.normalize("NFC", name.casefold())
    # Even positions are always text, and odd positions are always numbers.
    parts = _DIGITS.split(folded)
    return tuple(_number_key(part) if i % 2 else part for i, part in enumerate(parts)), name


def filename_contains(path: str, text: str) -> bool:
    """Match the visible filename, excluding the parent path and source alias."""
    return text.lower() in path.rpartition("/")[2].lower()


def sort_by_filename(
    items: Iterable[T], path: Callable[[T], str], *, descending: bool
) -> list[T]:
    folders: dict[str, _NameKey] = {}

    def key(item: T) -> tuple[_NameKey, _NameKey]:
        folder, _, name = path(item).rpartition("/")
        if folder not in folders:
            folders[folder] = natural_name_key(folder)
        return natural_name_key(name), folders[folder]

    return sorted(items, key=key, reverse=descending)
