"""Cover reordering, selection safety and returning to a deep folder position."""

from __future__ import annotations

import json
from typing import Any
from urllib.parse import parse_qs, urlencode, urlsplit

from scripts.browser.gui_jitter.fixtures import METRICS_FIXTURE_ROW_COUNT
from scripts.browser.gui_jitter.inspector_requests import TRACKED_REQUEST_PATHS, RequestEvidence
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

_WATCH = """(button, { first, selected = [], metric, visit, trigger = 'click' }) => {
  const grid = document.querySelector('.gallery-grid');
  const watch = window.orderCheck = { held: 0, promoted: 0, notified: false };
  if (visit) watch.released = true;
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
        (visit
          ? Math.abs(now.top - visit.top) <= 1 && now.images.length === visit.images.length &&
            now.images.every((img, i) => img.name === visit.images[i].name && img.selected !== 'true')
          : watch.seek
          ? now.images.some(img => img.name === watch.seek && img.selected === 'true' &&
              img.score === watch.score && img.tabIndex === 0) &&
            document.activeElement.querySelector('.thumb-filename')?.textContent === watch.seek
          : selected.length
            ? selected.every(name => now.images.some(img => img.name === name && img.selected === 'true'))
            : now.images[0].name === first && now.top === 0)) {
      watch.promoted++;
    } else if (phase !== 'steady' || watch.held || JSON.stringify(now) !== JSON.stringify(before)) {
      watch.failure = { before, now, phase, busy: grid.inert, notice: note.textContent };
      return;
    }
    if (watch.promoted < 5) requestAnimationFrame(paint);
  };
  const target = trigger === 'popstate' ? window : button;
  target.addEventListener(trigger, () => requestAnimationFrame(paint), {capture: true, once: true});
}"""


def _transition(
    page: Any, button: Any, *, first: str = "", selected: tuple[str, ...] = (), metric: str = "",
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


def _resize_open_sort(page: Any, sort: Any) -> None:
    """Changing touch row heights keeps the active option or a deliberate scroll."""
    page.set_viewport_size({"width": 1152, "height": 610})
    sort.tap()
    panel = page.locator('.dropdown-panel[aria-label="Sort by"]')
    for _ in range(7):
        page.keyboard.press("ArrowDown")

    def resize(width: int, *, first: bool = False) -> None:
        panel.evaluate("""(panel, first) => {
          const input = panel.querySelector('input');
          const row = first ? panel.querySelector('[role=option]') :
            document.getElementById(input.getAttribute('aria-activedescendant'));
          const frames = window.optionFrames = [];
          function paint() {
            const bounds = panel.getBoundingClientRect();
            const option = row.getBoundingClientRect();
            frames.push(row.isConnected && option.height > 0 &&
              option.top >= input.getBoundingClientRect().bottom &&
              option.bottom <= bounds.bottom + 1 &&
              (first || row.id === input.getAttribute('aria-activedescendant')));
            if (frames.length < 3) requestAnimationFrame(paint);
          }
          addEventListener('resize', () => requestAnimationFrame(paint), {once:true});
        }""", first)
        page.set_viewport_size({"width": width, "height": 610})
        page.wait_for_function("optionFrames.length === 3")
        if not all(page.evaluate("optionFrames")):
            raise SmokeFailure(f"Sort lost the visible option on resize to {width}px (scrolled={first})")

    resize(640)
    panel.evaluate("""panel => new Promise(resolve => {
      panel.addEventListener('scroll', () => resolve(), {once:true});
      panel.scrollTop = 0;
    })""")
    resize(1152, first=True)
    page.keyboard.press("ArrowUp")
    resize(640)
    page.keyboard.press("Escape")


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
        if touch:
            _resize_open_sort(page, sort)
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


def _check_visit(frames: list[dict[str, Any]], visit: dict[str, Any]) -> None:
    names = [image["name"] for image in visit["images"]]
    for frame in frames:
        if (abs(frame["top"] - visit["top"]) > 1
                or [image["name"] for image in frame["images"]] != names
                or any(not image["src"] or image["selected"] == "true" for image in frame["images"])):
            raise SmokeFailure(f"Reload or Back lost the visible row or restored a selection: {frame!r}")


def _reload_gallery(page: Any, before: dict[str, Any]) -> int:
    """Only a reload of this history entry should resume a deep review."""
    page.wait_for_function("history.state?.gridPosition?.index > 1200")
    # This visit and the one two entries back have the same address. Give
    # each a different row so a per-folder cache cannot stand in for Back.
    page.locator(".gallery-grid").evaluate("grid => grid.scrollTop = grid.scrollHeight * 0.92")
    page.wait_for_function("""() => {
        const {images} = (""" + _SAMPLE + """)();
        return history.state?.gridPosition?.index > 1400 && images.length && images.every(item => item.src);
    }""")
    latest = page.evaluate(_SAMPLE)
    address = page.url
    page.add_init_script("""(() => {
      const sample = """ + _SAMPLE + """;
      const frames = window.resumeFrames = [];
      function paint() {
        if (frames.length || document.querySelector('.gallery-grid .gallery-cell')) frames.push(sample());
        if (frames.length < 5) requestAnimationFrame(paint);
      }
      requestAnimationFrame(paint);
    })()""")
    page.reload(wait_until="domcontentloaded")
    page.wait_for_function("resumeFrames.length >= 5")
    frames = page.evaluate("resumeFrames")
    _check_visit(frames, latest)
    if page.url != address:
        raise SmokeFailure("Reload changed the gallery link")
    with page.context.new_page() as recipient:
        recipient.goto(address, wait_until="domcontentloaded")
        _wait_for_photos(recipient, "item_0000.jpg")

    # The first visit ended with an immediate folder change after scrolling.
    # A reload cleared the live session, so Back must use the outgoing entry.
    page.go_back()
    _wait_for_photos(page, "item_0000.jpg")
    page.go_back()
    page.wait_for_function("""() =>
        document.querySelector('[role="treeitem"][data-path="/metrics"]')?.ariaSelected === 'true' &&
        document.querySelector('.gallery-grid')?.dataset.gridPresentationPhase === 'steady'""")
    _check_visit([page.evaluate(_SAMPLE)], before)
    return len(frames)


def _history_positions(page: Any) -> list[int]:
    """One folder can have separate positions in its gallery and its search."""
    page.wait_for_function("history.state?.gridPosition?.index > 1200")
    gallery = page.evaluate(_SAMPLE)
    page.keyboard.press("/")
    field = page.get_by_role("textbox", name="Search filename, tags, notes")
    field.fill("item_00")
    field.press("Enter")
    _wait_for_photos(page, "item_0000.jpg")
    if not page.locator('.gallery-cell:focus[id$="item_0000.jpg"][aria-selected="false"]').count():
        raise SmokeFailure("Submitting a search did not focus the first result without selecting it.")
    page.locator(".gallery-grid").evaluate("grid => grid.scrollTop = grid.scrollHeight * 0.46")
    page.wait_for_function("""() => {
      const {images} = (""" + _SAMPLE + """)();
      const index = history.state?.gridPosition?.index
      return index > 10 && index < 90 && images.length && images.every(item => item.src)
    }""")
    search = page.evaluate(_SAMPLE)
    clear = page.get_by_role("button", name="Clear search", exact=True)
    frames = []
    grid = page.locator(".gallery-grid")

    def traverse(target: Any, action: Any, visit: dict[str, Any]) -> None:
        target.evaluate(_WATCH, {"visit": visit, "trigger": "click" if target is clear else "popstate"})
        action()
        page.wait_for_function("orderCheck.failure || orderCheck.promoted >= 5")
        result = page.evaluate("orderCheck")
        if result.get("failure"):
            raise SmokeFailure(f"History lost a gallery or search position: {result!r}")
        frames.append(result["promoted"])

    traverse(grid, page.go_back, gallery)
    traverse(grid, page.go_forward, search)
    traverse(clear, clear.click, gallery)
    traverse(grid, page.go_back, search)
    traverse(clear, clear.click, gallery)
    traverse(grid, page.go_back, search)
    page.reload(wait_until="domcontentloaded")
    page.wait_for_function("resumeFrames.length >= 5")
    _check_visit(page.evaluate("resumeFrames"), search)
    traverse(clear, clear.click, gallery)

    # A delayed search must not take focus or undo the next keystroke.
    for submitted, replacement in (("item_14", "item_03"), ("item_07", None)):
        held: list[Any] = []
        page.route("**/folders/query", lambda route: held.append(route), times=1)
        with page.expect_request("**/folders/query"):
            field.fill(submitted)
            field.press("Enter")
        page.wait_for_function("document.querySelector('.gallery-grid').inert")
        expected = replacement or submitted
        if replacement is None:
            field.dispatch_event("compositionstart")
        else:
            field.fill(replacement)
        if field.input_value() != expected or not field.evaluate("el => el === document.activeElement"):
            raise SmokeFailure("Editing a submitted search lost the new text or focus.")
        held.pop().continue_()
        _wait_for_photos(page, f"{expected}00.jpg")
        if not field.evaluate("el => el === document.activeElement"):
            raise SmokeFailure("The superseded search moved focus after typing resumed.")
        if replacement is None:
            field.dispatch_event("compositionend")
    return frames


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
    return {"leading": before["images"][0]["name"], "top": before["top"], **result,
            "reload_frames": _reload_gallery(page, before), "search_frames": _history_positions(page)}


def _widen_with_picks(page: Any) -> int:
    """Keep the focused folder and the picked pair as the controls grow."""
    page.set_viewport_size({"width": 375, "height": 680})
    parent = page.get_by_role("button", name="Open parent folder of metrics")
    parent.focus()
    page.evaluate("""() => {
      const parent = document.activeElement;
      const check = window.pairCheck = {frames: 0};
      const photos = () => Array.from(document.querySelectorAll('.gallery-cell[aria-selected=true] img'),
        img => img.complete && img.naturalWidth && getComputedStyle(img).opacity === '1' && img.currentSrc);
      const before = photos();
      function paint() {
        const clear = document.querySelector('.gallery-selection');
        const compare = document.querySelector('.gallery-compare');
        const after = photos();
        if (parent !== document.activeElement || !parent.offsetWidth ||
            parent.querySelector('.folder-name').textContent !== 'metrics' ||
            !clear?.innerText.startsWith('2') || !compare?.offsetWidth || compare.disabled ||
            after.length !== 2 || after.some((src, i) => !src || src !== before[i])) {
          check.failure = {width: parent.offsetWidth, selection: clear?.innerText, before, after};
          return;
        }
        if (++check.frames < 5) requestAnimationFrame(paint);
      }
      window.addEventListener('resize', () => requestAnimationFrame(paint), {once:true});
    }""")
    page.set_viewport_size({"width": 390, "height": 680})
    page.wait_for_function("pairCheck.failure || pairCheck.frames >= 5")
    resize = page.evaluate("pairCheck")
    if resize.get("failure"):
        raise SmokeFailure(f"Widening the gallery lost the folder or pair: {resize!r}")
    # A two-digit count used to collapse to '1…' beside Compare with
    # enlarged text. Select all ten results using the real shortcut.
    page.set_viewport_size({"width": 860, "height": 680})
    page.add_style_tag(content=".toolbar-shell, .toolbar-shell * { font-size: 20px !important }")
    page.locator('.gallery-cell[aria-selected=true]').first.press("ControlOrMeta+a")
    count = page.locator('.gallery-selection[data-digits="2"] .truncate')
    count.wait_for()
    if not count.evaluate("el => el.innerText.startsWith('10') && el.scrollWidth <= el.clientWidth + 1"):
        raise SmokeFailure("The toolbar clipped the number of selected photos.")
    return resize["frames"]


def _keyboard_pair(browser: Any, base_url: str) -> dict[str, Any]:
    """Preview a neighbor without changing a pick, then follow both through a reverse sort."""
    page = browser.new_page(viewport={"width": 940, "height": 635})
    try:
        page.add_init_script("Object.assign(localStorage, {viewMode:'grid', gridItemSize:'190'})")
        page.goto(f"{base_url}?q=item_000&sort=builtin:name:asc#/metrics", wait_until="domcontentloaded")
        names = ("item_0000.jpg", "item_0001.jpg")
        paths = [f"/metrics/{name}" for name in names]
        _wait_for_photos(page, names[0])
        page.locator(".gallery-cell").first.click()
        page.keyboard.press("ControlOrMeta+ArrowRight")
        page.keyboard.press("Enter")
        photo = page.locator(f'img[data-viewer-image="full"][data-current-path="{paths[1]}"]')
        photo.wait_for()
        page.keyboard.press("Escape")
        photo.wait_for(state="detached")
        selection = page.locator("[data-browse-shell]")
        if (json.loads(selection.get_attribute("data-selected-paths")) != paths[:1]
                or not page.locator('.gallery-cell:focus[id$="item_0001.jpg"]').count()):
            raise SmokeFailure("Previewing an unselected photo lost the original pick or keyboard position.")
        page.keyboard.press("Space")
        page.get_by_role("button", name="Compare selection", exact=True).wait_for()
        page.keyboard.press("c")
        dialog = page.get_by_role("dialog", name="Compare images")
        dialog.locator('[data-compare-image="b"]').wait_for()
        pair = dialog.evaluate("el => [el.dataset.compareAPath, el.dataset.compareBPath]")
        if pair != paths:
            raise SmokeFailure(f"The keyboard shortcut opened a different pair: {pair}")
        page.keyboard.press("Escape")
        dialog.wait_for(state="hidden")
        page.locator('.gallery-cell:focus[aria-selected="true"]').wait_for()
        transition = _transition(page, page.get_by_label("Toggle sort direction", exact=True), selected=names)
        if json.loads(selection.get_attribute("data-selected-paths")) != paths:
            raise SmokeFailure("Reversing the sort changed the order of the keyboard picks.")
        transition["compact_frames"] = _widen_with_picks(page)
        return transition
    finally:
        page.close()


def _focused_thumbnail(browser: Any, base_url: str) -> str:
    """Promote an already queued photo while every download slot is busy."""
    with browser.new_page(viewport={"width": 1366, "height": 768}) as page:
        page.add_init_script("""Object.assign(localStorage, {
          leftOpen:'0', rightOpen:'0', viewMode:'grid', gridItemSize:'120'
        })""")
        held: list[Any] = []
        blocked = True
        page.route("**/thumb?*", lambda route: held.append(route) if blocked else route.continue_())
        page.goto(f"{base_url}?q=item_00&sort=builtin:name:asc", wait_until="domcontentloaded")
        page.wait_for_function("() => window.__lensletBrowseHotpath?.requestBudget?.queued.thumb > 0")
        page.get_by_role("gridcell").first.focus()
        for _ in range(3):
            page.keyboard.press("Control+ArrowDown")
        focused = page.locator(".gallery-cell:focus")
        target = focused.evaluate("cell => decodeURIComponent(cell.id.slice(5))")
        blocked = False
        with page.expect_request("**/thumb?*") as request:
            held.pop().continue_()
        path = parse_qs(urlsplit(request.value.url).query)["path"][0]
        for route in held:
            route.continue_()
        if path != target:
            raise SmokeFailure(f"Next free thumbnail slot went to {path} ahead of focused {target}")
        focused.locator('img[data-thumbnail-reveal="decoded"]').wait_for()
        return target


def _held_arrow(browser: Any, base_url: str) -> dict[str, Any]:
    """Move through cold photos while the first Inspector read is still outstanding."""
    with browser.new_page(viewport={"width": 1366, "height": 768}) as page:
        page.add_init_script("""Object.assign(localStorage, {
          leftOpen:'0', rightOpen:'1', viewMode:'grid', gridItemSize:'150'
        })""")
        page.goto(f"{base_url}?q=item_000&sort=builtin:name:asc", wait_until="domcontentloaded")
        _wait_for_photos(page, "item_0000.jpg")
        page.locator(".gallery-cell").first.click()
        page.locator(".inspector-preview-image").wait_for()
        evidence = RequestEvidence(page, "held-arrow")
        held: list[Any] = []
        page.route("**/metadata?*", lambda route: held.append(route), times=1)
        page.evaluate("""() => {
          const check = window.arrowCheck = {pending: 0, settled: 0};
          function paint() {
            const panel = document.querySelector('[data-inspector-panel]');
            const path = panel.dataset.inspectorPath;
            const target = panel.dataset.inspectorRequestedPath;
            const cell = document.getElementById('cell-' + encodeURIComponent(path));
            const img = panel.querySelector('.inspector-preview-image');
            const name = panel.querySelector('.inspector-filename')?.textContent;
            const copy = panel.querySelector('.inspector-filename-copy')?.ariaLabel;
            const pending = path === '/metrics/item_0000.jpg' && !check.settled;
            if ((!pending && path !== '/metrics/item_0007.jpg') || pending !== panel.inert ||
                target !== decodeURIComponent(document.activeElement.id.slice(5)) ||
                document.activeElement.ariaSelected !== 'true' ||
                name !== path.slice(1) || copy !== 'Copy image path ' + path ||
                !img?.complete || !img.naturalWidth || getComputedStyle(img).opacity !== '1' ||
                img.currentSrc !== cell?.querySelector('img')?.currentSrc) {
              check.failure = {path, target, name, copy, focus: document.activeElement.id};
              return;
            }
            if (pending) check.pending++;
            else check.settled++;
            if (check.settled < 4) requestAnimationFrame(paint);
          }
          window.addEventListener('keydown', () => requestAnimationFrame(paint), {once:true, capture:true});
        }""")
        with page.expect_request("**/metadata?*"):
            page.keyboard.down("ArrowRight")
        page.wait_for_function("arrowCheck.failure || arrowCheck.pending")
        for _ in range(6):
            page.keyboard.down("ArrowRight")
        page.keyboard.up("ArrowRight")
        page.wait_for_function("arrowCheck.failure || arrowCheck.settled >= 4")
        held.pop().continue_()
        trace = page.evaluate("arrowCheck")
        reads = sorted((req["pathname"], req["path"]) for req in evidence.records)
        expected = sorted((url, f"/metrics/item_{i:04d}.jpg") for url in TRACKED_REQUEST_PATHS for i in (1, 7))
        if trace.get("failure") or reads != expected:
            raise SmokeFailure(f"Arrow repeat mixed Inspector content or read intermediate photos: {trace}, {reads}")
        return {**trace, "requests": len(reads)}


def _metric_jump(browser: Any, base_url: str) -> dict[str, Any]:
    """A distant score should replace the old window once, with its entire visible row decoded."""
    with browser.new_page(has_touch=True, is_mobile=True, viewport={"width": 640, "height": 545}) as page:
        page.goto(f"{base_url}?sort=metric%3Adesc%3Aquality_score#/metrics", wait_until="domcontentloaded")
        _wait_for_photos(page, "item_1584.jpg")
        rail = page.locator('[data-metric-rail="quality_score"]')
        slider = rail.get_by_role("slider")
        page.locator(".gallery-cell").first.tap()
        slider.press("End")
        held: list[Any] = []
        page.route("**/folders/query", lambda route: held.append(route))
        slider.evaluate(_WATCH, {"trigger": "keydown", "selected": ["item_1584.jpg"]})
        slider.press("Enter")
        page.wait_for_function("orderCheck.held >= 3 || orderCheck.failure")
        page.evaluate("orderCheck.released = orderCheck.cancelled = true")
        page.keyboard.press("Escape")
        page.wait_for_function("orderCheck.promoted >= 5 || orderCheck.failure")
        cancelled = page.evaluate("orderCheck")
        if cancelled.get("failure") or len(held) != 1 or not slider.evaluate("el => el === document.activeElement"):
            raise SmokeFailure(f"Cancelling a score jump lost the gallery or keyboard focus: {cancelled!r}")
        held.pop().continue_()

        rail.evaluate(_WATCH, {"trigger": "pointerup"})
        box = rail.bounding_box()
        rail.tap(position={"x": box["width"] / 2, "y": box["height"] * 0.9})
        page.wait_for_function("orderCheck.held >= 3 || orderCheck.failure")
        if len(held) != 1 or page.evaluate("orderCheck.failure"):
            raise SmokeFailure(f"Score jump failed to retain the old page: {page.evaluate('orderCheck')!r}")
        request = held.pop()
        score = request.request.post_data_json["anchor_value"]
        last = METRICS_FIXTURE_ROW_COUNT - 1
        idx = round(score * last)
        if not 0.09 < score < 0.11:
            raise SmokeFailure(f"Unexpected score at 90% on a descending rail: {score!r}")
        page.evaluate("data => Object.assign(orderCheck, data)", {
            "released": True, "seek": f"item_{idx:04d}.jpg", "score": f"quality_score {idx / last}",
        })
        request.continue_()
        page.wait_for_function("orderCheck.promoted >= 5 || orderCheck.failure")
        result = page.evaluate("orderCheck")
        if held or result.get("failure"):
            raise SmokeFailure(f"Duplicated the score jump or lost its destination on promotion: {result!r}")
        page.unroute("**/folders/query")

        # In Select mode the highlighted photo stays on the old page. The
        # next Space should add the nearest score, not the first visible row.
        page.get_by_role("button", name="Select", exact=True).tap()
        requests: list[Any] = []
        page.on("request", lambda req: requests.append(req) if "/folders/query" in req.url else None)
        for keys in (("Home",), ("Home", "PageDown", "PageDown")):
            requests.clear()
            for key in keys:
                slider.press(key)
            next_idx = round(float(slider.get_attribute("aria-valuetext")) * last)
            next_name = f"item_{next_idx:04d}.jpg"
            slider.press("Enter")
            page.locator(f'.gallery-cell:focus[id$="{next_name}"] img[data-thumbnail-reveal="decoded"]').wait_for()
        if len(requests) != 1 or "anchor_value" not in requests[0].post_data_json:
            raise SmokeFailure("The next jump rechecked an unchanged off-page selection.")
        page.keyboard.press("Space")
        picks = json.loads(page.locator("[data-browse-shell]").get_attribute("data-selected-paths"))
        if picks != [f"/metrics/item_{idx:04d}.jpg", f"/metrics/{next_name}"]:
            raise SmokeFailure(f"Picking the next score changed the focus or selection order: {picks!r}")
        return {"cancelled": cancelled, "jump": result}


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
    selected = _transition(page, reverse, selected=("item_0099.jpg",))
    with page.context.new_page() as review:
        folder_return = _return_to_folder(review, base_url)
    return {
        "first": first,
        "selected": selected,
        "keyboard_pair": _keyboard_pair(page.context.browser, base_url),
        "focused_thumbnail": _focused_thumbnail(page.context.browser, base_url),
        "held_arrow": _held_arrow(page.context.browser, base_url),
        "metric_jump": _metric_jump(page.context.browser, base_url),
        "change_metric": _change_metric(page.context, base_url),
        "change_touch_metric": _change_metric(page.context, base_url, touch=True),
        "restore_random": _restore_random(page, base_url),
        "filter_clear": _clear_filter(page, base_url),
        "recovery": _recover(page, base_url),
        "compact_links": _compact_links(page.context, base_url),
        "filtered_metrics": _open_filtered_metrics(page.context, base_url),
        "linked_score": _linked_score(page.context.browser, base_url),
        "folder_return": folder_return,
    }
