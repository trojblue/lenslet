"""Paginated gallery probes for metric distributions, retries and page changes."""

from __future__ import annotations

from typing import Any

from scripts.browser.gui_jitter.grid_dom import (
    list_metric_sort_labels,
    read_toolbar_counts,
    select_sort_option,
    visible_grid_paths,
)
from scripts.browser.gui_jitter.grid_filters import exercise_filter_chips, exercise_page_retry, exercise_rating_scale
from scripts.browser.gui_jitter.grid_media_window import exercise_anchor_refill, exercise_grid_media_window
from scripts.browser.gui_jitter.grid_order import exercise_grid_order
from scripts.browser.gui_jitter.grid_resize import exercise_picker_resize
from scripts.browser.gui_jitter.grid_selection import (
    exercise_anchor_removal,
    exercise_filtered_viewer_paging,
    exercise_off_page_selection,
)
from scripts.browser.gui_jitter.grid_sort import exercise_compound_order, exercise_review_order
from scripts.browser.gui_jitter.grid_trace import (
    _phase_frames,
    _transition_identity_violations,
    start_browse_frame_trace,
    stop_browse_frame_trace,
    wait_for_steady_presentation,
)
from scripts.browser.gui_jitter.shared import wait_for_grid
from scripts.smoke_harness import SmokeFailure


# Delay the real response. Track completion on the request itself so a late
# response from a superseded sort cannot count as a completed retry.
_INSTALL_RAIL_PROBE = """() => {
    const originalFetch = window.fetch.bind(window);
    const probe = window.railProbe = { configs: {}, requests: [] };
    window.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url, location.href).pathname !== '/folders/facets') {
        return originalFetch(input, init);
      }
      let key;
      try {
        const body = input instanceof Request ? await input.clone().text() : init?.body;
        key = JSON.parse(body)?.facet_fields?.metric_keys?.[0];
      } catch {}
      const settings = probe.configs[key];
      if (!settings) return originalFetch(input, init);
      const request = { key, completed: false };
      probe.requests.push(request);
      const response = await originalFetch(input, init);
      await new Promise(resolve => setTimeout(resolve, settings.delayMs));
      request.completed = true;
      if (settings.mode === 'error') {
        return Response.json({ detail: `forced ${key} rail failure` }, { status: 503 });
      }
      if (settings.mode !== 'empty') return response;
      const body = await response.clone().json();
      if (body.metrics) delete body.metrics[key];
      return new Response(JSON.stringify(body), { status: response.status, headers: response.headers });
    };
}"""


def _try_inert_retry(page: Any) -> dict[str, Any]:
    evidence = page.evaluate("""() => {
        const slot = document.querySelector('[data-metric-rail-slot]');
        const button = slot?.querySelector('button');
        const request_count_before_key = railProbe.requests.length;
        button?.focus();
        return {
          inert: slot?.hasAttribute('inert') === true,
          focusAccepted: document.activeElement === button,
          request_count_before_key,
        };
    }""")
    page.keyboard.press("Enter")
    page.wait_for_timeout(50)
    evidence["request_count_after_key"] = page.evaluate("railProbe.requests.length")
    return evidence


def _rail_case(
    page: Any, delays: dict[str, int], mode: str = "ready", *, retry: bool = False,
) -> dict[str, Any]:
    page.evaluate("settings => { Object.assign(railProbe.configs, settings); }", {
        key: {"delayMs": delay, "mode": mode} for key, delay in delays.items()
    })
    case: dict[str, Any] = {}
    start_browse_frame_trace(page)
    for key in delays:
        start = page.evaluate("railProbe.requests.length")
        if retry:
            page.get_by_role("button", name=f"Retry {key} metric distribution").click()
        else:
            select_sort_option(page, key)
        request = page.wait_for_function(
            "([start, key]) => railProbe.requests.slice(start).find(request => request.key === key)",
            arg=[start, key],
        )

        if retry:
            page.wait_for_function("""() =>
                document.querySelector('[data-metric-rail-slot]')?.hasAttribute('inert')
                && document.querySelector('[data-metric-rail-state="error"] button')""")
            case["inert"] = _try_inert_retry(page) if mode == "error" else None
            page.wait_for_function("request => request.completed", arg=request)

    wait_for_steady_presentation(page)
    # On rapid changes the last chosen rail must already be ready at promotion.
    page.wait_for_function("""([key, state]) => {
        const rail = document.querySelector('[data-metric-rail]');
        return rail?.dataset.metricRail === key && (!state || rail.dataset.metricRailState === state);
    }""", arg=[next(reversed(delays)), mode if len(delays) == 1 else None])
    case["frames"] = stop_browse_frame_trace(page)
    case["terminal"] = _table_rail_terminal(page)
    return case


def _complete_pagination(page: Any) -> dict[str, Any]:
    before = _table_rail_terminal(page)
    start_browse_frame_trace(page)
    page.get_by_role("grid", name="Gallery").evaluate("grid => { grid.scrollTop = grid.scrollHeight; }")
    page.wait_for_function("""() => document.querySelector('[role="grid"][aria-label="Gallery"]')
        ?.dataset.gridLoadedCount === '1585'""")
    page.wait_for_function("() => document.querySelector('[data-has-more]')?.dataset.hasMore === 'false'")
    page.wait_for_timeout(80)
    return {"before": before, "after": _table_rail_terminal(page), "frames": stop_browse_frame_trace(page)}


def _rail_violations(cases: dict[str, Any], rapid_keys: list[str]) -> list[str]:
    violations: list[str] = []
    for name, case in cases.items():
        frames = case["frames"]
        if name in {"retry", "retry_error"}:
            pending = _phase_frames(frames, "grace", "loading")
            if {frame["phase"] for frame in pending} != {"grace", "loading"} or any(
                (frame.get("railIdentity") or {}).get("state") != "error"
                or not frame.get("railInteractionDisabled")
                for frame in pending
            ):
                violations.append(f"{name} did not retain one inert error bundle through fresh grace")
        else:
            violations.extend(_transition_identity_violations(f"table metric rail {name}", frames))
        violations.extend(_table_rail_terminal_violations(name, case["terminal"]))
    if _phase_frames(cases["fast"]["frames"], "loading"):
        violations.append("sub-800ms rail response painted loading")
    if not _phase_frames(cases["slow"]["frames"], "loading"):
        violations.append("over-800ms rail response never painted loading")
    steady_keys = {
        (frame.get("railIdentity") or {}).get("key")
        for frame in _phase_frames(cases["rapid"]["frames"], "steady")
    }
    if steady_keys.intersection(rapid_keys[:-1]):
        violations.append(f"rapid rail transition promoted stale intermediates: {steady_keys!r}")
    inert = cases["retry_error"]["inert"] or {}
    if (
        not inert.get("inert")
        or inert.get("focusAccepted")
        or inert.get("request_count_before_key") != inert.get("request_count_after_key")
    ):
        violations.append(f"retained rail retry accepted focus or activation: {inert!r}")
    return violations


def exercise_table_grid_probe(page: Any, base_url: str, timeout_ms: float) -> dict[str, Any]:
    page.goto(base_url, wait_until="domcontentloaded")
    wait_for_grid(page, timeout_ms)
    wait_for_steady_presentation(page)
    baseline_counts = read_toolbar_counts(page)
    baseline_paths = visible_grid_paths(page)
    page.evaluate(_INSTALL_RAIL_PROBE)
    sort_labels = list_metric_sort_labels(page)
    required_keys = ["quality_score", *[f"zz_probe_metric_{index:02d}" for index in range(7)]]
    missing = [key for key in required_keys if key not in sort_labels]
    if missing:
        raise SmokeFailure(f"table-1585 fixture is missing metric sorts {missing!r}")

    rapid = {"zz_probe_metric_01": 900, "zz_probe_metric_02": 650, "zz_probe_metric_03": 100}
    cases = {
        "fast": _rail_case(page, {"quality_score": 180}),
        "slow": _rail_case(page, {"zz_probe_metric_00": 1_100}),
        "rapid": _rail_case(page, rapid),
        "empty": _rail_case(page, {"zz_probe_metric_04": 180}, "empty"),
        "error": _rail_case(page, {"zz_probe_metric_05": 80}, "error"),
        "retry_error": _rail_case(page, {"zz_probe_metric_05": 1_100}, "error", retry=True),
        "retry": _rail_case(page, {"zz_probe_metric_05": 1_100}, retry=True),
    }
    pagination = _complete_pagination(page)
    violations = _rail_violations(cases, list(rapid))
    if baseline_counts.get("current") != 1_585:
        violations.append(f"fixture total was not 1,585: {baseline_counts!r}")
    before = pagination["before"]
    if before.get("loadedCount") != 1_000 or pagination["after"] != {**before, "loadedCount": 1_585}:
        violations.append(f"pagination completion reshaped the authoritative rail: {pagination!r}")
    return {
        "fixture": {"profile": "table-1585", "rows": 1_585},
        "baseline_counts": baseline_counts,
        "baseline_paths": baseline_paths,
        "cases": cases,
        "pagination_completion": pagination,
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


def exercise_paginated_gallery(
    browser: Any, page: Any, base_url: str, timeout_ms: float, *, generated_fixture: bool,
) -> dict[str, Any]:
    checks: dict[str, Any] = {}
    # Run before other checks rate photos in the generated table.
    if generated_fixture:
        with browser.new_page(viewport={"width": 1366, "height": 768}) as visit:
            visit.set_default_timeout(timeout_ms)
            checks["rating_scale"] = exercise_rating_scale(visit, base_url)
        for direction in ("previous", "next"):
            with browser.new_page(viewport={"width": 960, "height": 590}) as visit:
                visit.set_default_timeout(timeout_ms)
                checks[f"retry_{direction}"] = exercise_page_retry(
                    visit, base_url, previous=direction == "previous",
                )
        checks["compound_order"] = exercise_compound_order(browser, base_url, timeout_ms)
    checks.update(exercise_table_grid_probe(page, base_url, timeout_ms))
    checks["selection"] = exercise_off_page_selection(page, base_url)
    checks["media_window"] = exercise_grid_media_window(page, base_url)
    checks["grid_order"] = exercise_grid_order(page, base_url)
    if generated_fixture:
        checks["picker_resize"] = exercise_picker_resize(browser, base_url, timeout_ms, paged=True)
        checks["anchor_removal"] = exercise_anchor_removal(page, base_url)
        checks["anchor_refill"] = exercise_anchor_refill(page, base_url)
        checks["filtered_viewer_paging"] = exercise_filtered_viewer_paging(page, base_url)
        checks["review_order"] = exercise_review_order(page, base_url)
        checks["filter_chips"] = exercise_filter_chips(page, base_url)
    return checks
