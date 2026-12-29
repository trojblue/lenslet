"""Grid jitter probe scenario."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import quote, urlencode

from scripts.browser.gui_jitter.grid_dom import (
    open_metrics_panel,
    read_metric_panel_keys,
    read_toolbar_counts,
    snapshot_grid,
    visible_grid_paths,
)
from scripts.browser.gui_jitter.grid_filters import exercise_filter_chips, exercise_page_retry
from scripts.browser.gui_jitter.grid_folders import exercise_folder_switch
from scripts.browser.gui_jitter.grid_hover_preview import exercise_hover_preview_continuity
from scripts.browser.gui_jitter.grid_image_column import check_column_review, choose_image_column, prepare_column_review
from scripts.browser.gui_jitter.grid_media_window import exercise_anchor_refill, exercise_grid_media_window
from scripts.browser.gui_jitter.grid_order import exercise_grid_order
from scripts.browser.gui_jitter.grid_sort import exercise_compound_order, exercise_review_order
from scripts.browser.gui_jitter.grid_preferences import exercise_grid_preferences
from scripts.browser.gui_jitter.grid_resize import exercise_grid_resize, exercise_picker_resize, exercise_thumbnail_resize
from scripts.browser.gui_jitter.grid_selection import (
    exercise_anchor_removal,
    exercise_filtered_viewer_paging,
    exercise_off_page_selection,
    exercise_queued_rating,
    exercise_similarity_comparison,
)
from scripts.browser.gui_jitter.grid_trace import (
    check_compare_during_search,
    browse_query_request_count,
    configure_browse_queries,
    install_browse_query_controller,
    read_filter_rating_counts,
    restore_compare_search,
    start_browse_frame_trace,
    stop_browse_frame_trace,
    wait_for_browse_query,
    wait_for_steady_count,
    wait_for_steady_presentation,
)
from scripts.browser.gui_jitter.fixtures import register_embedding_fixture
from scripts.browser.gui_jitter.shared import (
    ProbeResult,
    set_local_storage,
    state_delta,
    wait_for_grid,
)
from scripts.browser.gui_jitter.sprint6_evidence import (
    exercise_sprint6_browse_media,
    exercise_sprint6_ranking,
)
from scripts.smoke_harness import SmokeFailure, import_playwright

SORT_PANEL_SELECTOR = '.dropdown-panel[aria-label="Sort by"]'
NON_METRIC_SORT_OPTIONS = {"Date added", "Filename", "Table order", "Star rating", "Random", "Multiple fields…"}


class GridProbeFailure(SmokeFailure):
    """Grid failure carrying bounded scenario evidence for JSON output."""

    def __init__(self, message: str, evidence: dict[str, Any]) -> None:
        super().__init__(message)
        self.evidence = evidence


@dataclass(frozen=True, slots=True)
class GridProbeConfig:
    base_url: str
    max_delta_px: float
    browser_timeout_ms: float
    expected_metric_key: str | None = None
    forbidden_metric_keys: tuple[str, ...] = ()
    metric_filter_min: float | None = None
    metric_filter_max: float | None = None
    fixture_profile: str = "default"
    generated_fixture: bool = False

    @property
    def uses_metric_filter(self) -> bool:
        return self.metric_filter_min is not None or self.metric_filter_max is not None


@dataclass(slots=True)
class GridProbeSnapshots:
    warmup_filters_active: dict[str, Any]
    builtin_initial: dict[str, Any]
    filters_active: dict[str, Any]
    filters_cleared: dict[str, Any]
    metric_mode: dict[str, Any]
    builtin_restored: dict[str, Any]
    metric_sort_label: str
    metric_sort_labels: list[str] = field(default_factory=list)
    metric_panel_keys: list[str] = field(default_factory=list)
    metric_desc_visible_paths: list[str] = field(default_factory=list)
    metric_asc_visible_paths: list[str] = field(default_factory=list)
    baseline_counts: dict[str, Any] | None = None
    filtered_counts: dict[str, Any] | None = None
    continuity: dict[str, Any] = field(default_factory=dict)
    top_rail: dict[str, Any] = field(default_factory=dict)


def ensure_sort_trigger(page: Any, browser_timeout_ms: float) -> Any:
    del browser_timeout_ms
    trigger = page.locator('button[aria-label^="Sort by "]').first
    if trigger.count() == 0:
        raise SmokeFailure("Sort dropdown trigger is missing.")
    if trigger.is_disabled():
        raise SmokeFailure("Sort dropdown trigger is disabled.")
    return trigger


def open_sort_panel(page: Any, browser_timeout_ms: float) -> tuple[Any, Any]:
    trigger = ensure_sort_trigger(page, browser_timeout_ms)
    trigger.click()
    page.wait_for_selector(SORT_PANEL_SELECTOR, timeout=browser_timeout_ms)
    return trigger, page.locator(SORT_PANEL_SELECTOR).first


def list_metric_sort_labels(page: Any, browser_timeout_ms: float) -> list[str]:
    trigger, panel = open_sort_panel(page, browser_timeout_ms)
    option_labels = [label.strip() for label in panel.locator("button.dropdown-item").all_inner_texts()]
    metric_labels = [label for label in option_labels if label and label not in NON_METRIC_SORT_OPTIONS]
    trigger.click()
    return metric_labels


def set_json_storage(page: Any, payload: dict[str, Any]) -> None:
    serialized: dict[str, str | None] = {}
    for key, value in payload.items():
        if value is None:
            serialized[key] = None
        elif isinstance(value, str):
            serialized[key] = value
        else:
            serialized[key] = json.dumps(value)
    set_local_storage(page, serialized)


def reload_with_state(page: Any, payload: dict[str, Any], browser_timeout_ms: float) -> None:
    set_json_storage(page, payload)
    page.reload(wait_until="domcontentloaded")
    wait_for_grid(page, browser_timeout_ms)


def wait_for_sort_state(page: Any, label: str, direction: str, browser_timeout_ms: float) -> None:
    page.wait_for_function(
        """(expected) => {
          const trigger = document.querySelector('button[aria-label^="Sort by "]');
          const direction = document.querySelector('button[aria-label="Toggle sort direction"]');
          return trigger instanceof HTMLButtonElement
            && direction instanceof HTMLButtonElement
            && (trigger.textContent || '').trim() === expected.label
            && direction.dataset.sortDirection === expected.direction
            && direction.title === expected.directionTitle;
        }""",
        arg={
            "label": label,
            "direction": direction,
            "directionTitle": f"Sort {'ascending' if direction == 'desc' else 'descending'}",
        },
        timeout=browser_timeout_ms,
    )


def wait_for_count_change(page: Any, previous_label: str, browser_timeout_ms: float) -> None:
    page.wait_for_function(
        """(baselineLabel) => {
          const node = document.querySelector('.toolbar-count');
          if (!(node instanceof HTMLElement)) return false;
          const label = (node.textContent || '').trim();
          return label.includes('/') || label !== baselineLabel;
        }""",
        arg=previous_label,
        timeout=browser_timeout_ms,
    )


def wait_for_metric_rail(page: Any, *, active: bool, browser_timeout_ms: float) -> None:
    page.wait_for_function(
        """(expectedActive) => {
          const rail = document.querySelector('[data-metric-rail-slot]');
          if (!(rail instanceof HTMLElement)) return false;
          const isActive = rail.getAttribute('data-metric-rail-active') === 'true';
          return isActive === expectedActive;
        }""",
        arg=active,
        timeout=browser_timeout_ms,
    )


def select_sort_option(page: Any, label: str, browser_timeout_ms: float) -> None:
    _, panel = open_sort_panel(page, browser_timeout_ms)
    option = panel.locator("button.dropdown-item", has_text=label).first
    if option.count() == 0:
        available = panel.locator("button.dropdown-item").all_inner_texts()
        raise SmokeFailure(f"Sort option '{label}' not found. Available options: {available}")
    option.click()


def wait_for_filters_band(page: Any, *, hidden: bool, browser_timeout_ms: float) -> None:
    page.wait_for_function(
        """(expectedHidden) => {
          const stack = document.querySelector('[data-grid-top-stack]');
          if (!(stack instanceof HTMLElement)) return false;
          const filterCount = Number(stack.getAttribute('data-filter-count') || 0);
          return (filterCount === 0) === expectedHidden;
        }""",
        arg=hidden,
        timeout=browser_timeout_ms,
    )


def enable_unrated_filter(
    page: Any,
    *,
    browser_timeout_ms: float,
    playwright_error: type[BaseException],
) -> None:
    filters_button = page.locator('button[title="Filters"]').first
    filters_button.click()
    page.wait_for_selector('[role="dialog"][aria-label="Filters"]', timeout=browser_timeout_ms)
    page.locator('[role="dialog"][aria-label="Filters"] button:has-text("Unrated")').first.click()
    try:
        filters_button.click()
    except playwright_error as exc:
        raise SmokeFailure("Failed to close filters dialog after enabling Unrated filter.") from exc
    wait_for_filters_band(page, hidden=False, browser_timeout_ms=browser_timeout_ms)


def clear_unrated_filter(page: Any, browser_timeout_ms: float) -> None:
    page.locator('[data-grid-top-rail] button[aria-label^="Clear filter "]').click()
    wait_for_filters_band(page, hidden=True, browser_timeout_ms=browser_timeout_ms)


def base_grid_payload() -> dict[str, Any]:
    return {
        "sortSpec": {"kind": "builtin", "key": "added", "dir": "desc"},
        "sortKey": "added",
        "sortDir": "desc",
        "selectedMetric": None,
        "filterAst": {"and": []},
        "starFilters": [],
    }


def verify_metric_options(config: GridProbeConfig, sort_labels: list[str], panel_keys: list[str]) -> str:
    if not sort_labels:
        raise SmokeFailure("No metric sort options found in the sort menu.")
    expected = config.expected_metric_key
    if expected and expected not in sort_labels:
        raise SmokeFailure(
            f"Expected metric sort option '{expected}' not found. Available metric options: {sort_labels}"
        )
    forbidden_sort = [key for key in config.forbidden_metric_keys if key in sort_labels]
    if forbidden_sort:
        raise SmokeFailure(f"Forbidden metric sort options found: {forbidden_sort}")
    if expected and expected not in panel_keys:
        raise SmokeFailure(
            f"Expected metric filter option '{expected}' not found. Available metric filters: {panel_keys}"
        )
    forbidden_panel = [key for key in config.forbidden_metric_keys if key in panel_keys]
    if forbidden_panel:
        raise SmokeFailure(f"Forbidden metric filter options found: {forbidden_panel}")
    return expected or sort_labels[0]


def exercise_top_rail(
    page: Any,
    config: GridProbeConfig,
) -> dict[str, Any]:
    long_value = "a-very-long-filter-value-used-to-prove-horizontal-overflow"
    filters = {
        "and": [
            {"nameContains": {"value": long_value}},
            {"notesContains": {"value": f"notes-{long_value}"}},
            {"urlContains": {"value": f"url-{long_value}"}},
            {"widthCompare": {"op": ">=", "value": 48}},
            {"heightCompare": {"op": "<=", "value": 32}},
        ]
    }
    query = urlencode({"filters": json.dumps(filters, separators=(",", ":"))})
    page.set_viewport_size({"width": 390, "height": 844})
    page.goto(f"{config.base_url}?{query}", wait_until="domcontentloaded")
    page.wait_for_selector('[data-grid-top-rail]', timeout=config.browser_timeout_ms)
    page.wait_for_function(
        """() => Number(document.querySelector('[data-grid-top-stack]')
          ?.getAttribute('data-filter-count') || 0) >= 5""",
        timeout=config.browser_timeout_ms,
    )
    active = snapshot_grid(page)
    clear_button = page.locator('[data-grid-top-stack] button:has-text("Clear all")').first
    last_chip = page.locator('[data-grid-top-rail] .filter-chip').last
    last_chip.focus()
    page.wait_for_function(
        """() => {
          const rail = document.querySelector('[data-grid-top-rail]');
          const active = document.activeElement;
          if (!(rail instanceof HTMLElement) || !(active instanceof HTMLElement)) return false;
          const railRect = rail.getBoundingClientRect();
          const activeRect = active.getBoundingClientRect();
          return rail.scrollLeft > 0
            && activeRect.left >= railRect.left - 1
            && activeRect.right <= railRect.right + 1;
        }""",
        timeout=config.browser_timeout_ms,
    )
    focused = snapshot_grid(page)
    if not clear_button.evaluate("""button => {
      const controls = button.parentElement;
      const rail = controls.querySelector('[data-grid-top-rail]').getBoundingClientRect();
      const box = button.getBoundingClientRect();
      return box.left >= rail.right && box.right <= controls.getBoundingClientRect().right;
    }"""):
        raise SmokeFailure("Clear all was clipped or covered the scrolled filter chips")
    cdp_session = page.context.new_cdp_session(page)
    cdp_session.send(
        "Emulation.setDeviceMetricsOverride",
        {
            "width": 390,
            "height": 844,
            "deviceScaleFactor": 1.1,
            "mobile": False,
        },
    )
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.locator('button[aria-label="Dismiss browser zoom warning"]').wait_for(
        state="visible",
        timeout=config.browser_timeout_ms,
    )
    status_introduced = snapshot_grid(page)
    clear_button.click()
    wait_for_filters_band(page, hidden=True, browser_timeout_ms=config.browser_timeout_ms)
    cleared = snapshot_grid(page)

    wait_for_grid(page, config.browser_timeout_ms)
    selected_cell = page.locator('[role="gridcell"][id^="cell-"]').first
    selected_cell.click()
    page.route(
        "**/file?*",
        lambda route: route.fulfill(
            status=503,
            json={"detail": "forced download failure for top-rail evidence"},
        ),
    )
    selected_cell.click(button="right")
    page.get_by_role("menuitem", name="Download original", exact=True).click()
    page.wait_for_selector('[data-grid-top-action]', timeout=config.browser_timeout_ms)
    action = snapshot_grid(page)
    page.locator('[data-grid-top-action] button[aria-label="Dismiss action status"]').click()
    page.wait_for_selector(
        '[data-grid-top-action]',
        state="detached",
        timeout=config.browser_timeout_ms,
    )
    action_cleared = snapshot_grid(page)
    page.unroute("**/file?*")

    selected_cell.click()
    selected_cell.click(button="right")
    find_similar = page.get_by_role("menuitem", name="Find similar").first
    find_similar.wait_for(state="visible", timeout=config.browser_timeout_ms)
    page.wait_for_function(
        """() => !Array.from(document.querySelectorAll('button'))
          .find(button => (button.textContent || '').trim() === 'Find similar')?.disabled""",
        timeout=config.browser_timeout_ms,
    )
    find_similar.click()
    modal = page.get_by_role("dialog", name="Find similar").first
    modal.wait_for(state="visible", timeout=config.browser_timeout_ms)
    modal.get_by_role("button", name="Find similar").click()
    page.wait_for_selector('[data-grid-top-rail] button:has-text("Exit similarity")', timeout=config.browser_timeout_ms)
    similarity = snapshot_grid(page)
    exit_button = page.locator('[data-grid-top-rail] button:has-text("Exit similarity")').first
    exit_button.focus()
    exit_button.evaluate("node => node.scrollIntoView({ block: 'nearest', inline: 'end' })")
    exit_button.click()
    page.wait_for_selector(
        '[data-grid-top-rail] button:has-text("Exit similarity")',
        state="detached",
        timeout=config.browser_timeout_ms,
    )
    similarity_cleared = snapshot_grid(page)
    # Detaching resets the device scale and removes the zoom warning.
    status_visible = page.locator('.grid-top-status-list').is_visible()
    cdp_session.detach()

    return {
        "active": active,
        "focused": focused,
        "status_introduced": status_introduced,
        "cleared": cleared,
        "action": action,
        "action_cleared": action_cleared,
        "similarity": similarity,
        "similarity_cleared": similarity_cleared,
        "status_visible": status_visible,
    }


def apply_metric_filter_if_requested(
    page: Any,
    config: GridProbeConfig,
    *,
    metric_key: str,
    base_payload: dict[str, Any],
    baseline_counts: dict[str, Any] | None,
) -> dict[str, Any] | None:
    if not config.uses_metric_filter:
        return None
    reload_with_state(
        page,
        {
            **base_payload,
            "selectedMetric": metric_key,
            "filterAst": {
                "and": [
                    {
                        "metricRange": {
                            "key": metric_key,
                            "min": config.metric_filter_min if config.metric_filter_min is not None else -1e308,
                            "max": config.metric_filter_max if config.metric_filter_max is not None else 1e308,
                        }
                    }
                ]
            },
        },
        config.browser_timeout_ms,
    )
    if baseline_counts is not None:
        wait_for_count_change(page, baseline_counts["label"], config.browser_timeout_ms)
    return read_toolbar_counts(page)


def exercise_atomic_browse_continuity(
    page: Any,
    config: GridProbeConfig,
    metric_sort_label: str,
) -> dict[str, Any]:
    timeout_ms = config.browser_timeout_ms
    install_browse_query_controller(page)
    wait_for_steady_presentation(page, timeout_ms)
    baseline_counts = read_toolbar_counts(page)

    selected_path = visible_grid_paths(page, limit=1)[0]
    first_cell = page.locator(f'[id="cell-{quote(selected_path, safe="")}"]')
    first_cell.click()
    page.locator(f'[id="cell-{quote(selected_path, safe="")}"][aria-selected="true"]').wait_for(timeout=timeout_ms)
    five_star = page.locator('.app-right-panel button[aria-label="5 stars"]').first
    five_star.wait_for(state="visible", timeout=timeout_ms)

    slow_sort_request_count = browse_query_request_count(page)
    configure_browse_queries(page, nextDelayMs=1_100)
    start_browse_frame_trace(page)
    select_sort_option(page, metric_sort_label, timeout_ms)
    wait_for_browse_query(page, slow_sort_request_count, timeout_ms)
    page.wait_for_function(
        """() => document.querySelector('[role="grid"][aria-label="Gallery"]')
          ?.getAttribute('data-grid-presentation-phase') === 'grace'""",
        timeout=timeout_ms,
    )
    exercise_queued_rating(page, five_star, timeout_ms)
    wait_for_sort_state(page, metric_sort_label, "asc", timeout_ms)
    wait_for_steady_presentation(page, timeout_ms)
    wait_for_metric_rail(page, active=True, browser_timeout_ms=timeout_ms)
    slow_sort_frames = stop_browse_frame_trace(page)

    fast_sort_request_count = browse_query_request_count(page)
    configure_browse_queries(page, nextDelayMs=350)
    start_browse_frame_trace(page)
    page.locator('button[aria-label="Toggle sort direction"]').first.click()
    wait_for_browse_query(page, fast_sort_request_count, timeout_ms)
    wait_for_sort_state(page, metric_sort_label, "desc", timeout_ms)
    wait_for_steady_presentation(page, timeout_ms)
    fast_sort_frames = stop_browse_frame_trace(page)

    filters_button = page.locator('button[title="Filters"]').first
    filters_button.click()
    filter_dialog = page.locator('[role="dialog"][aria-label="Filters"]').first
    filter_dialog.wait_for(state="visible", timeout=timeout_ms)
    rating_counts_before = read_filter_rating_counts(page)
    filter_request_count = browse_query_request_count(page)
    configure_browse_queries(page, nextDelayMs=450)
    start_browse_frame_trace(page)
    filter_dialog.locator('button.dropdown-item', has_text="Unrated").first.click()
    wait_for_browse_query(page, filter_request_count, timeout_ms)
    wait_for_steady_count(page, baseline_counts["current"] - 1, timeout_ms)
    filter_frames = stop_browse_frame_trace(page)
    filtered_counts = read_toolbar_counts(page)
    rating_counts_after = read_filter_rating_counts(page)

    slow_filter_request_count = browse_query_request_count(page)
    configure_browse_queries(page, nextDelayMs=1_100)
    start_browse_frame_trace(page)
    filter_dialog.locator('button.dropdown-item').nth(1).click()
    wait_for_browse_query(page, slow_filter_request_count, timeout_ms)
    wait_for_steady_count(page, baseline_counts["current"] - 1, timeout_ms)
    slow_filter_frames = stop_browse_frame_trace(page)

    clear_request_count = browse_query_request_count(page)
    filter_dialog.locator('button.dropdown-item').nth(1).click()
    wait_for_browse_query(page, clear_request_count, timeout_ms)
    wait_for_steady_count(page, baseline_counts["current"] - 1, timeout_ms)
    clear_request_count = browse_query_request_count(page)
    filter_dialog.locator('button.dropdown-item', has_text="Unrated").first.click()
    wait_for_browse_query(page, clear_request_count, timeout_ms)
    wait_for_steady_count(page, baseline_counts["current"], timeout_ms)
    filters_button.click()

    select_sort_option(page, "Date added", timeout_ms)
    wait_for_sort_state(page, "Date added", "desc", timeout_ms)
    wait_for_steady_presentation(page, timeout_ms)
    # Unrated cleared the selection. Reversing the order puts the original
    # photo at the far end, outside the rows mounted by the virtualizer.
    page.get_by_role("grid", name="Gallery").evaluate("grid => { grid.scrollTop = grid.scrollHeight }")
    first_cell.locator('img[data-thumbnail-reveal="decoded"]').wait_for(timeout=timeout_ms)
    first_cell.click()
    search = page.get_by_label("Search filename, tags, notes").first

    matching_term = selected_path.rsplit("/", 1)[-1].split(".", 1)[0]
    matching_request_count = browse_query_request_count(page)
    configure_browse_queries(page, textDelays={matching_term: 1_100})
    start_browse_frame_trace(page)
    search.fill(matching_term)
    wait_for_browse_query(page, matching_request_count, timeout_ms)
    wait_for_steady_presentation(page, timeout_ms)
    page.wait_for_function(
        """expectedPath => {
          const shell = document.querySelector('[data-browse-shell]');
          const selected = JSON.parse(shell?.getAttribute('data-selected-paths') || '[]');
          return selected.includes(expectedPath)
            && document.querySelector('[data-inspector-panel]')
              ?.getAttribute('data-inspector-path') === expectedPath;
        }""",
        arg=selected_path,
        timeout=timeout_ms,
    )
    matching_search_frames = stop_browse_frame_trace(page)
    search.fill("")
    wait_for_steady_count(page, baseline_counts["current"], timeout_ms)

    excluding_request_count = browse_query_request_count(page)
    configure_browse_queries(page, textDelays={"no-terminal-match": 1_100})
    start_browse_frame_trace(page)
    search.fill("no-terminal-match")
    wait_for_browse_query(page, excluding_request_count, timeout_ms)
    page.wait_for_function(
        """() => {
          const gridState = document.querySelector('[data-grid-state]')
            ?.getAttribute('data-grid-state');
          const shell = document.querySelector('[data-browse-shell]');
          const selected = JSON.parse(shell?.getAttribute('data-selected-paths') || '[]');
          return gridState === 'empty' && selected.length === 0;
        }""",
        timeout=timeout_ms,
    )
    empty_frames = stop_browse_frame_trace(page)
    configure_browse_queries(page, textDelays={})
    search.fill("")
    wait_for_steady_count(page, baseline_counts["current"], timeout_ms)

    configure_browse_queries(
        page,
        textDelays={"sample_00": 900, "quick_0": 650, "sample_010": 100},
    )
    rapid_request_count = browse_query_request_count(page)
    start_browse_frame_trace(page)
    for expected_count, term in enumerate(("sample_00", "quick_0", "sample_010"), start=1):
        search.fill(term)
        wait_for_browse_query(page, rapid_request_count + expected_count - 1, timeout_ms)
    page.wait_for_function(
        """() => {
          const grid = document.querySelector('[role="grid"][aria-label="Gallery"]');
          const paths = Array.from(grid?.querySelectorAll('[role="gridcell"][id^="cell-"]') || [])
            .map(cell => decodeURIComponent(cell.id.slice(5)));
          return grid?.getAttribute('data-grid-presentation-phase') === 'steady'
            && paths.length > 0
            && paths.every(path => path.includes('sample_010'));
        }""",
        timeout=timeout_ms,
    )
    page.wait_for_timeout(1_000)
    rapid_frames = stop_browse_frame_trace(page)
    configure_browse_queries(page, textDelays={})
    search.fill("")
    wait_for_steady_count(page, baseline_counts["current"], timeout_ms)

    configure_browse_queries(page, errorText="forced-error")
    start_browse_frame_trace(page)
    search.fill("forced-error")
    page.wait_for_function(
        """() => document.querySelector('[data-grid-state]')
          ?.getAttribute('data-grid-state') === 'failed'""",
        timeout=timeout_ms,
    )
    error_frames = stop_browse_frame_trace(page)
    configure_browse_queries(page, errorText=None)
    search.fill("")
    wait_for_steady_count(page, baseline_counts["current"], timeout_ms)

    sample_ids = page.locator('[role="gridcell"][id^="cell-"]').evaluate_all(
        """nodes => nodes
          .map(node => node.id)
          .filter(id => id.includes('sample_0'))
          .slice(0, 2)"""
    )
    if not isinstance(sample_ids, list) or len(sample_ids) < 2:
        raise SmokeFailure("Compare continuity probe could not find two sample images.")
    page.locator(f'[id="{sample_ids[0]}"]').click()
    page.locator(f'[id="{sample_ids[1]}"]').click(modifiers=["Control"])
    compare_button = page.get_by_role("button", name="Compare selection", exact=True)
    compare_button.wait_for(state="visible", timeout=timeout_ms)
    page.wait_for_function(
        """() => document.querySelector('button[aria-label="Compare selection"]')?.disabled === false""",
        timeout=timeout_ms,
    )
    check_compare_during_search(page, search, compare_button, timeout_ms)
    restore_compare_search(page, compare_button, "sample_0", timeout_ms)
    wait_for_steady_presentation(page, timeout_ms)
    page.wait_for_timeout(100)
    compare_frames = stop_browse_frame_trace(page)
    page.get_by_role("button", name="Back to grid").first.click()
    page.wait_for_selector(
        '[role="dialog"][aria-label="Compare images"]',
        state="detached",
        timeout=timeout_ms,
    )

    page.wait_for_function(
        """() => document.querySelector('button[aria-label="Compare selection"]')?.disabled === false""",
        timeout=timeout_ms,
    )
    restore_compare_search(page, compare_button, "no-compare-terminal-match", timeout_ms)
    page.wait_for_function(
        """() => {
          const gridState = document.querySelector('[data-grid-state]')
            ?.getAttribute('data-grid-state');
          const compareOpen = Boolean(
            document.querySelector('[role="dialog"][aria-label="Compare images"]')
          );
          return gridState === 'empty' && !compareOpen;
        }""",
        timeout=timeout_ms,
    )
    wait_for_steady_presentation(page, timeout_ms)
    excluding_compare_frames = stop_browse_frame_trace(page)
    configure_browse_queries(page, textDelays={})
    search.fill("")
    wait_for_steady_count(page, baseline_counts["current"], timeout_ms)

    scope_request_count = browse_query_request_count(page)
    configure_browse_queries(page, pathDelays={"/scope_a": 450})
    start_browse_frame_trace(page)
    page.evaluate("() => { window.location.hash = '#/scope_a'; }")
    wait_for_steady_count(page, 2, timeout_ms)
    folder_change_frames = stop_browse_frame_trace(page)
    if browse_query_request_count(page) != scope_request_count + 1:
        requests = page.evaluate("n => window.__lensletBrowseQueryController.requests.slice(n)", scope_request_count)
        raise SmokeFailure(f"A folder switch should issue one browse query. Observed {requests!r}")
    page.evaluate("() => { window.location.hash = '#/'; }")
    wait_for_steady_count(page, baseline_counts["current"], timeout_ms)
    configure_browse_queries(page, pathDelays={})

    review = prepare_column_review(page, timeout_ms)
    page.locator('[role="gridcell"][id^="cell-"]').first.click()
    five_star.wait_for(state="visible", timeout=timeout_ms)
    settings_button = page.get_by_label("Settings").first
    settings_button.click()
    source_trigger = page.get_by_role("dialog", name="Settings").get_by_label("Image column")
    source_trigger.wait_for(state="visible", timeout=timeout_ms)
    if not source_trigger.evaluate("""el =>
        document.getElementById(el.getAttribute('aria-describedby'))?.innerText.includes('everyone')"""):
        raise SmokeFailure("The image column picker did not explain the impact on other people.")
    current_source = source_trigger.get_attribute("title")
    next_source = "source_alt" if current_source != "source_alt" else "source"
    source_request_count = browse_query_request_count(page)
    # Cover both the silent interval after a hard reset and the delayed status.
    configure_browse_queries(page, pathDelays={"/": 1200})
    start_browse_frame_trace(page)
    page.wait_for_timeout(50)
    source_trigger.click()
    source_panel = page.locator(
        '.dropdown-panel[aria-label="Image column"]'
    ).first
    source_panel.wait_for(state="visible", timeout=timeout_ms)
    option = source_panel.get_by_role("option", name=next_source, exact=True)
    switch_frames = choose_image_column(page, option, timeout_ms)
    wait_for_browse_query(page, source_request_count, timeout_ms)
    active_source = page.evaluate(
        """async () => {
          const response = await fetch('/table/source-columns');
          return (await response.json()).current;
        }"""
    )
    if active_source != next_source:
        raise SmokeFailure(
            f"Source reset selected {next_source!r}, but backend reported {active_source!r}."
        )
    wait_for_steady_count(page, baseline_counts["current"], timeout_ms)
    source_reset_frames = stop_browse_frame_trace(page)
    configure_browse_queries(page, pathDelays={})
    column_review = check_column_review(*review)
    column_review["switch_frames"] = switch_frames

    return {
        "baseline_counts": baseline_counts,
        "selected_path": selected_path,
        "rating_counts_before_filter": rating_counts_before,
        "rating_counts_after_filter": rating_counts_after,
        "filtered_counts": filtered_counts,
        "fast_filter_frames": filter_frames,
        "slow_filter_frames": slow_filter_frames,
        "fast_sort_frames": fast_sort_frames,
        "slow_sort_frames": slow_sort_frames,
        "rapid_frames": rapid_frames,
        "matching_search_frames": matching_search_frames,
        "compare_frames": compare_frames,
        "compare_excluding_frames": excluding_compare_frames,
        "empty_frames": empty_frames,
        "error_frames": error_frames,
        "folder_change_frames": folder_change_frames,
        "source_reset_frames": source_reset_frames,
        "column_review": column_review,
        "active_source": active_source,
    }


def exercise_grid_probe(
    page: Any,
    config: GridProbeConfig,
    playwright_error: type[BaseException],
) -> GridProbeSnapshots:
    page.goto(config.base_url, wait_until="domcontentloaded")
    wait_for_grid(page, config.browser_timeout_ms)
    payload = base_grid_payload()
    reload_with_state(page, payload, config.browser_timeout_ms)
    baseline_counts = read_toolbar_counts(page)

    enable_unrated_filter(page, browser_timeout_ms=config.browser_timeout_ms, playwright_error=playwright_error)
    warmup_filters_active = snapshot_grid(page)
    clear_unrated_filter(page, config.browser_timeout_ms)
    builtin_initial = snapshot_grid(page)

    enable_unrated_filter(page, browser_timeout_ms=config.browser_timeout_ms, playwright_error=playwright_error)
    filters_active = snapshot_grid(page)
    clear_unrated_filter(page, config.browser_timeout_ms)
    filters_cleared = snapshot_grid(page)

    sort_labels = list_metric_sort_labels(page, config.browser_timeout_ms)
    open_metrics_panel(page, config.browser_timeout_ms)
    panel_keys = read_metric_panel_keys(page)
    metric_sort_label = verify_metric_options(config, sort_labels, panel_keys)

    select_sort_option(page, metric_sort_label, config.browser_timeout_ms)
    wait_for_metric_rail(page, active=True, browser_timeout_ms=config.browser_timeout_ms)
    wait_for_sort_state(page, metric_sort_label, "desc", config.browser_timeout_ms)
    metric_mode = snapshot_grid(page)
    metric_desc_visible_paths = visible_grid_paths(page)

    page.locator('button[aria-label="Toggle sort direction"]').first.click()
    wait_for_sort_state(page, metric_sort_label, "asc", config.browser_timeout_ms)
    page.wait_for_timeout(150)
    metric_asc_visible_paths = visible_grid_paths(page)

    select_sort_option(page, "Date added", config.browser_timeout_ms)
    wait_for_sort_state(page, "Date added", "asc", config.browser_timeout_ms)
    wait_for_metric_rail(page, active=False, browser_timeout_ms=config.browser_timeout_ms)
    builtin_restored = snapshot_grid(page)

    continuity_sort_label = next(
        (label for label in sort_labels if label != metric_sort_label),
        metric_sort_label,
    )
    continuity = exercise_atomic_browse_continuity(page, config, continuity_sort_label)
    filtered_counts = apply_metric_filter_if_requested(
        page,
        config,
        metric_key=config.expected_metric_key or metric_sort_label,
        base_payload=payload,
        baseline_counts=baseline_counts,
    )
    top_rail = exercise_top_rail(page, config)
    return GridProbeSnapshots(
        warmup_filters_active=warmup_filters_active,
        builtin_initial=builtin_initial,
        filters_active=filters_active,
        filters_cleared=filters_cleared,
        metric_mode=metric_mode,
        builtin_restored=builtin_restored,
        metric_sort_label=metric_sort_label,
        metric_sort_labels=sort_labels,
        metric_panel_keys=panel_keys,
        metric_desc_visible_paths=metric_desc_visible_paths,
        metric_asc_visible_paths=metric_asc_visible_paths,
        baseline_counts=baseline_counts,
        filtered_counts=filtered_counts,
        continuity=continuity,
        top_rail=top_rail,
    )


def grid_top_stack_deltas(snapshots: GridProbeSnapshots) -> dict[str, float]:
    return {
        "warmup_to_filters_top_stack_delta": state_delta(
            snapshots.warmup_filters_active,
            snapshots.filters_active,
            "topStackHeight",
        ),
        "baseline_to_restored_top_stack_delta": state_delta(
            snapshots.builtin_initial,
            snapshots.filters_cleared,
            "topStackHeight",
        ),
        "warmup_to_filters_top_rail_delta": state_delta(
            snapshots.warmup_filters_active,
            snapshots.filters_active,
            "topRailHeight",
        ),
        "baseline_to_restored_top_rail_delta": state_delta(
            snapshots.builtin_initial,
            snapshots.filters_cleared,
            "topRailHeight",
        ),
        "baseline_to_filters_grid_body_top_delta": state_delta(
            snapshots.builtin_initial,
            snapshots.filters_active,
            "gridBodyTop",
        ),
        "baseline_to_restored_grid_body_top_delta": state_delta(
            snapshots.builtin_initial,
            snapshots.filters_cleared,
            "gridBodyTop",
        ),
    }


def grid_width_deltas(snapshots: GridProbeSnapshots) -> dict[str, float]:
    return {
        "metric_to_restored_body_width_delta": state_delta(
            snapshots.metric_mode,
            snapshots.builtin_restored,
            "gridBodyWidth",
        ),
        "metric_to_restored_first_cell_left_delta": state_delta(
            snapshots.metric_mode,
            snapshots.builtin_restored,
            "firstCellLeft",
        ),
        "metric_to_restored_first_cell_width_delta": state_delta(
            snapshots.metric_mode,
            snapshots.builtin_restored,
            "firstCellWidth",
        ),
        "metric_to_restored_rail_width_delta": state_delta(
            snapshots.metric_mode,
            snapshots.builtin_restored,
            "metricRailWidth",
        ),
    }


def snapshot_mount_violations(snapshots: dict[str, dict[str, Any]]) -> list[str]:
    violations: list[str] = []
    for name, snapshot in snapshots.items():
        if bool(snapshot.get("scrollRootUsesHiddenScrollbar")):
            violations.append(f"{name}: expected scroll root to avoid scrollbar-hidden mode")
        if snapshot.get("metricRailWidth") is None:
            violations.append(f"{name}: missing metric rail slot width measurement")
        if snapshot.get("topRailHeight") is None:
            violations.append(f"{name}: missing top rail measurement")
        has_context = snapshot.get("railHasContent")
        height = snapshot.get("topStackHeight")
        if has_context:
            if snapshot.get("topRailTabIndex") != 0:
                violations.append(f"{name}: filter and status rail is not keyboard reachable")
            if not snapshot.get("railAtFoot") or height not in (36, 44):
                violations.append(f"{name}: expected one compact line at the foot of the gallery")
        elif height != 0 or snapshot.get("topRailTabIndex") != -1:
            violations.append(f"{name}: empty filter and status rail occupies space or a tab stop")
        if snapshot.get("topRailAriaLabel") != "Gallery filters and status":
            violations.append(f"{name}: context rail is missing its accessible label")
    return violations


def grid_state_violations(snapshots: GridProbeSnapshots) -> list[str]:
    violations: list[str] = []
    if snapshots.metric_mode.get("metricRailActive") is not True:
        violations.append("metric_mode: metric rail did not activate after requesting metric sort")
    if snapshots.metric_mode.get("sortLabel") != snapshots.metric_sort_label:
        violations.append(f"metric_mode: expected active metric sort {snapshots.metric_sort_label}")
    if snapshots.builtin_restored.get("sortLabel") != "Date added":
        violations.append("builtin_restored: expected active sort to return to Date added")
    if (
        snapshots.metric_desc_visible_paths
        and snapshots.metric_asc_visible_paths
        and snapshots.metric_desc_visible_paths == snapshots.metric_asc_visible_paths
    ):
        violations.append("metric sort direction toggle did not reorder visible items")
    if snapshots.baseline_counts is not None and snapshots.filtered_counts is not None:
        if snapshots.filtered_counts["current"] >= snapshots.baseline_counts["current"]:
            violations.append(
                "metric range filter did not reduce the visible item count "
                f"({snapshots.filtered_counts['label']} vs {snapshots.baseline_counts['label']})"
            )
        if snapshots.filtered_counts["current"] >= snapshots.filtered_counts["total"]:
            violations.append(
                "metric range filter did not produce a filtered count label "
                f"({snapshots.filtered_counts['label']})"
            )
    top_rail = snapshots.top_rail
    if top_rail:
        active = top_rail["active"]
        focused = top_rail["focused"]
        rail_states = [
            active,
            focused,
            top_rail["status_introduced"],
            top_rail["cleared"],
            top_rail["action"],
            top_rail["action_cleared"],
            top_rail["similarity"],
            top_rail["similarity_cleared"],
        ]
        if float(active.get("topRailScrollWidth") or 0) <= float(active.get("topRailClientWidth") or 0):
            violations.append("narrow long-filter rail did not create intentional horizontal overflow")
        if float(focused.get("topRailScrollLeft") or 0) <= 0:
            violations.append("keyboard-focused off-screen rail action did not scroll into view")
        if not top_rail.get("status_visible"):
            violations.append("top rail status fixture was not visible")
        if not top_rail["status_introduced"].get("contextItemVisible"):
            violations.append("newly introduced top-rail status stayed outside the viewport")
        if float(top_rail["status_introduced"].get("topRailScrollLeft") or 0) != 0:
            violations.append("newly introduced top-rail status did not reset the scrolled rail")
        if not top_rail["similarity"].get("contextItemVisible"):
            violations.append("newly introduced top-rail context stayed outside the viewport")
        if not top_rail["action"].get("actionItemVisible"):
            violations.append("newly introduced action feedback stayed outside the viewport")
        if not top_rail["similarity"].get("similarityItemVisible"):
            violations.append("newly introduced similarity context stayed outside the viewport")
        if any(snapshot.get("topStackHeight") != rail_states[0].get("topStackHeight") for snapshot in rail_states[1:]):
            violations.append("filter/status/similarity transitions changed top-stack height")
        if any(snapshot.get("gridBodyTop") != rail_states[0].get("gridBodyTop") for snapshot in rail_states[1:]):
            violations.append("filter/status/similarity transitions moved the grid body")
    return violations


def _phase_frames(frames: list[dict[str, Any]], phase: str) -> list[dict[str, Any]]:
    return [frame for frame in frames if frame.get("phase") == phase]


def _false_zero_frames(frames: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        frame
        for frame in frames
        if frame.get("countLabel") in {"0 items", "0 / 0 items"}
        or "Filtered: 0" in frame.get("filteredLabels", [])
    ]


def _transition_identity_violations(
    name: str,
    frames: list[dict[str, Any]],
) -> list[str]:
    violations: list[str] = []
    pending_indexes = [
        index for index, frame in enumerate(frames) if frame.get("phase") in {"grace", "loading"}
    ]
    if not pending_indexes:
        return violations
    last_transition_index = max(
        index
        for index, frame in enumerate(frames)
        if frame.get("phase") in {"grace", "loading"}
    )
    prior = next(
        (frame for frame in reversed(frames[: pending_indexes[0]]) if frame.get("phase") == "steady"),
        None,
    )
    terminal = next(
        (
            frame
            for frame in frames[last_transition_index + 1 :]
            if frame.get("phase") == "steady"
        ),
        None,
    )
    if prior is None:
        return [f"{name}: missing pre-transition steady identity frame"]
    pending = [frames[index] for index in pending_indexes]
    if any(frame.get("paths") != prior.get("paths") for frame in pending):
        violations.append(f"{name}: pending changed retained visible membership")
    if any(frame.get("presentedTarget") != prior.get("presentedTarget") for frame in pending):
        violations.append(f"{name}: pending changed the presented target identity")
    if any(frame.get("epoch") != prior.get("epoch") for frame in pending):
        violations.append(f"{name}: pending advanced the presentation epoch")
    if any(frame.get("railIdentity") != prior.get("railIdentity") for frame in pending):
        violations.append(f"{name}: pending reshaped the retained metric rail")
    if any(frame.get("requestedTarget") == frame.get("presentedTarget") for frame in pending):
        violations.append(f"{name}: pending did not distinguish requested and presented targets")
    if any(not frame.get("interactionDisabled") for frame in pending):
        violations.append(f"{name}: retained membership remained interactive while pending")
    if any(frame.get("railActive") and not frame.get("railInteractionDisabled") for frame in pending):
        violations.append(f"{name}: active metric rail remained interactive while pending")
    if terminal is None or terminal.get("presentedTarget") != terminal.get("requestedTarget"):
        violations.append(f"{name}: terminal steady identity did not match the requested target")
    elif (
        terminal.get("presentedTarget") != prior.get("presentedTarget")
        and int(terminal.get("epoch") or 0) <= int(prior.get("epoch") or 0)
    ):
        violations.append(f"{name}: terminal target did not advance the presentation epoch")
    return violations


def _reset_transition_violations(
    name: str,
    frames: list[dict[str, Any]],
) -> list[str]:
    violations: list[str] = []
    grace = _phase_frames(frames, "grace")
    loading = _phase_frames(frames, "loading")
    if not grace or not loading:
        violations.append(f"{name}: missed silent or delayed phase of a cold presentation")
    elif loading[0]["now"] - grace[0]["now"] < 750:
        violations.append(f"{name}: showed loading copy before the quiet interval")
    if any(frame.get("statusTitle") for frame in grace):
        violations.append(f"{name}: visible loading copy during the quiet interval")
    if not any(frame.get("statusTitle") == "Loading images…" for frame in loading):
        violations.append(f"{name}: missing delayed loading copy")
    if any(
        frame.get("cellCount")
        or frame.get("loadedCount")
        or frame.get("decodedPhoto")
        or frame.get("inspectorPath")
        or frame.get("selectedPaths")
        or frame.get("countLabel")
        or frame.get("presentedTarget")
        for frame in grace + loading
    ):
        violations.append(f"{name}: cold presentation retained prior rows, selection, counts, or pixels")
    last_loading_index = max(
        (index for index, frame in enumerate(frames) if frame.get("phase") == "loading"),
        default=-1,
    )
    terminal = next(
        (
            frame
            for frame in frames[last_loading_index + 1 :]
            if frame.get("phase") == "steady"
        ),
        None,
    )
    if terminal is None or terminal.get("presentedTarget") != terminal.get("requestedTarget"):
        violations.append(f"{name}: terminal steady identity did not match the requested target")
    return violations


def _terminal_error_rail_violations(frame: dict[str, Any]) -> list[str]:
    if frame.get("railActive") or frame.get("railIdentity") is not None:
        return ["terminal error retained an active or pending metric rail"]
    return []


def browse_continuity_violations(evidence: dict[str, Any]) -> list[str]:
    violations: list[str] = []
    baseline = evidence["baseline_counts"]
    filtered = evidence["filtered_counts"]
    selected_path = evidence["selected_path"]
    transitions = {
        name: evidence[f"{name}_frames"]
        for name in ("fast_filter", "slow_filter", "fast_sort", "slow_sort")
    }

    for name, frames in transitions.items():
        grace = _phase_frames(frames, "grace")
        steady = _phase_frames(frames, "steady")
        if not grace or not steady:
            violations.append(f"{name}: missing grace or terminal steady frames")
        if any(not frame.get("interactionDisabled") for frame in grace):
            violations.append(f"{name}: retained membership remained interactive")
        expected_label = filtered["label"] if name == "slow_filter" else baseline["label"]
        if any(frame.get("countLabel") != expected_label for frame in grace):
            violations.append(f"{name}: grace mixed target toolbar counts with prior membership")
        violations.extend(_transition_identity_violations(name, frames))

    for name in ("fast_filter", "fast_sort"):
        if _phase_frames(transitions[name], "loading"):
            violations.append(f"{name}: sub-grace response painted loading")
    for name in ("slow_filter", "slow_sort"):
        loading = _phase_frames(transitions[name], "loading")
        if not loading:
            violations.append(f"{name}: over-grace response never painted loading")
        elif any(not frame.get("cellCount") or not frame.get("countLabel") for frame in loading):
            violations.append(f"{name}: delayed status cleared retained cells or counts")

    matching_frames = evidence["matching_search_frames"]
    matching_pending = [
        frame for frame in matching_frames if frame.get("phase") in {"grace", "loading"}
    ]
    if not matching_pending:
        violations.append("matching search never crossed pending presentation")
    if any(selected_path not in frame.get("selectedPaths", []) for frame in matching_pending):
        violations.append("matching search cleared selection while pending")
    if any(frame.get("inspectorPath") != selected_path for frame in matching_pending):
        violations.append("matching search changed Inspector ownership while pending")
    if any(not frame.get("inspectorBlocked") for frame in matching_pending):
        violations.append("matching search allowed edits before confirming membership")
    if evidence["matching_search_frames"][-1].get("inspectorBlocked"):
        violations.append("settled matching search left the selected photo uneditable")
    matching_final = matching_frames[-1]
    if selected_path not in matching_final.get("selectedPaths", []):
        violations.append("matching settled search did not retain selection")

    excluding_frames = evidence["empty_frames"]
    excluding_pending = [
        frame for frame in excluding_frames if frame.get("phase") in {"grace", "loading"}
    ]
    if not excluding_pending:
        violations.append("excluding search never crossed pending presentation")
    if any(selected_path not in frame.get("selectedPaths", []) for frame in excluding_pending):
        violations.append("excluding search cleared selection before settled membership")
    if any(frame.get("inspectorPath") != selected_path for frame in excluding_pending):
        violations.append("excluding search changed Inspector ownership before settlement")
    if any(not frame.get("inspectorBlocked") for frame in excluding_pending):
        violations.append("excluding search allowed edits on the departing photo")
    if excluding_frames[-1].get("selectedPaths"):
        violations.append("settled excluding search retained selection")

    compare_frames = evidence["compare_frames"]
    compare_pending = [
        frame for frame in compare_frames if frame.get("phase") in {"grace", "loading"}
    ]
    if not compare_pending:
        violations.append("Compare reproduction never crossed pending presentation")
    if any(not frame.get("compareOpen") for frame in compare_pending):
        violations.append("Compare auto-closed while its matching search target was pending")
    if not compare_frames[-1].get("compareOpen"):
        violations.append("Compare did not remain open after matching search settlement")

    excluding_compare_frames = evidence["compare_excluding_frames"]
    excluding_compare_pending = [
        frame
        for frame in excluding_compare_frames
        if frame.get("phase") in {"grace", "loading"}
    ]
    if not excluding_compare_pending:
        violations.append("excluding Compare reproduction never crossed pending presentation")
    if any(not frame.get("compareOpen") for frame in excluding_compare_pending):
        violations.append("Compare auto-closed before excluding membership settled")
    excluding_compare_final = excluding_compare_frames[-1]
    if excluding_compare_final.get("compareOpen"):
        violations.append("Compare remained open after definitive excluding membership")
    if excluding_compare_final.get("selectedPaths"):
        violations.append("definitive excluding Compare membership retained selection")

    slow_sort_grace = _phase_frames(transitions["slow_sort"], "grace")
    if not any(frame.get("ratingCounts", {}).get("5") == 1 for frame in slow_sort_grace):
        violations.append("slow_sort: optimistic rating did not update the retained aggregate")
    if not any(selected_path in frame.get("paths", []) for frame in slow_sort_grace):
        violations.append("slow_sort: rated retained membership disappeared during grace")
    if evidence["rating_counts_before_filter"].get("5") != 1:
        violations.append("rating aggregate did not preserve the optimistic five-star update")
    if evidence["rating_counts_after_filter"] != evidence["rating_counts_before_filter"]:
        violations.append("settled rating choices lost alternatives after selecting Unrated")
    if any(frame.get("ratingCounts", {}).get("5") != 1 for frame in transitions["fast_filter"]):
        violations.append("rating menu lost the available five-star image during filtering")
    fast_filter_steady = [
        frame for frame in _phase_frames(transitions["fast_filter"], "steady")
        if frame.get("countLabel") == filtered["label"]
    ]
    if not fast_filter_steady:
        violations.append("unrated filter never painted its settled result")
    if any(selected_path in frame.get("paths", []) for frame in fast_filter_steady):
        violations.append("settled unrated filter retained the rated item")
    if any(
        selected_path not in frame.get("selectedPaths", [])
        for frame in transitions["fast_filter"] if frame.get("phase") in {"grace", "loading"}
    ):
        violations.append("pending unrated filter cleared selection before settling")
    if any(selected_path in frame.get("selectedPaths", []) for frame in fast_filter_steady):
        violations.append("settled unrated filter left a hidden item selected")

    rapid_frames = evidence["rapid_frames"]
    final_rapid_indexes = [
        index
        for index, frame in enumerate(rapid_frames)
        if frame.get("phase") == "steady"
        and frame.get("paths")
        and all("sample_010" in path for path in frame["paths"])
    ]
    if not final_rapid_indexes:
        violations.append("rapid A-to-B-to-C transition never settled on C")
    else:
        for frame in rapid_frames[final_rapid_indexes[0]:]:
            if frame.get("phase") != "steady" or not frame.get("paths"):
                continue
            if any("sample_010" not in path for path in frame["paths"]):
                violations.append("rapid A-to-B-to-C transition presented stale A or B after C")
                break

    error_final = evidence["error_frames"][-1]
    violations.extend(_transition_identity_violations("terminal error", evidence["error_frames"]))
    if error_final.get("gridState") != "failed" or error_final.get("cellCount") != 0:
        violations.append("terminal error did not retire membership into the failed target")
    if error_final.get("countLabel") is not None:
        violations.append("terminal error manufactured a toolbar count")
    if error_final.get("presentedTarget") != error_final.get("requestedTarget"):
        violations.append("terminal error identity did not match the requested target")
    violations.extend(_terminal_error_rail_violations(error_final))

    empty_final = evidence["empty_frames"][-1]
    violations.extend(_transition_identity_violations("terminal empty", evidence["empty_frames"]))
    if empty_final.get("gridState") != "empty" or empty_final.get("cellCount") != 0:
        violations.append("terminal empty query did not retire membership atomically")
    if not str(empty_final.get("countLabel")).startswith("0"):
        violations.append("terminal empty query did not expose a truthful settled zero")
    if empty_final.get("presentedTarget") != empty_final.get("requestedTarget"):
        violations.append("terminal empty identity did not match the requested target")

    folder_frames = evidence["folder_change_frames"]
    violations.extend(_transition_identity_violations("folder change", folder_frames))
    pending = [frame for frame in folder_frames if frame["phase"] in {"grace", "loading"}]
    if not pending or any(frame.get("countLabel") != baseline["label"] for frame in pending):
        violations.append("folder change did not retain the settled total until promotion")
    folder_final = folder_frames[-1]
    if folder_final.get("gridState") != "ready" or folder_final.get("countLabel") != "2 items":
        violations.append("folder change did not settle on the destination items and total")

    source_frames = evidence["source_reset_frames"]
    violations.extend(_reset_transition_violations("source reset", source_frames))
    source_final = source_frames[-1]
    if source_final.get("gridState") != "ready" or source_final.get("countLabel") != baseline["label"]:
        violations.append("source reset did not settle on the new source generation")

    violations.extend(_transition_identity_violations("rapid", rapid_frames))

    for name, frames in {
        **transitions,
        "rapid": rapid_frames,
        "error": evidence["error_frames"],
        "folder_change": folder_frames,
        "source_reset": source_frames,
    }.items():
        if _false_zero_frames(frames):
            violations.append(f"{name}: pending/error frames manufactured zero state")
    return violations


def browse_continuity_summary(evidence: dict[str, Any]) -> dict[str, Any]:
    transition_names = (
        "fast_filter",
        "slow_filter",
        "fast_sort",
        "slow_sort",
        "rapid",
        "matching_search",
        "compare",
        "compare_excluding",
        "empty",
        "error",
        "folder_change",
        "source_reset",
    )
    summaries: dict[str, Any] = {}
    for name in transition_names:
        frames = evidence[f"{name}_frames"]
        summaries[name] = {
            "frame_count": len(frames),
            "phases": {
                phase: len(_phase_frames(frames, phase))
                for phase in ("steady", "grace", "loading")
            },
            "final": frames[-1] if frames else None,
        }
    return {
        "baseline_counts": evidence["baseline_counts"],
        "filtered_counts": evidence["filtered_counts"],
        "selected_path": evidence["selected_path"],
        "rating_counts_before_filter": evidence["rating_counts_before_filter"],
        "rating_counts_after_filter": evidence["rating_counts_after_filter"],
        "transitions": summaries,
    }


def grid_result(snapshots: GridProbeSnapshots, config: GridProbeConfig) -> ProbeResult:
    top_deltas = grid_top_stack_deltas(snapshots)
    width_deltas = grid_width_deltas(snapshots)
    max_top_stack_delta = max(top_deltas.values(), default=0.0)
    max_grid_width_delta = max(width_deltas.values(), default=0.0)
    named_snapshots = {
        "warmup_filters_active": snapshots.warmup_filters_active,
        "builtin_initial": snapshots.builtin_initial,
        "filters_active": snapshots.filters_active,
        "filters_cleared": snapshots.filters_cleared,
        "metric_mode": snapshots.metric_mode,
        "builtin_restored": snapshots.builtin_restored,
    }
    violations = snapshot_mount_violations(named_snapshots)
    violations.extend(grid_state_violations(snapshots))
    violations.extend(browse_continuity_violations(snapshots.continuity))
    media_stability = snapshots.continuity.get("sprint6_media", {})
    violations.extend(media_stability.get("violations", []))
    hover_preview = snapshots.continuity.get("hover_preview", {})
    violations.extend(hover_preview.get("violations", []))
    ranking_stability = snapshots.continuity.get("sprint6_ranking", {})
    violations.extend(ranking_stability.get("violations", []))
    if max_grid_width_delta > config.max_delta_px:
        violations.append(
            f"grid-width delta {max_grid_width_delta:.3f}px exceeded threshold {config.max_delta_px:.3f}px"
        )
    if max_top_stack_delta > config.max_delta_px:
        violations.append(
            f"top-stack delta {max_top_stack_delta:.3f}px exceeded threshold {config.max_delta_px:.3f}px"
        )
    checks = {
        "top_stack_deltas_px": top_deltas,
        "grid_width_deltas_px": width_deltas,
        "builtin_initial_snapshot": snapshots.builtin_initial,
        "filters_active_snapshot": snapshots.filters_active,
        "filters_cleared_snapshot": snapshots.filters_cleared,
        "metric_mode_snapshot": snapshots.metric_mode,
        "builtin_restored_snapshot": snapshots.builtin_restored,
        "metric_sort_label": snapshots.metric_sort_label,
        "metric_sort_labels": snapshots.metric_sort_labels,
        "metric_panel_keys": snapshots.metric_panel_keys,
        "metric_desc_visible_paths": snapshots.metric_desc_visible_paths,
        "metric_asc_visible_paths": snapshots.metric_asc_visible_paths,
        "baseline_counts": snapshots.baseline_counts,
        "filtered_counts": snapshots.filtered_counts,
        "browse_continuity": browse_continuity_summary(snapshots.continuity),
        "folder_switch": snapshots.continuity.get("folder_switch"),
        "thumb_resize": snapshots.continuity.get("thumb_resize"),
        "grid_resize": snapshots.continuity.get("grid_resize"),
        "grid_preferences": snapshots.continuity.get("grid_preferences"),
        "similarity_comparison": snapshots.continuity.get("similarity_comparison"),
        "media_stability": media_stability,
        "hover_preview": hover_preview,
        "ranking_stability": ranking_stability,
        "top_rail": snapshots.top_rail,
        "violations": violations,
    }
    if violations:
        raise GridProbeFailure("; ".join(violations), checks)
    return ProbeResult(
        scenario="grid",
        max_delta_px=config.max_delta_px,
        max_top_stack_delta_px=max_top_stack_delta,
        max_grid_width_delta_px=max_grid_width_delta,
        checks=checks,
    )


def exercise_table_grid_probe(page: Any, config: GridProbeConfig) -> dict[str, Any]:
    timeout_ms = config.browser_timeout_ms
    page.goto(config.base_url, wait_until="domcontentloaded")
    wait_for_grid(page, timeout_ms)
    wait_for_steady_presentation(page, timeout_ms)
    baseline_counts = read_toolbar_counts(page)
    baseline_paths = visible_grid_paths(page)
    page.evaluate(
        """() => {
          const originalFetch = window.fetch.bind(window);
          const controller = { configs: {}, requests: [], completions: [] };
          window.__lensletRailFacetController = controller;
          window.fetch = async (...args) => {
            const input = args[0];
            const init = args[1] || {};
            const rawUrl = input instanceof Request ? input.url : String(input);
            if (new URL(rawUrl, location.href).pathname !== '/folders/facets') {
              return originalFetch(...args);
            }
            let payload = {};
            try {
              const rawBody = input instanceof Request ? await input.clone().text() : init.body;
              payload = rawBody ? JSON.parse(String(rawBody)) : {};
            } catch {}
            const key = (payload?.facet_fields?.metric_keys || [])[0];
            const settings = controller.configs[key];
            if (!settings) return originalFetch(...args);
            controller.requests.push({ key, ...settings });
            const response = await originalFetch(...args);
            await new Promise(resolve => setTimeout(resolve, settings.delayMs || 0));
            controller.completions.push({ key, ...settings });
            if (settings.mode === 'error') {
              return new Response(JSON.stringify({ detail: `forced ${key} rail failure` }), {
                status: 503,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (settings.mode !== 'empty') return response;
            const body = await response.clone().json();
            if (body.metrics) delete body.metrics[key];
            return new Response(JSON.stringify(body), {
              status: response.status,
              headers: response.headers,
            });
          };
        }"""
    )
    sort_labels = list_metric_sort_labels(page, timeout_ms)
    required_keys = ["quality_score", *[f"zz_probe_metric_{index:02d}" for index in range(7)]]
    missing = [key for key in required_keys if key not in sort_labels]
    if missing:
        raise SmokeFailure(f"table-1585 fixture is missing metric sorts {missing!r}")

    def transition(key: str, delay_ms: int, mode: str, state: str) -> dict[str, Any]:
        page.evaluate(
            """settings => {
              window.__lensletRailFacetController.configs[settings.key] = settings;
            }""",
            {"key": key, "delayMs": delay_ms, "mode": mode},
        )
        request_count = int(page.evaluate(
            "() => window.__lensletRailFacetController.requests.length"
        ))
        start_browse_frame_trace(page)
        select_sort_option(page, key, timeout_ms)
        page.wait_for_function(
            "count => window.__lensletRailFacetController.requests.length > count",
            arg=request_count,
            timeout=timeout_ms,
        )
        wait_for_steady_presentation(page, timeout_ms)
        page.wait_for_function(
            """expected => {
              const rail = document.querySelector('[data-metric-rail]');
              return rail?.getAttribute('data-metric-rail') === expected.key
                && rail.getAttribute('data-metric-rail-state') === expected.state;
            }""",
            arg={"key": key, "state": state},
            timeout=timeout_ms,
        )
        return {
            "frames": stop_browse_frame_trace(page),
            "terminal": _table_rail_terminal(page),
        }

    cases = {
        "fast": transition("quality_score", 180, "ready", "ready"),
        "slow": transition("zz_probe_metric_00", 1_100, "ready", "ready"),
    }

    rapid_keys = ["zz_probe_metric_01", "zz_probe_metric_02", "zz_probe_metric_03"]
    for key, delay_ms in zip(rapid_keys, (900, 650, 100), strict=True):
        page.evaluate(
            """settings => {
              window.__lensletRailFacetController.configs[settings.key] = settings;
            }""",
            {"key": key, "delayMs": delay_ms, "mode": "ready"},
        )
    start_browse_frame_trace(page)
    for key in rapid_keys:
        request_count = int(page.evaluate(
            "() => window.__lensletRailFacetController.requests.length"
        ))
        select_sort_option(page, key, timeout_ms)
        page.wait_for_function(
            "count => window.__lensletRailFacetController.requests.length > count",
            arg=request_count,
            timeout=timeout_ms,
        )
    wait_for_steady_presentation(page, timeout_ms)
    page.wait_for_function(
        """key => document.querySelector('[data-metric-rail]')
          ?.getAttribute('data-metric-rail') === key""",
        arg=rapid_keys[-1],
        timeout=timeout_ms,
    )
    cases["rapid"] = {
        "frames": stop_browse_frame_trace(page),
        "terminal": _table_rail_terminal(page),
    }
    cases["empty"] = transition("zz_probe_metric_04", 180, "empty", "empty")
    cases["error"] = transition("zz_probe_metric_05", 80, "error", "error")

    def retry_transition(mode: str, expected_state: str, verify_inert: bool) -> dict[str, Any]:
        page.evaluate(
            """settings => {
              window.__lensletRailFacetController.configs[settings.key] = settings;
            }""",
            {"key": "zz_probe_metric_05", "delayMs": 1_100, "mode": mode},
        )
        request_count = int(page.evaluate(
            "() => window.__lensletRailFacetController.requests.length"
        ))
        completion_count = int(page.evaluate(
            "() => window.__lensletRailFacetController.completions.length"
        ))
        start_browse_frame_trace(page)
        page.get_by_role(
            "button", name="Retry zz_probe_metric_05 metric distribution"
        ).click()
        page.wait_for_function(
            "count => window.__lensletRailFacetController.requests.length > count",
            arg=request_count,
            timeout=timeout_ms,
        )
        page.wait_for_function(
            """() => document.querySelector('[data-metric-rail-slot]')?.hasAttribute('inert')
              && document.querySelector('[data-metric-rail-state="error"] button')""",
            timeout=timeout_ms,
        )
        inert_evidence: dict[str, Any] | None = None
        if verify_inert:
            request_count_before_key = int(page.evaluate(
                "() => window.__lensletRailFacetController.requests.length"
            ))
            inert_evidence = page.evaluate(
                """() => {
                  const slot = document.querySelector('[data-metric-rail-slot]');
                  const button = slot?.querySelector('button');
                  button?.focus();
                  return {
                    inert: slot?.hasAttribute('inert') === true,
                    focusAccepted: document.activeElement === button,
                  };
                }"""
            )
            page.keyboard.press("Enter")
            page.wait_for_timeout(50)
            inert_evidence["request_count_before_key"] = request_count_before_key
            inert_evidence["request_count_after_key"] = int(page.evaluate(
                "() => window.__lensletRailFacetController.requests.length"
            ))
        page.wait_for_function(
            "count => window.__lensletRailFacetController.completions.length > count",
            arg=completion_count,
            timeout=timeout_ms,
        )
        wait_for_steady_presentation(page, timeout_ms)
        page.wait_for_function(
            """state => document.querySelector('[data-metric-rail]')
              ?.getAttribute('data-metric-rail-state') === state""",
            arg=expected_state,
            timeout=timeout_ms,
        )
        return {
            "frames": stop_browse_frame_trace(page),
            "terminal": _table_rail_terminal(page),
            "inert": inert_evidence,
        }

    cases["retry_error"] = retry_transition("error", "error", True)
    cases["retry"] = retry_transition("ready", "ready", False)

    pagination_before = _table_rail_terminal(page)
    start_browse_frame_trace(page)
    page.get_by_role("grid", name="Gallery").evaluate(
        "grid => { grid.scrollTop = grid.scrollHeight; }"
    )
    page.wait_for_function(
        """() => document.querySelector('[role="grid"][aria-label="Gallery"]')
          ?.getAttribute('data-grid-loaded-count') === '1585'""",
        timeout=timeout_ms,
    )
    page.wait_for_function(
        "() => document.querySelector('[data-has-more]')?.getAttribute('data-has-more') === 'false'",
        timeout=timeout_ms,
    )
    page.wait_for_timeout(80)
    pagination_completion = {
        "before": pagination_before,
        "after": _table_rail_terminal(page),
        "frames": stop_browse_frame_trace(page),
    }

    violations: list[str] = []
    if baseline_counts.get("current") != 1_585:
        violations.append(f"fixture total was not 1,585: {baseline_counts!r}")
    for name, case in cases.items():
        if name not in {"retry", "retry_error"}:
            violations.extend(_transition_identity_violations(
                f"table metric rail {name}", case["frames"]
            ))
        violations.extend(_table_rail_terminal_violations(name, case["terminal"]))
    if _phase_frames(cases["fast"]["frames"], "loading"):
        violations.append("sub-800ms rail response painted loading")
    if not _phase_frames(cases["slow"]["frames"], "loading"):
        violations.append("over-800ms rail response never painted loading")
    rapid_steady_keys = {
        (frame.get("railIdentity") or {}).get("key")
        for frame in cases["rapid"]["frames"]
        if frame.get("phase") == "steady"
    }
    if rapid_steady_keys.intersection(rapid_keys[:-1]):
        violations.append(f"rapid rail transition promoted stale intermediates: {rapid_steady_keys!r}")
    for retry_name in ("retry_error", "retry"):
        retry_frames = cases[retry_name]["frames"]
        retry_pending = [
            frame for frame in retry_frames
            if frame.get("phase") in {"grace", "loading"}
        ]
        if (
            not _phase_frames(retry_frames, "grace")
            or not _phase_frames(retry_frames, "loading")
            or any(
                (frame.get("railIdentity") or {}).get("state") != "error"
                or not frame.get("railInteractionDisabled")
                for frame in retry_pending
            )
        ):
            violations.append(
                f"{retry_name} did not retain one inert error bundle through fresh grace"
            )
    retry_inert = cases["retry_error"]["inert"] or {}
    if (
        not retry_inert.get("inert")
        or retry_inert.get("focusAccepted")
        or retry_inert.get("request_count_before_key")
        != retry_inert.get("request_count_after_key")
    ):
        violations.append(f"retained rail retry accepted focus or activation: {retry_inert!r}")
    before_shape = {
        key: value for key, value in pagination_completion["before"].items()
        if key != "loadedCount"
    }
    after_shape = {
        key: value for key, value in pagination_completion["after"].items()
        if key != "loadedCount"
    }
    if (
        pagination_completion["before"].get("loadedCount") != 1_000
        or pagination_completion["after"].get("loadedCount") != 1_585
        or before_shape != after_shape
    ):
        violations.append(
            f"pagination completion reshaped the authoritative rail: {pagination_completion!r}"
        )
    return {
        "fixture": {"profile": "table-1585", "rows": 1_585},
        "baseline_counts": baseline_counts,
        "baseline_paths": baseline_paths,
        "cases": cases,
        "pagination_completion": pagination_completion,
        "violations": violations,
    }


def _table_rail_terminal(page: Any) -> dict[str, Any]:
    return page.evaluate(
        """() => {
          const grid = document.querySelector('[role="grid"][aria-label="Gallery"]');
          const rail = document.querySelector('[data-metric-rail]');
          return {
            loadedCount: Number(grid?.getAttribute('data-grid-loaded-count') || 0),
            railKey: rail?.getAttribute('data-metric-rail') || null,
            railState: rail?.getAttribute('data-metric-rail-state') || null,
            railCount: Number(rail?.getAttribute('data-metric-rail-count') || 0),
            railMin: Number(rail?.getAttribute('data-metric-rail-min') || 0),
            railMax: Number(rail?.getAttribute('data-metric-rail-max') || 0),
            railBins: rail?.getAttribute('data-metric-rail-bins') || null,
            railQuantiles: rail?.getAttribute('data-metric-rail-quantiles') || null,
          };
        }"""
    )


def _table_rail_terminal_violations(name: str, terminal: dict[str, Any]) -> list[str]:
    violations: list[str] = []
    if int(terminal.get("loadedCount") or 0) >= 1_585:
        violations.append(f"{name}: fixture did not exercise pagination: {terminal!r}")
    state = terminal.get("railState")
    if name in {"fast", "slow", "rapid", "retry"}:
        bins = [int(value) for value in str(terminal.get("railBins") or "").split(",") if value]
        quantiles = [
            float(value)
            for value in str(terminal.get("railQuantiles") or "").split(",")
            if value
        ]
        if (
            state != "ready"
            or terminal.get("railCount") != 1_585
            or sum(bins) != 1_585
            or not bins
            or len(quantiles) != 5
            or float(terminal.get("railMax") or 0) <= float(terminal.get("railMin") or 0)
        ):
            violations.append(f"{name}: incomplete terminal rail identity: {terminal!r}")
    elif name == "retry_error":
        if state != "error":
            violations.append(f"{name}: expected terminal error rail: {terminal!r}")
    elif state != name:
        violations.append(f"{name}: expected terminal {name} rail: {terminal!r}")
    return violations


def run_table_grid_probe(config: GridProbeConfig) -> ProbeResult:
    playwright_error, playwright_timeout_error, sync_playwright = import_playwright()
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            context = browser.new_context(
                viewport={"width": 1280, "height": 840},
                device_scale_factor=1.0,
            )
            try:
                page = context.new_page()
                page.set_default_timeout(config.browser_timeout_ms)
                # Run before other checks rate photos in the generated table.
                checks = {}
                if config.generated_fixture:
                    for direction in ("previous", "next"):
                        with browser.new_page(viewport={"width": 960, "height": 590}) as visit:
                            visit.set_default_timeout(config.browser_timeout_ms)
                            checks[f"retry_{direction}"] = exercise_page_retry(
                                visit, config.base_url, previous=direction == "previous",
                            )
                    checks["compound_order"] = exercise_compound_order(browser, config.base_url, config.browser_timeout_ms)
                checks.update(exercise_table_grid_probe(page, config))
                checks["selection"] = exercise_off_page_selection(page, config.base_url)
                checks["media_window"] = exercise_grid_media_window(page, config.base_url)
                checks["grid_order"] = exercise_grid_order(page, config.base_url)
                if config.generated_fixture:
                    checks["picker_resize"] = exercise_picker_resize(
                        browser, config.base_url, config.browser_timeout_ms, paged=True,
                    )
                    checks["anchor_removal"] = exercise_anchor_removal(page, config.base_url)
                    checks["anchor_refill"] = exercise_anchor_refill(page, config.base_url)
                    checks["filtered_viewer_paging"] = exercise_filtered_viewer_paging(page, config.base_url)
                    checks["review_order"] = exercise_review_order(page, config.base_url)
                    checks["filter_chips"] = exercise_filter_chips(page, config.base_url)
            finally:
                context.close()
                browser.close()
    except playwright_timeout_error as exc:
        raise SmokeFailure(f"table grid playwright timeout: {exc}") from exc
    except playwright_error as exc:
        raise SmokeFailure(f"table grid playwright probe failed: {exc}") from exc
    if checks["violations"]:
        raise SmokeFailure("; ".join(checks["violations"]))
    return ProbeResult(
        scenario="grid",
        max_delta_px=config.max_delta_px,
        checks=checks,
    )


def run_grid_probe(config: GridProbeConfig) -> ProbeResult:
    if config.fixture_profile == "table-1585":
        return run_table_grid_probe(config)
    playwright_error, playwright_timeout_error, sync_playwright = import_playwright()
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            thumb_resize = (
                exercise_thumbnail_resize(browser, config.base_url, config.browser_timeout_ms)
                if config.generated_fixture else None
            )
            folder_switch = (
                exercise_folder_switch(browser, config.base_url, config.browser_timeout_ms)
                if config.generated_fixture else None
            )
            context = browser.new_context(
                viewport={"width": 1280, "height": 840},
                device_scale_factor=1.0,
            )
            context.route(
                "**/embeddings/search",
                lambda route: route.fulfill(
                    json={
                        "embedding": "probe_embedding",
                        "items": [
                            {
                                "row_index": index,
                                "path": f"/sample_{index:03d}.jpg",
                                "name": f"sample_{index:03d}.jpg",
                                "mime": "image/jpeg",
                                "width": 48,
                                "height": 32,
                                "size": 653,
                                "has_thumbnail": True,
                                "has_metadata": True,
                                "score": score,
                            }
                            for index, score in enumerate(
                                (0.75, 0.65) if route.request.post_data_json.get("top_k") == 2 else (1.0, 0.9, 0.8)
                            )
                        ],
                    }
                ),
            )
            register_embedding_fixture(context, name="probe_embedding", dimension=3)
            page = context.new_page()
            page.set_default_timeout(config.browser_timeout_ms)
            snapshots = exercise_grid_probe(page, config, playwright_error)
            snapshots.continuity["thumb_resize"] = thumb_resize
            snapshots.continuity["folder_switch"] = folder_switch
            snapshots.continuity["similarity_comparison"] = exercise_similarity_comparison(page, config.base_url)
            context.close()
            snapshots.continuity["grid_resize"] = exercise_grid_resize(
                browser,
                config.base_url,
                config.browser_timeout_ms,
            )
            snapshots.continuity["grid_preferences"] = exercise_grid_preferences(
                browser, config.base_url, config.browser_timeout_ms,
            )
            snapshots.continuity["hover_preview"] = exercise_hover_preview_continuity(
                browser,
                config.base_url,
                config.browser_timeout_ms,
            )
            snapshots.continuity["sprint6_media"] = exercise_sprint6_browse_media(
                browser,
                config.base_url,
                config.browser_timeout_ms,
                snapshots.continuity["active_source"],
            )
            snapshots.continuity["sprint6_ranking"] = exercise_sprint6_ranking(
                browser,
                config.base_url,
                config.browser_timeout_ms,
            )
            browser.close()
    except playwright_timeout_error as exc:
        raise SmokeFailure(f"grid playwright timeout: {exc}") from exc
    except playwright_error as exc:
        raise SmokeFailure(f"grid playwright probe failed: {exc}") from exc
    return grid_result(snapshots, config)
