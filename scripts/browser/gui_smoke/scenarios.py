from __future__ import annotations

import re
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote
from zipfile import ZipFile

from scripts.smoke_harness import SmokeFailure
from scripts.browser.waits import wait_for_grid_selection_count, wait_for_ui_settled
from scripts.browser.gui_smoke.inspector import (
    assert_inspector_separator_position,
    assert_metadata_columns,
    assert_section_precedes,
    ensure_inspector_reorder_handles,
    exercise_inspector_resize,
    inspector_section_order,
    set_right_panel_open,
    wait_for_section_precedence,
)
from scripts.browser.gui_smoke.links import check_gallery_links
from scripts.browser.gui_smoke.refresh import check_folder_refresh, check_search_return

try:
    from playwright.sync_api import Page, TimeoutError as PlaywrightTimeoutError, sync_playwright
except ImportError as exc:  # pragma: no cover - runtime dependency guard
    raise SystemExit(
        "playwright is required: run python scripts/setup_dev.py from the repo root"
    ) from exc


@dataclass(frozen=True)
class SmokeResult:
    indexing_banner_seen: bool
    sidebar_resize_delta_px: float
    left_collapsed_width_px: float
    left_hotkey_reopen_width_px: float
    right_resized_width_px: float
    center_width_after_right_resize_px: float
    anchor_before: str
    anchor_restored: str
    anchor_settled: str
    anchor_reentry_exact: bool
    search_visible_matches: list[str]
    viewer_restore_open_path: str
    viewer_restore_navigated_path: str
    viewer_restore_focused_path: str
    inspector_default_order: list[str]
    inspector_reordered_order: list[str]
    inspector_reloaded_order: list[str]
    inspector_compare_over_cap_message: str


@dataclass(frozen=True)
class DerivedMetricSmokeResult:
    metric_inputs: list[str]
    backend_request_seen: bool
    restored_sort_key: str
    visible_paths_after_rank: list[str]
    metric_rail_summary_count: int


@dataclass(frozen=True)
class BackendBrowseFilterSmokeResult:
    scope_total: int
    filtered_total: int
    initial_visible_paths: list[str]
    filtered_visible_paths: list[str]
    toolbar_count_label: str
    shared_url_sort: str
    shared_url_filter_count: int
    shared_url_restored_paths: list[str]


@dataclass(frozen=True)
class LeftPanelScenarioResult:
    sidebar_resize_delta_px: float
    left_collapsed_width_px: float
    left_hotkey_reopen_width_px: float


@dataclass(frozen=True)
class RightPanelResizeScenarioResult:
    right_resized_width_px: float
    center_width_after_right_resize_px: float


@dataclass(frozen=True)
class AnchorSearchScenarioResult:
    anchor_before: str
    anchor_restored: str
    anchor_settled: str
    anchor_reentry_exact: bool
    search_visible_matches: list[str]


@dataclass(frozen=True)
class ViewerRestoreScenarioResult:
    open_path: str
    navigated_path: str
    focused_path: str


@dataclass(frozen=True)
class InspectorReorderScenarioResult:
    inspector_default_order: list[str]
    inspector_reordered_order: list[str]
    inspector_reloaded_order: list[str]


def top_visible_grid_path(page: Page) -> str:
    paths = visible_grid_paths(page)
    if not paths:
        raise SmokeFailure("No visible gallery grid path found.")
    return paths[0]


def visible_grid_cell_ids(page: Page) -> list[str]:
    # Captions and overscanned rows behind the toolbar are not visible photos.
    raw = page.evaluate(
        """() => {
          const grid = document.querySelector('[role="grid"][aria-label="Gallery"]')
          if (!grid) return []
          const clip = grid.getBoundingClientRect()
          const cells = Array.from(grid.querySelectorAll('[role="gridcell"][id^="cell-"]'))
            .map(el => ({id: el.id, rect: el.querySelector('.gallery-media')?.getBoundingClientRect()}))
            .filter(({rect}) => rect && rect.bottom - clip.top >= 1 && clip.bottom - rect.top >= 1 &&
              rect.right > clip.left && rect.left < clip.right)
          cells.sort((a, b) => (a.rect.top - b.rect.top) || (a.rect.left - b.rect.left))
          return cells.map(entry => entry.id)
        }"""
    )
    if not isinstance(raw, list):
        raise SmokeFailure("Failed to evaluate visible grid cells.")
    result: list[str] = []
    for candidate in raw:
        if isinstance(candidate, str) and candidate.startswith("cell-"):
            result.append(candidate)
    return result


def visible_grid_paths(page: Page) -> list[str]:
    paths: list[str] = []
    for cell_id in visible_grid_cell_ids(page):
        encoded = cell_id.removeprefix("cell-")
        try:
            path = unquote(encoded)
        except Exception:
            continue
        paths.append(path if path.startswith("/") else f"/{path}")
    return paths


def wait_for_visible_grid_cell_ids(page: Page, minimum_count: int, timeout_ms: float) -> list[str]:
    deadline = time.monotonic() + (timeout_ms / 1000.0)
    latest_ids: list[str] = []
    while time.monotonic() < deadline:
        latest_ids = visible_grid_cell_ids(page)
        if len(latest_ids) >= minimum_count:
            return latest_ids
        page.wait_for_timeout(120)
    raise SmokeFailure(
        f"Timed out waiting for {minimum_count} visible gallery grid cells. Last visible ids: {latest_ids!r}"
    )


def wait_for_visible_grid_paths(
    page: Page,
    minimum_count: int,
    timeout_ms: float,
) -> list[str]:
    wait_for_visible_grid_cell_ids(page, minimum_count=minimum_count, timeout_ms=timeout_ms)
    paths = visible_grid_paths(page)
    if len(paths) >= minimum_count:
        return paths
    raise SmokeFailure(
        f"Visible grid ids were available but only {len(paths)} paths decoded: {paths!r}"
    )


def wait_for_top_path(page: Page, expected_path: str, timeout_ms: float) -> str:
    deadline = time.monotonic() + (timeout_ms / 1000.0)
    last_path: str | None = None
    while time.monotonic() < deadline:
        try:
            last_path = top_visible_grid_path(page)
            if last_path == expected_path:
                return last_path
        except SmokeFailure:
            pass
        page.wait_for_timeout(120)
    raise SmokeFailure(f"Timed out waiting for top path {expected_path!r}. Last observed: {last_path!r}")


def assert_switch_to_most_recent_absent(page: Page) -> None:
    button = page.get_by_role("button", name="Switch to Most recent").first
    if button.count() > 0 and button.is_visible():
        raise SmokeFailure("Obsolete scan-stable Switch to Most recent banner is visible.")


def wait_for_top_name_prefix(page: Page, prefix: str, timeout_ms: float) -> str:
    deadline = time.monotonic() + (timeout_ms / 1000.0)
    last_name: str | None = None
    while time.monotonic() < deadline:
        try:
            current = top_visible_grid_path(page)
            last_name = current
            if current.startswith(prefix):
                return current
        except SmokeFailure:
            pass
        page.wait_for_timeout(120)
    raise SmokeFailure(
        f"Timed out waiting for top visible filename prefix '{prefix}'. Last observed: {last_name!r}"
    )


def wait_for_stable_top_name(page: Page, prefix: str, timeout_ms: float, stable_reads: int = 3) -> str:
    deadline = time.monotonic() + (timeout_ms / 1000.0)
    last_name: str | None = None
    stable_count = 0
    while time.monotonic() < deadline:
        current = wait_for_top_name_prefix(page, prefix, timeout_ms=1_000)
        if current == last_name:
            stable_count += 1
        else:
            last_name = current
            stable_count = 1
        if stable_count >= stable_reads:
            return current
        page.wait_for_timeout(180)
    raise SmokeFailure(
        f"Timed out waiting for stable top visible filename prefix '{prefix}'. "
        f"Last observed: {last_name!r}"
    )


def left_panel_state(page: Page) -> dict[str, Any]:
    payload = page.evaluate(
        """() => {
          const panel = document.querySelector('.app-left-panel');
          if (!panel) return null;
          const rect = panel.getBoundingClientRect();
          return {
            width: rect.width,
            contentOpen: panel.getAttribute('data-left-content-open') === 'true',
          };
        }"""
    )
    if not isinstance(payload, dict):
        raise SmokeFailure("Left panel is missing from the desktop layout.")
    return payload


def wait_for_left_panel_content_open(page: Page, open_state: bool, timeout_ms: float) -> dict[str, Any]:
    page.wait_for_function(
        """(expectedOpen) => {
          const panel = document.querySelector('.app-left-panel');
          return panel?.getAttribute('data-left-content-open') === String(expectedOpen);
        }""",
        arg=open_state,
        timeout=timeout_ms,
    )
    wait_for_ui_settled(page, timeout_ms)
    return left_panel_state(page)


def wait_for_visible_search_matches(page: Page, token: str, timeout_ms: float) -> list[str]:
    deadline = time.monotonic() + (timeout_ms / 1000.0)
    latest_matches: list[str] = []
    while time.monotonic() < deadline:
        raw_matches = page.eval_on_selector_all(
            ".thumb-filename",
            "nodes => nodes.map((n) => (n.textContent || '').trim()).filter(Boolean)",
        )
        latest_matches = [value for value in raw_matches if isinstance(value, str)]
        if latest_matches and all(token in name for name in latest_matches):
            return latest_matches
        page.wait_for_timeout(120)
    raise SmokeFailure(
        f"Timed out waiting for search results matching token '{token}'. "
        f"Last visible names={latest_matches!r}."
    )


def run_indexing_banner_scenario(page: Page) -> bool:
    indexing_banner = page.get_by_text("Indexing in progress").first
    try:
        indexing_banner.wait_for(state="visible", timeout=20_000)
        indexing_banner.wait_for(state="hidden", timeout=180_000)
        return True
    except PlaywrightTimeoutError:
        return False


def run_left_panel_scenario(page: Page) -> LeftPanelScenarioResult:
    left_width_before = float(
        page.eval_on_selector(".app-left-panel", "el => el.getBoundingClientRect().width")
    )
    tree_scroll_rect = page.eval_on_selector(".folder-tree-scroll", "el => el.getBoundingClientRect().toJSON()")
    drag_x = float(tree_scroll_rect["right"]) - 2.0
    drag_y = float(tree_scroll_rect["top"]) + min(float(tree_scroll_rect["height"]) * 0.6, 220.0)
    page.mouse.move(drag_x, drag_y)
    page.mouse.down()
    page.mouse.move(drag_x, drag_y + 160, steps=12)
    page.mouse.up()
    wait_for_ui_settled(page, 5_000)

    left_width_after = float(
        page.eval_on_selector(".app-left-panel", "el => el.getBoundingClientRect().width")
    )
    sidebar_resize_delta_px = abs(left_width_after - left_width_before)
    if sidebar_resize_delta_px > 1.5:
        raise SmokeFailure(
            f"Left sidebar width changed during scrollbar-lane drag: {left_width_before:.2f}px -> "
            f"{left_width_after:.2f}px."
        )

    page.locator('button[aria-controls="sidebar-left"]').click()
    collapsed_state = wait_for_left_panel_content_open(page, False, 5_000)
    left_collapsed_width_px = float(collapsed_state["width"])
    if collapsed_state["contentOpen"]:
        raise SmokeFailure("Toolbar left-panel toggle did not collapse left content.")
    if left_collapsed_width_px < 44.0 or left_collapsed_width_px > 84.0:
        raise SmokeFailure(
            "Left icon rail was not preserved at collapsed width: "
            f"{left_collapsed_width_px:.2f}px."
        )

    page.get_by_role("button", name="Folders", exact=True).click()
    active_tab_open_state = wait_for_left_panel_content_open(page, True, 5_000)
    if not active_tab_open_state["contentOpen"]:
        raise SmokeFailure("Clicking active Folder tab did not re-open collapsed left content.")

    page.get_by_role("button", name="Folders", exact=True).click()
    active_tab_collapsed_state = wait_for_left_panel_content_open(page, False, 5_000)
    if active_tab_collapsed_state["contentOpen"]:
        raise SmokeFailure("Clicking active Folder tab did not collapse left content.")

    page.keyboard.press("Control+Shift+B")
    shifted_hotkey_state = wait_for_left_panel_content_open(page, False, 5_000)
    if shifted_hotkey_state["contentOpen"]:
        raise SmokeFailure("Ctrl+Shift+B unexpectedly toggled the left content panel.")

    page.keyboard.press("Control+B")
    hotkey_reopen_state = wait_for_left_panel_content_open(page, True, 5_000)
    left_hotkey_reopen_width_px = float(hotkey_reopen_state["width"])
    if not hotkey_reopen_state["contentOpen"]:
        raise SmokeFailure("Ctrl+B did not re-open left content from the collapsed icon rail state.")
    if left_hotkey_reopen_width_px < 200.0:
        raise SmokeFailure(
            "Left content panel reopened below expected width floor after Ctrl+B: "
            f"{left_hotkey_reopen_width_px:.2f}px."
        )

    return LeftPanelScenarioResult(
        sidebar_resize_delta_px=sidebar_resize_delta_px,
        left_collapsed_width_px=left_collapsed_width_px,
        left_hotkey_reopen_width_px=left_hotkey_reopen_width_px,
    )


def run_right_panel_resize_scenario(page: Page) -> RightPanelResizeScenarioResult:
    exercise_inspector_resize(page)
    right_resized_width_px = float(
        page.eval_on_selector(".app-right-panel", "el => el.getBoundingClientRect().width")
    )
    center_width_after_right_resize_px = float(
        page.eval_on_selector(".grid-shell", "el => el.getBoundingClientRect().width")
    )
    if right_resized_width_px < 560.0:
        raise SmokeFailure(
            f"Right inspector max width did not reach target at 1440px viewport: {right_resized_width_px:.2f}px."
        )
    if center_width_after_right_resize_px < 520.0:
        raise SmokeFailure(
            "Center pane width dropped below 520px during right inspector max resize: "
            f"{center_width_after_right_resize_px:.2f}px."
        )

    return RightPanelResizeScenarioResult(
        right_resized_width_px=right_resized_width_px,
        center_width_after_right_resize_px=center_width_after_right_resize_px,
    )


def run_anchor_and_search_scenario(
    page: Page,
    timeout_ms: float,
    strict_reentry_anchor: bool,
) -> AnchorSearchScenarioResult:
    page.locator("[role='treeitem']", has_text="alpha").first.click()
    wait_for_top_name_prefix(page, "/alpha/", timeout_ms=15_000)
    gallery = page.get_by_role("grid", name="Gallery")
    gallery.hover()
    page.mouse.wheel(0, 900)
    anchor_before = wait_for_stable_top_name(page, "/alpha/", timeout_ms=15_000, stable_reads=12)

    page.locator("[role='treeitem']", has_text="beta").first.click()
    wait_for_top_name_prefix(page, "/beta/", timeout_ms=15_000)
    page.locator("[role='treeitem']", has_text="alpha").first.click()
    anchor_restored = wait_for_top_name_prefix(page, "/alpha/", timeout_ms=15_000)
    anchor_settled = wait_for_stable_top_name(page, "/alpha/", timeout_ms=15_000, stable_reads=4)
    anchor_reentry_exact = anchor_settled == anchor_before
    if strict_reentry_anchor and not anchor_reentry_exact:
        raise SmokeFailure(
            "Folder re-entry top-anchor mismatch: "
            f"before={anchor_before}, restored={anchor_restored}, settled={anchor_settled}."
        )

    search_box = page.get_by_label("Search filename, tags, notes").first
    token = Path(anchor_before).name.rsplit(".", 1)[0]
    search_box.fill(token)
    search_visible_matches = wait_for_visible_search_matches(page, token, timeout_ms=15_000)

    search_box.fill("")
    wait_for_visible_grid_cell_ids(page, minimum_count=2, timeout_ms=timeout_ms)
    return AnchorSearchScenarioResult(
        anchor_before=anchor_before,
        anchor_restored=anchor_restored,
        anchor_settled=anchor_settled,
        anchor_reentry_exact=anchor_reentry_exact,
        search_visible_matches=search_visible_matches,
    )


def select_first_visible_grid_cell(page: Page, timeout_ms: float) -> str:
    cell_ids = wait_for_visible_grid_cell_ids(page, minimum_count=1, timeout_ms=timeout_ms)
    first_cell_id = cell_ids[0]
    page.locator(f"[id='{first_cell_id}']").first.click()
    return first_cell_id


def grid_cell_id_for_path(path: str) -> str:
    return f"cell-{quote(path, safe='')}"


def wait_for_grid_cell_restored_to_path(page: Page, path: str, timeout_ms: float) -> str:
    payload = page.wait_for_function(
        """(path) => {
          const id = `cell-${encodeURIComponent(path)}`
          const el = document.getElementById(id)
          if (!(el instanceof HTMLElement)) return false
          const rect = el.getBoundingClientRect()
          const visible = rect.bottom > 0
            && rect.right > 0
            && rect.top < window.innerHeight
            && rect.left < window.innerWidth
          if (!visible) return false
          if (document.activeElement !== el) return false
          if (el.getAttribute('aria-selected') !== 'true') return false
          return { path, id: el.id }
        }""",
        arg=path,
        timeout=timeout_ms,
    ).json_value()
    if not isinstance(payload, dict) or payload.get("path") != path:
        raise SmokeFailure(f"Grid cell for viewer path {path!r} was not restored.")
    focused_path = payload.get("path")
    if not isinstance(focused_path, str):
        raise SmokeFailure(f"Invalid restored grid-cell payload: {payload!r}.")
    return focused_path


def run_viewer_restore_scenario(page: Page, timeout_ms: float) -> ViewerRestoreScenarioResult:
    visible_paths = wait_for_visible_grid_paths(page, minimum_count=4, timeout_ms=timeout_ms)
    open_path = visible_paths[1]
    navigated_path = visible_paths[2]
    page.locator(f"[id='{grid_cell_id_for_path(open_path)}']").first.dblclick()
    viewer = page.get_by_role("dialog", name="Image viewer")
    viewer.wait_for(state="visible", timeout=timeout_ms)
    page.get_by_role("button", name="Next image").click()
    page.wait_for_function(
        """(path) => {
          const viewer = document.querySelector('[role="dialog"][aria-label="Image viewer"]')
          return viewer instanceof HTMLElement && viewer.getAttribute('data-current-path') === path
        }""",
        arg=navigated_path,
        timeout=timeout_ms,
    )
    page.get_by_role("button", name="Back to grid", exact=True).click()
    viewer.wait_for(state="hidden", timeout=timeout_ms)
    focused_path = wait_for_grid_cell_restored_to_path(page, navigated_path, timeout_ms)
    # A returned viewer selection replaces the range anchor from the double-click.
    end_path = visible_paths[3]
    page.locator(f"[id='{grid_cell_id_for_path(end_path)}']").click(modifiers=["Shift"])
    expected = [navigated_path, end_path]
    selection = page.locator("[data-selected-paths]").evaluate(
        "(el) => JSON.parse(el.dataset.selectedPaths)",
    )
    if selection != expected:
        raise SmokeFailure(f"Shift-click after viewer return selected {selection!r}, expected {expected!r}.")
    return ViewerRestoreScenarioResult(
        open_path=open_path,
        navigated_path=navigated_path,
        focused_path=focused_path,
    )


def prepare_reorder_scenario(page: Page, timeout_ms: float) -> None:
    set_right_panel_open(page, open_state=True, timeout_ms=10_000)
    select_first_visible_grid_cell(page, timeout_ms=timeout_ms)
    ensure_inspector_reorder_handles(page, timeout_ms=10_000)


def run_inspector_reorder_scenario(page: Page, timeout_ms: float) -> InspectorReorderScenarioResult:
    prepare_reorder_scenario(page, timeout_ms=timeout_ms)

    assert_inspector_separator_position(page, timeout_ms)

    inspector_default_order = inspector_section_order(page)
    assert_section_precedes(inspector_default_order, "notes", "basics", "default order assertion")
    assert_section_precedes(inspector_default_order, "basics", "metadata", "default order assertion")
    if page.evaluate("localStorage.getItem('lenslet.inspector.sectionOrder.v2')") is not None:
        raise SmokeFailure("Opening the inspector should not save a default order as a preference.")

    reorder_basics = page.get_by_role("button", name="Reorder Basics").first
    reorder_notes = page.get_by_role("button", name="Reorder Notes & Tags").first
    basics_box = reorder_basics.bounding_box()
    notes_box = reorder_notes.bounding_box()
    if basics_box is None or notes_box is None:
        raise SmokeFailure("Inspector reorder handles are not visible for section-order validation.")

    basics_center_x = float(basics_box["x"]) + (float(basics_box["width"]) * 0.5)
    basics_center_y = float(basics_box["y"]) + (float(basics_box["height"]) * 0.5)
    notes_center_x = float(notes_box["x"]) + (float(notes_box["width"]) * 0.5)
    notes_center_y = float(notes_box["y"]) + (float(notes_box["height"]) * 0.5)

    page.mouse.move(basics_center_x, basics_center_y)
    page.mouse.down()
    page.mouse.move(notes_center_x, notes_center_y, steps=18)
    page.mouse.up()

    inspector_reordered_order = wait_for_section_precedence(
        page,
        first="basics",
        second="notes",
        timeout_ms=10_000,
        context="post-drag order assertion",
    )

    page.reload(wait_until="domcontentloaded")
    page.get_by_role("grid", name="Gallery").wait_for(state="visible")
    prepare_reorder_scenario(page, timeout_ms=timeout_ms)

    inspector_reloaded_order = wait_for_section_precedence(
        page,
        first="basics",
        second="notes",
        timeout_ms=10_000,
        context="reload persistence assertion",
    )
    return InspectorReorderScenarioResult(
        inspector_default_order=inspector_default_order,
        inspector_reordered_order=inspector_reordered_order,
        inspector_reloaded_order=inspector_reloaded_order,
    )


def metric_input_labels(page: Page) -> list[str]:
    trigger = page.locator("[data-derived-numeric-key='0'] button[aria-haspopup='listbox']").first
    trigger.click()
    panel = page.locator('[role="listbox"][aria-label="Numeric metric 1"]').first
    panel.wait_for(state="visible", timeout=5_000)
    raw = panel.locator("button.dropdown-item").evaluate_all(
        "nodes => nodes.map((node) => (node.textContent || '').trim()).filter(Boolean)"
    )
    page.keyboard.press("Escape")
    return [value for value in raw if isinstance(value, str)]


def wait_for_expected_visible_paths(
    page: Page,
    expected_paths: set[str],
    timeout_ms: float,
) -> list[str]:
    deadline = time.monotonic() + (timeout_ms / 1000.0)
    latest_paths: list[str] = []
    while time.monotonic() < deadline:
        latest_paths = visible_grid_paths(page)
        if expected_paths.issubset(set(latest_paths)):
            return latest_paths
        page.wait_for_timeout(120)
    raise SmokeFailure(
        f"Timed out waiting for visible filtered paths {sorted(expected_paths)!r}. "
        f"Last visible paths={latest_paths!r}."
    )


def wait_for_toolbar_count_label(page: Page, expected_label: str, timeout_ms: float) -> str:
    deadline = time.monotonic() + (timeout_ms / 1000.0)
    latest_label = ""
    locator = page.locator(".toolbar-count").first
    while time.monotonic() < deadline:
        try:
            latest_label = " ".join(locator.inner_text(timeout=1_000).split())
            if latest_label == expected_label:
                return latest_label
        except PlaywrightTimeoutError:
            latest_label = ""
        page.wait_for_timeout(120)
    raise SmokeFailure(
        f"Timed out waiting for toolbar count label {expected_label!r}. Last label={latest_label!r}."
    )


def select_categorical_filter_field(page: Page, field_name: str, timeout_ms: float) -> None:
    trigger = page.locator("[data-categorical-selector] button[aria-haspopup='listbox']").first
    trigger.click()
    panel = page.locator('.dropdown-panel[aria-label="Categorical"]').first
    panel.get_by_role("listbox").wait_for(state="visible", timeout=timeout_ms)
    search = panel.get_by_role("searchbox").first
    if search.count() > 0:
        search.fill(field_name)
    option = panel.get_by_role("option", name=field_name, exact=True).first
    option.wait_for(state="visible", timeout=timeout_ms)
    option.click()


def select_toolbar_sort(page: Page, option_label: str, timeout_ms: float) -> None:
    trigger = page.locator('button[aria-label^="Sort by "]')
    trigger.click()
    panel = page.locator('.dropdown-panel[aria-label="Sort by"]').first
    panel.get_by_role("listbox").wait_for(state="visible", timeout=timeout_ms)
    search = panel.get_by_role("searchbox").first
    if search.count() > 0:
        search.fill(option_label)
    option = panel.get_by_role("option", name=option_label, exact=True).first
    option.wait_for(state="visible", timeout=timeout_ms)
    option.click()


def wait_for_shared_view_url(
    page: Page,
    timeout_ms: float,
    *,
    expected_sort: str,
    categorical_key: str,
    categorical_value: str,
) -> dict[str, Any]:
    payload = page.wait_for_function(
        """([expectedSort, categoricalKey, categoricalValue]) => {
          const params = new URLSearchParams(window.location.search)
          const sort = params.get('sort')
          const rawFilters = params.get('filters')
          if (sort !== expectedSort || !rawFilters) return false
          let filters = null
          try {
            filters = JSON.parse(rawFilters)
          } catch {
            return false
          }
          const clauses = Array.isArray(filters && filters.and) ? filters.and : []
          const hasCategorical = clauses.some((clause) => (
            clause
            && clause.categoricalIn
            && clause.categoricalIn.key === categoricalKey
            && Array.isArray(clause.categoricalIn.values)
            && clause.categoricalIn.values.includes(categoricalValue)
          ))
          if (!hasCategorical) return false
          return { href: window.location.href, sort, filterCount: clauses.length }
        }""",
        arg=[expected_sort, categorical_key, categorical_value],
        timeout=timeout_ms,
    ).json_value()
    if not isinstance(payload, dict):
        raise SmokeFailure("Timed out waiting for shared sort/filter URL params.")
    return payload


def browse_response_matches_shared_view(
    response: Any,
    *,
    sort_key: str,
    sort_dir: str,
    categorical_key: str,
    categorical_value: str,
) -> bool:
    if response.request.method != "POST" or not response.url.endswith("/folders/query"):
        return False
    payload = response_request_json(response)
    if not isinstance(payload, dict):
        return False
    sort = payload.get("sort")
    if sort != {"kind": "metric", "key": sort_key, "dir": sort_dir}:
        return False
    filters = payload.get("filters")
    clauses = filters.get("and") if isinstance(filters, dict) else None
    if not isinstance(clauses, list):
        return False
    return any(
        isinstance(clause, dict)
        and clause.get("categoricalIn") == {
            "key": categorical_key,
            "values": [categorical_value],
        }
        for clause in clauses
    )


def response_request_json(response: Any) -> dict[str, Any] | None:
    try:
        raw_payload = response.request.post_data_json
        payload = raw_payload() if callable(raw_payload) else raw_payload
    except Exception:
        return None
    return payload if isinstance(payload, dict) else None


def derived_metric_browse_response(response: Any) -> bool:
    if response.request.method != "POST" or not response.url.endswith("/folders/query"):
        return False
    payload = response_request_json(response)
    if payload is None:
        return False
    if payload.get("limit") != 1000:
        return False
    if payload.get("sort") != {"kind": "metric", "key": "@derived/score_v1", "dir": "desc"}:
        return False
    derived_metric = payload.get("derived_metric")
    return isinstance(derived_metric, dict) and derived_metric.get("id") == "score_v1"


def run_backend_browse_filter_workflow(
    page: Page,
    timeout_ms: float,
    *,
    categorical_key: str,
    categorical_value: str,
    expected_paths: list[str],
) -> BackendBrowseFilterSmokeResult:
    expected_path_set = set(expected_paths)
    page.get_by_role("grid", name="Gallery").wait_for(state="visible", timeout=timeout_ms)
    initial_visible_paths = wait_for_visible_grid_paths(page, minimum_count=4, timeout_ms=timeout_ms)
    leaked_targets = expected_path_set.intersection(initial_visible_paths)
    if leaked_targets:
        raise SmokeFailure(
            "Backend filter fixture target rows were already visible before filtering: "
            f"{sorted(leaked_targets)!r}."
        )

    with page.expect_response(
        lambda response: response.request.method == "POST" and response.url.endswith("/folders/query"),
        timeout=timeout_ms,
    ) as sort_response_info:
        select_toolbar_sort(page, "quality_score", timeout_ms)
    sort_response = sort_response_info.value
    if sort_response.status != 200:
        raise SmokeFailure(f"Metric sort browse query returned unexpected status: {sort_response.status}.")

    page.get_by_role("button", name="Metrics and Filters", exact=True).click()
    select_categorical_filter_field(page, categorical_key, timeout_ms)
    target_button = page.locator(f"button[title='{categorical_value}']").first
    target_button.wait_for(state="visible", timeout=timeout_ms)

    with page.expect_response(
        lambda response: response.request.method == "POST" and response.url.endswith("/folders/query"),
        timeout=timeout_ms,
    ) as response_info:
        target_button.click()
    response = response_info.value
    if response.status != 200:
        raise SmokeFailure(f"Filtered browse query returned unexpected status: {response.status}.")
    payload = response.json()
    if not isinstance(payload, dict):
        raise SmokeFailure("Filtered browse query returned a non-object payload.")
    scope_total = payload.get("scope_total")
    filtered_total = payload.get("filtered_total")
    if not isinstance(scope_total, int) or not isinstance(filtered_total, int):
        raise SmokeFailure(f"Filtered browse query totals are missing or invalid: {payload!r}.")
    if filtered_total != len(expected_paths):
        raise SmokeFailure(
            f"Filtered browse query returned filtered_total={filtered_total}, "
            f"expected {len(expected_paths)}."
        )

    filtered_visible_paths = wait_for_expected_visible_paths(page, expected_path_set, timeout_ms)
    toolbar_count_label = wait_for_toolbar_count_label(
        page,
        f"{filtered_total:,} / {scope_total:,} items",
        timeout_ms,
    )
    shared_url_payload = wait_for_shared_view_url(
        page,
        timeout_ms,
        expected_sort="metric:desc:quality_score",
        categorical_key=categorical_key,
        categorical_value=categorical_value,
    )
    shared_url = shared_url_payload.get("href")
    if not isinstance(shared_url, str) or not shared_url:
        raise SmokeFailure(f"Shared view URL payload is invalid: {shared_url_payload!r}.")
    page.evaluate(
        """() => {
          window.localStorage.setItem('viewState', JSON.stringify({
            sort: { kind: 'builtin', key: 'name', dir: 'asc' },
            filters: { and: [] }
          }))
        }"""
    )
    with page.expect_response(
        lambda response: browse_response_matches_shared_view(
            response,
            sort_key="quality_score",
            sort_dir="desc",
            categorical_key=categorical_key,
            categorical_value=categorical_value,
        ),
        timeout=timeout_ms,
    ) as shared_response_info:
        page.goto(shared_url, wait_until="domcontentloaded")
    shared_response_payload = shared_response_info.value.json()
    if shared_response_payload.get("filtered_total") != filtered_total:
        raise SmokeFailure(
            "Shared URL browse query did not preserve filtered_total: "
            f"{shared_response_payload.get('filtered_total')!r} != {filtered_total!r}."
        )
    restored_visible_paths = wait_for_expected_visible_paths(page, expected_path_set, timeout_ms)
    expected_sorted_paths = [
        "/backend-query/target_1005.jpg",
        "/backend-query/target_1004.jpg",
    ]
    if restored_visible_paths[:len(expected_sorted_paths)] != expected_sorted_paths:
        raise SmokeFailure(
            "Shared URL did not preserve metric sort order. "
            f"Expected first paths={expected_sorted_paths!r}, got={restored_visible_paths!r}."
        )
    return BackendBrowseFilterSmokeResult(
        scope_total=scope_total,
        filtered_total=filtered_total,
        initial_visible_paths=initial_visible_paths[:8],
        filtered_visible_paths=filtered_visible_paths[:8],
        toolbar_count_label=toolbar_count_label,
        shared_url_sort=str(shared_url_payload.get("sort")),
        shared_url_filter_count=int(shared_url_payload.get("filterCount") or 0),
        shared_url_restored_paths=restored_visible_paths[:8],
    )


def wait_for_view_state_sort(page: Page, expected_kind: str, expected_key: str | None, timeout_ms: float) -> str:
    payload = page.wait_for_function(
        """([expectedKind, expectedKey]) => {
          const sortParam = new URLSearchParams(window.location.search).get('sort')
          if (sortParam) {
            const parts = sortParam.split(':')
            let sort = null
            if (parts[0] === 'metric' && parts.length >= 3) {
              sort = { kind: 'metric', dir: parts[1], key: parts.slice(2).join(':') }
            } else if (parts[0] === 'builtin' && parts.length === 3) {
              sort = { kind: 'builtin', key: parts[1], dir: parts[2] }
            }
            if (sort && sort.kind === expectedKind && (expectedKey === null || sort.key === expectedKey)) {
              return { sortKey: sort.key }
            }
          }
          const raw = window.localStorage.getItem('viewState')
          if (!raw) return false
          try {
            const state = JSON.parse(raw)
            const sort = state && state.sort
            if (!sort || sort.kind !== expectedKind) return false
            if (expectedKey !== null && sort.key !== expectedKey) return false
            if (expectedKind === 'metric' && state.selectedMetric !== expectedKey) return false
            return { sortKey: sort.key }
          } catch {
            return false
          }
        }""",
        arg=[expected_kind, expected_key],
        timeout=timeout_ms,
    ).json_value()
    if not isinstance(payload, dict) or not isinstance(payload.get("sortKey"), str):
        raise SmokeFailure("Timed out waiting for persisted viewState sort.")
    return payload["sortKey"]


def run_derived_metric_workflow(page: Page, timeout_ms: float) -> DerivedMetricSmokeResult:
    page.get_by_role("grid", name="Gallery").wait_for(state="visible", timeout=timeout_ms)
    wait_for_visible_grid_cell_ids(page, minimum_count=8, timeout_ms=timeout_ms)
    assert_switch_to_most_recent_absent(page)

    page.get_by_role("button", name="Derived Score", exact=True).click()
    card = page.locator("[data-derived-score-card]").first
    card.wait_for(state="visible", timeout=timeout_ms)

    metric_inputs = metric_input_labels(page)
    missing_inputs = [key for key in ("q1", "q2", "q3") if key not in metric_inputs]
    if missing_inputs:
        raise SmokeFailure(f"Derived score metric inputs missing from Derived Score panel: {missing_inputs!r}.")

    card.locator("[data-derived-formula-code]").fill(
        "new_score = 0 + 1*q1 + 1*q2 + 1*q3 + 100 if dataset_from = gt"
    )
    card.locator("[data-derived-formula-apply]").click()
    card.locator("[data-derived-score-status]").filter(has_text="Terms updated.").wait_for(timeout=timeout_ms)
    formula = card.locator('[data-derived-formula-code][data-formula-mode="current"]')
    formula.wait_for(timeout=timeout_ms)
    formula_preview = " ".join(formula.input_value().split())
    if "new_score" not in formula_preview or "dataset_from = gt" not in formula_preview:
        raise SmokeFailure(f"Unexpected derived score formula preview: {formula_preview!r}.")
    if card.locator("[data-derived-numeric-term-slot]").count() != 3 or (
        card.locator('[data-derived-categorical-value="0"] input').input_value() != "gt"
    ):
        raise SmokeFailure("The score terms did not update from the formula.")

    rank_button = card.locator("[data-derived-score-rank]")
    if rank_button.is_disabled():
        raise SmokeFailure(f"Sort by score is unexpectedly disabled: {rank_button.get_attribute('title')!r}.")

    with page.expect_response(derived_metric_browse_response, timeout=timeout_ms) as rank_response_info:
        rank_button.click()
    rank_response = rank_response_info.value
    if rank_response.status != 200:
        raise SmokeFailure(
            f"Derived metric browse query returned unexpected status: {rank_response.status!r}."
        )
    payload = rank_response.json()
    if not isinstance(payload, dict):
        raise SmokeFailure("Derived metric browse query returned a non-object payload.")
    bounded_items = payload.get("items")
    if (
        payload.get("limit") != 1000
        or not isinstance(bounded_items, list)
        or len(bounded_items) != 1000
        or int(payload.get("filtered_total") or 0) <= 1000
    ):
        raise SmokeFailure(
            "Derived metric browse query did not stay on a bounded metric-sort page: "
            f"limit={payload.get('limit')!r}, item_count={len(bounded_items) if isinstance(bounded_items, list) else None!r}, "
            f"filtered_total={payload.get('filtered_total')!r}."
        )
    first_backend_item = bounded_items[0] if bounded_items else None
    if not isinstance(first_backend_item, dict) or first_backend_item.get("path") != "/ranked/item_0001.jpg":
        raise SmokeFailure(
            "Derived metric backend ranking did not return the expected top item. "
            f"First item={first_backend_item!r}."
        )
    derived_status = payload.get("derived_metric_status")
    if not isinstance(derived_status, dict):
        raise SmokeFailure("Derived metric browse query did not return backend status.")
    metric_rail_summary_count = int(derived_status.get("valid_count") or 0)
    if (
        derived_status.get("status") != "applied"
        or derived_status.get("score_scope") != "query_filtered"
        or metric_rail_summary_count <= 1000
    ):
        raise SmokeFailure(f"Derived metric backend status was not query-scoped: {derived_status!r}.")
    request_payload = response_request_json(rank_response)
    request_sort = request_payload.get("sort") if request_payload else None
    if not isinstance(request_sort, dict) or request_sort.get("key") != "@derived/score_v1":
        raise SmokeFailure(f"Derived metric backend request did not sort by the derived key: {request_sort!r}.")

    restored_sort_key = wait_for_view_state_sort(page, "metric", "@derived/score_v1", timeout_ms)
    # Sort controls reflect intent immediately, while gallery pixels and
    # filenames switch together once the new visible window is decoded.
    page.locator('[data-grid-presentation-phase="steady"]').wait_for(timeout=timeout_ms)
    visible_paths_after_rank = wait_for_visible_grid_paths(page, minimum_count=4, timeout_ms=timeout_ms)
    if visible_paths_after_rank[0] != "/ranked/item_0001.jpg":
        raise SmokeFailure(
            "Derived metric UI ranking did not show the expected top item after clicking Sort by score. "
            f"Visible paths={visible_paths_after_rank!r}."
        )

    rail = page.locator('[data-metric-rail="@derived/score_v1"]')
    rail.locator("svg").wait_for(state="visible", timeout=timeout_ms)
    if rail.get_attribute("data-metric-rail-count") != str(metric_rail_summary_count):
        raise SmokeFailure("Metric distribution does not cover the filtered population.")
    # End previews the lowest score in descending order. Its earliest tie
    # is outside the initial thousand, so Enter must request a new window.
    control = rail.get_by_role("slider")
    control.press("End")
    with page.expect_response(derived_metric_browse_response, timeout=timeout_ms) as jump:
        control.press("Enter")
    target = (response_request_json(jump.value) or {}).get("anchor_value")
    if target is None or str(target) != rail.get_attribute("data-metric-rail-min"):
        raise SmokeFailure(f"Expected a jump to the minimum derived score, got {target!r}.")
    result = jump.value.json()
    if result["offset"] < 1000 or len(result["items"]) != 1000:
        raise SmokeFailure("The score jump did not return a bounded window near the end.")
    page.locator(
        '.gallery-cell[aria-selected="true"]:focus .thumb-filename[title="/ranked/item_0105.jpg"]'
    ).wait_for(state="visible", timeout=timeout_ms)

    return DerivedMetricSmokeResult(
        metric_inputs=metric_inputs,
        backend_request_seen=True,
        restored_sort_key=restored_sort_key,
        visible_paths_after_rank=visible_paths_after_rank,
        metric_rail_summary_count=metric_rail_summary_count,
    )


def run_compare_export_scenario(page: Page, timeout_ms: float) -> None:
    set_right_panel_open(page, open_state=False, timeout_ms=10_000)
    visible_cell_ids = wait_for_visible_grid_cell_ids(page, minimum_count=2, timeout_ms=timeout_ms)
    first_cell_id = visible_cell_ids[0]
    page.locator(f"[id='{first_cell_id}']").first.click()

    visible_cell_ids = wait_for_visible_grid_cell_ids(page, minimum_count=2, timeout_ms=timeout_ms)
    second_cell_id = next((cell_id for cell_id in visible_cell_ids if cell_id != first_cell_id), None)
    if second_cell_id is None:
        raise SmokeFailure(
            f"Failed to resolve a distinct second grid cell for multi-select. Visible ids: {visible_cell_ids!r}"
        )

    page.locator(f"[id='{second_cell_id}']").first.click(modifiers=["Control"])
    set_right_panel_open(page, open_state=True, timeout_ms=10_000)

    page.get_by_text("2 files").first.wait_for(state="visible")
    labels = page.get_by_role("textbox", name="Selection export labels", exact=True)
    metadata = page.get_by_role("checkbox", name="Embed metadata", exact=True)
    labels.fill("A\nB")
    metadata.uncheck()

    # A different photo's commands must leave the ordered comparison intact.
    # Scrolling an action button into view can change the first mounted
    # cell. Check focus on the same photo that actually opened the menu.
    visible = wait_for_visible_grid_cell_ids(page, minimum_count=3, timeout_ms=timeout_ms)
    other_id = next(cell_id for cell_id in visible if cell_id not in {first_cell_id, second_cell_id})
    other = page.locator(f"[id='{other_id}'][aria-selected=false]").get_by_role("button", name="Open actions for")
    other.click()
    page.get_by_role("menuitem", name="Download original", exact=True, disabled=False).wait_for()
    page.keyboard.press("Escape")
    if not other.evaluate("button => button === document.activeElement") or not labels.is_visible():
        raise SmokeFailure("Dismissing another photo's menu lost focus or cleared the comparison.")

    compare_selection = page.get_by_role("button", name="Compare selection", exact=True)
    if compare_selection.is_disabled():
        raise SmokeFailure("Compare selection is disabled for exactly two selections.")
    compare_selection.click()
    compare_dialog = page.get_by_role("dialog", name="Compare images")
    compare_dialog.wait_for(state="visible")
    selected_paths = [unquote(cell_id.removeprefix("cell-")) for cell_id in (first_cell_id, second_cell_id)]
    for attempt in range(2):
        if attempt:
            page.go_back()
            compare_dialog.wait_for(state="hidden")
            page.go_forward()
        page.wait_for_function(
            """paths => {
              const images = [...document.querySelectorAll('img[data-compare-image]')];
              return images.length === 2 && paths.every(path => images.some(image =>
                image.dataset.currentPath === path && image.complete && image.naturalWidth > 0
              ));
            }""",
            arg=selected_paths,
            timeout=timeout_ms,
        )
    compare_dialog.get_by_role("button", name="Back to grid").click()
    compare_dialog.wait_for(state="hidden")
    if labels.input_value() != "A\nB" or metadata.is_checked():
        raise SmokeFailure("Returning from Compare changed export labels or re-enabled embedded metadata.")

    with page.expect_response(
        lambda response: response.request.method == "POST" and response.url.endswith("/export-comparison")
    ) as export_response_info:
        page.get_by_role("button", name="Export PNG", exact=True, disabled=False).first.click()
    if export_response_info.value.status != 200:
        raise SmokeFailure(
            f"Comparison export request returned unexpected status: {export_response_info.value.status}."
        )
    payload = export_response_info.value.request.post_data_json
    if (payload.get("paths") != selected_paths or payload.get("labels") != ["A", "B"]
            or payload.get("embed_metadata") is not False):
        raise SmokeFailure("The PNG export did not respect the selected photos, labels and metadata choice.")


def run_metadata_compare_cap_scenario(page: Page, timeout_ms: float) -> str:
    set_right_panel_open(page, open_state=False, timeout_ms=10_000)
    over_cap_cell_ids = wait_for_visible_grid_cell_ids(page, minimum_count=7, timeout_ms=timeout_ms)
    page.locator(f"[id='{over_cap_cell_ids[0]}']").first.click()
    wait_for_grid_selection_count(page, 1, 5_000)
    page.keyboard.down("Control")
    try:
        for selected_count, cell_id in enumerate(over_cap_cell_ids[1:7], start=2):
            page.locator(f"[id='{cell_id}']").first.click()
            wait_for_grid_selection_count(page, selected_count, 5_000)
    finally:
        page.keyboard.up("Control")

    selected_cell_count = page.evaluate(
        """() => document.querySelectorAll('[role="gridcell"][aria-selected="true"]').length"""
    )
    if not isinstance(selected_cell_count, int) or selected_cell_count < 7:
        raise SmokeFailure(
            "Failed to assemble seven selected grid cells for metadata compare over-cap validation: "
            f"selected={selected_cell_count!r}, candidate_ids={over_cap_cell_ids[:7]!r}."
        )

    # Browsers can silently drop downloads even after every request succeeds.
    paths = [unquote(cell_id.removeprefix("cell-")) for cell_id in over_cap_cell_ids[:7]]
    page.keyboard.press("Shift+F10")
    with page.expect_download(lambda file: file.suggested_filename.endswith(".zip")) as download:
        page.get_by_role("menuitem", name="Download ZIP (7)", exact=True).press("Enter")
    with ZipFile(download.value.path()) as archive:
        if archive.namelist() != [path.lstrip("/") for path in paths] or archive.testzip() is not None:
            raise SmokeFailure("The downloaded ZIP did not preserve the seven selected originals in order.")

    set_right_panel_open(page, open_state=True, timeout_ms=10_000)
    page.get_by_text("7 files").first.wait_for(state="visible")
    # The metadata preview caps at six. The PNG must still contain all seven selections.
    with page.expect_response(
        lambda response: response.request.method == "POST" and response.url.endswith("/export-comparison")
    ) as export:
        page.get_by_role("button", name="Export PNG", exact=True).click()
    expected = set(paths)
    exported = export.value.request.post_data_json.get("paths", [])
    if export.value.status != 200 or len(exported) != 7 or set(exported) != expected:
        raise SmokeFailure(f"Seven-image comparison lost selected paths: {exported!r}.")
    differences = page.get_by_role("button", name="Metadata differences", exact=True)
    body = page.locator('[data-inspector-section-id="compareMetadata"] .inspector-section-body')
    if differences.is_disabled():
        raise SmokeFailure("Metadata differences is disabled for seven selections.")
    if differences.get_attribute("aria-expanded") == "false":
        differences.click()
    body.wait_for(state="visible")
    differences.click()
    body.wait_for(state="hidden")
    differences.click()
    body.wait_for(state="visible")

    compare_over_cap_notice = body.get_by_text("First 6 of 7 images", exact=True)
    compare_over_cap_notice.wait_for(state="visible")
    inspector_compare_over_cap_message = " ".join(compare_over_cap_notice.inner_text().split())
    assert_metadata_columns(page, expected)
    return inspector_compare_over_cap_message


def run_browser_checks(base_url: str, timeout_ms: float, strict_reentry_anchor: bool) -> SmokeResult:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1440, "height": 980})
        try:
            page = context.new_page()
            page.set_default_timeout(timeout_ms)
            page.goto(base_url, wait_until="domcontentloaded")
            page.get_by_role("grid", name="Gallery").wait_for(state="visible")

            indexing_banner_seen = run_indexing_banner_scenario(page)
            left_panel = run_left_panel_scenario(page)
            right_panel = run_right_panel_resize_scenario(page)
            anchor_search = run_anchor_and_search_scenario(page, timeout_ms, strict_reentry_anchor)
            viewer_restore = run_viewer_restore_scenario(page, timeout_ms)
            inspector_reorder = run_inspector_reorder_scenario(page, timeout_ms)
            run_compare_export_scenario(page, timeout_ms)
            inspector_compare_over_cap_message = run_metadata_compare_cap_scenario(page, timeout_ms)
            check_gallery_links(browser, base_url, timeout_ms)
            check_folder_refresh(browser, base_url, timeout_ms)

            return SmokeResult(
                indexing_banner_seen=indexing_banner_seen,
                sidebar_resize_delta_px=left_panel.sidebar_resize_delta_px,
                left_collapsed_width_px=left_panel.left_collapsed_width_px,
                left_hotkey_reopen_width_px=left_panel.left_hotkey_reopen_width_px,
                right_resized_width_px=right_panel.right_resized_width_px,
                center_width_after_right_resize_px=right_panel.center_width_after_right_resize_px,
                anchor_before=anchor_search.anchor_before,
                anchor_restored=anchor_search.anchor_restored,
                anchor_settled=anchor_search.anchor_settled,
                anchor_reentry_exact=anchor_search.anchor_reentry_exact,
                search_visible_matches=anchor_search.search_visible_matches,
                viewer_restore_open_path=viewer_restore.open_path,
                viewer_restore_navigated_path=viewer_restore.navigated_path,
                viewer_restore_focused_path=viewer_restore.focused_path,
                inspector_default_order=inspector_reorder.inspector_default_order,
                inspector_reordered_order=inspector_reorder.inspector_reordered_order,
                inspector_reloaded_order=inspector_reorder.inspector_reloaded_order,
                inspector_compare_over_cap_message=inspector_compare_over_cap_message,
            )
        finally:
            context.close()
            browser.close()


def run_derived_metric_checks(base_url: str, timeout_ms: float) -> DerivedMetricSmokeResult:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1440, "height": 980})
        try:
            check_search_return(browser, base_url, timeout_ms)
            page = context.new_page()
            page.set_default_timeout(timeout_ms)
            page.goto(base_url, wait_until="domcontentloaded")
            return run_derived_metric_workflow(page, timeout_ms)
        finally:
            context.close()
            browser.close()


def run_backend_browse_filter_checks(
    base_url: str,
    timeout_ms: float,
    *,
    categorical_key: str,
    categorical_value: str,
    expected_paths: list[str],
) -> BackendBrowseFilterSmokeResult:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1440, "height": 980})
        try:
            page = context.new_page()
            page.set_default_timeout(timeout_ms)
            page.goto(base_url, wait_until="domcontentloaded")
            return run_backend_browse_filter_workflow(
                page,
                timeout_ms,
                categorical_key=categorical_key,
                categorical_value=categorical_value,
                expected_paths=expected_paths,
            )
        finally:
            context.close()
            browser.close()
