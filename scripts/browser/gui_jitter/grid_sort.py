"""Follow the same reviewed photo across filtering and table reorders."""

from __future__ import annotations

import json
from typing import Any
from urllib.parse import parse_qs, urlencode, urlsplit

from PIL import Image

from scripts.browser.gui_jitter.fixtures import METRICS_FIXTURE_ROW_COUNT
from scripts.browser.gui_jitter.grid_order import _transition, _wait_for_photos
from scripts.browser.gui_jitter.grid_selection import _wait_for_pair, exercise_peer_reorder_draft
from scripts.browser.gui_jitter.shared import set_local_storage, set_peer_rating
from scripts.smoke_harness import SmokeFailure


def _select_order(page: Any, label: str, order: str) -> None:
    page.locator('.toolbar-shell [data-toolbar-control="sort"] button:visible').first.click()
    page.get_by_role("option", name=label, exact=True).click()
    page.wait_for_function(
        "sort => new URLSearchParams(location.search).get('sort') === sort", arg=f"builtin:{order}"
    )


def exercise_compound_order(browser: Any, base_url: str, timeout_ms: float) -> dict[str, Any]:
    """All ratings initially tie. The second field must govern even across a page boundary."""
    with browser.new_page(viewport={"width": 960, "height": 580}) as page:
        page.set_default_timeout(timeout_ms)
        page.add_init_script("localStorage.setItem('rightOpen', '0')")
        page.goto(f"{base_url}?sort=builtin:row:asc#/metrics", wait_until="domcontentloaded")
        _wait_for_photos(page, "item_0000.jpg")
        # A pointer dismissal must not capture the next gallery shortcut
        # as a filter in the sort menu.
        page.locator(".gallery-cell").first.click()
        page.locator(".toolbar-sort-trigger").click()
        page.get_by_role("option", name="Multiple fields…").click()
        page.get_by_role("button", name="Cancel", exact=True).click()
        page.keyboard.press("g")
        page.get_by_role("textbox", name="Go to position").press("Escape")
        page.get_by_role("button", name="Clear selection, 1 selected").click()
        page.locator(".toolbar-sort-trigger").click()
        page.get_by_role("option", name="Multiple fields…").click()
        fields = ["Star rating", "quality_score", "contrast_score", "zz_probe_metric_01"]
        for index, name in enumerate(fields, 1):
            page.get_by_role("button", name=f"Sort field {index}").click()
            page.get_by_role("option", name=name, exact=True).click()
        page.get_by_role("button", name="contrast_score Descending").click()
        frames = _transition(page, page.get_by_role("button", name="Apply sort"), first="item_1584.jpg")
        expected = [
            "builtin:rating:desc", "metric:desc:quality_score", "metric:asc:contrast_score",
            "metric:desc:zz_probe_metric_01",
        ]
        if parse_qs(urlsplit(page.url).query).get("sort") != expected:
            raise SmokeFailure("The address did not retain all four directions in order")
        page.locator('.gallery-cell:has(img[alt="item_1584.jpg"])').press("Enter")
        _viewer_position(page, 1584, "1")
        frames["viewer_jump"] = _cold_viewer_jump(page)
        _peer_on_previous_page(page, base_url)
        page.keyboard.press("Escape")
        page.locator('.gallery-cell:focus[id$="item_0123.jpg"]').wait_for()
        _return_to_picks(page)
        page.keyboard.press("g")
        field = page.get_by_role("textbox", name="Go to position")
        field.fill("1000")
        field.press("Enter")
        page.locator('.gallery-cell:focus[id$="item_0585.jpg"]').press("Enter")
        _viewer_position(page, 585, "1,000")
        page.keyboard.press("ArrowRight")
        _viewer_position(page, 584, "1,001")
        page.reload(wait_until="domcontentloaded")
        _viewer_position(page, 584, "1,001")
        # A copied link can outlive a field. Recovery must be inside the dialog.
        link = urlsplit(page.url)
        for stale in (page.url.replace("quality_score", "absent_score"),
                      link._replace(query="sort=metric:asc:absent_score").geturl()):
            page.goto(stale, wait_until="domcontentloaded")
            viewer = page.get_by_role("dialog", name="Image viewer")
            reset = viewer.get_by_role("button", name="Reset sort")
            reset.wait_for()
            if "unsupported_metric_intent" in parse_qs(urlsplit(page.url).query):
                raise SmokeFailure("A temporary missing field became a permanent link error")
            reset.press("Enter")
            _viewer_position(page, 584, "585")
        page.keyboard.press("ArrowRight")
        _viewer_position(page, 585, "586")
        frames["peer_after_rating"] = _peer_after_rating(page, base_url)
        frames["peer_during_paging"] = _peer_during_paging(page, base_url)
        return frames


def _watch_rating_visit(page: Any) -> None:
    page.evaluate("""() => {
      const trace = window.ratingVisit = {projected: 0, refreshed: 0, frozen: 0};
      const source = document.querySelector('img[data-viewer-image=preview]').currentSrc;
      const grid = document.querySelector('.gallery-grid');
      const remaining = Number(grid.dataset.gridLoadedCount) - 1;
      // The live acknowledgement must be enough even when PATCH arrives late.
      const fetch = window.fetch;
      const reply = new Promise(resolve => { trace.release = () => { window.fetch = fetch; resolve(); }; });
      window.fetch = async (...args) => {
        const response = await fetch(...args);
        if (args[1]?.method === 'PATCH') await reply;
        return response;
      };
      const paint = () => {
        const img = document.querySelector('img[data-viewer-image=preview]');
        const progress = document.querySelector('.viewer-progress')?.textContent;
        const frozen = progress?.startsWith('Previous order');
        if (!img?.complete || !img.naturalWidth || img.currentSrc !== source ||
            img.dataset.currentPath !== '/metrics/item_1461.jpg' || getComputedStyle(img).opacity !== '1' ||
            progress !== (frozen ? 'Previous order' : '') + 'Image 1,462 of 1,585' ||
            (frozen && !trace.peer) || (!frozen && trace.frozen)) {
          trace.failure = {progress, path: img?.dataset.currentPath};
          return;
        }
        if (frozen) trace.frozen++;
        else if (trace.settled) trace.refreshed++;
        else if (Number(grid.dataset.gridLoadedCount) === remaining) trace.projected++;
        if (trace.frozen < 4) requestAnimationFrame(paint);
      };
      addEventListener('keydown', () => requestAnimationFrame(paint), {once: true, capture: true});
    }""")


def _peer_after_rating(page: Any, base_url: str) -> int:
    """A local exclusion preserves the visit. A later swap on an unseen page freezes it."""
    query = urlencode({
        "sort": "builtin:rating:desc",
        "filters": json.dumps({"and": [{"starsNotIn": {"values": [1]}}]}),
    })
    page.goto(f"{base_url}?{query}#/metrics", wait_until="domcontentloaded")
    _wait_for_photos(page, "item_0000.jpg")
    page.locator(".gallery-cell").first.press("Enter")
    _viewer_position(page, 0, "1")
    page.keyboard.press("g")
    field = page.get_by_role("textbox", name="Go to position")
    field.fill("1462")
    field.press("Enter")
    _viewer_position(page, 1461, "1,462")
    page.locator('button[aria-label*=", Live,"]').wait_for()
    held: list[Any] = []
    page.route("**/folders/query", lambda route: held.append(route), times=1)
    _watch_rating_visit(page)
    try:
        with page.expect_request("**/folders/query"):
            page.keyboard.press("1")
        page.wait_for_function("ratingVisit.projected >= 3 || ratingVisit.failure")
        if page.evaluate("ratingVisit.failure"):
            raise SmokeFailure("The viewer lost its order during a local exclusion")
        with page.expect_response(lambda r: r.url.endswith("/folders/query") and "order_check" in r.request.post_data_json):
            with page.expect_response("**/folders/query") as refreshed:
                held.pop().continue_()
        if refreshed.value.json()["filtered_total"] != METRICS_FIXTURE_ROW_COUNT - 1:
            raise SmokeFailure("The local rating did not remove one gallery photo")
        page.evaluate("ratingVisit.release(); ratingVisit.settled = true")
        page.wait_for_function("ratingVisit.refreshed >= 4 || ratingVisit.failure")
        # Undo and an off-page reorder land together in the same refill.
        page.route("**/folders/query", lambda route: held.append(route), times=1)
        with page.expect_request("**/folders/query"):
            page.keyboard.press("0")
        set_peer_rating(page, base_url, "/metrics/item_0002.jpg", 5)
        page.evaluate("ratingVisit.peer = true")
        held.pop().continue_()
        page.wait_for_function("ratingVisit.frozen >= 4 || ratingVisit.failure")
        check = page.evaluate("ratingVisit")
        if check.get("failure"):
            raise SmokeFailure(f"Viewer confused local and peer rating changes: {check}")
        return check["projected"] + check["refreshed"] + check["frozen"]
    finally:
        page.evaluate("ratingVisit.release()")
        for route in held:
            route.continue_()
        for index in ("1461", "0002"):
            set_peer_rating(page, base_url, f"/metrics/item_{index}.jpg", None)


def _peer_during_paging(page: Any, base_url: str) -> int:
    """Page two can reach us in a new order before the edit notification."""
    pending: list[Any] = []
    events: list[Any] = []
    peer = "/metrics/item_1584.jpg"

    def pause_boundary(route: Any) -> None:
        if route.request.post_data_json["offset"] == 1000 and not pending:
            pending.append(route)
        else:
            route.continue_()

    page.route("**/events**", lambda route: events.append(route))
    page.route("**/folders/query", pause_boundary)
    page.goto(f"{base_url}?sort=builtin:rating:desc#/metrics", wait_until="domcontentloaded")
    _wait_for_photos(page, "item_0000.jpg")
    page.keyboard.press("g")
    field = page.get_by_role("textbox", name="Go to position")
    field.fill("1000")
    field.press("Enter")
    page.locator('.gallery-cell:focus[id$="item_0999.jpg"]').press("Enter")
    _viewer_position(page, 999, "1,000")
    if not pending:
        raise SmokeFailure("The viewer did not request the next page")
    try:
        set_peer_rating(page, base_url, peer, 5)
        page.evaluate("""() => {
          const check = window.pageVisit = {frames: 0};
          const source = document.querySelector('img[data-viewer-image=preview]').currentSrc;
          const sample = () => {
            const img = document.querySelector('img[data-viewer-image=preview]');
            const label = document.querySelector('.viewer-progress')?.textContent;
            const ids = [...document.querySelectorAll('.gallery-cell[id]')].map(cell => cell.id);
            check.frames++;
            if (!img?.complete || !img.naturalWidth || img.currentSrc !== source ||
                img.dataset.currentPath !== '/metrics/item_0999.jpg' || getComputedStyle(img).opacity !== '1' ||
                !label?.endsWith('Image 1,000 of 1,585') || ids.length !== new Set(ids).size) {
              check.failure = {label, path: img?.dataset.currentPath, duplicates: ids.length - new Set(ids).size};
            } else if (!label.startsWith('Previous order')) requestAnimationFrame(sample);
            else check.done = true;
          };
          requestAnimationFrame(sample);
        }""")
        pending[0].continue_()
        page.wait_for_function("pageVisit.done || pageVisit.failure")
        check = page.evaluate("pageVisit")
        if check.get("failure"):
            raise SmokeFailure(f"Mixed two rating orders at the page boundary: {check}")
        page.keyboard.press("ArrowLeft")
        _viewer_position(page, 998, "999", previous_order=True)
        return check["frames"]
    finally:
        set_peer_rating(page, base_url, peer, None)
        for event in events:
            event.fulfill(status=204)


def _peer_on_previous_page(page: Any, base_url: str) -> None:
    """Changing #3 to #1 preserves every path in the window at #1,462."""
    path = "/metrics/item_1582.jpg"
    page.keyboard.press("g")
    field = page.get_by_role("textbox", name="Go to position")
    field.wait_for()
    try:
        set_peer_rating(page, base_url, path, 5)
        page.locator(".position-dialog").get_by_text("Order changed.", exact=False).wait_for()
        field.fill("3")
        page.get_by_role("button", name="Go", exact=True).click()
        page.locator('.position-dialog [aria-invalid="true"]:focus').wait_for()
        _viewer_position(page, 123, "1,462", previous_order=True)
        field.fill("1462")
    finally:
        set_peer_rating(page, base_url, path, None)
    page.locator("#position-message").wait_for(state="hidden")
    _viewer_position(page, 123, "1,462")
    field.press("Escape")


def _return_to_picks(page: Any) -> None:
    """Inspect a different page without replacing the picks or their viewport."""
    other = page.locator('.gallery-cell[id$="item_0124.jpg"]')
    other.click(modifiers=["Control"])
    picks = ["/metrics/item_0123.jpg", "/metrics/item_0124.jpg"]
    top = other.bounding_box()["y"]
    page.keyboard.press("Enter")
    _viewer_position(page, 124, "1,461")
    page.keyboard.press("g")
    field = page.get_by_role("textbox", name="Go to position")
    field.fill("2")
    field.press("Enter")
    _viewer_position(page, 1583, "2")
    page.keyboard.press("Escape")
    page.locator('.gallery-cell:focus[id$="item_0124.jpg"] img[data-thumbnail-reveal="decoded"]').wait_for()
    actual = json.loads(page.locator("[data-browse-shell]").get_attribute("data-selected-paths"))
    if actual != picks or abs(other.bounding_box()["y"] - top) > 1:
        raise SmokeFailure(f"Returning from the viewer displaced the gallery picks: {actual!r}")
    other.click()


def _cold_viewer_jump(page: Any) -> int:
    """A slow destination must neither borrow the old pixels nor accept their rating."""
    page.locator(".viewer-progress").click()
    field = page.get_by_role("textbox", name="Go to position")
    field.fill("1,462")
    held: list[Any] = []
    page.route("**/preview?*item_0123.jpg*", lambda route: held.append(route), times=1)
    page.evaluate("""() => {
      const check = window.positionVisit = {before: 0, after: 0};
      // A covered gallery must not block the viewer on a neighboring thumbnail.
      const fetch = window.fetch;
      const held = new Promise(resolve => { check.release = resolve; });
      window.fetch = async (...args) => {
        const url = new URL(args[0].url ?? args[0], location.href);
        if (url.pathname === '/thumb' && url.searchParams.get('path') === '/metrics/item_0122.jpg') {
          await held;
        }
        return fetch(...args);
      };
      check.restore = () => { window.fetch = fetch; check.release(); };
      const sample = () => {
        const root = document.querySelector('[data-viewer-loading-state]');
        const path = root?.dataset.presentedPath;
        const before = !check.after && path === '/metrics/item_1584.jpg';
        const progress = document.querySelector('.viewer-progress')?.textContent;
        const name = document.querySelector('.viewer-filename [title]')?.title;
        const image = root?.querySelector('img[data-current-path="' + path + '"]');
        if ((!before && path !== '/metrics/item_0123.jpg') || name !== path ||
            progress !== (before ? 'Image 1 of 1,585' : 'Image 1,462 of 1,585') ||
            !image?.complete || !image.naturalWidth || getComputedStyle(image).opacity !== '1') {
          check.failure = {path, progress, name};
          return;
        }
        if (before) check.before++;
        else check.after++;
        if (check.after < 3) requestAnimationFrame(sample);
      };
      document.addEventListener('keydown', () => requestAnimationFrame(sample), {once: true, capture: true});
    }""")
    field.press("Enter")
    page.locator('[data-current-path="/metrics/item_0123.jpg"] [data-viewer-loader]').wait_for()
    page.keyboard.press("3")
    page.locator(".rating-confirmation").filter(has_text="Rating skipped.").wait_for()
    held.pop().continue_()
    _viewer_position(page, 123, "1,462")
    page.evaluate("positionVisit.restore()")
    page.wait_for_function("positionVisit.failure || positionVisit.after === 3")
    check = page.evaluate("positionVisit")
    if check.get("failure") or not check["before"]:
        raise SmokeFailure(f"The viewer mixed positions during a jump: {check}")
    return check["before"] + check["after"]


def _viewer_position(page: Any, index: int, position: str, *, previous_order: bool = False) -> None:
    page.wait_for_function("""([path, progress, previous]) => {
        const root = document.querySelector('[data-viewer-loading-state=ready]')
        const img = root?.querySelector('img[data-viewer-image=preview]')
        const label = document.querySelector('.viewer-progress')
        const cue = label?.querySelector('small')?.textContent ?? ''
        return root?.dataset.presentedPath === path && img?.dataset.currentPath === path &&
            img.complete && img.naturalWidth > 0 && getComputedStyle(img).opacity === '1' &&
            cue === (previous ? 'Previous order' : '') && label?.textContent === cue + progress
    }""", arg=[f"/metrics/item_{index:04d}.jpg", f"Image {position} of 1,585", previous_order])


def _filtered_viewer(page: Any, base_url: str, *, change_folder: bool = False) -> dict[str, int]:
    page.goto(f"{base_url}?tool=metrics&metric=quality_score&category=custom_group&sort=builtin:row:asc")
    _wait_for_photos(page, "item_0000.jpg")
    page.locator(".gallery-media").first.dblclick()
    page.locator('img[data-viewer-image="preview"]').wait_for()
    page.evaluate("""size => {
      const check = window.reviewCheck = {previous: 0, next: 0};
      const selection = selector => {
        const label = document.querySelector(selector + ' [data-count-role="selected"]');
        const reading = label?.querySelector('bdi');
        return {
          value: reading?.textContent,
          exact: label?.querySelector('.sr-only')?.textContent,
          title: label?.title,
          fits: !!reading?.clientWidth && label.scrollWidth <= label.clientWidth &&
            reading.scrollWidth <= reading.clientWidth &&
            reading.getBoundingClientRect().bottom <= label.getBoundingClientRect().bottom + 1
        };
      };
      const sample = () => {
        const img = document.querySelector('img[data-viewer-image="preview"]');
        const path = img?.dataset.currentPath;
        const metric = selection('[data-metric-histogram-card="quality_score"]');
        const category = selection('[data-categorical-card]');
        const before = path === '/metrics/item_0000.jpg' && !check.next;
        const valid = before || path === '/metrics/item_0001.jpg';
        const score = before ? 0 : 1 / (size - 1);
        const reading = before ? '0' : '≈' + score.toFixed(8);
        const group = before ? 'known-0' : 'known-1';
        if (!valid || !img?.complete || !img.naturalWidth || !metric.fits || !category.fits ||
            metric.value !== reading || metric.exact !== metric.title || metric.title !== 'Selected value: ' + score ||
            category.value !== group || category.title !== 'Selected value: ' + group) {
          check.failure = {path, metric, category};
          return;
        }
        if (before) check.previous++;
        else check.next++;
        if (check.next < 4) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    }""", METRICS_FIXTURE_ROW_COUNT)
    minimum = page.get_by_label("quality_score minimum", exact=True)
    # Exclude both viewer photos, first from a complete result and then a
    # paginated result that will need a selection check on exit.
    for bound, matches in (("0.75", 397), ("0.25", 1189)):
        minimum.fill(bound)
        minimum.press("Enter")
        minimum.blur()
        page.wait_for_function("""n => document.querySelector(
          '[data-metric-histogram-card] [data-count-role="filtered"]'
        )?.textContent === 'Filtered: ' + n.toLocaleString()""", arg=matches)
    held: list[Any] = []
    page.route("**/item/detail?*0001.jpg", lambda route: held.append(route), times=1)
    with page.expect_request("**/item/detail?*0001.jpg"):
        page.keyboard.press("ArrowRight")
    page.wait_for_function(
        "n => reviewCheck.failure || reviewCheck.previous >= n + 3", arg=page.evaluate("reviewCheck.previous")
    )
    held.pop().continue_()
    page.wait_for_function("reviewCheck.failure || reviewCheck.next >= 4")
    frames = page.evaluate("reviewCheck")
    if frames.get("failure"):
        raise SmokeFailure(f"The metric selection diverged from the displayed photo: {frames!r}")
    frames.update(_check_viewer_return(page, change_folder))
    return frames


def _check_viewer_return(page: Any, change_folder: bool) -> dict[str, int]:
    """Do not drop the metric marker before the gallery clears its selection."""
    viewport = page.viewport_size
    page.set_viewport_size({"width": 1366, "height": 768})
    # Resizing can open the docked Inspector. Reading the narrow toggle
    # before that update would click it shut and leave a hidden preview.
    toggle = page.locator('[data-layout-mode="desktop"] button[data-toolbar-control="inspector"]:visible')
    if toggle.get_attribute("aria-expanded") != "true":
        toggle.click()
    path = "/metrics/item_0001.jpg"
    page.locator(f'[data-inspector-panel]:visible img[data-preview-path="{path}"]').wait_for(state="attached")
    held: list[Any] = []

    def checks_selection(request: Any) -> bool:
        return request.url.endswith("/folders/query") and request.post_data_json.get("window_paths") == [path]

    def reject_lookup(route: Any) -> None:
        if not checks_selection(route.request):
            route.continue_()
        elif not held:
            held.append(route)
        else:
            route.fulfill(status=503, json={"detail": "Offline"})

    page.route("**/folders/query", reject_lookup)
    try:
        page.evaluate(_WATCH_VIEWER_RETURN, path)
        with page.expect_request(checks_selection):
            page.keyboard.press("Escape")
        page.wait_for_function("returnCheck.checking >= 3 || returnCheck.failure")
        held[0].fulfill(status=503, json={"detail": "Offline"})
        retry = page.get_by_role("button", name="Retry", exact=True)
        retry.wait_for()
        page.wait_for_function("returnCheck.failed >= 2 || returnCheck.failure")
    finally:
        page.unroute("**/folders/query", reject_lookup)
    if change_folder:
        # The old folder still owns the visible selection while opening another.
        page.route("**/folders/query", lambda route: held.append(route), times=1)
        with page.expect_request("**/folders/query"):
            page.evaluate("location.hash = '#/metrics'")
        page.wait_for_function("returnCheck.switching >= 3 || returnCheck.failure")
        held.pop().continue_()
    else:
        retry.click()
    page.wait_for_function("returnCheck.cleared >= 3 || returnCheck.failure")
    frames = page.evaluate("window.returnCheck")
    if frames.get("failure") or not frames["checking"]:
        raise SmokeFailure(f"Viewer return split the selection across panels: {frames!r}")
    page.set_viewport_size(viewport)
    return frames


_WATCH_VIEWER_RETURN = """path => {
  const check = window.returnCheck = {checking: 0, failed: 0, switching: 0, cleared: 0};
  const counts = () => Array.from(document.querySelectorAll('[data-count-role=selected]'), el => el.title);
  const expected = counts();
  const preview = document.querySelector('[data-inspector-panel] img[data-preview-path]');
  const context = document.createElement('canvas').getContext('2d', {willReadFrequently: true});
  const snapshot = () => {
    if (!preview.isConnected || !preview.complete || !preview.naturalWidth) return null;
    context.drawImage(preview, 0, 0, 1, 1);
    const style = getComputedStyle(preview);
    return JSON.stringify([preview.currentSrc, style.opacity, style.transform, context.getImageData(0, 0, 1, 1).data]);
  };
  const initial = snapshot();
  const sample = () => {
    const selected = JSON.parse(document.querySelector('[data-browse-shell]').dataset.selectedPaths);
    const panel = document.querySelector('[data-inspector-panel]');
    const values = counts();
    const viewer = document.querySelector('img[data-viewer-image="preview"]');
    if (selected.length === 1 && selected[0] === path && !check.cleared &&
        values.length === 2 && values.every((value, i) => value === expected[i]) &&
        panel.dataset.inspectorPresentedPath === path && initial && initial === snapshot() &&
        (viewer || (panel.inert && preview.getBoundingClientRect().width > 0))) {
      if (location.hash === '#/metrics') check.switching++;
      else if (document.querySelector('.grid-top-rail')?.textContent.includes('Retry')) check.failed++;
      else if (!viewer) check.checking++;
    } else if (!selected.length && check.failed && !panel.dataset.inspectorPresentedPath &&
        values.length === 2 && values.every(value => value === 'No image selected')) {
      check.cleared++;
    } else {
      check.failure = {selected, values, inspector: panel.dataset.inspectorPresentedPath};
      return;
    }
    if (check.cleared < 3) requestAnimationFrame(sample);
  };
  document.addEventListener('keydown', () => requestAnimationFrame(sample), {once: true, capture: true});
}"""


def _rated_photo(page: Any, base_url: str) -> None:
    # This runs only on a freshly generated fixture. The last table row moves
    # to the front as the only rated item, then back beyond the loaded window.
    name = "item_1584.jpg"
    page.goto(f"{base_url}?sort=builtin:row:desc")
    _wait_for_photos(page, name)
    cell = page.locator(".gallery-cell", has=page.get_by_title(f"/metrics/{name}", exact=True))
    cell.locator(".gallery-media").click()
    _rate(page, "5", name)
    rating = cell.locator(".thumb-rating")
    rating.locator('svg[fill="currentColor"]').wait_for()
    if rating.inner_text().strip() != "5" or cell.locator('[id^="rating-"]').text_content() != "5 stars":
        raise SmokeFailure("Table order hid the new five-star rating")
    page.keyboard.press("Escape")
    _select_order(page, "Star rating", "rating:desc")
    rating.locator('svg[fill="currentColor"]').wait_for()
    if rating.inner_text().strip() != "5" or cell.locator('[id^="rating-"]').text_content() != "5 stars":
        raise SmokeFailure("The five-star caption disagreed with its accessible rating")
    cell.locator(".gallery-media").click()
    _rate(page, "0", name)
    page.wait_for_function("""name => {
      const cell = document.activeElement;
      const img = cell.querySelector('img[data-thumbnail-reveal="decoded"]');
      const grid = cell.closest('.gallery-grid');
      const photo = img?.getBoundingClientRect();
      const cells = grid?.querySelectorAll('.gallery-cell');
      return cells?.[cells.length - 1] === cell && cell.getAttribute('aria-selected') === 'true' &&
        grid.dataset.gridPresentationPhase === 'steady' && img?.alt === name && img.naturalWidth &&
        !cell.querySelector('.thumb-rating') &&
        grid?.scrollTop > 0 && photo.top >= grid.getBoundingClientRect().top && photo.bottom <= innerHeight;
    }""", arg=name)
    page.keyboard.press("Enter")
    page.locator(f'img[data-viewer-image="preview"][data-current-path="/metrics/{name}"]').wait_for()
    page.keyboard.press("Escape")
    cell.locator(".gallery-media").wait_for()
    page.keyboard.press("Escape")
    _select_order(page, "Table order", "row:asc")
    _wait_for_photos(page, "item_0000.jpg")
    page.reload()
    _wait_for_photos(page, "item_0000.jpg")


def _rate(page: Any, key: str, name: str) -> None:
    with page.expect_response(lambda r: r.request.method == "PATCH") as response:
        page.keyboard.press(key)
    target = parse_qs(urlsplit(response.value.url).query).get("path")
    if not response.value.ok or target != [f"/metrics/{name}"]:
        raise SmokeFailure(f"Rating landed on the wrong photo: {target!r}")


def _group_rating(browser: Any, base_url: str) -> None:
    """After Back, a hidden group needs an explicit action in the Inspector."""
    with browser.new_page(viewport={"width": 1366, "height": 768}) as page:
        page.add_init_script("Object.assign(localStorage, {leftOpen:'1', rightOpen:'1', viewMode:'grid'})")
        page.goto(f"{base_url}?sort=builtin:name:asc#/metrics")
        _wait_for_photos(page, "item_0000.jpg")
        page.get_by_label("Toggle sort direction", exact=True).click()
        names = ["item_1584.jpg", "item_1583.jpg"]
        _wait_for_photos(page, names[0])
        page.locator(".gallery-media").first.click()
        page.locator(".gallery-media").nth(1).click(modifiers=["ControlOrMeta"])
        stars = page.locator('[data-image-rating] [aria-keyshortcuts="3"]')
        stars.wait_for()
        edits: dict[str, list[int | None]] = {}

        def record(request: Any) -> None:
            if request.method == "PATCH":
                path = parse_qs(urlsplit(request.url).query)["path"][0]
                edits.setdefault(path, []).append(request.post_data_json["set_star"])

        def press(target: Any, key: str) -> None:
            with (
                page.expect_response(lambda r: r.request.method == "PATCH" and names[0] in r.url) as first,
                page.expect_response(lambda r: r.request.method == "PATCH" and names[1] in r.url) as second,
            ):
                target.press(key)
            if not first.value.ok or not second.value.ok:
                raise SmokeFailure("Saving the group rating failed.")

        page.on("request", record)
        press(page.keyboard, "3")
        page.locator(".smart-folders h2").first.click()
        page.go_back()
        _wait_for_photos(page, "item_0000.jpg")
        paths = [f"/metrics/{name}" for name in names]
        if (json.loads(page.locator("[data-browse-shell]").get_attribute("data-selected-paths")) != paths
                or page.locator('.gallery-cell[aria-selected="true"]').count()):
            raise SmokeFailure("Back did not retain the off-page picks.")
        page.keyboard.press("4")
        press(stars, "0")
        if edits != {path: [3, None] for path in paths}:
            raise SmokeFailure(f"Rating shortcuts targeted the wrong group: {edits!r}")


_RECORD_RATING_RETURN = """({path, viewer}) => {
  const grid = document.querySelector('.gallery-grid');
  const check = window.ratingReturn = { frames: 0, ready: 0 };
  const sample = () => {
    check.frames++;
    if (!grid.inert && !document.querySelector('img[data-viewer-image]')) {
      const cell = document.getElementById('cell-' + encodeURIComponent(path));
      const img = cell?.querySelector('img[data-thumbnail-reveal="decoded"]');
      const box = img?.getBoundingClientRect();
      const view = grid.getBoundingClientRect();
      const active = document.activeElement;
      const focus = viewer ? active === cell : active.ariaLabel === '1 star';
      if (!cell?.matches('[aria-selected=true]') || !img?.complete || !img.naturalWidth ||
          box.bottom <= view.top || box.top >= view.bottom || getComputedStyle(img).opacity !== '1' ||
          !focus || grid.dataset.gridLoadedCount !== '1000') {
        check.failure = { frame: check.frames, focus: active.id || active.ariaLabel || active.tagName };
        return;
      }
      if (grid.scrollTop > 0 && !cell.querySelector('.thumb-rating')) check.ready++;
    }
    if (check.ready < 3) requestAnimationFrame(sample);
  };
  window.addEventListener(viewer ? 'keydown' : 'click', () => requestAnimationFrame(sample),
    { once: true, capture: true });
}"""


def _rating_return(page: Any, base_url: str) -> dict[str, int]:
    """Clearing the only rating sends this photo past the first thousand."""
    name = "item_1584.jpg"
    path = f"/metrics/{name}"
    set_peer_rating(page, base_url, path, 5)
    counts = {}
    for surface, width, height in (("phone", 320, 640), ("viewer", 800, 768), ("inspector", 1366, 768)):
        viewer = surface != "inspector"
        page.set_viewport_size({"width": width, "height": height})
        page.goto(f"{base_url}?sort=builtin:rating:desc")
        _wait_for_photos(page, name)
        photo = page.locator(".gallery-media").first
        if viewer:
            photo.dblclick()
            page.locator(f'img[data-viewer-image="preview"][data-current-path="{path}"]').wait_for()
            _rate(page, "0", name)
            page.wait_for_function("p => !document.getElementById('cell-' + encodeURIComponent(p))", arg=path)
        else:
            photo.click()
        page.evaluate(_RECORD_RATING_RETURN, {"path": path, "viewer": viewer})
        if viewer:
            page.keyboard.press("Escape")
        else:
            page.get_by_role("button", name="Clear rating", exact=True).click()
        page.wait_for_function("ratingReturn.ready >= 3 || ratingReturn.failure")
        check = page.evaluate("ratingReturn")
        if check.get("failure"):
            raise SmokeFailure(f"Lost the rated photo or focus on return at {width}px: {check}")
        counts[surface] = check["frames"]
        if viewer:
            _rate(page, "3", name)
    return counts


def _anchored_pair(page: Any, base_url: str) -> dict[str, int]:
    """A peer moves the first of two selected images ahead of the loaded page."""
    page.set_viewport_size({"width": 1366, "height": 768})
    paths = ["/metrics/item_1583.jpg", "/metrics/item_1584.jpg"]
    page.goto(f"{base_url}?sort=builtin:row:desc")
    _wait_for_photos(page, "item_1584.jpg")
    previous = page.evaluate("localStorage.getItem('compareOrderMode')")
    try:
        page.get_by_label("Settings").first.click()
        toggle = page.get_by_role("switch", name="Compare in selection order")
        if toggle.get_attribute("aria-checked") == "true":
            toggle.click()
        page.keyboard.press("Escape")
        page.locator(".gallery-media").first.click()
        _select_order(page, "Star rating", "rating:desc")
        page.wait_for_function("document.querySelector('[data-grid-presentation-phase=steady]')?.scrollTop > 0")
        page.locator('[id$="item_1583.jpg"] .gallery-media').click(modifiers=["ControlOrMeta"])
        page.get_by_role("button", name="Compare selection", exact=True).wait_for()
        page.evaluate(_WATCH_ANCHORED_PAIR, paths)
        page.wait_for_function("pairCheck.failure || pairCheck.before >= 2")
        with page.expect_request(
            lambda r: r.url.endswith("/folders/query") and r.post_data_json.get("window_paths") == paths[:1]
        ):
            set_peer_rating(page, base_url, paths[0], 5)
        page.wait_for_function("pairCheck.failure || pairCheck.ready >= 3")
        frames = page.evaluate("pairCheck")
        if frames.get("failure"):
            raise SmokeFailure(f"The gallery renumbered a selection across an anchored page: {frames}")
        with page.expect_download() as event:
            page.get_by_role("button", name="Export PNG", exact=True).click()
        with Image.open(event.value.path()) as png:
            png.load()
            exported = json.loads(png.info["lenslet:comparison"])["paths"]
        if exported != paths:
            raise SmokeFailure(f"Export did not follow the gallery order: {exported!r}")
        page.get_by_role("button", name="Compare selection", exact=True).click()
        _wait_for_pair(page, paths)
        return frames
    finally:
        set_local_storage(page, {"compareOrderMode": previous})
        set_peer_rating(page, base_url, paths[0], None)


_WATCH_ANCHORED_PAIR = """paths => {
  const check = window.pairCheck = {before: 0, ready: 0};
  const sample = () => {
    const badges = paths.map(path => {
      const cell = document.getElementById('cell-' + encodeURIComponent(path));
      if (!cell) return null;
      const badge = cell.querySelector('.grid-selection-order-badge');
      return badge?.getBoundingClientRect().width ? Number(badge.lastChild.textContent) : 0;
    });
    const compare = document.querySelector('[aria-label="Compare selection"]');
    if (badges[1] !== 2 || (badges[0] !== null && badges[0] !== 1) || !compare) {
      check.failure = {badges, compare: !!compare};
      return;
    }
    if (badges[0] === 1) check.before++;
    else if (!compare.disabled) check.ready++;
    if (check.ready < 3) requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
}"""


def exercise_review_order(page: Any, base_url: str) -> dict[str, Any]:
    page.set_viewport_size({"width": 820, "height": 590})
    frames = _filtered_viewer(page, base_url)
    folder_frames = _filtered_viewer(page, base_url, change_folder=True)
    _rated_photo(page, base_url)
    _group_rating(page.context.browser, base_url)
    return {
        "selected_metric_frames": frames,
        "selected_folder_frames": folder_frames,
        "followed_rating": METRICS_FIXTURE_ROW_COUNT,
        "peer_draft": exercise_peer_reorder_draft(page, base_url),
        "rating_return": _rating_return(page, base_url),
        "gallery_pair": _anchored_pair(page, base_url),
    }
