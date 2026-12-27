"""Keep a keyboard user's field name, distribution and controls in view together."""

from __future__ import annotations

from typing import Any

from scripts.browser.gui_jitter.shared import wait_for_grid


def exercise_field_focus(browser: Any, base_url: str, timeout_ms: float) -> dict[str, Any]:
    page = browser.new_page(viewport={"width": 568, "height": 320}, reduced_motion="reduce")
    frames: list[dict[str, Any]] = []
    violations: list[str] = []

    def check_key(key: str, field: str, control: str, *, following: str | None = None) -> None:
        page.keyboard.press(key)
        frame = page.evaluate("""() => new Promise(resolve =>
          requestAnimationFrame(() => resolve(window.__lensletFieldFrame)))""")
        if not frame or frame["field"] != field or frame["control"] != control or not frame["visible"]:
            violations.append(f"{key} lost {field} {control} or its context: {frame!r}")
        if following and frame and frame["following"] != following:
            violations.append(f"{field} obscured the next field name or count: {frame!r}")
        if frame:
            frames.append(frame)

    try:
        page.set_default_timeout(timeout_ms)
        page.goto(f"{base_url}/?tool=metrics")
        wait_for_grid(page, timeout_ms)
        page.evaluate(_CAPTURE_FIELD_FOCUS)
        page.locator('[data-metric-card-host] input:enabled').first.wait_for()
        page.locator('[data-metric-selector] button').focus()
        check_key("Tab", "contrast_score", "minimum")
        check_key("Tab", "contrast_score", "maximum")

        page.set_viewport_size({"width": 600, "height": 400})
        page.get_by_role("button", name="Show all metrics").click()
        page.locator('[data-metric-card-host="quality_score"]:not([inert]) input:enabled').first.wait_for()
        page.keyboard.press("Tab")
        check_key("Tab", "contrast_score", "minimum")
        check_key("Tab", "contrast_score", "maximum")
        check_key("Tab", "quality_score", "minimum")
        check_key("Shift+Tab", "contrast_score", "maximum")

        metrics = page.get_by_role("region", name="All metric fields")
        page.set_viewport_size({"width": 600, "height": 560})
        metrics.focus()
        page.keyboard.press("Home")
        check_key("Tab", "contrast_score", "minimum", following="quality_score")
        page.set_viewport_size({"width": 600, "height": 400})

        # The final field is outside the initial virtual batch. A taller
        # viewport must not move the keyboard destination back one field.
        metrics.focus()
        page.keyboard.press("End")
        page.locator('[data-metric-card-host="zz_probe_metric_29"] input:enabled').first.wait_for()
        page.set_viewport_size({"width": 600, "height": 850})
        check_key("Tab", "zz_probe_metric_29", "minimum")

        # Reproduce a resize between layout and ResizeObserver delivery.
        # Native ArrowUp must use the new scroll range before the next Tab.
        metrics.focus()
        metrics.evaluate("list => { list.style.height = '220px' }")
        page.wait_for_function(
            """list => list.querySelector('[data-virtual-field-card]').clientHeight === 220""",
            arg=metrics.element_handle(),
        )
        page.keyboard.press("End")
        metrics.evaluate("""list => list.addEventListener('keydown',
          () => list.style.removeProperty('height'), {capture: true, once: true})""")
        page.keyboard.press("ArrowUp")
        check_key("Tab", "zz_probe_metric_28", "minimum")
        check_key("Shift+Tab", "zz_probe_metric_27", "maximum")
        # Two fields fit. Entering the penultimate one from either direction
        # must stay distinct from pressing End in the same viewport.
        metrics.focus()
        page.keyboard.press("ArrowDown")
        check_key("Tab", "zz_probe_metric_28", "minimum")

        page.set_viewport_size({"width": 640, "height": 560})
        page.get_by_role("button", name="Show all categories").click()
        page.locator('[data-categorical-card="dataset_from"] button.facet-option').first.wait_for()
        page.keyboard.press("Tab")
        check_key("Tab", "custom_group", "known-0", following="dataset_from")
        check_key("End", "custom_group", "known-3")
        check_key("Tab", "dataset_from", "gt")
        return {"frames": frames, "violations": violations}
    finally:
        page.close()


_CAPTURE_FIELD_FOCUS = """() => {
  document.addEventListener('keydown', () => { window.__lensletFieldFrame = null }, true);
  document.addEventListener('focusin', ({target}) => {
    const card = target.closest('[data-virtual-field-card]') || target.closest('[data-metric-card-host]');
    if (!card) return;
    requestAnimationFrame(() => {
      const panel = card.closest('[data-metrics-panel]').getBoundingClientRect();
      const list = card.closest('[data-virtual-field-list]')?.getBoundingClientRect() || panel;
      const top = Math.max(panel.top, list.top);
      const bottom = Math.min(panel.bottom, list.bottom);
      const visible = node => {
        const box = node?.getBoundingClientRect();
        return box?.height > 0 && box.top >= top - 1 && box.bottom <= bottom + 1
          && getComputedStyle(node).visibility === 'visible';
      };
      const title = card.querySelector('.ui-section-title') || document.querySelector('[data-metric-selector] button');
      const plot = card.querySelector('svg[role=img]');
      const controls = Array.from(card.querySelectorAll('input'));
      const next = card.nextElementSibling;
      const nextTitle = next?.querySelector('.ui-section-title');
      const nextCount = next?.querySelector('.facet-counts');
      const field = card.dataset.fieldKey || card.dataset.metricCardHost;
      const control = target.getAttribute('aria-label')?.slice(field.length + 1) || target.title;
      const content = controls.length
        ? visible(plot) && plot.getAttribute('aria-label') === field + ' distribution from 0 to 1'
          && controls.every(visible) && controls.map(el => el.placeholder).join(',') === '0,1'
        : visible(card.querySelector('[data-facet-body]'));
      window.__lensletFieldFrame = {
        field, control, top, bottom, titleTop: title?.getBoundingClientRect().top,
        following: visible(nextTitle) && visible(nextCount) && nextCount.textContent.includes((1585).toLocaleString())
          ? nextTitle.textContent : null,
        visible: target === document.activeElement && visible(target) && visible(title)
          && title.textContent === field && content,
      };
    });
  }, true);
}"""
