"""Focused dropdown controls exercised by the Metrics painted-frame probe."""

from __future__ import annotations

from typing import Any
from urllib.parse import urlsplit


_TOOL_LABELS = {"folders": "Folders", "metrics": "Metrics and Filters", "derived": "Derived Score"}


def switch_left_tool(page: Any, tool: str, timeout_ms: float) -> None:
    page.get_by_role("button", name=_TOOL_LABELS[tool], exact=True).click()
    wait_for_left_tool(page, tool, timeout_ms)


def wait_for_left_tool(page: Any, tool: str, timeout_ms: float) -> None:
    page.wait_for_function(
        """expected => {
          const button = document.querySelector(`button[aria-label="${expected.label}"]`);
          const panel = document.querySelector(`[data-left-tool-panel="${expected.tool}"]`);
          return button?.getAttribute('aria-pressed') === 'true'
            && panel instanceof HTMLElement
            && !panel.hidden
            && !panel.closest('[hidden]');
        }""",
        arg={"tool": tool, "label": _TOOL_LABELS[tool]},
        timeout=timeout_ms,
    )


def collapse_left_panel_with_focus_check(page: Any, timeout_ms: float) -> dict[str, Any]:
    page.locator("[data-metric-show-all]").focus()
    page.keyboard.press("Control+b")
    page.wait_for_function(
        "() => document.querySelector('.app-left-panel')?.getAttribute('data-left-content-open') === 'false'",
        timeout=timeout_ms,
    )
    state = page.evaluate(
        """() => {
          const active = document.activeElement;
          const panel = document.querySelector('.app-left-panel');
          return {
            activeTag: active?.tagName || null,
            activeInLeftPanel: Boolean(active && panel?.contains(active)),
            activeInHiddenOrInert: Boolean(active?.closest?.('[hidden], [inert]')),
          };
        }"""
    )
    state["violations"] = []
    if state["activeInLeftPanel"] or state["activeInHiddenOrInert"]:
        state["violations"].append(
            f"collapsed left content retained a hidden focus target: {state!r}"
        )
    return state


def capture_dropdown_first_paint(page: Any, trigger: Any, aria_label: str) -> dict[str, Any]:
    page.evaluate(
        """label => {
          const samples = [];
          const capture = (panel, phase) => {
            if (!(panel instanceof HTMLElement) || panel.getAttribute('aria-label') !== label) return;
            const style = getComputedStyle(panel);
            samples.push({
              phase,
              opacity: Number(style.opacity),
              transform: style.transform,
              animationName: style.animationName,
              visibility: style.visibility,
            });
          };
          const observer = new MutationObserver(records => {
            for (const record of records) {
              for (const node of record.addedNodes) {
                if (!(node instanceof HTMLElement)) continue;
                const panel = node.matches('.dropdown-panel') ? node : node.querySelector('.dropdown-panel');
                if (!(panel instanceof HTMLElement) || panel.getAttribute('aria-label') !== label) continue;
                capture(panel, 'mount');
                requestAnimationFrame(() => {
                  capture(panel, 'raf-1');
                  requestAnimationFrame(() => capture(panel, 'raf-2'));
                });
              }
            }
          });
          observer.observe(document.body, { childList: true, subtree: true });
          window.__lensletDropdownPaint = { samples, observer };
        }""",
        aria_label,
    )
    trigger.scroll_into_view_if_needed()
    trigger.click()
    page.locator(f'[role="listbox"][aria-label="{aria_label}"]').wait_for(state="visible")
    page.wait_for_timeout(60)
    samples = page.evaluate(
        """() => {
          const trace = window.__lensletDropdownPaint;
          trace?.observer?.disconnect();
          return trace?.samples || [];
        }"""
    )
    page.keyboard.press("Escape")
    visible = [sample for sample in samples if sample.get("visibility") != "hidden"]
    violations: list[str] = []
    if not visible:
        violations.append(f"{aria_label} had no visible first-paint sample")
    for sample in visible:
        if abs(float(sample.get("opacity", 0)) - 1.0) > 0.001:
            violations.append(f"{aria_label} painted with opacity {sample.get('opacity')!r}")
        if sample.get("transform") not in {"none", "matrix(1, 0, 0, 1, 0, 0)"}:
            violations.append(f"{aria_label} painted with transform {sample.get('transform')!r}")
        if sample.get("animationName") not in {"none", ""}:
            violations.append(f"{aria_label} retained animation {sample.get('animationName')!r}")
    return {"samples": samples, "violations": violations}


def exercise_operator_dropdowns(page: Any, timeout_ms: float) -> dict[str, Any]:
    checks: dict[str, Any] = {}
    for dimension in ("width", "height"):
        label = f"{dimension.title()} operator"
        trigger = page.locator(
            f'[data-dimension-operator="{dimension}"] button[aria-haspopup="listbox"]'
        ).first
        checks[dimension] = capture_dropdown_first_paint(page, trigger, label)
        trigger.focus()
        page.keyboard.press("ArrowDown")
        page.keyboard.press("Home")
        page.keyboard.press("Enter")
        page.wait_for_function(
            """expected => (document.querySelector(expected.selector)?.textContent || '').trim() === '<'""",
            arg={"selector": f'[data-dimension-operator="{dimension}"] button'},
            timeout=timeout_ms,
        )
    native_select_count = page.locator(
        "[data-derived-score-card] select, [data-attributes-card] select"
    ).count()
    checks["native_select_count"] = native_select_count
    checks["violations"] = [
        violation
        for dimension in ("width", "height")
        for violation in checks[dimension]["violations"]
    ]
    if native_select_count:
        checks["violations"].append(f"found {native_select_count} native operator/missing selects")
    checks["edit_safety"] = _exercise_external_filter_projection(page, timeout_ms)
    checks["violations"].extend(checks["edit_safety"]["violations"])
    return checks


def _tab_from_empty_results(page: Any, minimum: Any, value: str, timeout_ms: float) -> list[dict[str, Any]]:
    """Keep the population editable while a previously empty grid refreshes."""
    page.wait_for_function(
        """() => document.querySelector('[data-metric-card-host] [data-count-role="filtered"]')
          ?.textContent === 'Filtered: 0'""",
        timeout=timeout_ms,
    )
    minimum.fill(value)
    minimum.evaluate(
        """input => {
          const card = input.closest('[data-metric-card-host]');
          const max = card.querySelector('[aria-label="quality_score maximum"]');
          window.__rangeFocus = new Promise(resolve => {
            const frames = [];
            const sample = () => {
              frames.push({
                focused: document.activeElement === max,
                editable: !max.disabled && !max.closest('[inert]'),
                minimum: input.value,
                filtered: card.querySelector('[data-count-role="filtered"]')?.textContent,
              });
              if (frames.length === 3) resolve(frames);
              else requestAnimationFrame(sample);
            };
            input.addEventListener('blur', () => requestAnimationFrame(sample), { once: true });
          });
        }"""
    )
    held: list[Any] = []

    def hold(route: Any) -> None:
        held.append(route)

    page.route("**/folders/query", hold)
    try:
        with page.expect_request("**/folders/query", timeout=timeout_ms):
            page.keyboard.press("Tab")
        return page.evaluate("() => window.__rangeFocus")
    finally:
        page.unroute("**/folders/query", hold)
        for route in held:
            route.fallback()


def _save_shared_projection(page: Any, timeout_ms: float) -> None:
    """A connected peer must see the save without losing an in-progress draft."""
    context = page.context.browser.new_context(viewport=page.viewport_size)
    try:
        peer = context.new_page()
        peer.set_default_timeout(timeout_ms)
        with peer.expect_response("**/events*"):
            peer.goto(urlsplit(page.url)._replace(query="", fragment="").geturl(), wait_until="domcontentloaded")
        peer.get_by_role("button", name="Save view", exact=True).click()
        draft = peer.get_by_role("textbox", name="Folder name")
        draft.fill("Peer draft")

        page.get_by_role("button", name="Save view", exact=True).click()
        page.get_by_role("textbox", name="Folder name").fill("Projection fixture")
        with peer.expect_request("**/views"):
            page.get_by_role("button", name="Save shared folder", exact=True).click()
        for tab in (page, peer):
            tab.get_by_role("button", name="Projection fixture", exact=True).wait_for(timeout=timeout_ms)
        if draft.input_value() != "Peer draft" or not draft.evaluate("el => el === document.activeElement"):
            raise AssertionError("A live smart folder update interrupted the peer's draft")
    finally:
        context.close()


def _exercise_external_filter_projection(page: Any, timeout_ms: float) -> dict[str, Any]:
    width = page.get_by_label("Width pixels")
    minimum = page.get_by_label("quality_score minimum")
    maximum = page.get_by_label("quality_score maximum")
    filename = page.get_by_role("textbox", name="Filename contains", exact=True)
    clear = page.locator('[data-grid-top-stack] button:has-text("Clear all")').first
    domain_min = float(minimum.get_attribute("placeholder") or "0")
    domain_max = float(maximum.get_attribute("placeholder") or "1")
    range_min = f"{domain_min + (domain_max - domain_min) * 0.2:g}"
    range_max = f"{domain_min + (domain_max - domain_min) * 0.8:g}"

    def set_committed_inputs(*, advance: bool = False) -> None:
        width.fill("640")
        minimum.fill(range_min)
        minimum.press("Enter")
        maximum.fill(range_max)
        maximum.press("Enter")
        filename.fill("committed")
        if advance:
            filename.press("Tab")
        page.wait_for_timeout(300)
        clear.wait_for(state="visible", timeout=timeout_ms)

    def clear_without_focus_change() -> None:
        page.evaluate(
            """() => Array.from(document.querySelectorAll('[data-grid-top-stack] button'))
              .find(button => (button.textContent || '').trim() === 'Clear all')?.click()"""
        )
        page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => resolve(null)))")

    set_committed_inputs(advance=True)
    after_text_tab = page.evaluate("() => document.activeElement?.getAttribute('aria-label')")
    adjusted_min = f"{domain_min + (domain_max - domain_min) * 0.3:g}"
    empty_frames = _tab_from_empty_results(page, minimum, adjusted_min, timeout_ms)
    maximum.fill(range_min)
    maximum.press("Enter")
    width.fill("-1")
    width.press("Enter")
    rejected = [field.get_attribute("aria-invalid") for field in (maximum, width)]
    filename.focus()
    clear_without_focus_change()
    page.wait_for_timeout(300)
    filename.blur()
    focus_only_text = _filter_control_values(page)

    set_committed_inputs()
    minimum.focus()
    clear_without_focus_change()
    minimum.blur()
    page.wait_for_timeout(300)
    focus_only_range = _filter_control_values(page)

    set_committed_inputs()
    filename.fill("active-draft")
    clear_without_focus_change()
    active_clear = _filter_control_values(page)
    page.wait_for_timeout(300)
    filename.blur()
    page.wait_for_function(
        """() => (document.querySelector('[aria-label="Filename contains"]')?.value || '')
          === 'active-draft'""",
        timeout=timeout_ms,
    )
    # Only the filename chip remains after committing the active draft.
    page.locator('[data-grid-top-rail] button[aria-label^="Clear filter Filename"]').click()
    page.wait_for_function(
        """() => {
          const value = selector => document.querySelector(selector)?.value || '';
          return value('[aria-label="Filename contains"]') === ''
            && value('[aria-label="Width pixels"]') === ''
            && value('[aria-label="quality_score minimum"]') === ''
            && value('[aria-label="quality_score maximum"]') === '';
        }""",
        timeout=timeout_ms,
    )
    settled_clear = _filter_control_values(page)

    page.wait_for_timeout(300)
    draft_requests: list[str] = []

    def record_filter_request(request: Any) -> None:
        path = urlsplit(request.url).path
        if path in {"/folders", "/folders/query", "/folders/facets"}:
            draft_requests.append(path)

    page.on("request", record_filter_request)
    width.focus()
    width.press_sequentially("900")
    page.wait_for_timeout(300)
    requests_while_typing_900 = list(draft_requests)
    width.press("Home")
    width.press("Delete")
    width.press_sequentially("8")
    page.wait_for_timeout(300)
    edited_width = width.input_value()
    requests_while_typing_800 = list(draft_requests)
    width.press("Enter")
    page.wait_for_timeout(300)
    requests_after_commit = list(draft_requests)
    page.locator('[data-grid-top-rail] button[aria-label^="Clear filter Width"]').click()
    page.wait_for_function(
        """() => (document.querySelector('[aria-label="Width pixels"]')?.value || '') === ''""",
        timeout=timeout_ms,
    )
    page.remove_listener("request", record_filter_request)

    _select_operator(page, "width", "<=", timeout_ms)
    width.fill("777")
    minimum.fill(range_min)
    minimum.press("Enter")
    maximum.fill(range_max)
    maximum.press("Enter")
    page.get_by_role("button", name="Folders", exact=True).click()
    _save_shared_projection(page, timeout_ms)
    page.get_by_role("button", name="Metrics and Filters", exact=True).click()
    clear.wait_for(state="visible", timeout=timeout_ms)
    clear.click()
    page.get_by_role("button", name="Folders", exact=True).click()
    page.get_by_role("button", name="Projection fixture").click()
    page.get_by_role("button", name="Metrics and Filters", exact=True).click()
    width.wait_for(state="visible", timeout=timeout_ms)
    page.wait_for_timeout(300)
    smart_folder = _filter_control_values(page)
    shared_url = page.url

    restored_page = page.context.new_page()
    try:
        restored_page.goto(page.url, wait_until="domcontentloaded")
        restored_page.get_by_role("grid", name="Gallery").wait_for(timeout=timeout_ms)
        # A shared URL must restore the tab and selected metric without further input.
        restored_page.get_by_label("Width pixels").wait_for(state="visible", timeout=timeout_ms)
        restored_page.locator(
            '[data-metric-histogram-card="quality_score"][data-facet-state="ready"]'
        ).wait_for(state="visible", timeout=timeout_ms)
        restored = _filter_control_values(restored_page)
        open_range = _clear_restored_minimum(restored_page, range_max, timeout_ms)
    finally:
        restored_page.close()
    clear.click()

    violations: list[str] = []
    if after_text_tab != "Filename does not contain":
        violations.append(f"committing a text filter interrupted Tab: {after_text_tab!r}")
    if rejected != ["true", "true"]:
        violations.append(f"invalid range and width were not flagged before Clear all: {rejected!r}")
    if not empty_frames or any(
        not frame["focused"] or not frame["editable"]
        or frame["minimum"] != adjusted_min or frame["filtered"] != "Filtered: 0"
        for frame in empty_frames
    ):
        violations.append(f"empty results interrupted Min to Max editing: {empty_frames!r}")
    expected_active_clear = {
        "operator": ">=",
        "width": "",
        "minimum": "",
        "maximum": "",
        "filename": "active-draft",
    }
    expected_focus_only = {**expected_active_clear, "filename": ""}
    if focus_only_text != expected_focus_only:
        violations.append(
            f"focus-only text draft resurrected external state: {focus_only_text!r}"
        )
    if focus_only_range != expected_focus_only:
        violations.append(
            f"focus-only range draft resurrected external state: {focus_only_range!r}"
        )
    if active_clear != expected_active_clear:
        violations.append(f"external Clear all mixed or overwrote an active edit: {active_clear!r}")
    expected_projection = {
        "operator": "<=",
        "width": "777",
        "minimum": range_min,
        "maximum": range_max,
        "filename": "",
    }
    if settled_clear != {**expected_active_clear, "filename": ""}:
        violations.append(f"settled Clear all left stale controlled values: {settled_clear!r}")
    if requests_while_typing_900 or requests_while_typing_800:
        violations.append(
            "dimension draft issued filter requests before commit: "
            f"900={requests_while_typing_900!r}, 800={requests_while_typing_800!r}"
        )
    if edited_width != "800":
        violations.append(f"dimension draft could not replace 900 with 800: {edited_width!r}")
    if not requests_after_commit:
        violations.append("committed dimension draft did not issue a filter request")
    if smart_folder != expected_projection:
        violations.append(f"Smart Folder activation projected stale controls: {smart_folder!r}")
    if restored != expected_projection:
        violations.append(
            f"URL view restore projected stale controls: {restored!r}; url={shared_url!r}"
        )
    return {
        "empty_result_frames": empty_frames,
        "after_text_tab": after_text_tab,
        "active_clear": active_clear,
        "focus_only_text": focus_only_text,
        "focus_only_range": focus_only_range,
        "settled_clear": settled_clear,
        "dimension_draft": {
            "edited_width": edited_width,
            "requests_while_typing_900": requests_while_typing_900,
            "requests_while_typing_800": requests_while_typing_800,
            "requests_after_commit": requests_after_commit,
        },
        "smart_folder": smart_folder,
        "restored": restored,
        "open_range": open_range,
        "shared_url": shared_url,
        "violations": violations,
    }


def _clear_restored_minimum(page: Any, upper: str, timeout_ms: float) -> dict[str, Any]:
    """A blank input must stay open when the filter moves to another folder."""
    minimum = page.get_by_label("quality_score minimum")
    minimum.fill("")
    minimum.evaluate("""input => {
      const card = input.closest('[data-metric-histogram-card]');
      const before = card.getBoundingClientRect();
      window.openBoundPaint = new Promise(resolve => {
        input.addEventListener('keydown', () => requestAnimationFrame(() => {
          const after = card.getBoundingClientRect();
          resolve({
            min: input.value,
            max: card.querySelector('[aria-label="quality_score maximum"]').value,
            label: document.querySelector('button[aria-label^="Clear filter quality_score "]')?.ariaLabel,
            shift: Math.max(Math.abs(after.top - before.top), Math.abs(after.height - before.height))
          });
        }), {once: true});
      });
    }""")
    with page.expect_request("**/folders/query", timeout=timeout_ms) as submitted:
        minimum.press("Enter")
    first = page.evaluate("window.openBoundPaint")
    clauses = submitted.value.post_data_json["filters"]["and"]
    bounds = [clause["metricRange"] for clause in clauses if "metricRange" in clause]
    if (
        bounds != [{"key": "quality_score", "max": float(upper)}]
        or first["min"] or first["max"] != upper or first["shift"] > 1
        or first.get("label") != f"Clear filter quality_score <= {upper}"
    ):
        raise AssertionError(f"Clearing Min did not leave an upper-only filter: {first!r} {bounds!r}")
    return {"first_paint": first, "submitted": bounds}


def _select_operator(page: Any, dimension: str, value: str, timeout_ms: float) -> None:
    trigger = page.locator(
        f'[data-dimension-operator="{dimension}"] button[aria-haspopup="listbox"]'
    ).first
    trigger.click()
    page.get_by_role("option", name=value, exact=True).click()
    page.wait_for_function(
        """expected => (document.querySelector(expected.selector)?.textContent || '').trim()
          === expected.value""",
        arg={"selector": f'[data-dimension-operator="{dimension}"] button', "value": value},
        timeout=timeout_ms,
    )


def _filter_control_values(page: Any) -> dict[str, str]:
    return page.evaluate(
        """() => ({
          operator: (document.querySelector('[data-dimension-operator="width"] button')
            ?.textContent || '').trim(),
          width: document.querySelector('[aria-label="Width pixels"]')?.value || '',
          minimum: document.querySelector('[aria-label="quality_score minimum"]')?.value || '',
          maximum: document.querySelector('[aria-label="quality_score maximum"]')?.value || '',
          filename: document.querySelector('[aria-label="Filename contains"]')?.value || '',
        })"""
    )
