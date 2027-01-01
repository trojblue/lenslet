"""Shared helpers for GUI jitter probe scenarios."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import quote, urlencode, urljoin
from uuid import uuid4

from scripts.smoke_harness import SmokeFailure

MILLISECONDS_PER_SECOND = 1000.0


@dataclass(frozen=True)
class ProbeResult:
    scenario: str
    max_delta_px: float
    max_anchor_delta_px: float = 0.0
    max_toolbar_delta_px: float = 0.0
    max_top_stack_delta_px: float = 0.0
    max_grid_width_delta_px: float = 0.0
    max_inspector_delta_px: float = 0.0
    checks: dict[str, Any] = field(default_factory=dict)


def wait_for_grid(page: Any, timeout_ms: float) -> None:
    page.wait_for_selector('[role="gridcell"][id^="cell-"]', timeout=timeout_ms)


def open_filtered_anchor(page: Any, base_url: str, path: str) -> None:
    """Clear a filename search to center the Unrated window on that row."""
    query = urlencode({
        "q": path.rsplit("/", 1)[-1],
        "sort": "builtin:row:asc",
        "filters": json.dumps({"and": [{"starsIn": {"values": [0]}}]}),
    })
    page.goto(f"{base_url}?{query}#/metrics", wait_until="domcontentloaded")
    cell = page.locator(f'[id="cell-{quote(path, safe="")}"]')
    cell.locator('img[data-thumbnail-reveal="decoded"]').wait_for()
    cell.click()
    page.get_by_role("button", name="Clear search", exact=True).click()
    page.locator('[data-grid-presentation-phase="steady"][data-grid-loaded-count="1000"]').wait_for()
    cell.focus()
    cell.locator('img[data-thumbnail-reveal="decoded"]').wait_for()


def set_peer_rating(page: Any, base_url: str, path: str, star: int | None) -> None:
    """Edit a generated fixture from outside the active page's mutation queue."""
    item = urljoin(base_url, f"item?path={quote(path, safe='')}")
    response = page.request.patch(
        item, headers={"Origin": base_url.rstrip("/"), "Idempotency-Key": str(uuid4())},
        data={"set_star": star, "base_version": page.request.get(item).json()["version"]},
    )
    if not response.ok:
        raise SmokeFailure(f"Peer rating failed with HTTP {response.status}")


def wait_for_selectable_cell(cell: Any) -> None:
    """Bring an overscan cell into view and wait for its photo or explicit error."""
    cell.scroll_into_view_if_needed()
    cell.locator('.thumb-card:not([aria-busy="true"])').wait_for(state="visible")


def set_local_storage(page: Any, values: dict[str, str | None]) -> None:
    page.evaluate(
        """(entries) => {
          for (const [key, value] of Object.entries(entries)) {
            if (value === null) {
              window.localStorage.removeItem(key);
            } else {
              window.localStorage.setItem(key, value);
            }
          }
        }""",
        values,
    )


def state_delta(lhs: dict[str, Any], rhs: dict[str, Any], key: str) -> float:
    left_raw = lhs.get(key)
    right_raw = rhs.get(key)
    if left_raw is None or right_raw is None:
        return 0.0
    try:
        return abs(float(left_raw) - float(right_raw))
    except (TypeError, ValueError):
        return 0.0


def state_delta_nested(lhs: dict[str, Any], rhs: dict[str, Any], parent_key: str, key: str) -> float:
    left_parent = lhs.get(parent_key)
    right_parent = rhs.get(parent_key)
    if not isinstance(left_parent, dict) or not isinstance(right_parent, dict):
        return 0.0
    return state_delta(left_parent, right_parent, key)


def require_dict_snapshot(snapshot: Any, message: str) -> dict[str, Any]:
    if not isinstance(snapshot, dict):
        raise SmokeFailure(message)
    return snapshot
