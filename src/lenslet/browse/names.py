"""Locale-independent ordering for the gallery and the folder tree."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Sequence
import re
from typing import TypeVar
import unicodedata

T = TypeVar("T")
_DIGITS = re.compile(r"(\d+)")
_NumberKey = tuple[int, str, int]
_NameKey = tuple[tuple[str | _NumberKey, ...], str]
_BasenameKey = _NameKey | _NumberKey | str
_DIGIT_MASK = str.maketrans("0123456789", "0000000000")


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


def _basename_key(items: Iterable[T], path: Callable[[T], str]) -> Callable[[str], _BasenameKey]:
    """Skip repeated natural-name work only for proven ASCII number series."""
    if not isinstance(items, Sequence) or len(items) < 2048:
        return natural_name_key
    first = path(items[0]).rpartition("/")[2]
    parts = _DIGITS.split(first, maxsplit=1)
    if not first.isascii() or len(parts) != 3:
        return natural_name_key
    # Equal text and equal widths for every digit run make lexical order exact.
    shape = first.translate(_DIGIT_MASK)
    if all(path(item).rpartition("/")[2].translate(_DIGIT_MASK) == shape for item in items):
        return str

    # With one varying numeric field, keep the usual padding and magnitude ties.
    prefix, _, suffix = parts
    field = slice(len(prefix), -len(suffix) or None)
    for item in items:
        name = path(item).rpartition("/")[2]
        if not (name.isascii() and name.startswith(prefix) and name.endswith(suffix) and name[field].isdecimal()):
            return natural_name_key
    return lambda name: _number_key(name[field])


def sort_by_filename(
    items: Iterable[T], path: Callable[[T], str], *, descending: bool
) -> list[T]:
    folders: dict[str, _NameKey] = {}
    basename_key = _basename_key(items, path)

    def key(item: T) -> tuple[_BasenameKey, _NameKey]:
        folder, _, name = path(item).rpartition("/")
        if folder not in folders:
            folders[folder] = natural_name_key(folder)
        return basename_key(name), folders[folder]

    return sorted(items, key=key, reverse=descending)
