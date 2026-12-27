"""Cover reordering, selection safety and returning to a deep folder position."""

from __future__ import annotations

import json
from typing import Any
from urllib.parse import parse_qs, urlencode, urlsplit

from scripts.smoke_harness import SmokeFailure


_SAMPLE = """() => {
    const grid = document.querySelector('.gallery-grid');
    const bounds = grid.getBoundingClientRect();
    const visible = [...grid.querySelectorAll('.gallery-cell')].filter(cell => {
      const rect = cell.querySelector('.gallery-media').getBoundingClientRect();
      return rect.bottom > bounds.top && rect.top < bounds.bottom;
    });
    const images = visible.map(cell => {
      const img = cell.querySelector('img');
      const name = cell.querySelector('.thumb-filename');
      const ready = img?.complete && img.naturalWidth > 0 && img.dataset.thumbnailReveal === 'decoded' &&
        getComputedStyle(img).opacity === '1' && getComputedStyle(name).visibility === 'visible' &&
        name.textContent === img.alt && decodeURIComponent(cell.id).endsWith('/' + img.alt);
      return { name: name.textContent, src: ready ? img.currentSrc : null,
        score: cell.querySelector('.thumb-metric')?.title ?? null,
        selected: cell.ariaSelected, tabIndex: cell.tabIndex };
    });
    const status = grid.querySelector('.gallery-status.is-centered');
    const action = status?.querySelector('button');
    const recovery = status && {
      message: status.innerText,
      action: action?.innerText,
      y: action?.getBoundingClientRect().top,
      count: document.querySelector('.toolbar-count')?.title,
    };
    const sort = document.querySelector('[data-toolbar-control="sort"] button');
    const direction = document.querySelector('[data-toolbar-control="sort-dir"]');
    return { top: grid.scrollTop, images, recovery, label: sort?.innerText ?? null,
      sort: sort?.ariaLabel ?? null, direction: direction?.dataset.sortDirection ?? null };
}"""

_WATCH = """(button, { first, selected, metric }) => {
  const grid = document.querySelector('.gallery-grid');
  const watch = window.orderCheck = { held: 0, promoted: 0, notified: false };
  const sample = """ + _SAMPLE + """;
  const before = sample();
  const paint = () => {
    const now = sample();
    const phase = grid.dataset.gridPresentationPhase;
    const note = document.querySelector('.gallery-update');
    const visibleNote = note.textContent.includes('Updating') && !note.closest('[inert]') &&
      note.getBoundingClientRect().bottom <= innerHeight && note.offsetHeight;
    const loading = phase === 'loading';
    if (phase !== 'steady' && !watch.promoted && grid.inert && grid.ariaBusy === 'true' &&
        JSON.stringify(now) === JSON.stringify(before) && loading === Boolean(visibleNote)) {
      watch.held++;
      if (loading) watch.notified = true;
    } else if (watch.released && phase === 'steady' && !grid.inert && !visibleNote &&
        (!watch.cancelled || JSON.stringify(now) === JSON.stringify(before)) &&
        !now.recovery && now.images.length && now.images.every(img => img.src) &&
        (!metric || (now.label === metric && now.sort === 'Sort by ' + metric &&
          now.direction === 'desc' && now.images[0].score === metric + ' 1' &&
          now.images.every(img => img.score?.startsWith(metric + ' ')))) &&
        (!before.recovery || document.querySelector('.toolbar-count')?.title === '1,585 items') &&
        (selected ? now.images.some(img => img.name === selected && img.selected === 'true')
                  : now.images[0].name === first && now.top === 0)) {
      watch.promoted++;
    } else if (phase !== 'steady' || watch.held || JSON.stringify(now) !== JSON.stringify(before)) {
      watch.failure = { before, now, phase, busy: grid.inert, notice: note.textContent };
      return;
    }
    if (watch.promoted < 5) requestAnimationFrame(paint);
  };
  button.addEventListener('click', () => requestAnimationFrame(paint), {capture: true, once: true});
}"""


def _transition(
    page: Any, button: Any, *, first: str = "", selected: str = "", metric: str = "",
) -> dict[str, Any]:
    button.wait_for()
    page.evaluate("document.fonts.ready")
    held: list[Any] = []
    page.route("**/folders/query", lambda route: held.append(route), times=1)
    button.evaluate(_WATCH, {"first": first, "selected": selected, "metric": metric})
    button.click()
    reached = "orderCheck.notified" if first else "orderCheck.held >= 3"
    page.wait_for_function(f"() => {reached} || orderCheck.failure")
    if held:
        page.evaluate("orderCheck.released = true")
        held.pop().continue_()
    page.wait_for_function("() => orderCheck.failure || orderCheck.promoted >= 5")
    result = page.evaluate("orderCheck")
    if result.get("failure") or not result["held"]:
        raise SmokeFailure(f"Gallery transition lost the visible image window or status {result!r}")
    return result


def _wait_for_photos(page: Any, first: str) -> None:
    page.wait_for_function("""first => document.querySelector('.gallery-cell img')?.alt === first
        && [...document.querySelectorAll('.gallery-cell')].filter(c =>
          c.getBoundingClientRect().top < innerHeight).every(c =>
          c.querySelector('img[data-thumbnail-reveal="decoded"]')?.naturalWidth)""", arg=first)


def _change_metric(context: Any, base_url: str, *, touch: bool = False) -> dict[str, Any]:
    """In a split window the sort trigger is the only visible score label."""
    page = context.browser.new_page(has_touch=True, is_mobile=True) if touch else context.new_page()
    try:
        page.set_viewport_size({"width": 640 if touch else 810, "height": 610})
        page.goto(f"{base_url}?sort=metric%3Adesc%3Aquality_score#/metrics", wait_until="domcontentloaded")
        _wait_for_photos(page, "item_1584.jpg")
        before = page.evaluate(_SAMPLE)
        if before["label"] != "quality_score" or before["images"][0]["score"] != "quality_score 1":
            raise SmokeFailure(f"Missing initial metric label or score: {before!r}")
        sort = page.get_by_role("button", name="Sort by quality_score", exact=True)
        if not sort.locator(".truncate").evaluate("el => el.clientWidth && el.scrollWidth <= el.clientWidth + 1"):
            raise SmokeFailure("The toolbar hid or clipped the metric name above the scores.")
        sort.click()
        option = page.get_by_role("option", name="contrast_score", exact=True)
        return _transition(page, option, first="item_0000.jpg", metric="contrast_score")
    finally:
        page.close()


def _restore_random(page: Any, base_url: str) -> dict[str, Any]:
    """Reselecting the displayed order cancels the request, including its seed."""
    page.goto(f"{base_url}?sort=builtin%3Arandom%3Adesc&random_seed=42#/metrics", wait_until="domcontentloaded")
    trigger = page.get_by_role("button", name="Sort by Random", exact=True)
    trigger.wait_for()
    page.wait_for_function("() => document.querySelector('.gallery-cell img[data-thumbnail-reveal=decoded]')")
    first = page.locator(".gallery-cell img").first.get_attribute("alt")
    if not first:
        raise SmokeFailure("Random order opened without a labeled first photo")
    _wait_for_photos(page, first)
    held: list[Any] = []
    page.route("**/folders/query", lambda route: held.append(route), times=1)
    trigger.click()
    option = page.get_by_role("option", name="Filename", exact=True)
    option.evaluate(_WATCH, {"first": first})
    option.click()
    page.wait_for_function("orderCheck.held >= 3 || orderCheck.failure")
    trigger.click()
    page.evaluate("orderCheck.cancelled = orderCheck.released = true")
    page.get_by_role("option", name="Random", exact=True).click()
    for route in held:
        route.continue_()
    page.wait_for_function("orderCheck.failure || orderCheck.promoted >= 5")
    result = page.evaluate("orderCheck")
    if not held or result.get("failure") or parse_qs(urlsplit(page.url).query).get("random_seed") != ["42"]:
        raise SmokeFailure(f"Returning to Random changed the previous shuffle: {result!r}")
    return result


def _filtered_url(base_url: str, minimum: float, **options: str) -> str:
    query = urlencode({
        **options,
        "sort": "builtin:row:asc",
        "filters": json.dumps({"and": [{"metricRange": {"key": "quality_score", "min": minimum}}]}),
    })
    return f"{base_url}?{query}#/metrics"


def _open_filtered_metrics(context: Any, base_url: str) -> dict[str, Any]:
    """A cold field projection can reuse the visible photos while counts load."""
    page = context.new_page()
    try:
        page.set_viewport_size({"width": 790, "height": 540})
        page.goto(_filtered_url(base_url, 0.25), wait_until="domcontentloaded")
        _wait_for_photos(page, "item_0396.jpg")
        page.get_by_role("button", name="Open folders", exact=True).click()
        held: list[Any] = []
        page.route("**/folders/facets", lambda route: held.append(route), times=1)
        tab = page.get_by_role("button", name="Metrics and Filters", exact=True)
        tab.evaluate("""button => {
          const sample = """ + _SAMPLE + """;
          const initial = sample();
          const before = JSON.stringify(initial);
          const sources = new Set(initial.images.map(img => img.src));
          const check = window.metricsCheck = { frames: 0, extraDecodes: 0 };
          const decode = HTMLImageElement.prototype.decode;
          HTMLImageElement.prototype.decode = function() {
            if (!this.isConnected && sources.has(this.src)) check.extraDecodes++;
            return decode.call(this);
          };
          const paint = () => {
            check.frames++;
            if (JSON.stringify(sample()) !== before) check.failure = check.frames;
            if (!check.done && !check.failure) requestAnimationFrame(paint);
          };
          button.addEventListener('click', () => requestAnimationFrame(paint), { once: true, capture: true });
        }""")
        with page.expect_request("**/folders/facets"):
            tab.click()
        page.wait_for_function("metricsCheck.frames >= 3 || metricsCheck.failure")
        held.pop().continue_()
        page.wait_for_selector('[data-grid-presentation-phase="steady"]')
        minimum = page.get_by_role("spinbutton", name="quality_score minimum", exact=True)
        minimum.wait_for()
        result = page.evaluate("() => { metricsCheck.done = true; return metricsCheck }")
        if not minimum.is_enabled() or minimum.input_value() != "0.25":
            raise SmokeFailure("Filtered Metrics did not restore the selected minimum")
        if result.get("failure") or result["extraDecodes"]:
            raise SmokeFailure(f"Loading metric counts replaced or decoded the same photos again: {result}")
        return result
    finally:
        page.close()


def _clear_filter(page: Any, base_url: str) -> dict[str, Any]:
    # The old first result survives, but falls hundreds of rows into the new set.
    page.goto(_filtered_url(base_url, 0.5), wait_until="domcontentloaded")
    _wait_for_photos(page, "item_0792.jpg")
    clear = page.locator('button[aria-label^="Clear filter quality_score"]')
    return _transition(page, clear, first="item_0000.jpg")


def _recover(page: Any, base_url: str) -> dict[str, Any]:
    page.goto(_filtered_url(base_url, 2), wait_until="domcontentloaded")
    clear = page.get_by_role("button", name="Clear filters", exact=True)
    empty = _transition(page, clear, first="item_0000.jpg")

    page.route("**/folders/query", lambda route: route.fulfill(status=400, json={"detail": "Unavailable"}), times=1)
    page.reload(wait_until="domcontentloaded")
    retry = page.locator(".gallery-status").get_by_role("button", name="Retry", exact=True)
    failed = _transition(page, retry, first="item_0000.jpg")
    return {"empty": empty, "failed": failed}


_WATCH_LINK = """(() => {
  const trace = window.linkCheck = { frames: 0, leftPreference: localStorage.getItem('leftOpen') };
  const paint = () => {
    const shell = document.querySelector('[data-browse-shell]');
    const trigger = document.querySelector('button[aria-controls="sidebar-left"]');
    if (shell) {
      trace.frames++;
      if (shell.inert || trigger?.ariaExpanded !== 'false' || document.querySelector('[role=dialog]')) {
        trace.blocked = true;
      }
    }
    if (!trace.done) requestAnimationFrame(paint);
  };
  requestAnimationFrame(paint);
})()"""


def _compact_links(context: Any, base_url: str) -> dict[str, Any]:
    """An active analysis tab must not cover a shared result on a small screen."""
    filters = _filtered_url(base_url, 0.5, tool="metrics")
    query = f"{base_url}?tool=derived&q=item_00&sort=builtin:row:asc"
    checks = {}
    for width, height, tool, label, url, first in (
        (390, 844, "metrics", "Metrics and Filters", filters, "item_0792.jpg"),
        (704, 518, "derived", "Derived Score", query, "item_0000.jpg"),
    ):
        page = context.new_page()
        try:
            page.set_viewport_size({"width": width, "height": height})
            facets: list[str] = []
            page.on("request", lambda req: facets.append(req.url) if "/folders/facets" in req.url else None)
            page.add_init_script(_WATCH_LINK)
            page.goto(url, wait_until="domcontentloaded")
            page.wait_for_function("linkCheck.frames > 0")
            if page.evaluate("linkCheck.blocked"):
                raise SmokeFailure(f"{tool} covered the compact results on first paint")
            _wait_for_photos(page, first)
            trace = page.evaluate("() => { linkCheck.done = true; return linkCheck }")
            if trace.get("blocked") or facets:
                raise SmokeFailure(f"{tool} covered the compact results or requested dormant facets: {trace}")
            before = page.evaluate(_SAMPLE)
            count = page.locator(".toolbar-count").get_attribute("title")
            page.get_by_role("button", name=f"Open {label}", exact=True).press("Enter")
            pane = page.locator(f'[data-left-tool-panel="{tool}"]')
            pane.wait_for()
            if tool == "metrics" and pane.get_by_label("quality_score minimum", exact=True).input_value() != "0.5":
                raise SmokeFailure("Opening Metrics lost the shared threshold")
            if before != page.evaluate(_SAMPLE) or not count or count != page.locator(".toolbar-count").get_attribute("title"):
                raise SmokeFailure(f"Opening {tool} replaced the shared photos or count")
            checks[tool] = {**trace, "count": count}
            page.goto(f"{base_url}?tool={tool}", wait_until="domcontentloaded")
            pane.wait_for()
            page.get_by_role("button", name=f"Hide {label}", exact=True).wait_for()
            if page.evaluate("linkCheck.leftPreference") != trace["leftPreference"]:
                raise SmokeFailure(f"Opening shared {tool} results changed the saved desktop panel preference")
            page.keyboard.press("Escape")
            opener = page.get_by_role("button", name=f"Open {label}", exact=True)
            if not opener.evaluate("el => el === document.activeElement"):
                raise SmokeFailure(f"Closing the linked {tool} pane lost keyboard focus")
        finally:
            page.close()
    return checks


def _linked_score(browser: Any, base_url: str) -> dict[str, Any]:
    """A formula and its input share a name, but have different thresholds."""
    key = "@derived/score_v1"
    query = urlencode({
        "tool": "metrics", "metric": key, "sort": f"metric:asc:{key}",
        "derived_metric": json.dumps({
            "version": 1, "id": "score_v1", "name": "quality_score", "intercept": 0,
            "numericTerms": [{"key": "quality_score", "weight": 2, "missing": "invalid", "zNormalize": False}],
            "categoricalTerms": [],
        }),
        "filters": json.dumps({"and": [
            {"metricRange": {"key": key, "min": 1}},
            {"metricRange": {"key": "quality_score", "min": 0.5}},
        ]}),
    })
    # A fresh recipient uses the densest grid. Keep its preferences separate
    # from the other review scenarios.
    page = browser.new_page(viewport={"width": 1040, "height": 640})
    try:
        page.add_init_script("""(() => {
          localStorage.setItem('viewMode', 'grid');
          localStorage.setItem('gridItemSize', '80');
          const trace = window.scoreCheck = { frames: 0, photos: 0 };
          function paint() {
            const chips = [...document.querySelectorAll('.filter-chip')].map(el => el.ariaLabel);
            const field = document.querySelector('[data-metric-card-host] input[aria-label$=" minimum"]');
            const cell = document.querySelector('.gallery-cell');
            const img = cell?.querySelector('img');
            const score = cell?.querySelector('.thumb-score');
            const visible = score?.clientWidth && getComputedStyle(score).visibility === 'visible';
            const decoded = img?.dataset.thumbnailReveal === 'decoded' && img.naturalWidth;
            if (decoded || visible) {
              trace.photos++;
              const description = document.getElementById(cell.getAttribute('aria-describedby'))?.textContent;
              if (!decoded || !visible || img.alt !== 'item_0792.jpg' || score.textContent !== '1' ||
                  description !== 'Derived quality_score 1' || getComputedStyle(img).opacity !== '1') {
                trace.badPhoto = [img?.alt, decoded, visible, score?.textContent, description];
              }
            }
            if (chips.length && (!chips.includes('Clear filter Derived quality_score >= 1')
                || !chips.includes('Clear filter quality_score >= 0.5'))) trace.badChips = chips;
            if (field) {
              trace.frames++;
              if (field.ariaLabel !== 'Derived quality_score minimum' || field.value !== '1') {
                trace.badField = [field.ariaLabel, field.value];
              }
            }
            if (!trace.done) requestAnimationFrame(paint);
          }
          requestAnimationFrame(paint);
        })()""")
        page.goto(f"{base_url}?{query}", wait_until="domcontentloaded")
        _wait_for_photos(page, "item_0792.jpg")
        page.get_by_role("button", name="Metric Derived quality_score", exact=True).wait_for()
        page.get_by_role("button", name="Sort by Derived quality_score", exact=True).wait_for()
        page.wait_for_function("() => scoreCheck.photos >= 3")
        trace = page.evaluate("() => { scoreCheck.done = true; return scoreCheck }")
        if not trace["frames"] or "badField" in trace or "badChips" in trace or "badPhoto" in trace:
            raise SmokeFailure(f"Linked score and source field were confused: {trace}")
        return trace
    finally:
        page.close()


def _return_to_folder(page: Any, base_url: str) -> dict[str, Any]:
    page.goto(f"{base_url}?sort=builtin%3Aname%3Aasc#/metrics", wait_until="domcontentloaded")
    _wait_for_photos(page, "item_0000.jpg")
    grid = page.locator(".gallery-grid")
    grid.evaluate("el => el.scrollTop = el.scrollHeight")
    page.locator('[data-grid-loaded-count="1585"]').wait_for()
    grid.evaluate("el => el.scrollTop = el.scrollHeight * 0.85")
    page.wait_for_function("""() => {
      const {images} = (""" + _SAMPLE + """)();
      return images[0]?.name > 'item_1200.jpg' && images.every(item => item.src);
    }""")
    before = page.evaluate(_SAMPLE)
    page.locator('[role="treeitem"][data-path="/"]').click()
    _wait_for_photos(page, "item_0000.jpg")
    if grid.evaluate("el => el.scrollTop") != 0:
        raise SmokeFailure("A new folder inherited the previous folder's position")

    # The root and its only child contain the same images. Check the first
    # painted destination, including when a short first page is prepended.
    page.evaluate("""before => {
      const watch = window.returnCheck = { frames: 0 };
      const sample = """ + _SAMPLE + """;
      const target = '[role="treeitem"][data-path="/metrics"]';
      const paint = () => {
        const grid = document.querySelector('.gallery-grid');
        if (document.querySelector(target).ariaSelected === 'true' &&
            grid.dataset.gridPresentationPhase === 'steady') {
          const now = sample();
          if (JSON.stringify(now) !== JSON.stringify(before)) {
            watch.failure = { before, now };
            return;
          }
          watch.frames++;
        }
        if (watch.frames < 6) requestAnimationFrame(paint);
      };
      document.querySelector(target).addEventListener('click', () => requestAnimationFrame(paint),
        {capture: true, once: true});
    }""", before)
    page.locator('[role="treeitem"][data-path="/metrics"]').click()
    page.wait_for_function("returnCheck.failure || returnCheck.frames >= 6")
    result = page.evaluate("returnCheck")
    if result.get("failure"):
        raise SmokeFailure(f"Returning to a folder lost its visible images or keyboard target: {result!r}")
    return {"leading": before["images"][0]["name"], "top": before["top"], **result}


def exercise_grid_order(page: Any, base_url: str) -> dict[str, Any]:
    page.goto(f"{base_url}?q=item_00&sort=builtin%3Aname%3Aasc", wait_until="domcontentloaded")
    _wait_for_photos(page, "item_0000.jpg")
    reverse = page.get_by_label("Toggle sort direction", exact=True)
    first = _transition(page, reverse, first="item_0099.jpg")
    # Start a second cold query. Otherwise the first ordering is still cached.
    page.reload(wait_until="domcontentloaded")
    _wait_for_photos(page, "item_0099.jpg")
    # This item moves much further than the virtualizer's overscan.
    page.locator(".gallery-cell").first.click()
    selected = _transition(page, reverse, selected="item_0099.jpg")
    return {
        "first": first,
        "selected": selected,
        "change_metric": _change_metric(page.context, base_url),
        "change_touch_metric": _change_metric(page.context, base_url, touch=True),
        "restore_random": _restore_random(page, base_url),
        "filter_clear": _clear_filter(page, base_url),
        "recovery": _recover(page, base_url),
        "compact_links": _compact_links(page.context, base_url),
        "filtered_metrics": _open_filtered_metrics(page.context, base_url),
        "linked_score": _linked_score(page.context.browser, base_url),
        "folder_return": _return_to_folder(page, base_url),
    }
