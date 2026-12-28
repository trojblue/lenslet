"""Verify compact active filter values and keyboard access in the gallery footer."""

from __future__ import annotations

import json
from typing import Any
from urllib.parse import urlencode

from scripts.smoke_harness import SmokeFailure


def exercise_filter_chips(page: Any, base_url: str) -> dict[str, Any]:
    lower, upper = 0.16101816972392985, 0.6116995217445491
    filters = {"and": [
        {"widthCompare": {"op": ">=", "value": 1}},
        {"metricRange": {"key": "quality_score", "min": lower, "max": upper}},
        {"categoricalIn": {"key": "review_group", "values": ["review-0", "review-2"]}},
    ]}
    query = urlencode({"filters": json.dumps(filters)})
    page.set_viewport_size({"width": 600, "height": 400})
    page.goto(f"{base_url}?{query}", wait_until="domcontentloaded")
    rail = page.locator("[data-grid-top-rail]")
    button = page.get_by_role("button", name="Clear filter quality_score 0.161–0.612", exact=True)
    button.wait_for()
    page.get_by_role("button", name="Clear filter review_group review-0 review-2", exact=True).wait_for()
    values = rail.evaluate("""rail => {
      const bounds = rail.querySelector('.filter-bounds');
      const options = rail.querySelector('.filter-options');
      const visible = node => node && node.clientWidth > 0 && node.scrollWidth <= node.clientWidth + 1
        && node.getBoundingClientRect().bottom <= rail.getBoundingClientRect().bottom;
      return {
        bounds: bounds?.textContent,
        approximate: Boolean(bounds?.querySelector('svg')?.getBoundingClientRect().width),
        options: Array.from(options?.children ?? [], option => option.textContent),
        fits: [rail, bounds, options, ...rail.querySelectorAll('.filter-summary .truncate')].every(visible)
      };
    }""")
    if (
        values["bounds"] != "0.161–0.612" or not values["fits"] or not values["approximate"]
        or values["options"] != ["review-0", "review-2"]
        or button.get_attribute("aria-description") != f"quality_score {lower}–{upper}"
        or button.get_attribute("title") != f"Clear filter quality_score {lower}–{upper}"
    ):
        raise SmokeFailure(f"Applied filters lost their active thresholds or categories: {values}")

    # A partially visible tab stop may not be scrolled into view by the browser.
    page.set_viewport_size({"width": 360, "height": 480})
    rail.focus()
    for _ in filters["and"]:
        page.keyboard.press("Tab")
        focused = rail.evaluate("""rail => new Promise(resolve => requestAnimationFrame(() => {
          const active = document.activeElement;
          const chip = active.getBoundingClientRect();
          const view = rail.getBoundingClientRect();
          resolve(active.matches('.filter-chip:focus-visible')
            && chip.left >= view.left - 1 && chip.right <= view.right + 1);
        }))""")
        if not focused:
            raise SmokeFailure("Keyboard focus left part of a filter chip out of view")
    offset = rail.evaluate("rail => rail.scrollLeft")
    if offset <= 0:
        raise SmokeFailure("Filter focus probe did not exercise horizontal overflow")
    page.keyboard.press("Enter")
    page.locator('[data-filter-count="2"]').wait_for()
    if not button.is_visible() or rail.locator(".filter-options").count():
        raise SmokeFailure("Removing the category filter changed the metric thresholds")
    page.get_by_role("button", name="Clear all", exact=True).click()
    rail.wait_for(state="hidden")
    return {**values, "focused_scroll_left": offset}
