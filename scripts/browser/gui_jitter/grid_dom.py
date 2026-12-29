"""DOM helpers for the grid jitter probe."""

from __future__ import annotations

import re
from typing import Any

from scripts.smoke_harness import SmokeFailure

COUNT_LABEL_RE = re.compile(r"^\s*(\d[\d,]*)\s*(?:/\s*(\d[\d,]*)\s*)?items\s*$")
NON_METRIC_SORT_OPTIONS = {
    "Date added", "Filename", "Table order", "Star rating", "Random", "Multiple fields…",
}


def _open_sort_panel(page: Any) -> tuple[Any, Any]:
    trigger = page.locator('button[aria-label^="Sort by "]').first
    if not trigger.count():
        raise SmokeFailure("Sort dropdown trigger is missing.")
    if trigger.is_disabled():
        raise SmokeFailure("Sort dropdown trigger is disabled.")
    trigger.click()
    panel = page.locator('.dropdown-panel[aria-label="Sort by"]').first
    panel.wait_for()
    return trigger, panel.locator("button.dropdown-item")


def list_metric_sort_labels(page: Any) -> list[str]:
    trigger, options = _open_sort_panel(page)
    labels = [label.strip() for label in options.all_inner_texts()]
    trigger.click()
    return [label for label in labels if label and label not in NON_METRIC_SORT_OPTIONS]


def select_sort_option(page: Any, label: str) -> None:
    _, options = _open_sort_panel(page)
    option = options.filter(has_text=label).first
    if not option.count():
        available = options.all_inner_texts()
        raise SmokeFailure(f"Sort option '{label}' not found. Available options: {available}")
    option.click()


def read_toolbar_counts(page: Any) -> dict[str, Any]:
    label = page.locator(".toolbar-count").first.text_content()
    if not isinstance(label, str):
        raise SmokeFailure("Toolbar count label is missing.")
    match = COUNT_LABEL_RE.match(label.strip())
    if match is None:
        raise SmokeFailure(f"Unexpected toolbar count label: {label!r}")
    current = int(match.group(1).replace(",", ""))
    total_raw = match.group(2)
    total = current if total_raw is None else int(total_raw.replace(",", ""))
    return {
        "label": label.strip(),
        "current": current,
        "total": total,
    }


def visible_grid_paths(page: Any, limit: int = 12) -> list[str]:
    raw = page.evaluate(
        """(maxItems) => {
          const cells = Array.from(document.querySelectorAll('[role="gridcell"][id^="cell-"]'))
            .map((el) => {
              const rect = el.getBoundingClientRect();
              const id = el.id || '';
              const encodedPath = id.startsWith('cell-') ? id.slice(5) : '';
              let path = '';
              try {
                path = encodedPath ? decodeURIComponent(encodedPath) : '';
              } catch {
                path = '';
              }
              return { path, top: rect.top, left: rect.left, bottom: rect.bottom, right: rect.right };
            })
            .filter((entry) => entry.path && entry.bottom > 0 && entry.right > 0 && entry.top < window.innerHeight && entry.left < window.innerWidth);
          cells.sort((a, b) => (a.top - b.top) || (a.left - b.left));
          return cells.slice(0, maxItems).map((entry) => entry.path);
        }""",
        limit,
    )
    if not isinstance(raw, list):
        raise SmokeFailure("Failed to capture visible grid paths.")
    return [candidate for candidate in raw if isinstance(candidate, str) and candidate]


def open_metrics_panel(page: Any, timeout_ms: float) -> None:
    button = page.locator('button[aria-label="Metrics and Filters"]').first
    if button.count() == 0:
        raise SmokeFailure("Metrics panel trigger is missing.")
    if button.get_attribute("aria-pressed") != "true":
        button.click()
    page.wait_for_function(
        """() => {
          const button = document.querySelector('button[aria-label="Metrics and Filters"]');
          return button instanceof HTMLButtonElement && button.getAttribute('aria-pressed') === 'true';
        }""",
        timeout=timeout_ms,
    )


def read_metric_panel_keys(page: Any) -> list[str]:
    trigger = page.locator('.app-left-panel [data-metric-selector] button[aria-haspopup="listbox"]').first
    if trigger.count() == 0:
        return []
    trigger.click()
    panel = page.locator('[role="listbox"][aria-label="Metric"]').first
    panel.wait_for(state="visible", timeout=5_000)
    raw = panel.locator("button.dropdown-item").evaluate_all(
        "nodes => nodes.map((node) => (node.textContent || '').trim()).filter(Boolean)"
    )
    page.keyboard.press("Escape")
    if not isinstance(raw, list):
        raise SmokeFailure("Failed to read metric panel options.")
    return [candidate for candidate in raw if isinstance(candidate, str)]


def snapshot_grid(page: Any) -> dict[str, Any]:
    snapshot = page.evaluate(
        """() => {
          const topStack = document.querySelector('[data-grid-top-stack]');
          const topStackRect = topStack instanceof HTMLElement ? topStack.getBoundingClientRect() : null;
          const topRail = document.querySelector('[data-grid-top-rail]');
          const topRailRect = topRail instanceof HTMLElement ? topRail.getBoundingClientRect() : null;
          const contextItemRects = Array.from(
            topRail?.querySelectorAll('.grid-top-context-item') || []
          ).map(item => item.getBoundingClientRect());
          const similarityItem = topRail?.querySelector('[data-grid-top-similarity]');
          const similarityItemRect = similarityItem instanceof HTMLElement
            ? similarityItem.getBoundingClientRect()
            : null;
          const actionItem = document.querySelector('[data-grid-top-action]');
          const dismiss = actionItem?.querySelector('[aria-label="Dismiss action status"]');
          const fullyVisible = node => {
            if (!(node instanceof HTMLElement)) return false;
            const r = node.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0
              && r.right <= innerWidth && r.bottom <= innerHeight;
          };
          const actionItemRect = actionItem instanceof HTMLElement
            ? actionItem.getBoundingClientRect()
            : null;
          const intersectsRail = rect => Boolean(
            rect && topRailRect
            && rect.width > 0 && rect.height > 0 && rect.top >= topRailRect.top - 1
            && rect.bottom <= topRailRect.bottom + 1
            && rect.right > topRailRect.left
            && rect.left < topRailRect.right
          );

          const bodyMain = document.querySelector('[data-grid-body-main]');
          const bodyRect = bodyMain instanceof HTMLElement ? bodyMain.getBoundingClientRect() : null;
          const rail = document.querySelector('[data-metric-rail-slot]');
          const railRect = rail instanceof HTMLElement ? rail.getBoundingClientRect() : null;
          const railActive = rail instanceof HTMLElement
            ? rail.getAttribute('data-metric-rail-active') === 'true'
            : null;

          const scrollRoot = document.querySelector('[role="grid"][aria-label="Gallery"]');
          const scrollRootClasses = scrollRoot instanceof HTMLElement ? Array.from(scrollRoot.classList) : [];
          const usesHiddenScrollbar = scrollRootClasses.includes('scrollbar-hidden');

          const sortTrigger = document.querySelector('button[aria-label^="Sort by "]');
          const sortDirection = document.querySelector('button[aria-label="Toggle sort direction"]');

          const firstCell = document.querySelector('[role="gridcell"][id^="cell-"]');
          const firstCellRect = firstCell instanceof HTMLElement ? firstCell.getBoundingClientRect() : null;

          return {
            railHasContent: Boolean(topRail?.querySelector('.grid-top-context-item,.filter-chip')),
            railAtFoot: Boolean(bodyRect && topStackRect && Math.abs(bodyRect.bottom - topStackRect.top) <= 1),
            topStackHeight: topStackRect ? topStackRect.height : null,
            topStackTop: topStackRect ? topStackRect.top : null,
            topRailHeight: topRailRect ? topRailRect.height : null,
            topRailClientWidth: topRail instanceof HTMLElement ? topRail.clientWidth : null,
            topRailScrollWidth: topRail instanceof HTMLElement ? topRail.scrollWidth : null,
            topRailScrollLeft: topRail instanceof HTMLElement ? topRail.scrollLeft : null,
            topRailTabIndex: topRail instanceof HTMLElement ? topRail.tabIndex : null,
            topRailAriaLabel: topRail instanceof HTMLElement ? topRail.getAttribute('aria-label') : null,
            contextItemVisible: contextItemRects.some(intersectsRail),
            similarityItemVisible: intersectsRail(similarityItemRect),
            actionItemVisible: Boolean(actionItem?.innerText.trim()) && fullyVisible(dismiss)
              && (actionItem?.hasAttribute('data-floating')
                ? fullyVisible(actionItem) : intersectsRail(actionItemRect)),
            filterCount: topStack instanceof HTMLElement
              ? Number(topStack.getAttribute('data-filter-count') || 0)
              : null,
            gridBodyTop: bodyRect ? bodyRect.top : null,
            gridBodyWidth: bodyRect ? bodyRect.width : null,
            gridBodyLeft: bodyRect ? bodyRect.left : null,
            metricRailWidth: railRect ? railRect.width : null,
            metricRailActive: railActive,
            firstCellLeft: firstCellRect ? firstCellRect.left : null,
            firstCellWidth: firstCellRect ? firstCellRect.width : null,
            scrollRootClasses,
            scrollRootUsesHiddenScrollbar: usesHiddenScrollbar,
            sortLabel: sortTrigger instanceof HTMLButtonElement
              ? (sortTrigger.textContent || '').trim()
              : null,
            sortDirection: sortDirection instanceof HTMLButtonElement
              ? sortDirection.dataset.sortDirection
              : null,
          };
        }"""
    )
    if not isinstance(snapshot, dict):
        raise SmokeFailure("Failed to capture grid snapshot.")
    return snapshot
