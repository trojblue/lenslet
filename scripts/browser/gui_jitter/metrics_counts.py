"""Keep the complete distribution, matched bins and decoded rows on one result."""

from __future__ import annotations

from typing import Any

from scripts.browser.gui_jitter.fixtures import METRICS_FIXTURE_ROW_COUNT
from scripts.browser.gui_jitter.metrics_controller import hold_facet, install_facet_controller, release_facet
from scripts.browser.gui_jitter.shared import set_peer_rating, wait_for_grid


def exercise_filtered_counts(
    browser: Any, base_url: str, timeout_ms: float, generated_fixture: bool = False,
) -> dict[str, Any]:
    """Max 0.8 leaves over a page of rows, exactly 32 of the 40 population bins."""
    page = browser.new_page(viewport={"width": 1160, "height": 680}, reduced_motion="reduce")
    try:
        page.set_default_timeout(timeout_ms)
        page.goto(f"{base_url}/?tool=metrics&metric=quality_score&sort=builtin:row:desc")
        wait_for_grid(page, timeout_ms)
        page.locator(".gallery-cell img[data-thumbnail-reveal=decoded]").first.wait_for()
        page.locator(".facet-option").first.wait_for()
        install_facet_controller(page)
        hold_facet(page, "quality_score")
        field = page.get_by_label("quality_score maximum", exact=True)
        field.fill("0.8")
        field.evaluate(_WATCH_COUNTS, [METRICS_FIXTURE_ROW_COUNT, "range"])
        field.press("Shift+Tab")
        page.wait_for_function("() => window.__lensletFacetController.requests.length")
        page.wait_for_timeout(900)  # Also check the first frame with delayed progress visible.
        release_facet(page)
        trace = _end_trace(page)
        if generated_fixture and not trace["violations"]:
            for name, check in _edit_filtered_rows(page, base_url, field).items():
                trace[name] = check
                trace["violations"].extend(check["violations"])
        return trace
    finally:
        page.close()


def _end_trace(page: Any) -> dict[str, Any]:
    page.wait_for_function("() => window.countTrace.after >= 3 || window.countTrace.violations.length")
    return page.evaluate("() => window.countTrace")


def _edit_filtered_rows(page: Any, base_url: str, field: Any) -> dict[str, Any]:
    """A peer rates a photo beyond the loaded page, then the selected photo."""
    # Exercise a pinned panel with enlarged text while the counts and
    # selection change. The initial range edit covers the default sizes.
    page.add_style_tag(content="""
        [data-metrics-panel], [data-metrics-panel] :is(.facet-summary, .facet-option, [data-count-role]) {
            font-size: 18px;
        }
    """)
    page.get_by_role("button", name="Include unrated", exact=True).click()
    page.wait_for_function("""() => {
        const {browsePresentationTarget, browseRequestedTarget} = document.querySelector('[data-browse-shell]').dataset;
        return document.querySelector('button[aria-label="Include unrated"][aria-pressed=true]') &&
            browsePresentationTarget === browseRequestedTarget;
    }""")
    cell = page.locator(".gallery-cell").first
    cell.locator(".gallery-media").click()
    page.locator('.gallery-cell[aria-selected=true]').first.wait_for()
    last = int(0.8 * (METRICS_FIXTURE_ROW_COUNT - 1))
    path = "/metrics/item_0000.jpg"
    hold_facet(page, "quality_score")
    field.evaluate(_WATCH_COUNTS, [METRICS_FIXTURE_ROW_COUNT, "offpage"])
    set_peer_rating(page, base_url, path, 3)
    try:
        page.wait_for_function("() => window.countTrace.held >= 4 || window.countTrace.violations.length")
        release_facet(page)
        offpage = _end_trace(page)
    finally:
        set_peer_rating(page, base_url, path, None)
    if offpage["violations"]:
        return {"offpage": offpage}
    page.wait_for_function("""n => !document.querySelector('.gallery-grid[aria-busy=true]') &&
        document.querySelector('[data-count-role=filtered]')?.textContent === 'Filtered: ' + n.toLocaleString()""", arg=last + 1)

    # The contribution of a known photo is exact. Hold the repair of the
    # trailing page and require all visible counts and pixels to move first.
    held: list[Any] = []
    path = f"/metrics/item_{last}.jpg"
    page.route("**/folders/query", lambda route: held.append(route), times=1)
    field.evaluate(_WATCH_COUNTS, [METRICS_FIXTURE_ROW_COUNT, "visible"])
    set_peer_rating(page, base_url, path, 3)
    try:
        peer = _end_trace(page)
        if len(held) != 1:
            peer["violations"].append("missing page reconciliation")
        else:
            held.pop().continue_()
            page.wait_for_function("() => countTrace.repaired >= 3 || countTrace.violations.length")
            peer = page.evaluate("() => countTrace")
        return {"peer": peer, "offpage": offpage}
    finally:
        for route in held:
            route.continue_()
        set_peer_rating(page, base_url, path, None)


_WATCH_COUNTS = """(input, [total, action]) => {
  const peer = action !== 'range';
  const offpage = action === 'offpage';
  const trace = window.countTrace = {before: 0, after: 0, repaired: 0, violations: []};
  const controller = window.__lensletFacetController;
  const start = controller.requests.length;
  trace.held = 0;
  const inRange = Math.floor(0.8 * (total - 1)) + 1;
  const initial = peer ? inRange : total;
  const matched = peer ? inRange - 1 : inRange;
  const label = n => n.toLocaleString() + (n === total ? '' : ' / ' + total.toLocaleString()) + ' items';
  const bars = token => Array.from(document.querySelectorAll(
    '[data-metric-histogram-card] rect[fill="var(--' + token + ')"]'
  ), el => Number(el.getAttribute('height')));
  const base = bars('histogram-base');
  const check = () => {
    const shown = document.querySelector('.toolbar-count')?.textContent;
    const old = shown === label(initial);
    const expected = old ? initial : matched;
    const cell = document.querySelector('.gallery-cell');
    const image = cell?.querySelector('img');
    const name = 'item_' + ((offpage ? initial : expected) - 1) + '.jpg';
    const totals = Array.from(document.querySelectorAll('[data-count-role=filtered]'));
    const counts = totals.map(el => el.textContent);
    const rows = Array.from(document.querySelectorAll('[data-count-role=row-filtered-population]'));
    const population = bars('histogram-base');
    const filtered = bars('accent-hover');
    const failure = reason => trace.violations.push({reason, shown, counts, name: image?.alt});
    if (controller.hold && controller.requests.length > start) trace.held++;
    if (action === 'visible' && controller.requests.length !== start) failure('redundant facet refresh');
    if (old ? trace.after : !trace.before || controller.hold)
      failure('unexpected switch of result');
    if (shown !== label(expected)) failure('toolbar count');
    if (counts.length !== 2 || counts.some(text => text !== 'Filtered: ' + expected.toLocaleString()))
      failure('matched totals');
    if (totals.some(el => !!el.offsetWidth !== (expected !== total) ||
        el.parentElement.scrollWidth > el.parentElement.clientWidth + 1))
      failure('redundant or clipped totals');
    if (totals.some(el => {
      const summary = el.closest('.facet-summary');
      const selection = summary.querySelector('[data-count-role=selected]');
      return el.parentElement.getBoundingClientRect().bottom > selection.getBoundingClientRect().top + 1 ||
        selection.scrollWidth > selection.clientWidth + 1;
    })) failure('overlapping or clipped selection');
    // Each bin holds up to 40 items. The peer removes one from bin 0 or 31.
    const bar = (h, i) => expected !== total && i > 31 ? 0 : h - (peer && !old && i === (offpage ? 0 : 31) ? 2.5 : 0);
    if (base.length !== 40 || population.length !== 40 || filtered.length !== 40 ||
        base.some((h, i) => !h || population[i] !== h || Math.abs(filtered[i] - bar(h, i)) > 0.00001))
      failure('mismatched histogram');
    if (rows.length !== 4 || rows.some(row => {
      const option = row.closest('button');
      const name = option.querySelector('.truncate');
      if (!name.clientWidth || name.scrollWidth > name.clientWidth + 1 || option.scrollWidth > option.clientWidth + 1)
        return true;
      const index = Number(option.title.slice('known-'.length));
      const size = n => Math.ceil((n - index) / 4);
      const count = offpage ? size(initial) - (!old && index === 0 ? 1 : 0) : size(expected);
      return row.textContent !== (expected === total ? String(size(total)) : count + ' of ' + size(total));
    })) failure('category rows');
    if (!image?.complete || !image.naturalWidth || image.dataset.thumbnailReveal !== 'decoded' ||
        getComputedStyle(image).opacity !== '1' || image.alt !== name ||
        !decodeURIComponent(cell.id).endsWith('/' + name) || cell.querySelector('.thumb-filename')?.textContent !== name)
      failure('first thumbnail');
    if (peer && !!document.querySelector('.gallery-cell[aria-selected=true]') !== (offpage || old))
      failure('selection');
    if ((!peer && document.activeElement.getAttribute('aria-label') !== 'quality_score minimum') ||
        input.value !== '0.8' || !input.isConnected || input.closest('[inert]'))
      failure('range editor');
    if (old) trace.before++;
    else trace.after++;
    if (!old && !document.querySelector('.gallery-grid[aria-busy=true]')) trace.repaired++;
    if (!trace.violations.length && (action === 'visible' ? trace.repaired : trace.after) < 3)
      requestAnimationFrame(check);
  };
  if (peer) check();
  else input.addEventListener('blur', () => requestAnimationFrame(check), {once: true, capture: true});
}"""
