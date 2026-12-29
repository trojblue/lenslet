"""Derive a conservative reuse window for remote images and their display copies."""

from __future__ import annotations

from collections.abc import Mapping
from datetime import timezone
from email.utils import parsedate_to_datetime
from time import time


def _seconds(value: str) -> int:
    if value.startswith('"') and value.endswith('"'):
        value = value[1:-1]
    if not value.isascii() or not value.isdecimal() or len(value) > 10:
        raise ValueError("invalid cache lifetime")
    return int(value)


def _timestamp(value: str) -> float:
    parsed = parsedate_to_datetime(value)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.timestamp()


def remote_cache_lifetime(headers: Mapping[str, str]) -> float | None:
    """Return remaining seconds. Zero requires a fresh read, None permits persistent reuse."""
    limits: dict[str, int] = {}
    revalidate = False
    try:
        for part in headers.get("cache-control", "").lower().split(","):
            key, _, value = part.partition("=")
            key = key.strip()
            if key in ("no-store", "no-cache", "private"):
                return 0
            if key in ("must-revalidate", "proxy-revalidate"):
                revalidate = True
            if key in ("max-age", "s-maxage"):
                if key in limits:
                    return 0
                limits[key] = _seconds(value.strip())
        if not limits and "expires" not in headers:
            return 0 if revalidate else None

        now = time()
        date = _timestamp(headers["date"]) if "date" in headers else now
        age = max(_seconds(headers.get("age", "0").strip()), now - date)
        duration = min(limits.values()) if limits else _timestamp(headers["expires"]) - date
        return max(0, duration - age)
    except (ValueError, OverflowError, OSError):
        # Never turn an ambiguous expiry into an unlimited cache entry.
        return 0
