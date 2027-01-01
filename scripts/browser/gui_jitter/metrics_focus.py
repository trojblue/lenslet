"""Keep a keyboard user's field name, distribution and controls in view together."""

from __future__ import annotations

from typing import Any

from scripts.browser.gui_jitter.fixtures import METRICS_FIXTURE_ROW_COUNT
from scripts.browser.gui_jitter.metrics_controller import configure_facets, install_facet_controller
from scripts.browser.gui_jitter.shared import wait_for_grid
from scripts.smoke_harness import SmokeFailure


def open_field_list(page: Any, kind: str, field: str, *, touch: bool = False) -> None:
    """Check the first expanded frame before scrolling to any other cards."""
    button = page.locator(f"[data-{kind}-show-all]")
    button.evaluate("""(button, [kind, field, count]) => {
      window.__lensletExpandedField = new Promise(resolve => {
        button.addEventListener('click', () => requestAnimationFrame(() => {
          const panel = button.closest('[data-metrics-panel]');
          const list = panel.querySelector('[data-virtual-field-list=' + kind + ']');
          const card = list?.querySelector('[data-field-key="' + field + '"]');
          const bounds = list?.getBoundingClientRect();
          const panelBox = panel.getBoundingClientRect();
          const box = card?.getBoundingClientRect();
          const registered = JSON.parse(panel.getAttribute('data-requested-' + kind + '-fields'));
          const title = card?.querySelector('.ui-section-title')?.textContent;
          const counts = card?.querySelector('.facet-counts')?.textContent;
          const plot = card?.querySelector('svg[role=img]');
          const populated = kind === 'metric'
            ? plot?.getAttribute('aria-label') === field + ' distribution from 0 to 1'
              && !!plot.querySelector('rect:not([height="0"])') && card.querySelectorAll('input').length === 2
            : !!card?.querySelector('button.facet-option');
          const visible = box?.height > 0 && box.top >= Math.max(bounds.top, panelBox.top) - 1
            && box.bottom <= Math.min(bounds.bottom, panelBox.bottom) + 1;
          const image = document.querySelector('.gallery-cell img');
          const decoded = image?.complete && image.naturalWidth > 0 && image.dataset.thumbnailReveal === 'decoded';
          resolve(visible && decoded && registered.includes(field) && title === field && populated
            && counts?.includes(count.toLocaleString()) ? null
            : {bounds, panelBox, box, title, counts, populated, registered, decoded});
        }), {once: true});
      });
    }""", [kind, field, METRICS_FIXTURE_ROW_COUNT])
    if touch:
        button.tap()
    else:
        button.click()
    failure = page.evaluate("window.__lensletExpandedField")
    if failure:
        raise SmokeFailure(f"Show all lost {field} on the first painted frame: {failure!r}")


def check_category_taps(page: Any, base_url: str, timeout_ms: float) -> None:
    """The automatic reveal can put the first checkbox where Show all was pressed."""
    page.set_viewport_size({"width": 360, "height": 740})
    page.goto(f"{base_url}/?tool=metrics")
    wait_for_grid(page, timeout_ms)
    button = page.get_by_role("button", name="Show all categories")
    if not button.is_visible():
        page.get_by_role("button", name="Open Metrics and Filters").tap()
    page.locator("button.facet-option").first.wait_for()
    x, y = button.evaluate("""button => {
      const b = button.getBoundingClientRect()
      return [b.x + b.width / 2, b.y + b.height / 2]
    }""")
    open_field_list(page, "categorical", "custom_group", touch=True)
    page.wait_for_function(
        """([x, y]) => document.elementFromPoint(x, y)?.closest('button.facet-option')?.title === 'known-0'""",
        arg=[x, y],
    )
    page.touchscreen.tap(x, y)
    option = page.locator('button.facet-option[title="known-0"]').first
    page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
    if option.get_attribute("aria-pressed") != "false" or "filters=" in page.url:
        raise SmokeFailure("A second tap on Show all accidentally selected a category")
    option.tap()
    page.locator('button.facet-option[title="known-0"][aria-pressed=true]').first.wait_for()


def _resize_open_dropdowns(page: Any, base_url: str) -> None:
    """Keep both a searchable list and a plain list with the panel that opened them."""
    page.set_viewport_size({"width": 1366, "height": 768})
    page.goto(f"{base_url}/?tool=derived")
    cell = page.get_by_role("gridcell").nth(1)
    cell.locator('img[data-thumbnail-reveal="decoded"]').wait_for()
    cell.click()
    page.keyboard.press("Enter")
    page.locator('img[data-viewer-image="preview"]').wait_for()
    page.get_by_label("Score name", exact=True).fill("draft_score")
    for field, width in (("key", 639), ("missing", 640)):
        trigger = page.locator(f'[data-derived-numeric-{field}="0"] button')
        trigger.press("Enter")
        page.keyboard.press("End")
        trigger.evaluate("""button => {
          const focus = document.activeElement;
          const list = document.getElementById(button.getAttribute('aria-controls'));
          const last = list.querySelector('[role=option]:last-child');
          const image = document.querySelector('img[data-viewer-image="preview"]');
          const source = image.currentSrc;
          const visible = node => {
            const box = node.getBoundingClientRect();
            return [box.top + 2, box.bottom - 2].every(y =>
              node.contains(document.elementFromPoint(box.left + box.width / 2, y)));
          };
          window.__lensletDropdownResize = new Promise(resolve => {
            const frames = [];
            window.addEventListener('resize', () => requestAnimationFrame(function capture() {
              frames.push({
                focus: document.activeElement === focus && focus.getAttribute('aria-activedescendant') === last.id,
                trigger: visible(button) && button.ariaExpanded === 'true',
                option: visible(last) && last.dataset.highlighted === 'true',
                draft: document.querySelector('[data-derived-score-name]')?.value === 'draft_score',
                photo: image.isConnected && image.complete && image.naturalWidth > 0 && image.currentSrc === source,
              });
              if (frames.length === 3) resolve(frames);
              else requestAnimationFrame(capture);
            }), {once: true});
          });
        }""")
        page.set_viewport_size({"width": width, "height": 560})
        frames = page.evaluate("window.__lensletDropdownResize")
        if not all(all(frame.values()) for frame in frames):
            raise SmokeFailure(f"Resizing the score panel lost the {field} menu or its context: {frames!r}")
        page.keyboard.press("Escape")
        if not trigger.evaluate("button => document.activeElement === button && button.ariaExpanded === 'false'"):
            raise SmokeFailure(f"Escape after resize did not return to the score {field} button")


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
        page.keyboard.press("Space")
        chosen_row = page.locator('[data-categorical-card="custom_group"] button[title="known-3"][aria-pressed=true]')
        chosen_row.wait_for()
        check_key("Tab", "dataset_from", "gt")
        page.get_by_role("button", name="Show one category").click()
        chosen_row.wait_for()
        if not chosen_row.evaluate("""row => new Promise(resolve => requestAnimationFrame(() => {
          const list = row.closest('.facet-body').getBoundingClientRect();
          const box = row.getBoundingClientRect();
          resolve(box.top >= list.top - 1 && box.bottom <= list.bottom + 1);
        }))"""):
            violations.append("Switching back to one category hid its active last option")

        # Index 24 straddles the first request boundary. Its initial overscan
        # must stay within one batch, even before the other charts arrive.
        chosen = "zz_probe_metric_22"
        page.goto(f"{base_url}/?tool=metrics&metric={chosen}")
        wait_for_grid(page, timeout_ms)
        page.locator(f'[data-metric-card-host="{chosen}"] input:enabled').first.wait_for()
        page.evaluate(_CAPTURE_FIELD_FOCUS)
        install_facet_controller(page)
        configure_facets(page, delays={chosen: 250})
        open_field_list(page, "metric", chosen)
        page.locator(f'[data-metric-card-host="{chosen}"]:not([inert]) input:enabled').first.wait_for()
        page.keyboard.press("Tab")
        check_key("Tab", chosen, "minimum")
        batches = page.evaluate("""() => ({
          requests: window.__lensletFacetController.requests.flatMap(r => r.metricFields),
          registered: JSON.parse(document.querySelector('[data-metrics-panel]').dataset.requestedMetricFields),
        })""")
        if len(batches["registered"]) != 24 or sorted(batches["requests"]) != sorted(batches["registered"]):
            violations.append(f"Show all requested the wrong opening batch for {chosen}: {batches!r}")
        _resize_open_dropdowns(page, base_url)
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
