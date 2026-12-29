"""Painted-frame evidence for Derived term presentation ownership."""

from __future__ import annotations

import json
from typing import Any
from urllib.parse import urlencode

from playwright.sync_api import TimeoutError as PlaywrightTimeoutError

from scripts.browser.gui_jitter.metrics_controller import configure_facets
from scripts.browser.gui_jitter.metrics_trace import summarize_trace
from scripts.browser.gui_jitter.painted_frames import (
    start_painted_frame_trace,
    stop_painted_frame_trace,
)
from scripts.browser.gui_jitter.shared import wait_for_grid
from scripts.smoke_harness import SmokeFailure

_SELECTORS = {
    "numeric_term": '[data-derived-numeric-term-slot="0"]',
    "numeric_selector": '[data-derived-numeric-key="0"] button[aria-haspopup="listbox"]',
    "numeric_histogram": '[data-derived-numeric-histogram-slot="0"]',
    "numeric_histogram_content": (
        '[data-derived-numeric-histogram-slot="0"] [data-derived-metric-histogram]'
    ),
    "score_preview": '[data-derived-numeric-histogram-slot="score-preview"]',
    "formula": "[data-derived-formula-code]",
    "name": "[data-derived-score-name]",
    "weight": '[data-derived-numeric-weight="0"]',
}


def exercise_applied_scores(browser: Any, base_url: str, timeout_ms: float) -> dict[str, Any]:
    """Changing order must preserve the applied distribution over all matches."""
    page = browser.new_page(viewport={"width": 1366, "height": 768}, reduced_motion="reduce")
    result: dict[str, Any] = {"violations": []}
    try:
        page.set_default_timeout(timeout_ms)
        page.goto(f"{base_url}/?tool=derived&sort=builtin:row:asc")
        wait_for_grid(page, timeout_ms)
        page.locator(".gallery-cell img[data-thumbnail-reveal=decoded]").first.wait_for()
        page.locator("[data-derived-score-preview-histogram] svg").wait_for()
        page.get_by_role("button", name="Z-normalize numeric term 1").click()
        for action, name in (
            ("rank", "Sort by score"), ("reverse", "Toggle sort direction"),
            ("rerank", "Sort by score"), ("reset", "Table order"),
        ):
            if action == "rerank":
                # Editing a weight keeps the metric key. Until applied it must
                # use a local preview, even with the old ranking still visible.
                page.get_by_label("Numeric weight 1", exact=True).fill("2")
                page.locator("[data-derived-score-status]").filter(has_text="loaded images").wait_for()
            if action == "reset":
                _open_score_reset(page)
            trigger = page.get_by_role("option" if action == "reset" else "button", name=name, exact=True)
            held: list[Any] = []
            page.route("**/folders/query", lambda route: held.append(route), times=1)
            page.evaluate(_WATCH_SCORE)
            with page.expect_request("**/folders/query"):
                trigger.click()
            page.wait_for_function("() => scoreTrace.pending >= 2 || scoreTrace.violations.length")
            response = held[0].fetch()
            data = response.json()
            score = data["derived_metric_status"]
            values = [item["metrics"][score["key"]] for item in data["items"]]
            page.evaluate("expected => { scoreTrace.expected = expected }", {
                "min": min(values), "max": max(values), "count": len(values),
                "scored": score["valid_count"], "name": score["display_name"],
                "key": score["key"], "action": action,
                "photo": data["items"][0]["path"].split("/")[-1],
            })
            held[0].fulfill(response=response)
            page.wait_for_function("() => scoreTrace.after >= 3 || scoreTrace.violations.length")
            trace = page.evaluate("() => scoreTrace")
            result[action] = trace
            result["violations"].extend(trace["violations"])
            if result["violations"]:
                break
            if action == "rank":
                _inspect_ranked_photos(page, score["key"], data["items"][:2])
            if action == "rerank":
                result["reopen"] = _reopen_ranked_score(page, score["key"], data["items"][1]["path"])
            if action == "reset":
                _retry_score_distribution(page, score["key"])
        if not result["violations"]:
            result["reorder"] = _reorder_in_viewer(browser, base_url, timeout_ms)
        return result
    finally:
        page.close()


def _reopen_ranked_score(page: Any, key: str, path: str) -> dict[str, Any]:
    """Keep the same field names while changing both the formula and the photo."""
    metrics = page.get_by_role("button", name="Metrics and Filters", exact=True)
    editor = page.get_by_role("button", name="Derived Score", exact=True)
    page.locator(".gallery-cell").first.click()
    metrics.click()
    page.locator(f'[data-metric-card-host="{key}"][data-facet-state=ready] input').first.wait_for()
    category = page.locator('[data-categorical-card] [title^="Selected value:"]')
    category.wait_for()
    previous = category.get_attribute("title")
    editor.click()
    page.locator(".gallery-cell").nth(1).click()
    page.get_by_label("Intercept", exact=True).fill("100")
    page.get_by_role("button", name="Apply score", exact=True).click()
    page.wait_for_function("""() =>
      +document.querySelector('[data-metric-rail-state=ready]')?.dataset.metricRailMin > 90 &&
      +document.querySelector('.inspector-metrics [data-highlighted=true] button')?.title > 90""")
    held: list[Any] = []
    page.route("**/folders/facets", lambda route: held.append(route), times=1)
    page.evaluate(_WATCH_REOPEN, {"key": key, "path": path, "previous": previous})
    with page.expect_request("**/folders/facets"):
        metrics.click()
    page.wait_for_function("reopened.frames >= 3 || reopened.failure")
    held[0].continue_()
    page.wait_for_function("reopened.settled || reopened.failure")
    trace = page.evaluate("reopened")
    if trace.get("failure"):
        raise SmokeFailure(f"Metrics reopened with another photo or formula: {trace!r}")
    page.get_by_role("button", name="Clear selection, 1 selected", exact=True).click()
    editor.click()
    page.locator("[data-derived-score-preview-histogram] svg").wait_for()
    return trace


_WATCH_REOPEN = """({key, path, previous}) => {
  const trace = window.reopened = {frames: 0};
  const get = selector => document.querySelector(selector);
  const photo = () => get('.gallery-cell[aria-selected=true] img');
  const source = photo().currentSrc, transform = getComputedStyle(photo()).transform;
  requestAnimationFrame(function inspect() {
    const card = get('[data-metric-card-host]');
    if (card?.offsetWidth) {
      const selected = '[data-count-role=selected]';
      const score = card.querySelector(selected)?.title;
      const group = get('[data-categorical-card]');
      const category = group?.querySelector(selected)?.title;
      const value = get('.inspector-metrics [data-highlighted=true] button')?.title;
      const rail = get('[data-metric-rail-state=ready]')?.dataset;
      const fields = Array.from(card.querySelectorAll('input'));
      const [min, max] = fields.map(input => input.title);
      const hints = fields.every(input => {
        const rounded = Number(Number(input.title).toFixed(8));
        return !input.value && input.placeholder === (rounded === Number(input.title) ? input.title : '≈' + rounded);
      });
      const image = photo();
      trace.frames++;
      trace.category ??= category;
      if (image?.currentSrc !== source || image.alt !== path.split('/').pop() || !image.complete ||
          !image.naturalWidth || image.dataset.thumbnailReveal !== 'decoded' ||
          getComputedStyle(image).opacity !== '1' || getComputedStyle(image).transform !== transform ||
          !rail || rail.metricRail !== key || card.dataset.metricCardHost !== key ||
          !hints || min !== rail.metricRailMin || max !== rail.metricRailMax || !card.querySelector('svg rect') ||
          !(+value > 90) || score !== 'Selected value: ' + value || !category?.startsWith('Selected value: ') ||
          category === previous || category !== trace.category) {
        trace.failure = {score, value, min, max, category, hints};
        return;
      }
      if (trace.frames >= 3 && !group.closest('[inert]')) {
        trace.settled = true;
        return;
      }
    }
    requestAnimationFrame(inspect);
  });
}"""


def _retry_score_distribution(page: Any, key: str) -> None:
    """Fail only the applied chart. Retry it in place without resampling rows."""
    slot = page.locator(_SELECTORS["score_preview"])
    chart = slot.locator("svg")
    histogram = chart.evaluate("el => el.outerHTML")
    requests: list[Any] = []

    def interrupt(route: Any) -> None:
        if route.request.post_data_json["facet_fields"]["metric_keys"] != [key]:
            route.continue_()
            return
        requests.append(route)
        if len(requests) == 1:
            route.fulfill(status=400, json={"detail": "Test failure"})

    page.route("**/folders/facets", interrupt)
    page.reload()
    retry = slot.get_by_role("button", name="Retry score distribution")
    retry.wait_for()
    page.locator("[data-derived-score-rank]").scroll_into_view_if_needed()
    if not retry.evaluate("""el => {
        const {x, y, width, height} = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }"""):
        raise SmokeFailure("Retry is out of reach at the failed score chart")
    with page.expect_request("**/folders/facets"):
        retry.press("Enter")
    slot.locator('button[aria-busy=true][aria-disabled=true]').wait_for()
    if len(requests) != 2 or chart.count():
        raise SmokeFailure("Retry duplicated work or showed a local score sample")
    requests[1].continue_()
    chart.wait_for()
    if (chart.evaluate("el => el.outerHTML") != histogram
            or not slot.evaluate("el => el === document.activeElement") or retry.count()):
        raise SmokeFailure("Retry lost the applied distribution or keyboard position")


def _inspect_ranked_photos(page: Any, key: str, items: list[dict[str, Any]]) -> None:
    """The raw item endpoint has no score. Check the first frame of each new photo."""
    ranked = page.locator("[data-derived-score-rank][data-sorted]")
    ranked.press("ArrowRight")
    if not ranked.evaluate("button => button === document.activeElement"):
        raise SmokeFailure("Sorting without a selection moved focus out of the score editor")
    cell = page.locator(".gallery-cell").first
    cell.click()
    field = page.locator('.inspector-metrics [data-highlighted="true"]')
    field.wait_for()
    cell.press("Enter")
    page.locator('img[data-viewer-image="preview"]').wait_for()
    _watch_ranked_step(page, key, {item["path"]: item["metrics"][key] for item in items})
    page.keyboard.press("ArrowRight")
    _finish_ranked_step(page)
    # Both docked tools resume from the selected photo in the new order.
    _step_from_tool(page, ranked, "ArrowLeft", items[0]["path"])
    panel = page.locator(f'[data-inspector-presented-path="{items[0]["path"]}"]')
    star = panel.get_by_role("button", name="3 stars", exact=True)
    _step_from_tool(page, star, "ArrowRight", items[1]["path"])
    # Further sort assertions expect the first result, independent of a
    # retained selection that would otherwise anchor the reversed order.
    page.get_by_role("button", name="Clear selection, 1 selected", exact=True).click()


def _step_from_tool(page: Any, control: Any, key: str, path: str) -> None:
    page.evaluate("""path => {
      window.toolStep = null;
      window.addEventListener('keydown', () => requestAnimationFrame(() => {
        const cell = document.activeElement;
        const img = cell.querySelector('img[data-thumbnail-reveal="decoded"]');
        const box = img?.getBoundingClientRect();
        const view = document.querySelector('.gallery-grid').getBoundingClientRect();
        window.toolStep = {focus: cell.id || cell.ariaLabel, ready:
          cell.id === 'cell-' + encodeURIComponent(path) && cell.matches('[aria-selected=true]:focus-visible') &&
          img?.currentSrc && img.complete && img.naturalWidth && getComputedStyle(img).opacity === '1' &&
          box.bottom > view.top && box.top < view.bottom};
      }), {once: true, capture: true});
    }""", path)
    control.press(key)
    frame = page.wait_for_function("() => window.toolStep").json_value()
    if not frame.get("ready"):
        raise SmokeFailure(f"{key} from the docked tool lost the ranked photo {path}: {frame}")


def _watch_ranked_step(
    page: Any, key: str, rows: dict[str, float], *, positions: tuple[str, str] = ("Image 1", "Image 2"),
) -> None:
    page.evaluate("""({key, rows, positions}) => {
      const trace = window.rankedStep = {frames: 0, held: 0};
      const sample = () => {
        const img = document.querySelector('img[data-viewer-image="preview"]');
        const field = document.querySelector('.inspector-metrics [data-highlighted=true]');
        const path = img?.dataset.currentPath;
        const value = field?.querySelector('button')?.title;
        const ordinal = document.querySelector('.viewer-progress')?.textContent;
        const index = Object.keys(rows).indexOf(path);
        if (!img?.complete || !img.naturalWidth || getComputedStyle(img).opacity !== '1' ||
            ordinal !== positions[index] + ' of 1,585' ||
            field?.dataset.inspectorRowId !== 'metric:' + key || !value || Number(value) !== rows[path]) {
          trace.failure = {path, value, ordinal, expected: rows[path]};
          return;
        }
        if (index === 1) trace.frames++;
        else if (document.querySelector('[data-viewer-loading-state]')?.dataset.currentPath !== path) trace.held++;
        if (trace.frames < 3) requestAnimationFrame(sample);
      };
      sample();
    }""", {"key": key, "rows": rows, "positions": positions})


def _finish_ranked_step(page: Any) -> None:
    page.wait_for_function("rankedStep.frames >= 3 || rankedStep.failure")
    if failure := page.evaluate("rankedStep.failure"):
        raise SmokeFailure(f"The Inspector showed a score from another photo: {failure!r}")
    page.keyboard.press("Escape")
    page.locator('[data-viewer-loading-state]').wait_for(state="detached")


def _reorder_in_viewer(browser: Any, base_url: str, timeout_ms: float) -> dict[str, int]:
    """The first two photos in a visit move to opposite ends of the revised order."""
    with browser.new_page(viewport={"width": 390, "height": 744}, has_touch=True) as page:
        page.set_default_timeout(timeout_ms)
        page.goto(f"{base_url}/?tool=derived&sort=builtin:row:asc#/metrics")
        _select_numeric_metric(page, "quality_score")
        rank = page.get_by_role("button", name="Sort by score", exact=True)
        rank.scroll_into_view_if_needed()
        panel = page.locator(".derived-panel")
        before = panel.evaluate("el => el.scrollTop")
        rank.tap()
        panel.wait_for(state="hidden")
        first = page.locator('.gallery-cell img[alt="item_1584.jpg"][data-thumbnail-reveal="decoded"]')
        first.wait_for()
        page.locator('[data-toolbar-control="folders"]').tap()
        sorted_button = page.locator('[data-derived-score-rank][data-sorted]')
        sorted_button.wait_for()
        if abs(panel.evaluate("el => el.scrollTop") - before) > 1:
            raise SmokeFailure("Reopening the score panel lost the scroll position")
        page.set_viewport_size({"width": 1366, "height": 768})
        # WebKit can still have a modal drawer and an inert grid until the
        # first resize event. Wait for the tool to dock before targeting a cell.
        page.locator('#sidebar-left[data-temporary="false"]').wait_for()
        page.locator(".gallery-cell").first.press("Enter")
        page.locator('img[data-viewer-image="preview"][data-current-path="/metrics/item_1584.jpg"]').wait_for()
        _select_numeric_metric(page, "zz_probe_metric_01")
        page.get_by_role("button", name="Apply score", exact=True).click()
        field = page.locator('.inspector-metrics [data-highlighted=true]')
        field.locator('button[title="0"]').wait_for()
        rank.wait_for()
        target = "/metrics/item_1583.jpg"
        key = field.get_attribute("data-inspector-row-id").removeprefix("metric:")
        _watch_ranked_step(
            page, key, {"/metrics/item_1584.jpg": 0, target: 1},
            positions=("Previous orderImage 1", "Previous orderImage 2"),
        )
        pending: list[Any] = []
        page.route("**/folders/query", lambda route: pending.append(route), times=1)
        page.keyboard.press("ArrowRight")
        page.wait_for_function("rankedStep.held >= 3 || rankedStep.failure")
        if not pending or pending[0].request.post_data_json.get("window_paths") != [target]:
            raise SmokeFailure("The viewer did not request the next photo's exact score")
        page.keyboard.press("3")
        page.locator(".rating-confirmation").filter(has_text="Rating skipped.").wait_for()
        pending[0].continue_()
        _finish_ranked_step(page)
        focused = page.locator('.gallery-cell:focus[aria-selected=true][id$="item_1583.jpg"]')
        focused.wait_for()
        result = page.evaluate("rankedStep")
        focused.press("Enter")
        _step_during_rank(page, rank)
        result["sorted"] = page.evaluate("rankedStep.frames")
        result["offpage"] = _rank_during_lookup(page, rank, key)
        result["outside"] = _rank_outside_results(page, base_url)
        return result


def _step_during_rank(page: Any, rank: Any) -> None:
    """A step queued during explicit sort must follow the replacement order once."""
    page.locator('img[data-viewer-image="preview"][data-current-path="/metrics/item_1583.jpg"]').wait_for()
    _select_numeric_metric(page, "contrast_score")
    page.evaluate("""() => {
      const trace = window.rankedStep = {frames: 0, held: 0};
      const sample = () => {
        const image = document.querySelector('img[data-viewer-image="preview"]');
        const path = image?.dataset.currentPath;
        const ordinal = document.querySelector('.viewer-progress')?.textContent;
        const value = document.querySelector('.inspector-metrics [data-highlighted=true] button')?.title;
        const old = path === '/metrics/item_1583.jpg' && ordinal === 'Image 1 of 1,585' && value === '1';
        const updated = path === '/metrics/item_1583.jpg' && ordinal === 'Image 1,584 of 1,585'
          && value && Math.abs(Number(value) - 1 / 1584) < 1e-12;
        const next = path === '/metrics/item_1584.jpg' && ordinal === 'Image 1,585 of 1,585' && value === '0';
        if (!image?.complete || !image.naturalWidth || getComputedStyle(image).opacity !== '1'
            || !(old || updated || next) || (trace.frames && !next)) {
          trace.failure = {path, ordinal, value};
          return;
        }
        if (next) trace.frames++;
        if (old && trace.waiting) trace.held++;
        if (trace.frames < 3) requestAnimationFrame(sample);
      };
      sample();
    }""")
    pending: list[Any] = []
    page.route("**/folders/query", lambda route: pending.append(route), times=1)
    with page.expect_request("**/folders/query"):
        rank.click()
    page.keyboard.press("ArrowRight")
    page.keyboard.press("ArrowRight")
    page.evaluate("rankedStep.waiting = true")
    page.wait_for_function("rankedStep.held >= 3 || rankedStep.failure")
    pending[0].continue_()
    _finish_ranked_step(page)
    page.locator('.gallery-cell:focus[aria-selected=true][id$="item_1584.jpg"]').wait_for()


def _rank_during_lookup(page: Any, rank: Any, key: str) -> int:
    """Adopt the new order while the requested photo still awaits an off-page score."""
    page.keyboard.press("Enter")
    current = "/metrics/item_1584.jpg"
    target = "/metrics/item_1583.jpg"
    page.locator(f'img[data-viewer-image="preview"][data-current-path="{current}"]').wait_for()
    _select_numeric_metric(page, "zz_probe_metric_01")
    page.get_by_role("button", name="Apply score", exact=True).click()
    page.locator(".viewer-progress small").wait_for()
    rank.wait_for()
    pending: list[Any] = []
    page.route("**/folders/query", lambda route: pending.append(route), times=1)
    _watch_ranked_step(
        page, key, {current: 0, target: 1}, positions=("Previous orderImage 1,585", "Image 1"),
    )
    with page.expect_request("**/folders/query"):
        page.keyboard.press("ArrowLeft")
    page.wait_for_function("rankedStep.held >= 3 || rankedStep.failure")
    if pending[0].request.post_data_json.get("window_paths") != [target]:
        raise SmokeFailure("The previous visit did not request the off-page photo's score")
    rank.click()
    page.wait_for_function("rankedStep.frames >= 3 || rankedStep.failure")
    pending[0].continue_()
    _finish_ranked_step(page)
    page.locator('.gallery-cell:focus[aria-selected=true][id$="item_1583.jpg"]').wait_for()
    return page.evaluate("rankedStep.frames")


def _rank_outside_results(page: Any, base_url: str) -> int:
    """Close a compact score drawer, then re-rank into a different half of the table."""
    query = urlencode({
        "tool": "derived", "sort": "builtin:row:desc",
        "derived_metric": json.dumps({
            "id": "score_v1", "version": 1, "intercept": 0, "name": "review",
            "numericTerms": [{"key": "quality_score", "weight": 1, "missing": "invalid", "zNormalize": False}],
            "categoricalTerms": [],
        }),
        "filters": json.dumps({"and": [{"metricRange": {"key": "@derived/score_v1", "min": 0.5}}]}),
    })
    page.set_viewport_size({"width": 720, "height": 500})
    page.goto(f"{base_url}/?{query}#/metrics")
    first = page.locator('.gallery-cell[id$="item_1584.jpg"]')
    first.locator('img[data-thumbnail-reveal="decoded"]').wait_for()
    panel = page.locator(".derived-panel")
    if panel.is_visible():
        page.keyboard.press("Escape")
    first.click()
    opener = page.locator('[data-toolbar-control="folders"]')
    opener.tap()
    rank = page.get_by_role("button", name="Sort by score", exact=True)
    rank.tap()
    panel.wait_for(state="hidden")
    page.locator('.gallery-cell:focus[aria-selected=true][id$="item_1584.jpg"]').wait_for()
    page.keyboard.press("ArrowRight")
    page.locator('.gallery-cell:focus[aria-selected=true][id$="item_1583.jpg"]').press("Enter")
    page.locator('[data-viewer-loading-state=ready]').wait_for()
    opener.tap()
    page.locator("#derived-score-intercept").fill("1")
    page.get_by_label("Numeric weight 1", exact=True).fill("-1")
    page.evaluate("""() => {
      const trace = window.outsideRank = {held: 0, outside: 0};
      const sample = () => {
        const img = document.querySelector('img[data-viewer-image="preview"]');
        const path = img?.dataset.currentPath;
        const label = document.querySelector('.viewer-progress')?.textContent;
        const disabled = document.querySelectorAll('[data-toolbar-slot=nav] [aria-disabled=true]').length;
        const outside = label === 'Outside results' && disabled === 2;
        const old = label === 'Image 2 of 793' && !trace.outside;
        if (path !== '/metrics/item_1583.jpg' || !img.complete || !img.naturalWidth ||
            getComputedStyle(img).opacity !== '1' || document.querySelector('.position-dialog') ||
            !(old || (trace.released && outside))) {
          trace.failure = {path, label, disabled};
          return;
        }
        if (!trace.released) trace.held++;
        if (outside) trace.outside++;
        if (!trace.done) requestAnimationFrame(sample);
      };
      sample();
    }""")
    pending: list[Any] = []
    page.route("**/folders/query", lambda route: pending.append(route), times=1)
    with page.expect_request("**/folders/query"):
        rank.tap()
    page.keyboard.press("ArrowRight")
    page.wait_for_function("outsideRank.held >= 3 || outsideRank.failure")
    page.evaluate("outsideRank.released = true")
    pending[0].continue_()
    page.wait_for_function("outsideRank.outside >= 3 || outsideRank.failure")
    page.keyboard.press("ArrowRight")
    page.keyboard.press("g")
    page.wait_for_function("outsideRank.outside >= 6 || outsideRank.failure")
    page.evaluate("outsideRank.done = true")
    result = page.evaluate("outsideRank")
    if failure := result.get("failure"):
        raise SmokeFailure(f"A missing photo kept a position in the new order: {failure!r}")
    # With no previous position to keep, applying a formula that brings the
    # photo back must restore its actual position and both neighbors.
    opener.tap()
    page.locator("#derived-score-intercept").fill("0")
    page.get_by_label("Numeric weight 1", exact=True).fill("1")
    page.get_by_role("button", name="Apply score", exact=True).tap()
    if panel.is_visible():
        page.keyboard.press("Escape")
    page.locator(".viewer-progress").filter(has_text="Image 2 of 793").wait_for()
    page.keyboard.press("ArrowRight")
    page.locator('img[data-viewer-image="preview"][data-current-path="/metrics/item_1582.jpg"]').wait_for()
    page.locator(".viewer-progress").filter(has_text="Image 3 of 793").wait_for()
    _retry_compact_rank(page, opener, rank)
    page.keyboard.press("Escape")
    page.locator('.gallery-cell:focus[id$="item_0000.jpg"]').wait_for()
    if page.locator("[data-browse-shell]").get_attribute("data-selected-paths") != "[]":
        raise SmokeFailure("An excluded score retained a selection after closing the viewer")
    return result["outside"]


def _retry_compact_rank(page: Any, opener: Any, rank: Any) -> None:
    """A Retry that disappears must leave the keyboard inside the active drawer."""
    opener.tap()
    page.locator("#derived-score-intercept").fill("2")
    page.get_by_label("Numeric weight 1", exact=True).fill("-2")
    page.route("**/folders/query", lambda route: route.fulfill(status=503, json={"detail": "Offline"}), times=2)
    rank.tap()
    retry = page.get_by_role("button", name="Retry", exact=True)
    retry.wait_for()
    opener.tap()
    pending: list[Any] = []
    page.route("**/folders/query", lambda route: pending.append(route), times=1)
    with page.expect_request("**/folders/query"):
        retry.press("Enter")
    retry.wait_for(state="detached")
    if not page.evaluate("""() => new Promise(resolve => requestAnimationFrame(() => {
      const focus = document.activeElement;
      const image = document.querySelector('img[data-viewer-image="preview"]');
      resolve(!!focus.closest('.sidebar-pane[role=dialog]') && focus.getClientRects().length > 0
        && image?.dataset.currentPath === '/metrics/item_1582.jpg' && image.complete && image.naturalWidth > 0
        && document.querySelector('.viewer-progress')?.textContent === 'Image 3 of 793');
    }))"""):
        raise SmokeFailure("Retry lost the viewer position, focused control or photo")
    pending[0].continue_()
    page.locator('.viewer-progress').filter(has_text="Outside results").wait_for(state="attached")
    page.keyboard.press("Escape")
    page.get_by_text("Outside results", exact=True).wait_for()


def _open_score_reset(page: Any) -> None:
    # Playwright scrolls an offscreen option into view before clicking it.
    # Check what a person can see on the first frame before that happens.
    page.evaluate("""() => {
      const frames = window.scoreSortFrames = [];
      requestAnimationFrame(function inspect() {
        const panel = document.querySelector('.dropdown-panel[aria-label="Sort by"]');
        if (!panel || getComputedStyle(panel).visibility !== 'visible') {
          if (!frames.length) requestAnimationFrame(inspect);
          return;
        }
        requestAnimationFrame(inspect);
        if (panel.querySelector('[role="searchbox"]')?.value) return;
        function exposed(row) {
          if (!row) return false;
          const {x, width, top, bottom} = row.getBoundingClientRect();
          return [top + 3, bottom - 3].every(y => row.contains(document.elementFromPoint(x + width / 2, y)));
        }
        const rows = Array.from(panel.querySelectorAll('[role="option"]'));
        const selected = rows.find(row => row.getAttribute('aria-selected') === 'true');
        frames.push({
          selected: exposed(selected) && selected.id === document.activeElement.getAttribute('aria-activedescendant'),
          reset: exposed(rows.find(row => row.textContent === 'Table order')),
          multiple: exposed(rows.find(row => row.textContent === 'Multiple fields…')),
        });
      });
    }""")
    page.locator('.toolbar-shell [data-toolbar-control="sort"] button:visible').first.click()
    page.wait_for_function("() => scoreSortFrames.length")
    search = page.get_by_role("searchbox", name="Search Sort by")
    search.fill("reset")
    if page.get_by_role("listbox", name="Sort by").get_by_role("option").all_inner_texts() != ["Table order"]:
        raise SmokeFailure("Searching for reset did not find Table order")
    # A panel-wide scroll inset can scroll the active row away while the
    # browser brings the search caret back into view after clearing text.
    before = page.evaluate("() => scoreSortFrames.length")
    search.fill("")
    page.wait_for_function("before => scoreSortFrames.length > before", arg=before)
    for frame in page.evaluate("() => scoreSortFrames"):
        if not all(frame.values()):
            raise SmokeFailure(f"Sort hid the active score, Table order or Multiple fields: {frame!r}")


_WATCH_SCORE = """() => {
  const trace = window.scoreTrace = { pending: 0, after: 0, violations: [] };
  const get = selector => document.querySelector(selector);
  const status = get('[data-derived-score-status]');
  const preview = get('[data-derived-score-preview-histogram]');
  const read = () => ({
    order: get('.toolbar-sort-trigger')?.textContent.trim(),
    ranked: !!get('[data-derived-score-rank][data-sorted]'),
    label: preview.querySelector('svg')?.getAttribute('aria-label'),
    status: status.innerText,
    count: preview.querySelector('[title$=" values"]')?.textContent,
    photo: get('.gallery-cell img')?.alt,
  });
  const previous = read();
  const before = JSON.stringify(previous);
  const plottedBars = () => Array.from(preview.querySelectorAll('rect'),
    bar => [bar.getAttribute('x'), bar.getAttribute('height')]);
  const previousBars = JSON.stringify(plottedBars());
  function matches(frame, expected) {
    if (!expected || frame.photo !== expected.photo || !frame.status.includes(expected.scored.toLocaleString()))
      return false;
    if (frame.ranked !== ['rank', 'rerank'].includes(expected.action)) return false;
    const label = (min, max) => expected.name + ' distribution from ' + min + ' to ' + max;
    const rail = get('[data-metric-rail-state=ready]')?.dataset;
    if (expected.action === 'reset') {
      return !rail && frame.order === 'Table order' && frame.label === previous.label
        && frame.count === expected.scored.toLocaleString() + ' values'
        && !frame.status.includes('loaded') && JSON.stringify(plottedBars()) === previousBars;
    }
    if (rail?.metricRail !== expected.key || Number(rail.metricRailCount) !== expected.scored ||
        frame.count !== expected.scored.toLocaleString() + ' values' || frame.status.includes('loaded') ||
        frame.label !== label(rail.metricRailMin, rail.metricRailMax)) return false;
    if (expected.action === 'reverse' ? Number(rail.metricRailMin) !== expected.min
        : Number(rail.metricRailMax) !== expected.max) return false;
    const counts = rail.metricRailBins.split(',').map(Number);
    const peak = Math.max(...counts);
    const bars = Array.from(preview.querySelectorAll('rect'));
    return bars.length === counts.filter(Boolean).length && bars.every(bar => {
      const count = counts[Math.floor(Number(bar.getAttribute('x')))];
      return count && Math.abs(Number(bar.getAttribute('height')) - Math.max(1.5, count / peak * 29)) < 1e-5;
    });
  }
  function check() {
    const frame = read();
    const image = get('.gallery-cell img');
    const expected = trace.expected;
    if (!image?.complete || !image.naturalWidth || image.dataset.thumbnailReveal !== 'decoded'
        || getComputedStyle(image).opacity !== '1' || !preview.querySelector('rect')
        || !get('[data-derived-score-rank]')?.offsetWidth) {
      trace.violations.push('A score change lost a decoded photo, preview or action');
    } else if (JSON.stringify(frame) === before && !trace.after) {
      if (get('.gallery-grid[aria-busy=true]')) trace.pending++;
    } else if (matches(frame, expected)) {
      trace.after++;
    } else {
      trace.violations.push('Score preview disagrees with the displayed page: ' + JSON.stringify(frame));
    }
    if (trace.after < 3 && !trace.violations.length) requestAnimationFrame(check);
  }
  check();
}"""


def _select_numeric_metric(page: Any, metric_key: str) -> None:
    trigger = page.locator(_SELECTORS["numeric_selector"]).first
    trigger.scroll_into_view_if_needed()
    trigger.click()
    panel = page.get_by_role("listbox", name="Numeric metric 1")
    panel.wait_for(state="visible")
    option = panel.locator("button.dropdown-item", has_text=metric_key).first
    if option.count() != 1:
        raise SmokeFailure(f"Derived metric selector is missing {metric_key!r}.")
    if metric_key == "quality_score" and option.locator(".dropdown-item-label").evaluate(
        """el => {
          const text = document.createRange();
          text.selectNodeContents(el);
          return text.getClientRects().length > 1;
        }"""
    ):
        raise SmokeFailure("A compact score field forced quality_score onto two menu lines")
    option.click()


def _wait_for_retained_metric(page: Any, metric_key: str, timeout_ms: float) -> None:
    page.wait_for_function(
        """key => {
          const term = document.querySelector('[data-derived-numeric-term-slot="0"]');
          const slot = document.querySelector('[data-derived-numeric-histogram-slot="0"]');
          const selector = document.querySelector(
            '[data-derived-numeric-key="0"] button[aria-haspopup="listbox"]'
          );
          const presented = term?.getAttribute('data-facet-presented-field');
          return term?.getAttribute('data-facet-requested-field') === key
            && presented !== key
            && term?.hasAttribute('inert')
            && selector?.textContent?.trim() === presented
            && slot?.getAttribute('data-facet-requested-field') === key
            && slot.getAttribute('data-facet-presented-field') === presented
            && slot.getAttribute('aria-busy') === 'true';
        }""",
        arg=metric_key,
        timeout=timeout_ms,
    )


def _wait_for_terminal_metric(
    page: Any,
    metric_key: str,
    terminal_state: str,
    timeout_ms: float,
) -> None:
    try:
        page.wait_for_function(
            """expected => {
              const slot = document.querySelector('[data-derived-numeric-histogram-slot="0"]');
              const term = document.querySelector('[data-derived-numeric-term-slot="0"]');
              const selector = document.querySelector(
                '[data-derived-numeric-key="0"] button[aria-haspopup="listbox"]'
              );
              const histogram = slot?.querySelector('[data-derived-metric-histogram]');
              return term?.getAttribute('data-facet-presented-field') === expected.key
                && !term.hasAttribute('inert')
                && selector?.textContent?.trim() === expected.key
                && slot?.getAttribute('data-facet-presented-field') === expected.key
                && histogram?.getAttribute('data-facet-state') === expected.state;
            }""",
            arg={"key": metric_key, "state": terminal_state},
            timeout=timeout_ms,
        )
    except PlaywrightTimeoutError as exc:
        diagnostic = page.evaluate(
            """() => {
              const slot = document.querySelector('[data-derived-numeric-histogram-slot="0"]');
              const term = document.querySelector('[data-derived-numeric-term-slot="0"]');
              const histogram = slot?.querySelector('[data-derived-metric-histogram]');
              const controller = window.__lensletFacetController;
              return {
                requested: term?.getAttribute('data-facet-requested-field'),
                presented: term?.getAttribute('data-facet-presented-field'),
                inert: term?.hasAttribute('inert'),
                slotPresented: slot?.getAttribute('data-facet-presented-field'),
                state: histogram?.getAttribute('data-facet-state'),
                requestedTarget: document.querySelector('[data-browse-shell]')
                  ?.getAttribute('data-browse-requested-target'),
                requests: controller?.requests?.slice(-3),
                completions: controller?.completions?.slice(-3),
              };
            }"""
        )
        raise SmokeFailure(
            f"Derived metric {metric_key!r} did not settle as {terminal_state!r}: {diagnostic!r}"
        ) from exc


def _wait_for_scope_presentation(page: Any, path: str, timeout_ms: float) -> None:
    page.wait_for_function(
        """expectedPath => {
          const shell = document.querySelector('[data-browse-shell]');
          const grid = document.querySelector('[role="grid"][aria-label="Gallery"]');
          const requested = shell?.getAttribute('data-browse-requested-target');
          const presented = shell?.getAttribute('data-browse-presentation-target');
          if (!requested || requested !== presented) return false;
          try {
            const queryKey = JSON.parse(requested);
            return grid?.getAttribute('data-grid-presentation-phase') === 'steady'
              && grid.getAttribute('aria-busy') !== 'true'
              && queryKey?.[1]?.[1] === expectedPath;
          } catch {
            return false;
          }
        }""",
        arg=path,
        timeout=timeout_ms,
    )


def _read_scope_draft_state(page: Any) -> dict[str, Any]:
    return page.evaluate(
        """() => ({
          sameNode: window.__lensletDerivedScopeNode
            === document.querySelector('[data-derived-score-card]'),
          name: document.querySelector('[data-derived-score-name]')?.value,
          weight: document.querySelector('[data-derived-numeric-weight="0"]')?.value,
          metric: document.querySelector(
            '[data-derived-numeric-key="0"] button[aria-haspopup="listbox"]'
          )?.textContent?.trim(),
        })"""
    )


def exercise_bonus_case(card: Any, field: Any) -> None:
    """Tab keeps the literal value. Only an explicit correction changes the formula."""
    weight = card.get_by_label("Categorical weight 1")
    hint = card.get_by_role("button", name="Use “derived-0”")
    formula = card.locator(_SELECTORS["formula"])
    field.fill("DERIVED-0")
    field.press("Tab")
    if (field.input_value() != "DERIVED-0" or "DERIVED-0" not in formula.input_value()
            or not weight.evaluate("node => document.activeElement === node")
            or not hint.is_visible() or field.get_attribute("aria-describedby") != hint.get_attribute("id")):
        raise SmokeFailure("Case-sensitive bonus lost the literal or its optional spelling correction")
    hint.press("Enter")
    if (field.input_value() != "derived-0" or "derived-0" not in formula.input_value()
            or hint.count() or not weight.evaluate("node => document.activeElement === node")):
        raise SmokeFailure("Choosing a listed spelling did not update the bonus and keep focus")


def wait_for_retained_categorical_term(
    page: Any,
    field_key: str,
    timeout_ms: float,
) -> None:
    page.wait_for_function(
        """key => {
          const term = document.querySelector('[data-derived-categorical-term-slot="0"]');
          const field = term?.querySelector(
            '[data-derived-categorical-key="0"] button[aria-haspopup="listbox"]'
          );
          const value = term?.querySelector('[data-derived-categorical-value="0"]');
          const presented = term?.getAttribute('data-facet-presented-field');
          return term?.getAttribute('data-facet-requested-field') === key
            && presented !== key
            && term.hasAttribute('inert')
            && term.getAttribute('aria-busy') === 'true'
            && field?.textContent?.trim() === presented
            && value?.getAttribute('data-facet-requested-field') === key
            && value.getAttribute('data-facet-presented-field') === presented;
        }""",
        arg=field_key,
        timeout=timeout_ms,
    )


def categorical_term_identity_violations(
    trace: dict[str, Any],
    field_key: str,
    terminal_state: str,
) -> list[str]:
    violations: list[str] = []
    frames = trace.get("frames", [])
    initial_surfaces = frames[0].get("surfaces", {}) if frames else {}
    initial_value = (initial_surfaces.get("value_input") or {}).get("value")
    initial_weight = (initial_surfaces.get("weight") or {}).get("value")
    for frame in frames:
        surfaces = frame.get("surfaces", {})
        term = surfaces.get("categorical_term") or {}
        term_attrs = term.get("attrs", {})
        term_data = term_attrs.get("data", {})
        requested = term_data.get("data-facet-requested-field")
        presented = term_data.get("data-facet-presented-field")
        field_text = str((surfaces.get("categorical_key") or {}).get("text") or "").strip()
        value = surfaces.get("value_control") or {}
        value_data = value.get("attrs", {}).get("data", {})
        if requested == field_key and presented != field_key:
            if (
                term_attrs.get("ariaBusy") != "true"
                or term_attrs.get("ariaDisabled") != "true"
                or field_text != presented
                or value_data.get("data-facet-presented-field") != presented
                or (surfaces.get("value_input") or {}).get("value") != initial_value
                or (surfaces.get("weight") or {}).get("value") != initial_weight
            ):
                violations.append(
                    f"{field_key} mixed its pending categorical row with the retained field"
                )
        if presented == field_key and value_data.get("data-facet-state") != terminal_state:
            violations.append(
                f"{field_key} presented before terminal categorical state {terminal_state}"
            )
        if presented == field_key and terminal_state == "ready" and not (
            surfaces.get("value_input") or {}
        ).get("value"):
            violations.append(f"{field_key} opened a populated bonus with a blank value")
    return sorted(set(violations))


def _identity_violations(
    trace: dict[str, Any],
    metric_key: str,
    terminal_state: str,
    submission: tuple[str, str] | None = None,
) -> list[str]:
    violations: list[str] = []
    for frame in trace.get("frames", []):
        surfaces = frame.get("surfaces", {})
        term = surfaces.get("numeric_term") or {}
        selector = surfaces.get("numeric_selector") or {}
        term_attrs = term.get("attrs", {})
        term_data = term_attrs.get("data", {})
        presented = term_data.get("data-facet-presented-field")
        requested = term_data.get("data-facet-requested-field")
        histogram = surfaces.get("numeric_histogram") or {}
        histogram_data = histogram.get("attrs", {}).get("data", {})
        histogram_state = (
            (surfaces.get("numeric_histogram_content") or {})
            .get("attrs", {})
            .get("data", {})
            .get("data-facet-state")
        )
        selector_text = str(selector.get("text") or "").strip()
        editor = surfaces.get("formula") or {}
        mode = editor.get("attrs", {}).get("data", {}).get("data-formula-mode")
        formula = str(editor.get("value") or "")
        name = (surfaces.get("name") or {}).get("value")
        if requested == metric_key:
            if submission and presented != metric_key:
                if mode != "updating" or (formula, name) != submission:
                    violations.append(f"{metric_key} lost the submitted formula or retained score")
            elif (
                mode != "current" or not presented or presented not in formula
                or (presented != metric_key and metric_key in formula)
                or not name or not formula.startswith((f"{name} =", f"[{name}] ="))
            ):
                violations.append(f"{metric_key} formula did not match the displayed score and metric")
        if requested == metric_key and presented != metric_key:
            if (
                term_attrs.get("inert") is not True
                or term_attrs.get("ariaBusy") != "true"
                or term_attrs.get("ariaDisabled") != "true"
                or selector_text != presented
                or histogram_data.get("data-facet-presented-field") != presented
                or histogram_state == "pending"
            ):
                violations.append(
                    f"{metric_key} mixed its pending numeric row with the retained metric"
                )
        if requested == metric_key and presented == metric_key:
            if (
                term_attrs.get("inert") is True
                or term_attrs.get("ariaBusy") is not None
                or selector_text != metric_key
                or histogram_data.get("data-facet-presented-field") != metric_key
                or histogram_state != terminal_state
            ):
                violations.append(
                    f"{metric_key} presented before terminal numeric state {terminal_state}"
                )
    return sorted(set(violations))


def _exercise_numeric_case(
    page: Any,
    *,
    metric_key: str,
    terminal_state: str,
    facet_config: dict[str, Any],
    max_delta_px: float,
    timeout_ms: float,
) -> dict[str, Any]:
    configure_facets(
        page,
        delays=facet_config.get("delays", {}),
        emptyFields=[],
        explicitEmptyFields=facet_config.get("explicitEmptyFields", []),
        errorFields=facet_config.get("errorFields", []),
    )
    start_painted_frame_trace(
        page,
        page_id="metrics",
        phase=f"derived_numeric_{terminal_state}",
        selectors=_SELECTORS,
    )
    _select_numeric_metric(page, metric_key)
    _wait_for_retained_metric(page, metric_key, timeout_ms)
    _wait_for_terminal_metric(page, metric_key, terminal_state, timeout_ms)
    page.wait_for_timeout(80)
    trace = stop_painted_frame_trace(page)
    summary = summarize_trace(
        trace,
        anchor_names=("numeric_histogram",),
        required_names=tuple(_SELECTORS),
        max_delta_px=max_delta_px,
    )
    summary["violations"].extend(_identity_violations(trace, metric_key, terminal_state))
    if terminal_state == "error":
        score_state = page.locator(
            '[data-derived-numeric-histogram-slot="score-preview"] '
            '[data-derived-metric-histogram]'
        ).get_attribute("data-facet-state")
        if score_state != "error":
            summary["violations"].append(
                f"source facet error did not terminate the score preview: {score_state!r}"
            )
        summary["violations"].extend(_retry_numeric_error(page, metric_key, timeout_ms))
    name = page.locator("[data-derived-score-name]").input_value()
    weight = page.locator('[data-derived-numeric-weight="0"]').input_value()
    if name != "draft-survives" or weight != "7":
        summary["violations"].append(
            f"{metric_key} facet transition reset the active Derived draft"
        )
    return summary


def _retry_numeric_error(page: Any, metric_key: str, timeout_ms: float) -> list[str]:
    retry = page.get_by_role("button", name="Retry loading values", exact=True)
    if retry.count() != 1:
        return ["failed score inputs did not offer one retry"]
    configure_facets(page, delays={metric_key: 450}, errorFields=[])
    retry.scroll_into_view_if_needed()
    start_painted_frame_trace(
        page,
        page_id="metrics",
        phase="derived_numeric_retry",
        selectors={**_SELECTORS, "retry": "[data-derived-score-card] .facet-heading button"},
    )
    retry.press("Enter")
    _wait_for_terminal_metric(page, metric_key, "ready", timeout_ms)
    trace = stop_painted_frame_trace(page)
    saw_retry = False
    for frame in trace["frames"]:
        surfaces = frame["surfaces"]
        action = (surfaces.get("retry") or {}).get("attrs", {})
        term = (surfaces.get("numeric_term") or {}).get("attrs", {})
        histogram = (surfaces.get("numeric_histogram_content") or {}).get("attrs", {})
        state = histogram.get("data", {}).get("data-facet-state")
        if state not in {"error", "ready"} or term.get("inert"):
            return ["retry dropped the settled histogram or blocked score editing"]
        if action.get("ariaBusy") == "true":
            saw_retry = True
            if action.get("ariaDisabled") != "true" or state != "error":
                return ["pending retry remained actionable or lost its retained error"]
    if not saw_retry or retry.count():
        return ["score retry did not progress from busy to recovered"]
    return []


def _exercise_formula_transition(
    page: Any,
    max_delta_px: float,
    timeout_ms: float,
) -> dict[str, Any]:
    configure_facets(page, delays={}, emptyFields=[], explicitEmptyFields=[], errorFields=[])
    _select_numeric_metric(page, "quality_score")
    _wait_for_terminal_metric(page, "quality_score", "ready", timeout_ms)

    target = "zz_probe_metric_26"
    configure_facets(
        page,
        delays={target: 450},
        emptyFields=[],
        explicitEmptyFields=[],
        errorFields=[],
    )
    submission = (f"draft_formula=7*{target}", page.locator(_SELECTORS["name"]).input_value())
    page.locator(_SELECTORS["formula"]).fill(submission[0])
    start_painted_frame_trace(
        page,
        page_id="metrics",
        phase="derived_formula_numeric_transition",
        selectors=_SELECTORS,
    )
    page.locator("[data-derived-formula-apply]").evaluate("button => button.click()")
    _wait_for_retained_metric(page, target, timeout_ms)
    _wait_for_terminal_metric(page, target, "ready", timeout_ms)
    page.wait_for_timeout(80)
    trace = stop_painted_frame_trace(page)
    summary = summarize_trace(
        trace,
        anchor_names=("numeric_term", "numeric_histogram"),
        required_names=tuple(_SELECTORS),
        max_delta_px=max_delta_px,
    )
    summary["violations"].extend(_identity_violations(trace, target, "ready", submission))
    name = page.locator("[data-derived-score-name]").input_value()
    weight = page.locator('[data-derived-numeric-weight="0"]').input_value()
    if name != "draft_formula" or weight != "7":
        summary["violations"].append(
            f"formula application produced unexpected draft values: {name!r}, {weight!r}"
        )
    request_count = int(page.evaluate(
        """() => {
          window.__lensletDerivedScopeNode = document.querySelector('[data-derived-score-card]');
          return window.__lensletFacetController.requests.length;
        }"""
    ))
    start_painted_frame_trace(
        page, page_id="metrics", phase="derived_formula_scope", selectors={"formula": _SELECTORS["formula"]}
    )
    page.evaluate("() => { window.location.hash = '#/metrics'; }")
    _wait_for_scope_presentation(page, "/metrics", timeout_ms)
    page.wait_for_function(
        """expected => window.__lensletFacetController.requests.slice(expected.count)
          .some(request => request.metricFields.includes(expected.key))""",
        arg={"count": request_count, "key": target},
        timeout=timeout_ms,
    )
    _wait_for_terminal_metric(page, target, "ready", timeout_ms)
    for frame in stop_painted_frame_trace(page)["frames"]:
        editor = frame["surfaces"].get("formula") or {}
        mode = editor.get("attrs", {}).get("data", {}).get("data-formula-mode")
        if mode != "current" or editor.get("value") != f"draft_formula = 0 + 7*{target}":
            summary["violations"].append("folder navigation reopened a previously applied formula")
            break
    scope_state = _read_scope_draft_state(page)
    if scope_state != {
        "sameNode": True,
        "name": "draft_formula",
        "weight": "7",
        "metric": target,
    }:
        summary["violations"].append(
            f"compatible folder navigation reset the Derived draft: {scope_state!r}"
        )
    page.evaluate("() => { window.location.hash = '#/'; }")
    _wait_for_scope_presentation(page, "/", timeout_ms)
    _wait_for_terminal_metric(page, target, "ready", timeout_ms)
    return_scope_state = _read_scope_draft_state(page)
    if return_scope_state != {
        "sameNode": True,
        "name": "draft_formula",
        "weight": "7",
        "metric": target,
    }:
        summary["violations"].append(
            f"return folder navigation reset the Derived draft: {return_scope_state!r}"
        )
    summary["scope_draft"] = {
        "forward": scope_state,
        "return": return_scope_state,
    }
    page.evaluate("() => { delete window.__lensletDerivedScopeNode; }")
    return summary


def exercise_derived_numeric_presentations(
    page: Any,
    max_delta_px: float,
    timeout_ms: float,
) -> dict[str, Any]:
    cases = {
        terminal_state: _exercise_numeric_case(
            page,
            metric_key=metric_key,
            terminal_state=terminal_state,
            facet_config=facet_config,
            max_delta_px=max_delta_px,
            timeout_ms=timeout_ms,
        )
        for metric_key, facet_config, terminal_state in (
            ("zz_probe_metric_29", {"delays": {"zz_probe_metric_29": 450}}, "ready"),
            (
                "zz_probe_metric_28",
                {
                    "delays": {"zz_probe_metric_28": 180},
                    "explicitEmptyFields": ["zz_probe_metric_28"],
                },
                "empty",
            ),
            (
                "zz_probe_metric_27",
                {"delays": {"zz_probe_metric_27": 80}, "errorFields": ["zz_probe_metric_27"]},
                "error",
            ),
        )
    }
    formula = _exercise_formula_transition(page, max_delta_px, timeout_ms)
    return {
        "violations": [
            violation
            for summary in (*cases.values(), formula)
            for violation in summary["violations"]
        ],
        "cases": cases,
        "formula_apply": formula,
        "rectangle_deltas_px": formula.get("rectangle_deltas_px", {}),
    }
