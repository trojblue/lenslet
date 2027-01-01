from __future__ import annotations

import time
from typing import Any

from scripts.smoke_harness import SmokeFailure


def wait_for_animation_frames(page: Any, timeout_ms: float, frames: int = 2) -> None:
    """Wait for a bounded number of browser paint opportunities."""
    page.wait_for_function(
        """(frameCount) => new Promise((resolve) => {
          let remaining = Math.max(1, Number(frameCount) || 1);
          const tick = () => {
            remaining -= 1;
            if (remaining <= 0) {
              resolve(true);
              return;
            }
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        })""",
        arg=frames,
        timeout=timeout_ms,
    )


def wait_for_dom_settled(page: Any, timeout_ms: float, stable_ms: float = 80) -> None:
    """Wait until DOM mutations have been quiet for a short, centralized window."""
    page.wait_for_function(
        """(stableWindowMs) => new Promise((resolve) => {
          const root = document.body || document.documentElement;
          if (!root) {
            resolve(true);
            return;
          }
          let lastChange = performance.now();
          const observer = new MutationObserver(() => {
            lastChange = performance.now();
          });
          observer.observe(root, {
            attributes: true,
            characterData: true,
            childList: true,
            subtree: true,
          });
          const tick = () => {
            if (performance.now() - lastChange >= stableWindowMs) {
              observer.disconnect();
              resolve(true);
              return;
            }
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        })""",
        arg=stable_ms,
        timeout=timeout_ms,
    )


def wait_for_ui_settled(page: Any, timeout_ms: float, stable_ms: float = 80) -> None:
    wait_for_animation_frames(page, timeout_ms)
    wait_for_dom_settled(page, timeout_ms, stable_ms=stable_ms)
    wait_for_animation_frames(page, timeout_ms)


def wait_for_grid_selection_count(page: Any, expected_count: int, timeout_ms: float) -> None:
    page.wait_for_function(
        """(expectedCount) => (
          document.querySelectorAll('[role="gridcell"][aria-selected="true"]').length === expectedCount
        )""",
        arg=expected_count,
        timeout=timeout_ms,
    )


def visible_grid_cell_ids(
    page: Any, *, decoded: bool = False, failure: type[RuntimeError] = SmokeFailure,
) -> list[str]:
    """Read visible photos in display order, optionally stopping at the first pending photo."""
    raw = page.evaluate(
        """decoded => {
          const grid = document.querySelector('[role="grid"][aria-label="Gallery"]')
          if (!grid || (decoded && (grid.closest('[inert]') || grid.dataset.gridPresentationPhase !== 'steady'))) {
            return []
          }
          // Overscan rows behind the toolbar and captions alone are not visible photos.
          const clip = grid.getBoundingClientRect()
          const cells = Array.from(grid.querySelectorAll('[role="gridcell"][id^="cell-"]'))
            .map(cell => ({cell, rect: cell.querySelector('.gallery-media')?.getBoundingClientRect()}))
            .filter(({rect}) => rect
              && Math.min(rect.bottom, clip.bottom, innerHeight) - Math.max(rect.top, clip.top, 0) >= 1
              && Math.min(rect.right, clip.right, innerWidth) - Math.max(rect.left, clip.left, 0) > 0)
            .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left)
          if (!decoded) return cells.map(({cell}) => cell.id)

          // A faster second thumbnail must never substitute for the pending first one.
          const ready = []
          for (const {cell} of cells) {
            const img = cell.querySelector('img[data-thumbnail-reveal="decoded"]')
            if (cell.ariaDisabled === 'true' || !img?.complete || !img.currentSrc || !img.naturalWidth
                || !img.naturalHeight || !img.checkVisibility({opacityProperty: true, visibilityProperty: true})
                || getComputedStyle(img).opacity !== '1') break
            ready.push(cell.id)
          }
          return ready
        }""",
        decoded,
    )
    if not isinstance(raw, list):
        raise failure("Failed to evaluate visible grid cells.")
    return [item for item in raw if isinstance(item, str) and item.startswith("cell-")]


def wait_for_visible_grid_cell_ids(
    page: Any, minimum_count: int, timeout_ms: float, *,
    decoded: bool = False, failure: type[RuntimeError] = SmokeFailure,
) -> list[str]:
    deadline = time.monotonic() + timeout_ms / 1000.0
    latest: list[str] = []
    while time.monotonic() < deadline:
        latest = visible_grid_cell_ids(page, decoded=decoded, failure=failure)
        if len(latest) >= minimum_count:
            return latest
        wait_for_animation_frames(page, timeout_ms, frames=1)
    kind = "decoded leading" if decoded else "visible"
    raise failure(f"Timed out waiting for {minimum_count} {kind} gallery photos. Last ids: {latest!r}.")
