"""Live schema-transition evidence for the Metrics painted-frame probe."""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any
from urllib.parse import parse_qs, urlencode, urlsplit

from scripts.browser.gui_jitter.fixtures import METRICS_FIXTURE_ROW_COUNT, METRICS_SHARED_CATEGORY
from scripts.browser.gui_jitter.metrics_controller import (
    hold_facet,
    install_facet_controller,
    release_facet,
)
from scripts.browser.gui_jitter.metrics_controls import switch_left_tool, wait_for_left_tool
from scripts.browser.gui_jitter.metrics_trace import summarize_trace
from scripts.browser.gui_jitter.painted_frames import (
    arm_painted_frame_attribute_change,
    arm_painted_frame_click_action,
    start_painted_frame_trace,
    stop_painted_frame_trace,
)
from scripts.browser.gui_jitter.shared import wait_for_grid, wait_for_selectable_cell

SCHEMA_SELECTORS = {
    "metrics_panel": "[data-metrics-panel]",
    "metric_virtual_list": '[data-virtual-field-list="metric"]',
}

COLD_SELECTORS = {
    "metric": "[data-metric-selector]",
    "category": "[data-categorical-selector]",
    "histogram": "[data-metric-card-host]",
    "field": "[data-categorical-card]",
    "attributes": "[data-attributes-card]",
    "maximum": '[aria-label="quality_score maximum"]',
    "clear": f'[aria-label="Clear {METRICS_SHARED_CATEGORY} filter"]',
    "selected": '[data-categorical-card] button[title="split-1"]',
    "thumbnail": ".gallery-media img",
}


def exercise_cold_filters(
    browser: Any, base_url: str, max_delta_px: float, timeout_ms: float,
) -> dict[str, Any]:
    """A copied view has active filters but no sender-specific panel choices."""
    filters = {"and": [
        {"metricRange": {"key": "quality_score", "min": 0.2, "max": 0.8}},
        {"categoricalIn": {"key": METRICS_SHARED_CATEGORY, "values": ["split-1"]}},
    ]}
    page = browser.new_page(viewport={"width": 740, "height": 560}, reduced_motion="reduce")
    try:
        page.set_default_timeout(timeout_ms)
        page.goto(f"{base_url}/?{urlencode({'filters': json.dumps(filters)})}")
        wait_for_grid(page, timeout_ms)
        page.get_by_role("button", name="Open folders", exact=True).click()
        page.wait_for_function("""selector => {
          const image = document.querySelector(selector)
          return image?.complete && image.naturalWidth && image.dataset.thumbnailReveal === 'decoded'
        }""", arg=COLD_SELECTORS["thumbnail"])
        install_facet_controller(page)
        hold_facet(page, METRICS_SHARED_CATEGORY)
        start_painted_frame_trace(page, page_id="metrics", phase="cold-fields", selectors=COLD_SELECTORS)
        arm_painted_frame_click_action(page, action_id="open-metrics", expected_path="metrics")
        page.get_by_role("button", name="Metrics and Filters", exact=True).click()
        page.wait_for_function("""() => window.__lensletFacetController.requests.length &&
          window.__lensletPaintedFrameTrace.frames.some(frame => frame.marker)""")
        release_facet(page)
        page.wait_for_function("""() => window.__lensletPaintedFrameTrace.frames.some(frame =>
          frame.marker && frame.surfaces.field?.attrs.data['data-facet-state'] === 'ready')""")
        trace = stop_painted_frame_trace(page)
        summary = _cold_filter_summary(trace, max_delta_px)
        params = parse_qs(urlsplit(page.url).query)
        if "metric" in params or "category" in params:
            summary["violations"].append("Inferred fields were written back as explicit choices")
        if not summary["violations"]:
            page.locator(COLD_SELECTORS["clear"]).click()
            page.wait_for_function("""key => !location.search.includes(key)
              && document.querySelector('[data-grid-interaction-disabled="false"]')""", arg=METRICS_SHARED_CATEGORY)
            if not page.locator(COLD_SELECTORS["selected"] + ":focus").count():
                summary["violations"].append("Clearing the shared filter displaced its focused field")
        _check_direct_fields(page, base_url, filters, summary)
        return summary
    finally:
        page.close()


def _check_direct_fields(page: Any, base_url: str, filters: dict[str, Any], summary: dict[str, Any]) -> None:
    """Reload directly into Metrics before the list of available columns is known."""
    held: list[Any] = []
    page.set_viewport_size({"width": 970, "height": 640})
    page.route("**/folders/fields**", lambda route: held.append(route))
    page.add_init_script("""(() => {
      const frames = window.__lensletDirectFields = [];
      const tick = () => {
        const panel = document.querySelector('[data-metrics-panel]');
        if (panel?.getClientRects().length) {
          frames.push({
            busy: panel.getAttribute('aria-busy') === 'true',
            attributes: !!panel.querySelector('[data-attributes-card]')?.getClientRects().length,
            metric: panel.querySelector('[data-metric-selector]')?.textContent,
            category: panel.querySelector('[data-categorical-selector]')?.textContent,
          });
          if (panel.querySelector('[data-categorical-card][data-facet-state="ready"]')) return;
        }
        if (frames.length < 600) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    })()""")
    params = {"filters": json.dumps(filters), "tool": "metrics", "metric": "contrast_score", "category": "review_group"}
    with page.expect_request("**/folders/fields**"):
        page.goto(f"{base_url}/?{urlencode(params)}")
    page.wait_for_function("() => window.__lensletDirectFields.length")
    for route in held:
        route.continue_()
    page.wait_for_function("() => window.__lensletDirectFields.some(frame => frame.category)")
    frames = page.evaluate("() => window.__lensletDirectFields")
    summary["direct_fields"] = {"first": frames[0], "available": frames[-1]}
    if not frames[0]["busy"] or any(frame["attributes"] and frame["busy"] for frame in frames):
        summary["violations"].append("Direct Metrics link showed Attributes before the available fields were known")
    if any(not frame["busy"] and (
        frame.get("metric") != "contrast_score" or frame.get("category") != "review_group" or not frame["attributes"]
    ) for frame in frames):
        summary["violations"].append("Direct Metrics link ignored explicit field choices on first paint")


def _cold_filter_summary(trace: dict[str, Any], max_delta_px: float) -> dict[str, Any]:
    frames = [frame for frame in trace["frames"] if frame["marker"]]
    anchors = ("metric", "category", "histogram", "field", "attributes", "clear", "maximum")
    summary = summarize_trace(
        {"frames": frames}, anchor_names=anchors, required_names=anchors, max_delta_px=max_delta_px,
    )
    violations = summary["violations"]
    _check_gallery_thumbnail(trace, violations)
    states = []
    for frame in frames:
        surfaces = frame["surfaces"]
        field = surfaces["field"] or {}
        state = field.get("attrs", {}).get("data", {}).get("data-facet-state")
        states.append(state)
        if any(not (surfaces[key] or {}).get("visible") for key in anchors):
            violations.append("Metrics hid a card, input, clear action or following control")
        category = surfaces["category"] or {}
        if ((surfaces["metric"] or {}).get("text") != "quality_score"
                or category.get("text") != METRICS_SHARED_CATEGORY
                or (surfaces["maximum"] or {}).get("value") != "0.8"):
            violations.append("Fields did not match the shared filters from first paint")
        if category and field and category["rect"]["width"] > field["rect"]["width"] + max_delta_px:
            violations.append("Long category name stretched the field selector beyond the panel")
        busy = category.get("attrs", {}).get("ariaBusy")
        if state == "pending":
            if busy != "true" or surfaces["selected"]:
                violations.append("A pending category was not marked busy or exposed rows too soon")
            if "Loading values" not in field["text"] or "Population: —" not in field["text"]:
                violations.append("The first request showed a false empty or count")
        elif state == "ready":
            selected = surfaces["selected"] or {}
            if (busy or selected.get("attrs", {}).get("ariaPressed") != "true"
                    or not selected.get("visible") or "317 of 528" not in selected["text"]
                    or "3 values" not in field["text"] or "Filtered: 317" not in field["text"]):
                violations.append("The category did not promote the selected row and counts together")
        else:
            violations.append(f"Unexpected cold category state: {state}")
    if not states or states[0] != "pending" or states[-1] != "ready":
        violations.append("Expected the initial pending frame and the settled category")
    summary["first_field_state"] = states[0] if states else None
    summary["violations"] = list(dict.fromkeys(violations))
    return summary


def _check_gallery_thumbnail(trace: dict[str, Any], violations: list[str]) -> None:
    first = (trace["frames"][0]["surfaces"]["thumbnail"] or {}).get("image") or {}
    identity = ("currentSrc", "naturalWidth", "naturalHeight", "transform", "rgb")
    for frame in trace["frames"]:
        image = (frame["surfaces"]["thumbnail"] or {}).get("image") or {}
        if (not image.get("rgb") or not image["complete"] or image["opacity"] != "1"
                or any(image[key] != first.get(key) for key in identity)):
            violations.append("Opening Metrics lost the decoded gallery image")
            break


def exercise_panel_projection(
    browser: Any, base_url: str, max_delta_px: float, timeout_ms: float,
) -> dict[str, Any]:
    """Changing a chart needs one photo's values, even in a paged gallery."""
    page = browser.new_page(viewport={"width": 1366, "height": 768}, reduced_motion="reduce")
    cell = '[role=gridcell][id$="item_0000.jpg"]'
    selectors = {
        "selector": "[data-metric-selector]", "chart": "[data-metric-card-host]",
        "before": '[data-metric-card-host] [title="Selected value: 1"]',
        "after": '[data-metric-card-host] [title="Selected value: 0"]',
        "category": '[data-categorical-card] [title="Selected value: known-0"]',
        "thumbnail": f"{cell} img",
    }
    held: list[Any] = []
    windows: list[int] = []
    try:
        page.set_default_timeout(timeout_ms)
        page.add_init_script("localStorage.setItem('rightOpen', '0')")
        page.goto(f"{base_url}/?tool=metrics&metric=contrast_score&category=custom_group&sort=builtin:row:asc")
        wait_for_grid(page, timeout_ms)
        wait_for_selectable_cell(page.locator(cell))
        page.locator(cell).click()
        page.locator(selectors["before"]).wait_for()
        page.locator(selectors["category"]).wait_for()
        page.on("request", lambda r: windows.append(r.post_data_json["offset"]) if r.url.endswith("/folders/query") else None)
        page.route("**/item/detail?*", lambda route: held.append(route))
        page.locator("[data-metric-selector] button").click()
        start_painted_frame_trace(page, page_id="metrics", phase="panel-projection", selectors=selectors)
        arm_painted_frame_click_action(page, action_id="change-field", expected_path="quality_score")
        with page.expect_response("**/folders/facets"):
            page.get_by_role("option", name="quality_score", exact=True).click()
        page.wait_for_function("() => window.__lensletPaintedFrameTrace.frames.filter(f => f.marker).length >= 4")
        for route in held:
            route.continue_()
        page.wait_for_function("() => window.__lensletPaintedFrameTrace.frames.some(f => f.surfaces.after?.visible)")
        trace = stop_painted_frame_trace(page)
        summary = summarize_trace(
            trace, anchor_names=("selector", "category"), required_names=("selector", "category", "chart"),
            max_delta_px=max_delta_px,
        )
        violations = summary["violations"]
        _check_gallery_thumbnail(trace, violations)
        for frame in trace["frames"]:
            surfaces = frame["surfaces"]
            name = (surfaces["selector"] or {}).get("text")
            value = {"contrast_score": "before", "quality_score": "after"}.get(name)
            chart = (surfaces["chart"] or {}).get("histogram") or {}
            if (not value or not (surfaces[value] or {}).get("visible") or not chart.get("plotted")
                    or not (surfaces["category"] or {}).get("visible")):
                violations.append("A chart and the selected photo's value disagreed during a field change")
                break
        page.get_by_role("button", name="Show all metrics").click()
        page.locator('[data-metric-card-host="zz_probe_metric_00"][data-facet-state=ready]').first.wait_for()
        summary.update(window_offsets=windows, detail_requests=len(held))
        if windows or len(held) != 1:
            violations.append("Changing or expanding charts reloaded the gallery or duplicated the detail read")
        return summary
    finally:
        page.close()


def exercise_projection_retry(
    browser: Any, base_url: str, max_delta_px: float, timeout_ms: float,
) -> dict[str, Any]:
    """Keep filtered server counts when the gallery fails to load additional fields."""
    page = browser.new_page(viewport={"width": 1366, "height": 768}, reduced_motion="reduce")
    held: list[Any] = []
    cell = '[role=gridcell][id$="item_0000.jpg"]'
    selectors = {
        "histogram": "[data-metric-card-host]", "field": "[data-categorical-card]",
        "row": '[data-categorical-card] button[title="known-0"]', "attributes": "[data-attributes-card]",
        "selected": '[data-metric-card-host] [title="Selected value: 1"]',
        "selected_category": '[data-categorical-card] [title="Selected value: known-0"]',
        "retry": ".notice-retry", "thumbnail": f"{cell} img",
    }
    try:
        page.set_default_timeout(timeout_ms)
        page.goto(f"{base_url}/?q=item_00&sort=builtin:row:asc")
        wait_for_grid(page, timeout_ms)
        wait_for_selectable_cell(page.locator(cell))
        page.locator(cell).click()
        page.locator(f'{cell}[aria-selected=true] img[data-thumbnail-reveal=decoded]').wait_for()
        page.route("**/folders/query", lambda route: held.append(route)
                   if route.request.post_data_json["projection"]["metric_keys"] else route.continue_())
        start_painted_frame_trace(page, page_id="metrics", phase="projection-retry", selectors=selectors)
        arm_painted_frame_click_action(page, action_id="open-metrics", expected_path="metrics")
        with page.expect_request("**/folders/query"):
            page.get_by_role("button", name="Metrics and Filters", exact=True).click()
        page.wait_for_function("() => window.__lensletPaintedFrameTrace.frames.some(f => f.marker)")
        held[0].fulfill(status=422, json={"detail": "Projected fields unavailable"})
        page.wait_for_function("""() => window.__lensletPaintedFrameTrace.frames.some(({surfaces: s}) =>
          s.retry?.visible && (s.selected?.visible || s.histogram?.attrs.data['data-facet-state'] === 'empty'))""")
        arm_painted_frame_click_action(page, action_id="retry", expected_path="metrics")
        with page.expect_request("**/folders/query"):
            page.get_by_role("button", name="Retry", exact=True).click()
        page.wait_for_function("""() => window.__lensletPaintedFrameTrace.frames.some(f =>
          f.marker?.actionId === 'retry' && f.surfaces.retry?.attrs.ariaBusy === 'true')""")
        held[1].continue_()
        page.wait_for_function("""() => window.__lensletPaintedFrameTrace.frames.some(f =>
          f.marker?.actionId === 'retry' && !f.surfaces.retry?.visible)""")
        summary = _projection_summary(stop_painted_frame_trace(page), max_delta_px)
        page.unroute("**/folders/query")
        _check_unavailable_sort(page, base_url, summary)
        return summary
    finally:
        page.close()


def _check_unavailable_sort(page: Any, base_url: str, summary: dict[str, Any]) -> None:
    """A missing sort field disables the page query. Only Reset sort can recover it."""
    page.goto(f"{base_url}/?tool=metrics&sort=metric:desc:absent_score")
    reset = page.get_by_role("button", name="Reset sort", exact=True)
    reset.wait_for()
    metrics = ("[data-metric-card-host]", "[data-categorical-card]")
    term = '[data-derived-numeric-histogram-slot="0"] [data-derived-metric-histogram]'
    preview = "[data-derived-score-preview-histogram] [data-derived-metric-histogram]"
    unavailable = summary["unavailable_sort"] = {}
    for tool, selectors in (("metrics", metrics), ("derived", (term, preview))):
        if tool == "derived":
            page.get_by_role("button", name="Derived Score", exact=True).click()
        states = [page.locator(selector).get_attribute("data-facet-state") for selector in selectors]
        unavailable[tool] = states
        if states != ["error", "error"] or page.get_by_role("button", name="Retry").count():
            summary["violations"].append(f"{tool} did not settle with Reset sort as the only recovery")
    reset.press("Enter")
    page.locator(f"{preview}[data-facet-state=ready] svg").wait_for()
    page.get_by_role("button", name="Metrics and Filters", exact=True).click()
    for selector in metrics:
        page.locator(f"{selector}[data-facet-state=ready]").wait_for()


def _projection_summary(trace: dict[str, Any], max_delta_px: float) -> dict[str, Any]:
    frames = [frame for frame in trace["frames"] if frame["marker"]]
    anchors = ("histogram", "field", "attributes")
    summary = summarize_trace(
        {"frames": frames}, anchor_names=anchors, required_names=anchors, max_delta_px=max_delta_px,
    )
    violations = summary["violations"]
    _check_gallery_thumbnail(trace, violations)
    ready = selected = False
    for frame in frames:
        surfaces = frame["surfaces"]
        chart, field, row = (surfaces[name] or {} for name in ("histogram", "field", "row"))
        states = {card.get("attrs", {}).get("data", {}).get("data-facet-state") for card in (chart, field)}
        if states == {"pending"} and not ready:
            if any("Population: —" not in card["text"] for card in (chart, field)):
                violations.append("The pending projection showed a false population")
            continue
        ready = True
        if states != {"ready"} or not (chart.get("histogram") or {}).get("plotted"):
            violations.append("A failed gallery projection erased the histogram or categories")
        counts = ("Filtered: 100 of ", f"Population: {METRICS_FIXTURE_ROW_COUNT:,}")
        if any(count not in card.get("text", "") for count in counts for card in (chart, field)):
            violations.append("Metrics lost the full or filtered counts during recovery")
        if not row.get("visible") or "25 of 397" not in row["text"] or "4 values" not in field.get("text", ""):
            violations.append("The matching category row or its counts disappeared")
        value = bool((surfaces["selected"] or {}).get("visible"))
        if "Missing" in chart.get("text", "") or (selected and not value):
            violations.append("A projected field failure lost the selected image's known value")
        category = surfaces["selected_category"] or {}
        if value != bool(category.get("visible")) or value and (
            "1 selected" not in row.get("text", "") or "known-0" not in category.get("text", "")
        ):
            violations.append("The selected category disagreed with the selected metric")
        selected |= value
    if not selected:
        violations.append("Failed projection never presented the selected metric")
    summary["violations"] = list(dict.fromkeys(violations))
    return summary


def exercise_metric_schema_transitions(page: Any, timeout_ms: float) -> dict[str, Any]:
    schema_a = _metric_schema(page)
    bottom_initial = _scroll_metric_list_to_bottom(page, timeout_ms)
    switch_left_tool(page, "derived", timeout_ms)
    hidden_b_trace = _trace_action(
        page,
        "schema-hidden-b",
        lambda: page.locator("[data-derived-score-apply]").click(),
        lambda: _wait_for_derived_schema(page, len(schema_a) + 1, timeout_ms),
        arm_schema_change=True,
    )
    schema_b = _metric_schema(page)
    transitions = {
        "hidden_b": _schema_transition_summary(hidden_b_trace, schema_b, False),
        "reopen_b": _trace_tool_reopen(page, schema_b, timeout_ms),
    }
    transitions["visible_a_return"] = _trace_schema_action(
        page,
        schema_a,
        True,
        "schema-visible-a-return",
        lambda: page.locator("[data-derived-score-clear]").evaluate("button => button.click()"),
        timeout_ms,
    )
    bottom_before_hidden = _scroll_metric_list_to_bottom(page, timeout_ms)
    switch_left_tool(page, "folders", timeout_ms)
    transitions["hidden_b_again"] = _trace_schema_action(
        page,
        schema_b,
        False,
        "schema-hidden-b-again",
        lambda: page.locator("[data-derived-score-apply]").evaluate("button => button.click()"),
        timeout_ms,
    )
    transitions["hidden_a_return"] = _trace_schema_action(
        page,
        schema_a,
        False,
        "schema-hidden-a-return",
        lambda: page.locator("[data-derived-score-clear]").evaluate("button => button.click()"),
        timeout_ms,
    )
    transitions["reopen_a"] = _trace_tool_reopen(page, schema_a, timeout_ms)
    return {
        "schema_a": schema_a,
        "schema_b": schema_b,
        "bottom_initial": bottom_initial,
        "bottom_before_hidden": bottom_before_hidden,
        "transitions": transitions,
        "violations": [
            f"{name}: {violation}"
            for name, summary in transitions.items()
            for violation in summary["violations"]
        ],
    }


def _trace_schema_action(
    page: Any,
    schema: list[str],
    expected_visible: bool,
    action_id: str,
    action: Callable[[], Any],
    timeout_ms: float,
) -> dict[str, Any]:
    trace = _trace_action(
        page,
        action_id,
        action,
        lambda: _wait_for_schema(page, schema, timeout_ms),
        arm_schema_change=True,
    )
    return _schema_transition_summary(trace, schema, expected_visible)


def _trace_tool_reopen(page: Any, schema: list[str], timeout_ms: float) -> dict[str, Any]:
    trace = _trace_action(
        page,
        "schema-reopen",
        lambda: page.get_by_role("button", name="Metrics and Filters", exact=True).click(),
        lambda: wait_for_left_tool(page, "metrics", timeout_ms),
    )
    return _schema_transition_summary(trace, schema, True)


def _trace_action(
    page: Any,
    action_id: str,
    action: Callable[[], Any],
    wait: Callable[[], Any],
    *,
    arm_schema_change: bool = False,
) -> dict[str, Any]:
    start_painted_frame_trace(
        page,
        page_id="metrics",
        phase=action_id,
        selectors=SCHEMA_SELECTORS,
    )
    if arm_schema_change:
        arm_painted_frame_attribute_change(
            page,
            action_id=action_id,
            expected_path="metrics",
            selector=SCHEMA_SELECTORS["metrics_panel"],
            attribute="data-metric-field-schema",
        )
    else:
        arm_painted_frame_click_action(page, action_id=action_id, expected_path="metrics")
    action()
    wait()
    page.wait_for_timeout(80)
    return stop_painted_frame_trace(page)


def _wait_for_schema(page: Any, schema: list[str], timeout_ms: float) -> None:
    page.wait_for_function(
        "expected => document.querySelector('[data-metrics-panel]')?.getAttribute('data-metric-field-schema') === expected",
        arg=json.dumps(schema, separators=(",", ":")),
        timeout=timeout_ms,
    )


def _wait_for_derived_schema(page: Any, length: int, timeout_ms: float) -> None:
    page.wait_for_function(
        """expectedLength => {
          const raw = document.querySelector('[data-metrics-panel]')?.getAttribute('data-metric-field-schema');
          const schema = raw ? JSON.parse(raw) : [];
          return schema.length === expectedLength && schema.some(key => key.startsWith('@derived/'));
        }""",
        arg=length,
        timeout=timeout_ms,
    )


def _metric_schema(page: Any) -> list[str]:
    raw = page.locator("[data-metrics-panel]").get_attribute("data-metric-field-schema")
    value = json.loads(raw or "[]")
    if not isinstance(value, list) or not all(isinstance(key, str) for key in value):
        raise RuntimeError("Metrics panel did not expose a valid field schema")
    return value


def _scroll_metric_list_to_bottom(page: Any, timeout_ms: float) -> dict[str, Any]:
    boundary = _metric_schema(page)[-1]
    page.locator('[data-virtual-field-list="metric"]').evaluate(
        "list => { list.scrollTop = list.scrollHeight; }"
    )
    state = wait_for_metric_range(page, boundary, timeout_ms)
    return {"scrollTop": state["scrollTop"], "rendered": state["rendered"]}


def wait_for_metric_range(
    page: Any, field: str, timeout_ms: float, *, reset: bool = False,
) -> dict[str, Any]:
    """Capture the rendered range and its query ownership on the same frame."""
    return page.wait_for_function(
        """([field, reset]) => {
          const list = document.querySelector('[data-virtual-field-list="metric"]');
          const panel = document.querySelector('[data-metrics-panel]');
          if (!(list instanceof HTMLElement) || !(panel instanceof HTMLElement)) return false;
          const rendered = JSON.parse(list.dataset.renderedFieldKeys || '[]');
          const requested = JSON.parse(panel.dataset.requestedMetricFields || '[]');
          const scrollTop = list.scrollTop;
          if (!rendered.includes(field) || !requested.includes(field)) return false;
          if (reset) {
            if (scrollTop !== 0 || !rendered.every(key => requested.includes(key))) return false;
          } else if (scrollTop <= 0) return false;
          return {scrollTop, rendered, requested};
        }""",
        arg=[field, reset],
        timeout=timeout_ms,
    ).json_value()


def _schema_transition_summary(
    trace: dict[str, Any],
    schema: list[str],
    expected_visible: bool,
) -> dict[str, Any]:
    expected_schema = json.dumps(schema, separators=(",", ":"))
    expected_batch = schema[:24]
    marked: list[dict[str, Any]] = []
    for frame in trace.get("frames", []):
        marker = frame.get("marker") if isinstance(frame, dict) else None
        surfaces = frame.get("surfaces") if isinstance(frame, dict) else None
        if isinstance(marker, dict) and isinstance(surfaces, dict):
            marked.append(frame)
    if not marked:
        return {
            "first_frame": None,
            "frame_count": 0,
            "violations": ["schema action had no post-action painted frame"],
        }
    first = marked[0]["surfaces"]
    field_list = first.get("metric_virtual_list")
    panel = first.get("metrics_panel")
    panel_data = panel.get("attrs", {}).get("data", {}) if isinstance(panel, dict) else {}
    painted_schema = panel_data.get("data-metric-field-schema")
    rendered = _data_json(field_list, "data-rendered-field-keys")
    requested = _data_json(panel, "data-requested-metric-fields")
    scroll_top = field_list.get("scrollTop") if isinstance(field_list, dict) else None
    visible = field_list.get("visible") if isinstance(field_list, dict) else None
    violations: list[str] = []
    if painted_schema != expected_schema:
        violations.append(
            f"earliest post-action frame painted schema {painted_schema!r}, expected {expected_schema!r}"
        )
    if scroll_top != 0:
        violations.append(f"earliest schema frame retained scrollTop={scroll_top!r}")
    if requested != expected_batch:
        violations.append(f"earliest schema frame requested {requested!r}, expected first batch")
    if expected_visible and not rendered:
        violations.append("earliest visible schema frame rendered no fields")
    if rendered and not set(rendered).issubset(requested):
        violations.append(f"earliest schema frame rendered unowned fields: {rendered!r} vs {requested!r}")
    if not expected_visible and rendered:
        violations.append(f"earliest hidden schema frame rendered fields: {rendered!r}")
    if visible is not expected_visible:
        violations.append(f"earliest schema frame visibility was {visible!r}")
    return {
        "first_frame": {
            "scrollTop": scroll_top,
            "rendered": rendered,
            "requested": requested,
            "visible": visible,
        },
        "frame_count": len(marked),
        "violations": violations,
    }


def _data_json(surface: Any, name: str) -> list[str]:
    if not isinstance(surface, dict):
        return []
    raw = surface.get("attrs", {}).get("data", {}).get(name, "[]")
    try:
        value = json.loads(raw)
    except (TypeError, ValueError):
        return []
    return value if isinstance(value, list) else []
