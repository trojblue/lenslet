from __future__ import annotations

from typing import Any

from scripts.browser.overall_cleanup.grid import wait_for_visible_grid_cell_ids
from scripts.browser.overall_cleanup.support import OverallCleanupBrowserFailure
from scripts.browser.overall_cleanup.surfaces import (
    assert_surface_inside_visible_bounds,
    collect_surface_bounds,
)

def verify_menu_bounds_and_roles(page: Any, timeout_ms: float) -> list[dict[str, Any]]:
    evidence: list[dict[str, Any]] = []
    page.set_viewport_size({"width": 1024, "height": 480})
    page.get_by_role("grid", name="Gallery").wait_for(state="visible", timeout=timeout_ms)

    sort_trigger = page.get_by_role("button", name="Sort by").first
    sort_trigger.wait_for(state="visible", timeout=timeout_ms)
    sort_trigger.click()
    sort_selector = '.dropdown-panel[aria-label="Sort by"]'
    page.locator(sort_selector).first.wait_for(state="visible", timeout=timeout_ms)
    sort_surface = collect_surface_bounds(page, sort_selector, "sort-layout-menu")
    assert_surface_inside_visible_bounds(sort_surface)
    if sort_surface.get("optionCount", 0) <= 0 or sort_surface.get("menuItemCount", 0) != 0:
        raise OverallCleanupBrowserFailure(f"Sort dropdown role mismatch: {sort_surface!r}.")
    evidence.append(sort_surface)
    page.keyboard.press("Escape")
    page.locator(sort_selector).first.wait_for(state="hidden", timeout=timeout_ms)

    filter_trigger = page.locator('button[title="Filters"]').first
    filter_trigger.wait_for(state="visible", timeout=timeout_ms)
    filter_trigger.click()
    filter_selector = '[role="dialog"][aria-label="Filters"]'
    page.locator(filter_selector).first.wait_for(state="visible", timeout=timeout_ms)
    filter_surface = collect_surface_bounds(page, filter_selector, "filter-dialog-menu")
    assert_surface_inside_visible_bounds(filter_surface)
    evidence.append(filter_surface)
    page.keyboard.press("Escape")
    page.locator(filter_selector).first.wait_for(state="hidden", timeout=timeout_ms)

    page.set_viewport_size({"width": 1440, "height": 920})
    page.get_by_role("grid", name="Gallery").wait_for(state="visible", timeout=timeout_ms)
    theme_trigger = page.locator('button[aria-haspopup="dialog"][aria-label^="Settings ("]').first
    theme_trigger.wait_for(state="visible", timeout=timeout_ms)
    theme_trigger.click()
    theme_selector = '[role="dialog"][aria-label="Settings"]'
    page.locator(theme_selector).first.wait_for(state="visible", timeout=timeout_ms)
    theme_surface = collect_surface_bounds(page, theme_selector, "theme-settings-menu")
    assert_surface_inside_visible_bounds(theme_surface)
    if page.locator(theme_selector).get_by_role("switch").count() < 2:
        raise OverallCleanupBrowserFailure(f"Settings panel is missing switches: {theme_surface!r}.")
    evidence.append(theme_surface)
    page.keyboard.press("Escape")
    page.locator(theme_selector).first.wait_for(state="hidden", timeout=timeout_ms)
    theme_trigger.and_(page.locator(":focus")).wait_for(state="visible", timeout=timeout_ms)

    # Keyboard focus stays on Settings when its dock becomes a temporary
    # pane. Dismiss the pane before interacting with the gallery underneath.
    page.set_viewport_size({"width": 1024, "height": 480})
    folders = page.get_by_role("dialog", name="Folders and tools", exact=True)
    folders.locator('button[aria-label^="Settings ("]:focus').wait_for(state="visible", timeout=timeout_ms)
    folders.get_by_role("button", name="Close folders and tools", exact=True).click()
    page.get_by_role("button", name="Open folders", exact=True).and_(page.locator(":focus")).wait_for(timeout=timeout_ms)
    evidence.append(_verify_gallery_edge_menu(page, timeout_ms))
    return evidence


def _verify_gallery_edge_menu(page: Any, timeout_ms: float) -> dict[str, Any]:
    grid = page.get_by_role("grid", name="Gallery")
    wait_for_visible_grid_cell_ids(page, minimum_count=1, timeout_ms=timeout_ms)
    # Right-click a visible photo close to both clamping boundaries.
    target = grid.evaluate(
        """grid => {
          const clip = grid.getBoundingClientRect()
          const points = Array.from(grid.querySelectorAll('.gallery-media'), media => {
            const rect = media.getBoundingClientRect()
            const x = Math.min(clip.right, rect.right) - 24
            const y = Math.min(clip.bottom, rect.bottom) - 8
            if (x < rect.left || y < rect.top || !media.contains(document.elementFromPoint(x, y))) return null
            return {x, y, id: media.closest('[role="gridcell"]').id, top: grid.scrollTop}
          }).filter(Boolean)
          return points.sort((a, b) => b.y - a.y || b.x - a.x)[0]
        }"""
    )
    if not target:
        raise OverallCleanupBrowserFailure("No visible photo for the gallery edge menu.")
    cell = page.locator(f'[id="{target["id"]}"]')
    cell.locator('img[data-thumbnail-reveal="decoded"]').wait_for(state="visible", timeout=timeout_ms)
    page.mouse.click(target["x"], target["y"], button="right")
    context_selector = '.dropdown-panel[role="menu"][aria-label="Image actions"]'
    page.locator(context_selector).first.wait_for(state="visible", timeout=timeout_ms)
    context_surface = collect_surface_bounds(page, context_selector, "grid-context-menu")
    assert_surface_inside_visible_bounds(context_surface)
    if context_surface.get("menuItemCount", 0) <= 0:
        raise OverallCleanupBrowserFailure(f"Context menu has no menu items: {context_surface!r}.")
    rect, bounds = context_surface["rect"], context_surface["bounds"]
    if target["x"] + rect["width"] <= bounds["right"] or target["y"] + rect["height"] <= bounds["bottom"]:
        raise OverallCleanupBrowserFailure(f"Gallery menu did not exercise both viewport edges: {target!r}.")
    page.keyboard.press("Escape")
    page.locator(context_selector).first.wait_for(state="hidden", timeout=timeout_ms)
    cell.and_(page.locator(':focus[aria-selected="true"]')).wait_for(state="visible", timeout=timeout_ms)
    if abs(grid.evaluate("grid => grid.scrollTop") - target["top"]) > 1:
        raise OverallCleanupBrowserFailure("Dismissing the gallery edge menu moved the gallery.")
    return context_surface
