"""Grid jitter probe scenario."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import quote, urlencode

from scripts.browser.gui_jitter.grid_dom import (
    list_metric_sort_labels,
    open_metrics_panel,
    read_metric_panel_keys,
    read_toolbar_counts,
    select_sort_option,
    snapshot_grid,
    visible_grid_paths,
)
from scripts.browser.gui_jitter.grid_folders import exercise_folder_switch
from scripts.browser.gui_jitter.grid_hover_preview import exercise_hover_preview_continuity
from scripts.browser.gui_jitter.grid_image_column import (
    check_column_review,
    choose_image_column,
    prepare_column_review,
)
from scripts.browser.gui_jitter.grid_preferences import exercise_grid_preferences
from scripts.browser.gui_jitter.grid_resize import exercise_grid_resize, exercise_thumbnail_resize
from scripts.browser.gui_jitter.grid_selection import exercise_queued_rating, exercise_similarity_comparison
from scripts.browser.gui_jitter.grid_table import exercise_paginated_gallery
from scripts.browser.gui_jitter.grid_trace import (
    _phase_frames,
    _transition_identity_violations,
    begin_browse_transition,
    check_compare_during_search,
    configure_browse_queries,
    install_browse_query_controller,
    read_filter_rating_counts,
    restore_compare_search,
    stop_browse_frame_trace,
    wait_for_browse_query,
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


def reload_with_state(page: Any, payload: dict[str, Any], browser_timeout_ms: float) -> None:
    set_local_storage(page, {
        key: value if value is None or isinstance(value, str) else json.dumps(value)
        for key, value in payload.items()
    })
    page.reload(wait_until="domcontentloaded")
    wait_for_grid(page, browser_timeout_ms)


def wait_for_sort_state(page: Any, label: str, direction: str) -> None:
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
    )


def wait_for_count_change(page: Any, previous_label: str) -> None:
    page.wait_for_function(
        """(baselineLabel) => {
          const node = document.querySelector('.toolbar-count');
          if (!(node instanceof HTMLElement)) return false;
          const label = (node.textContent || '').trim();
          return label.includes('/') || label !== baselineLabel;
        }""",
        arg=previous_label,
    )


def wait_for_metric_rail(page: Any, *, active: bool) -> None:
    page.wait_for_function(
        """(expectedActive) => {
          const rail = document.querySelector('[data-metric-rail-slot]');
          if (!(rail instanceof HTMLElement)) return false;
          const isActive = rail.getAttribute('data-metric-rail-active') === 'true';
          return isActive === expectedActive;
        }""",
        arg=active,
    )


def wait_for_filters_band(page: Any, *, hidden: bool) -> None:
    page.wait_for_function(
        """(expectedHidden) => {
          const stack = document.querySelector('[data-grid-top-stack]');
          if (!(stack instanceof HTMLElement)) return false;
          const filterCount = Number(stack.getAttribute('data-filter-count') || 0);
          return (filterCount === 0) === expectedHidden;
        }""",
        arg=hidden,
    )


def _open_filters(page: Any) -> tuple[Any, Any]:
    button = page.locator('button[title="Filters"]').first
    button.click()
    dialog = page.locator('[role="dialog"][aria-label="Filters"]').first
    dialog.wait_for()
    return button, dialog


def _toggle_unrated_filter(
    page: Any, playwright_error: type[BaseException],
) -> tuple[dict[str, Any], dict[str, Any]]:
    button, dialog = _open_filters(page)
    dialog.locator('button:has-text("Unrated")').first.click()
    try:
        button.click()
    except playwright_error as exc:
        raise SmokeFailure("Failed to close filters dialog after enabling Unrated filter.") from exc
    wait_for_filters_band(page, hidden=False)
    active = snapshot_grid(page)
    page.locator('[data-grid-top-rail] button[aria-label^="Clear filter "]').click()
    wait_for_filters_band(page, hidden=True)
    return active, snapshot_grid(page)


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
    for kind, labels in (("sort", sort_labels), ("filter", panel_keys)):
        if expected and expected not in labels:
            raise SmokeFailure(
                f"Expected metric {kind} option '{expected}' not found. Available options: {labels}"
            )
        forbidden = [key for key in config.forbidden_metric_keys if key in labels]
        if forbidden:
            raise SmokeFailure(f"Forbidden metric {kind} options found: {forbidden}")
    return expected or sort_labels[0]


def _exercise_rail_actions(page: Any) -> dict[str, Any]:
    cell = page.locator('[role="gridcell"][id^="cell-"]').first
    cell.click()
    page.route(
        "**/file?*",
        lambda route: route.fulfill(
            status=503,
            json={"detail": "forced download failure for top-rail evidence"},
        ),
    )
    cell.click(button="right")
    page.get_by_role("menuitem", name="Download original", exact=True).click()
    status = page.locator("[data-grid-top-action]")
    status.wait_for()
    action = snapshot_grid(page)
    status.locator('button[aria-label="Dismiss action status"]').click()
    status.wait_for(state="detached")
    action_cleared = snapshot_grid(page)
    page.unroute("**/file?*")

    cell.click()
    cell.click(button="right")
    find_similar = page.get_by_role("menuitem", name="Find similar").first
    find_similar.wait_for()
    page.wait_for_function("""() => !Array.from(document.querySelectorAll('button'))
        .find(button => (button.textContent || '').trim() === 'Find similar')?.disabled""")
    find_similar.click()
    modal = page.get_by_role("dialog", name="Find similar").first
    modal.wait_for()
    modal.get_by_role("button", name="Find similar").click()
    exit_button = page.locator('[data-grid-top-rail] button:has-text("Exit similarity")').first
    exit_button.wait_for()
    similarity = snapshot_grid(page)
    exit_button.focus()
    exit_button.evaluate("node => node.scrollIntoView({ block: 'nearest', inline: 'end' })")
    exit_button.click()
    exit_button.wait_for(state="detached")
    return {
        "action": action,
        "action_cleared": action_cleared,
        "similarity": similarity,
        "similarity_cleared": snapshot_grid(page),
    }


def _focus_last_filter(page: Any, clear_button: Any) -> dict[str, Any]:
    page.locator('[data-grid-top-rail] .filter-chip').last.focus()
    page.wait_for_function("""() => {
        const rail = document.querySelector('[data-grid-top-rail]');
        const active = document.activeElement;
        if (!(rail instanceof HTMLElement) || !(active instanceof HTMLElement)) return false;
        const railRect = rail.getBoundingClientRect();
        const activeRect = active.getBoundingClientRect();
        return rail.scrollLeft > 0
          && activeRect.left >= railRect.left - 1
          && activeRect.right <= railRect.right + 1;
    }""")
    focused = snapshot_grid(page)
    if not clear_button.evaluate("""button => {
      const controls = button.parentElement;
      const rail = controls.querySelector('[data-grid-top-rail]').getBoundingClientRect();
      const box = button.getBoundingClientRect();
      return box.left >= rail.right && box.right <= controls.getBoundingClientRect().right;
    }"""):
        raise SmokeFailure("Clear all was clipped or covered the scrolled filter chips")
    return focused


def exercise_top_rail(page: Any, config: GridProbeConfig) -> dict[str, Any]:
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
    viewport = {"width": 390, "height": 844}
    page.set_viewport_size(viewport)
    page.goto(f"{config.base_url}?{query}", wait_until="domcontentloaded")
    page.wait_for_selector('[data-grid-top-rail]')
    page.wait_for_function("""() =>
        Number(document.querySelector('[data-grid-top-stack]')?.dataset.filterCount || 0) >= 5""")
    clear_button = page.locator('[data-grid-top-stack] button:has-text("Clear all")').first
    states: dict[str, Any] = {"active": snapshot_grid(page)}
    states["focused"] = _focus_last_filter(page, clear_button)
    session = page.context.new_cdp_session(page)
    try:
        session.send(
            "Emulation.setDeviceMetricsOverride",
            {**viewport, "deviceScaleFactor": 1.1, "mobile": False},
        )
        page.evaluate("() => window.dispatchEvent(new Event('resize'))")
        page.locator('button[aria-label="Dismiss browser zoom warning"]').wait_for()
        states["status_introduced"] = snapshot_grid(page)
        clear_button.click()
        wait_for_filters_band(page, hidden=True)
        states["cleared"] = snapshot_grid(page)
        wait_for_grid(page, config.browser_timeout_ms)
        states.update(_exercise_rail_actions(page))
        # Detaching resets the device scale and removes the warning.
        states["status_visible"] = page.locator('.grid-top-status-list').is_visible()
        return states
    finally:
        session.detach()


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
    bounds = {
        "key": metric_key,
        "min": config.metric_filter_min if config.metric_filter_min is not None else -1e308,
        "max": config.metric_filter_max if config.metric_filter_max is not None else 1e308,
    }
    payload = {
        **base_payload,
        "selectedMetric": metric_key,
        "filterAst": {"and": [{"metricRange": bounds}]},
    }
    reload_with_state(page, payload, config.browser_timeout_ms)
    if baseline_counts is not None:
        wait_for_count_change(page, baseline_counts["label"])
    return read_toolbar_counts(page)


def _sort_while_rating(page: Any, metric: str, timeout_ms: float) -> dict[str, Any]:
    five_star = page.locator('.app-right-panel button[aria-label="5 stars"]').first
    five_star.wait_for()
    previous = begin_browse_transition(page, nextDelayMs=1_100)
    select_sort_option(page, metric)
    wait_for_browse_query(page, previous)
    page.wait_for_function("""() => document.querySelector('[role="grid"][aria-label="Gallery"]')
        ?.dataset.gridPresentationPhase === 'grace'""")
    exercise_queued_rating(page, five_star, timeout_ms)
    wait_for_sort_state(page, metric, "asc")
    wait_for_steady_presentation(page)
    wait_for_metric_rail(page, active=True)
    slow = stop_browse_frame_trace(page)

    previous = begin_browse_transition(page, nextDelayMs=350)
    page.locator('button[aria-label="Toggle sort direction"]').first.click()
    wait_for_browse_query(page, previous)
    wait_for_sort_state(page, metric, "desc")
    wait_for_steady_presentation(page)
    return {"slow_sort_frames": slow, "fast_sort_frames": stop_browse_frame_trace(page)}


def _filter_ratings(page: Any, total: int) -> dict[str, Any]:
    button, dialog = _open_filters(page)
    unrated = dialog.locator("button.dropdown-item", has_text="Unrated").first
    four_stars = dialog.locator('button.dropdown-item[aria-label^="4 stars"]')

    def apply(option: Any, delay_ms: int) -> list[dict[str, Any]]:
        previous = begin_browse_transition(page, nextDelayMs=delay_ms)
        option.click()
        wait_for_browse_query(page, previous)
        wait_for_steady_presentation(page, total - 1)
        return stop_browse_frame_trace(page)

    evidence = {
        "rating_counts_before_filter": read_filter_rating_counts(page),
        "fast_filter_frames": apply(unrated, 450),
        "filtered_counts": read_toolbar_counts(page),
        "rating_counts_after_filter": read_filter_rating_counts(page),
        "slow_filter_frames": apply(four_stars, 1_100),
    }
    for option, count in ((four_stars, total - 1), (unrated, total)):
        with page.expect_request("**/folders/query"):
            option.click()
        wait_for_steady_presentation(page, count)
    button.click()
    return evidence


def _search_transitions(page: Any, search: Any, selected_path: str, total: int) -> dict[str, Any]:
    def finish_search() -> list[dict[str, Any]]:
        frames = stop_browse_frame_trace(page)
        configure_browse_queries(page, textDelays={}, errorText=None)
        search.fill("")
        wait_for_steady_presentation(page, total)
        return frames

    results: dict[str, Any] = {}
    matching = selected_path.rsplit("/", 1)[-1].split(".", 1)[0]
    for name, term, expected_path in (
        ("matching_search_frames", matching, selected_path),
        ("empty_frames", "no-terminal-match", None),
    ):
        previous = begin_browse_transition(page, textDelays={term: 1_100})
        search.fill(term)
        wait_for_browse_query(page, previous)
        if expected_path is not None:
            wait_for_steady_presentation(page)
        page.wait_for_function("""path => {
            const shell = document.querySelector('[data-browse-shell]');
            const selected = JSON.parse(shell?.dataset.selectedPaths || '[]');
            if (path === null) {
              return document.querySelector('[data-grid-state]')?.dataset.gridState === 'empty'
                && selected.length === 0;
            }
            return selected.includes(path)
              && document.querySelector('[data-inspector-panel]')?.dataset.inspectorPath === path;
        }""", arg=expected_path)
        results[name] = finish_search()

    delays = {"sample_00": 900, "quick_0": 650, "sample_010": 100}
    previous = begin_browse_transition(page, textDelays=delays)
    for offset, term in enumerate(delays):
        search.fill(term)
        wait_for_browse_query(page, previous + offset)
    page.wait_for_function("""() => {
        const grid = document.querySelector('[role="grid"][aria-label="Gallery"]');
        const paths = Array.from(grid?.querySelectorAll('[role="gridcell"][id^="cell-"]') || [])
          .map(cell => decodeURIComponent(cell.id.slice(5)));
        return grid?.dataset.gridPresentationPhase === 'steady'
          && paths.length > 0 && paths.every(path => path.includes('sample_010'));
    }""")
    page.wait_for_timeout(1_000)
    results["rapid_frames"] = finish_search()

    begin_browse_transition(page, errorText="forced-error")
    search.fill("forced-error")
    page.wait_for_function(
        "() => document.querySelector('[data-grid-state]')?.dataset.gridState === 'failed'"
    )
    results["error_frames"] = finish_search()
    return results


def _compare_transitions(page: Any, search: Any, total: int) -> dict[str, Any]:
    sample_ids = page.locator('[role="gridcell"][id^="cell-"][id*="sample_0"]').evaluate_all(
        "nodes => nodes.slice(0, 2).map(node => node.id)"
    )
    if not isinstance(sample_ids, list) or len(sample_ids) < 2:
        raise SmokeFailure("Compare continuity probe could not find two sample images.")
    page.locator(f'[id="{sample_ids[0]}"]').click()
    page.locator(f'[id="{sample_ids[1]}"]').click(modifiers=["Control"])
    button = page.get_by_role("button", name="Compare selection", exact=True)
    button.wait_for()
    enabled = """() =>
        document.querySelector('button[aria-label="Compare selection"]')?.disabled === false"""
    page.wait_for_function(enabled)
    check_compare_during_search(page, search, button)
    restore_compare_search(page, button, "sample_0")
    wait_for_steady_presentation(page)
    page.wait_for_timeout(100)
    matching = stop_browse_frame_trace(page)
    page.get_by_role("button", name="Back to grid").first.click()
    page.wait_for_selector('[role="dialog"][aria-label="Compare images"]', state="detached")

    page.wait_for_function(enabled)
    restore_compare_search(page, button, "no-compare-terminal-match")
    page.wait_for_function("""() =>
        document.querySelector('[data-grid-state]')?.dataset.gridState === 'empty'
        && !document.querySelector('[role="dialog"][aria-label="Compare images"]')""")
    wait_for_steady_presentation(page)
    excluding = stop_browse_frame_trace(page)
    configure_browse_queries(page, textDelays={})
    search.fill("")
    wait_for_steady_presentation(page, total)
    return {"compare_frames": matching, "compare_excluding_frames": excluding}


def _change_folder(page: Any, total: int) -> list[dict[str, Any]]:
    previous = begin_browse_transition(page, pathDelays={"/scope_a": 450})
    page.evaluate("() => { window.location.hash = '#/scope_a'; }")
    wait_for_steady_presentation(page, 2)
    frames = stop_browse_frame_trace(page)
    requests = page.evaluate("n => window.__lensletBrowseQueryController.requests.slice(n)", previous)
    if len(requests) != 1 or requests[0]["scopePath"] != "/scope_a":
        raise SmokeFailure(f"A folder switch should issue one browse query. Observed {requests!r}")
    page.evaluate("() => { window.location.hash = '#/'; }")
    wait_for_steady_presentation(page, total)
    configure_browse_queries(page, pathDelays={})
    return frames


def _change_source(page: Any, total: int, timeout_ms: float) -> dict[str, Any]:
    review = prepare_column_review(page, timeout_ms)
    page.locator('[role="gridcell"][id^="cell-"]').first.click()
    page.locator('.app-right-panel button[aria-label="5 stars"]').first.wait_for()
    page.get_by_label("Settings").first.click()
    source_trigger = page.get_by_role("dialog", name="Settings").get_by_label("Image column")
    source_trigger.wait_for()
    if not source_trigger.evaluate("""el =>
        document.getElementById(el.getAttribute('aria-describedby'))?.innerText.includes('everyone')"""):
        raise SmokeFailure("The image column picker did not explain the impact on other people.")
    next_source = "source" if source_trigger.get_attribute("title") == "source_alt" else "source_alt"
    # Cover both the silent interval after a hard reset and the delayed status.
    previous = begin_browse_transition(page, pathDelays={"/": 1_200})
    page.wait_for_timeout(50)
    source_trigger.click()
    panel = page.locator('.dropdown-panel[aria-label="Image column"]').first
    panel.wait_for()
    option = panel.get_by_role("option", name=next_source, exact=True)
    switch_frames = choose_image_column(page, option, timeout_ms)
    wait_for_browse_query(page, previous)
    active_source = page.evaluate("""async () => {
        const response = await fetch('/table/source-columns');
        return (await response.json()).current;
    }""")
    if active_source != next_source:
        raise SmokeFailure(
            f"Source reset selected {next_source!r}, but backend reported {active_source!r}."
        )
    wait_for_steady_presentation(page, total)
    frames = stop_browse_frame_trace(page)
    configure_browse_queries(page, pathDelays={})
    review_result = check_column_review(*review)
    review_result["switch_frames"] = switch_frames
    return {"source_reset_frames": frames, "column_review": review_result, "active_source": active_source}


def exercise_atomic_browse_continuity(
    page: Any, config: GridProbeConfig, metric_sort_label: str,
) -> dict[str, Any]:
    install_browse_query_controller(page)
    wait_for_steady_presentation(page)
    baseline = read_toolbar_counts(page)
    total = baseline["current"]
    selected_path = visible_grid_paths(page, limit=1)[0]
    selector = f'[id="cell-{quote(selected_path, safe="")}"]'
    first_cell = page.locator(selector)
    first_cell.click()
    page.locator(f'{selector}[aria-selected="true"]').wait_for()
    evidence = {"baseline_counts": baseline, "selected_path": selected_path}
    evidence.update(_sort_while_rating(page, metric_sort_label, config.browser_timeout_ms))
    evidence.update(_filter_ratings(page, total))

    select_sort_option(page, "Date added")
    wait_for_sort_state(page, "Date added", "desc")
    wait_for_steady_presentation(page)
    # Unrated cleared the selection. Reversing the order puts the original
    # photo at the far end, outside the rows mounted by the virtualizer.
    page.get_by_role("grid", name="Gallery").evaluate("grid => { grid.scrollTop = grid.scrollHeight }")
    first_cell.locator('img[data-thumbnail-reveal="decoded"]').wait_for()
    first_cell.click()
    search = page.get_by_label("Search filename, tags, notes").first
    evidence.update(_search_transitions(page, search, selected_path, total))
    evidence.update(_compare_transitions(page, search, total))
    evidence["folder_change_frames"] = _change_folder(page, total)
    evidence.update(_change_source(page, total, config.browser_timeout_ms))
    return evidence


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

    warmup_filters_active, builtin_initial = _toggle_unrated_filter(page, playwright_error)
    filters_active, filters_cleared = _toggle_unrated_filter(page, playwright_error)

    sort_labels = list_metric_sort_labels(page)
    open_metrics_panel(page, config.browser_timeout_ms)
    panel_keys = read_metric_panel_keys(page)
    metric_sort_label = verify_metric_options(config, sort_labels, panel_keys)

    select_sort_option(page, metric_sort_label)
    wait_for_metric_rail(page, active=True)
    wait_for_sort_state(page, metric_sort_label, "desc")
    metric_mode = snapshot_grid(page)
    metric_desc_visible_paths = visible_grid_paths(page)

    page.locator('button[aria-label="Toggle sort direction"]').first.click()
    wait_for_sort_state(page, metric_sort_label, "asc")
    page.wait_for_timeout(150)
    metric_asc_visible_paths = visible_grid_paths(page)

    select_sort_option(page, "Date added")
    wait_for_sort_state(page, "Date added", "asc")
    wait_for_metric_rail(page, active=False)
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
    baseline = snapshots.builtin_initial
    warmup = snapshots.warmup_filters_active
    active = snapshots.filters_active
    restored = snapshots.filters_cleared
    return {
        "warmup_to_filters_top_stack_delta": state_delta(warmup, active, "topStackHeight"),
        "baseline_to_restored_top_stack_delta": state_delta(baseline, restored, "topStackHeight"),
        "warmup_to_filters_top_rail_delta": state_delta(warmup, active, "topRailHeight"),
        "baseline_to_restored_top_rail_delta": state_delta(baseline, restored, "topRailHeight"),
        "baseline_to_filters_grid_body_top_delta": state_delta(baseline, active, "gridBodyTop"),
        "baseline_to_restored_grid_body_top_delta": state_delta(baseline, restored, "gridBodyTop"),
    }


def grid_width_deltas(snapshots: GridProbeSnapshots) -> dict[str, float]:
    return {
        f"metric_to_restored_{name}_delta": state_delta(
            snapshots.metric_mode, snapshots.builtin_restored, key,
        )
        for name, key in (
            ("body_width", "gridBodyWidth"),
            ("first_cell_left", "firstCellLeft"),
            ("first_cell_width", "firstCellWidth"),
            ("rail_width", "metricRailWidth"),
        )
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
        transitions = (
            "focused", "status_introduced", "cleared", "action",
            "action_cleared", "similarity", "similarity_cleared",
        )
        for key, effect in (
            ("topStackHeight", "changed top-stack height"),
            ("gridBodyTop", "moved the grid body"),
        ):
            if any(top_rail[state].get(key) != active.get(key) for state in transitions):
                violations.append(f"filter/status/similarity transitions {effect}")
    return violations


def _false_zero_frames(frames: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        frame
        for frame in frames
        if frame.get("countLabel") in {"0 items", "0 / 0 items"}
        or "Filtered: 0" in frame.get("filteredLabels", [])
    ]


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
    after = _phase_frames(frames[last_loading_index + 1:], "steady")
    terminal = after[0] if after else None
    if terminal is None or terminal.get("presentedTarget") != terminal.get("requestedTarget"):
        violations.append(f"{name}: terminal steady identity did not match the requested target")
    return violations


def _terminal_error_rail_violations(frame: dict[str, Any]) -> list[str]:
    if frame.get("railActive") or frame.get("railIdentity") is not None:
        return ["terminal error retained an active or pending metric rail"]
    return []


_SORT_AND_FILTER = ("fast_filter", "slow_filter", "fast_sort", "slow_sort")


def _sort_filter_violations(evidence: dict[str, Any]) -> list[str]:
    violations: list[str] = []
    for name in _SORT_AND_FILTER:
        frames = evidence[f"{name}_frames"]
        grace = _phase_frames(frames, "grace")
        loading = _phase_frames(frames, "loading")
        if not grace or not _phase_frames(frames, "steady"):
            violations.append(f"{name}: missing grace or terminal steady frames")
        if any(not frame.get("interactionDisabled") for frame in grace):
            violations.append(f"{name}: retained membership remained interactive")
        prior = evidence["filtered_counts" if name == "slow_filter" else "baseline_counts"]
        if any(frame.get("countLabel") != prior["label"] for frame in grace):
            violations.append(f"{name}: grace mixed target toolbar counts with prior membership")
        violations.extend(_transition_identity_violations(name, frames))
        if name.startswith("fast"):
            if loading:
                violations.append(f"{name}: sub-grace response painted loading")
        elif not loading:
            violations.append(f"{name}: over-grace response never painted loading")
        elif any(not frame.get("cellCount") or not frame.get("countLabel") for frame in loading):
            violations.append(f"{name}: delayed status cleared retained cells or counts")
    return violations


def _search_violations(evidence: dict[str, Any]) -> list[str]:
    violations: list[str] = []
    selected = evidence["selected_path"]
    for name, frames in (
        ("matching", evidence["matching_search_frames"]),
        ("excluding", evidence["empty_frames"]),
    ):
        pending = _phase_frames(frames, "grace", "loading")
        if not pending:
            violations.append(f"{name} search never crossed pending presentation")
        if any(selected not in frame.get("selectedPaths", []) for frame in pending):
            violations.append(f"{name} search cleared selection while pending")
        if any(frame.get("inspectorPath") != selected for frame in pending):
            violations.append(f"{name} search changed Inspector ownership while pending")
        if any(not frame.get("inspectorBlocked") for frame in pending):
            violations.append(f"{name} search allowed edits before confirming membership")
    matching = evidence["matching_search_frames"][-1]
    if matching.get("inspectorBlocked"):
        violations.append("settled matching search left the selected photo uneditable")
    if selected not in matching.get("selectedPaths", []):
        violations.append("matching settled search did not retain selection")
    if evidence["empty_frames"][-1].get("selectedPaths"):
        violations.append("settled excluding search retained selection")

    for name, frames in (
        ("matching", evidence["compare_frames"]),
        ("excluding", evidence["compare_excluding_frames"]),
    ):
        pending = _phase_frames(frames, "grace", "loading")
        if not pending:
            violations.append(f"{name} Compare reproduction never crossed pending presentation")
        if any(not frame.get("compareOpen") for frame in pending):
            violations.append(f"Compare auto-closed while its {name} search target was pending")
    if not evidence["compare_frames"][-1].get("compareOpen"):
        violations.append("Compare did not remain open after matching search settlement")
    excluding = evidence["compare_excluding_frames"][-1]
    if excluding.get("compareOpen"):
        violations.append("Compare remained open after definitive excluding membership")
    if excluding.get("selectedPaths"):
        violations.append("definitive excluding Compare membership retained selection")
    return violations


def _rating_violations(evidence: dict[str, Any]) -> list[str]:
    violations: list[str] = []
    selected = evidence["selected_path"]
    grace = _phase_frames(evidence["slow_sort_frames"], "grace")
    if not any(frame.get("ratingCounts", {}).get("5") == 1 for frame in grace):
        violations.append("slow_sort: optimistic rating did not update the retained aggregate")
    if not any(selected in frame.get("paths", []) for frame in grace):
        violations.append("slow_sort: rated retained membership disappeared during grace")
    if evidence["rating_counts_before_filter"].get("5") != 1:
        violations.append("rating aggregate did not preserve the optimistic five-star update")
    if evidence["rating_counts_after_filter"] != evidence["rating_counts_before_filter"]:
        violations.append("settled rating choices lost alternatives after selecting Unrated")

    frames = evidence["fast_filter_frames"]
    if any(frame.get("ratingCounts", {}).get("5") != 1 for frame in frames):
        violations.append("rating menu lost the available five-star image during filtering")
    settled = [
        frame for frame in _phase_frames(frames, "steady")
        if frame.get("countLabel") == evidence["filtered_counts"]["label"]
    ]
    if not settled:
        violations.append("unrated filter never painted its settled result")
    if any(selected in frame.get("paths", []) for frame in settled):
        violations.append("settled unrated filter retained the rated item")
    pending = _phase_frames(frames, "grace", "loading")
    if any(selected not in frame.get("selectedPaths", []) for frame in pending):
        violations.append("pending unrated filter cleared selection before settling")
    if any(selected in frame.get("selectedPaths", []) for frame in settled):
        violations.append("settled unrated filter left a hidden item selected")
    return violations


def _rapid_search_violations(frames: list[dict[str, Any]]) -> list[str]:
    reached_final = False
    for frame in _phase_frames(frames, "steady"):
        if not frame.get("paths"):
            continue
        if all("sample_010" in path for path in frame["paths"]):
            reached_final = True
        elif reached_final:
            return ["rapid A-to-B-to-C transition presented stale A or B after C"]
    return [] if reached_final else ["rapid A-to-B-to-C transition never settled on C"]


def _terminal_violations(evidence: dict[str, Any]) -> list[str]:
    violations: list[str] = []
    for name, state in (("error", "failed"), ("empty", "empty")):
        frames = evidence[f"{name}_frames"]
        violations.extend(_transition_identity_violations(f"terminal {name}", frames))
        final = frames[-1]
        if final.get("gridState") != state or final.get("cellCount") != 0:
            violations.append(f"terminal {name} did not retire membership into the {state} target")
        if final.get("presentedTarget") != final.get("requestedTarget"):
            violations.append(f"terminal {name} identity did not match the requested target")
    error = evidence["error_frames"][-1]
    if error.get("countLabel") is not None:
        violations.append("terminal error manufactured a toolbar count")
    violations.extend(_terminal_error_rail_violations(error))
    if not str(evidence["empty_frames"][-1].get("countLabel")).startswith("0"):
        violations.append("terminal empty query did not expose a truthful settled zero")
    return violations


def browse_continuity_violations(evidence: dict[str, Any]) -> list[str]:
    violations = _sort_filter_violations(evidence)
    violations.extend(_search_violations(evidence))
    violations.extend(_rating_violations(evidence))
    violations.extend(_rapid_search_violations(evidence["rapid_frames"]))
    violations.extend(_transition_identity_violations("rapid", evidence["rapid_frames"]))
    violations.extend(_terminal_violations(evidence))

    baseline_label = evidence["baseline_counts"]["label"]
    folder = evidence["folder_change_frames"]
    violations.extend(_transition_identity_violations("folder change", folder))
    pending = _phase_frames(folder, "grace", "loading")
    if not pending or any(frame.get("countLabel") != baseline_label for frame in pending):
        violations.append("folder change did not retain the settled total until promotion")
    if folder[-1].get("gridState") != "ready" or folder[-1].get("countLabel") != "2 items":
        violations.append("folder change did not settle on the destination items and total")

    source = evidence["source_reset_frames"]
    violations.extend(_reset_transition_violations("source reset", source))
    if source[-1].get("gridState") != "ready" or source[-1].get("countLabel") != baseline_label:
        violations.append("source reset did not settle on the new source generation")

    for name in (*_SORT_AND_FILTER, "rapid", "error", "folder_change", "source_reset"):
        if _false_zero_frames(evidence[f"{name}_frames"]):
            violations.append(f"{name}: pending/error frames manufactured zero state")
    return violations


def browse_continuity_summary(evidence: dict[str, Any]) -> dict[str, Any]:
    transition_names = (
        *_SORT_AND_FILTER,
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


def _fulfill_embedding_search(route: Any) -> None:
    scores = (0.75, 0.65) if route.request.post_data_json.get("top_k") == 2 else (1.0, 0.9, 0.8)
    items = []
    for index, score in enumerate(scores):
        name = f"sample_{index:03d}.jpg"
        items.append({
            "row_index": index,
            "path": f"/{name}",
            "name": name,
            "mime": "image/jpeg",
            "width": 48,
            "height": 32,
            "size": 653,
            "has_thumbnail": True,
            "has_metadata": True,
            "score": score,
        })
    route.fulfill(json={"embedding": "probe_embedding", "items": items})


def run_grid_probe(config: GridProbeConfig) -> ProbeResult:
    playwright_error, playwright_timeout_error, sync_playwright = import_playwright()
    base_url = config.base_url
    timeout_ms = config.browser_timeout_ms
    table = config.fixture_profile == "table-1585"
    scenario = "table grid" if table else "grid"
    try:
        with sync_playwright() as playwright, playwright.chromium.launch(headless=True) as browser:
            thumb_resize = folder_switch = None
            if config.generated_fixture and not table:
                thumb_resize = exercise_thumbnail_resize(browser, base_url, timeout_ms)
                folder_switch = exercise_folder_switch(browser, base_url, timeout_ms)
            with browser.new_context(
                viewport={"width": 1280, "height": 840}, device_scale_factor=1.0,
            ) as context:
                page = context.new_page()
                page.set_default_timeout(timeout_ms)
                if table:
                    checks = exercise_paginated_gallery(
                        browser, page, base_url, timeout_ms, generated_fixture=config.generated_fixture,
                    )
                    if checks["violations"]:
                        raise SmokeFailure("; ".join(checks["violations"]))
                    return ProbeResult(scenario="grid", max_delta_px=config.max_delta_px, checks=checks)

                context.route("**/embeddings/search", _fulfill_embedding_search)
                register_embedding_fixture(context, name="probe_embedding", dimension=3)
                snapshots = exercise_grid_probe(page, config, playwright_error)
                continuity = snapshots.continuity
                continuity["thumb_resize"] = thumb_resize
                continuity["folder_switch"] = folder_switch
                continuity["similarity_comparison"] = exercise_similarity_comparison(page, base_url)
            continuity["grid_resize"] = exercise_grid_resize(browser, base_url, timeout_ms)
            continuity["grid_preferences"] = exercise_grid_preferences(browser, base_url, timeout_ms)
            continuity["hover_preview"] = exercise_hover_preview_continuity(browser, base_url, timeout_ms)
            continuity["sprint6_media"] = exercise_sprint6_browse_media(
                browser, base_url, timeout_ms, continuity["active_source"],
            )
            continuity["sprint6_ranking"] = exercise_sprint6_ranking(browser, base_url, timeout_ms)
    except playwright_timeout_error as exc:
        raise SmokeFailure(f"{scenario} playwright timeout: {exc}") from exc
    except playwright_error as exc:
        raise SmokeFailure(f"{scenario} playwright probe failed: {exc}") from exc
    return grid_result(snapshots, config)
