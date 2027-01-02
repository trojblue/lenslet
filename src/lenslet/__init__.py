"""Lenslet: A lightweight image gallery server."""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .api import LaunchOptions, TableLaunchOptions, launch, launch_table

__all__ = ["LaunchOptions", "TableLaunchOptions", "launch", "launch_table", "__version__"]


def __dir__() -> list[str]:
    return sorted(globals().keys() | set(__all__))


def __getattr__(name: str) -> object:
    if name == "__version__":
        from .version import get_version

        return get_version()
    if name in __all__:
        # Reading a saved workspace does not require the launch stack.
        from . import api

        value = getattr(api, name)
        globals()[name] = value
        return value
    raise AttributeError(f"module 'lenslet' has no attribute {name!r}")
