"""Verify compact active filter values and keyboard access in the gallery footer."""

from __future__ import annotations

import json
from typing import Any
from urllib.parse import urlencode

from scripts.browser.gui_jitter.grid_order import _wait_for_photos
from scripts.browser.gui_jitter.shared import set_peer_rating
from scripts.smoke_harness import SmokeFailure


def exercise_rating_scale(page: Any, base_url: str) -> dict[str, int]:
    """Removing the next-to-highest score keeps the scale. Removing the maximum changes it."""
    query = urlencode({
        "filters": json.dumps({"and": [{"starsNotIn": {"values": [5]}}]}),
        "tool": "metrics", "metric": "quality_score", "sort": "metric:desc:quality_score",
    })
    page.goto(f"{base_url}?{query}#/metrics", wait_until="domcontentloaded")
    _wait_for_photos(page, "item_1584.jpg")
    page.locator('[data-metric-rail-count="1585"]').wait_for()
    page.locator('[data-metric-histogram-card] .facet-counts[title]').first.wait_for()
    page.evaluate("""() => {
      const check = window.ratingScale = {frames: 0, count: 1585, ready: 0};
      const expected = {
        1585: ['item_1584.jpg', 'item_1583.jpg', 1],
        1584: ['item_1584.jpg', 'item_1582.jpg', 1],
        1583: ['item_1582.jpg', 'item_1581.jpg', 1582/1584],
      };
      const sample = () => {
        const [a,b] = document.querySelectorAll('.gallery-cell');
        const photos = [a,b].map(cell => {
          const img = cell?.querySelector('img[data-thumbnail-reveal="decoded"]');
          return img?.complete && img.naturalWidth && getComputedStyle(img).opacity === '1' ? img.alt : null;
        });
        const rail = document.querySelector('[data-metric-rail]')?.dataset;
        const n = Number(rail?.metricRailCount);
        const max = Number(rail?.metricRailMax);
        const sum = rail?.metricRailBins?.split(',').reduce((total, v) => total + Number(v), 0);
        const chart = document.querySelector('[data-metric-histogram-card] [data-count-role=filtered]')?.textContent;
        const total = document.querySelector('.toolbar-count')?.textContent;
        check.frames++;
        const [first, second, limit] = expected[n] ?? [];
        if (sum !== n || !total?.startsWith(n.toLocaleString()+' ') || chart !== 'Filtered: '+n.toLocaleString() ||
            photos[0] !== first || photos[1] !== second || max !== limit || n > check.count) {
          check.failure = {photos, n, max, sum, chart, total};
        } else if (n === 1583) check.ready++;
        check.count = n;
        if (!check.failure && check.ready < 3) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    }""")
    reads: list[str] = []
    page.on("request", lambda r: reads.append(r.url) if "/folders/facets" in r.url else None)
    second, first = "/metrics/item_1583.jpg", "/metrics/item_1584.jpg"
    try:
        with page.expect_response("**/folders/query"):
            set_peer_rating(page, base_url, second, 5)
        page.wait_for_function("ratingScale.failure || ratingScale.count === 1584")
        if failure := page.evaluate("ratingScale.failure"):
            raise SmokeFailure(f"Removing an interior score split the chart and photos: {failure}")
        if reads:
            raise SmokeFailure("Removing an interior score fetched its chart again")
        set_peer_rating(page, base_url, first, 5)
        page.wait_for_function("ratingScale.failure || ratingScale.ready === 3")
        check = page.evaluate("ratingScale")
        if check.get("failure") or not reads:
            raise SmokeFailure(f"Rating removal split the photos, limits or counts: {check}")
        return check
    finally:
        for path in (second, first):
            set_peer_rating(page, base_url, path, None)


def exercise_page_retry(page: Any, base_url: str, *, previous: bool) -> int:
    """Two peer edits at the same boundary should stop at a single Retry."""
    peer = "/metrics/item_1584.jpg"
    events: list[Any] = []
    attempts = 0

    def change_order(route: Any) -> None:
        nonlocal attempts
        if route.request.post_data_json["offset"] == (0 if previous else 256):
            attempts += 1
            if attempts <= 2:
                set_peer_rating(page, base_url, peer, 5 if attempts == 1 else None)
        route.continue_()

    page.route("**/events**", lambda route: events.append(route))
    page.goto(
        f"{base_url}?tool=metrics&metric=quality_score&sort=builtin:rating:desc#/metrics",
        wait_until="domcontentloaded",
    )
    page.locator('[data-grid-loaded-count="1000"]').wait_for()
    grid = page.locator(".gallery-grid")
    if previous:
        page.keyboard.press("g")
        field = page.get_by_role("textbox", name="Go to position")
        field.fill("1400")
        field.press("Enter")
        page.locator('.gallery-cell:focus[id$="item_1399.jpg"]').wait_for()
        label, start, count = "Retry loading previous images", 0, 1585
    else:
        low = page.locator('[data-metric-card-host="quality_score"] input:enabled').first
        low.fill("0.1")
        low.press("Enter")
        page.locator('[data-grid-loaded-count="256"]').wait_for()
        # First score at or above 0.1 is row 159. Include the next 1,000.
        label, start, count = "Retry", 159, 1256

    page.route("**/folders/query", change_order)
    try:
        if previous:
            page.get_by_role("button", name="Load previous", exact=True).click()
        else:
            grid.evaluate("node => { node.scrollTop = node.scrollHeight }")
        retry = page.get_by_role("button", name=label, exact=True)
        retry.wait_for()
        if attempts != 2:
            raise SmokeFailure(f"Unstable order should stop after two page attempts, got {attempts}")
        retry.click()
        page.locator(f'[data-grid-loaded-count="{count}"]').wait_for()
        grid.focus()
        page.keyboard.press("ControlOrMeta+a")
        page.wait_for_function("""count =>
          JSON.parse(document.querySelector('[data-browse-shell]').dataset.selectedPaths || '[]').length === count
        """, arg=count)
        actual = page.locator("[data-browse-shell]").evaluate("s => JSON.parse(s.dataset.selectedPaths)")
        if attempts != 3 or actual != [f"/metrics/item_{i:04d}.jpg" for i in range(start, start + count)]:
            raise SmokeFailure(f"Retry mixed two orders or requested a stale offset after {attempts} attempts")
        return len(actual)
    finally:
        set_peer_rating(page, base_url, peer, None)
        for event in events:
            event.fulfill(status=204)


def exercise_filter_chips(page: Any, base_url: str) -> dict[str, Any]:
    _check_shared_filters(page, base_url)
    _check_score_filters(page, base_url)
    lower, upper = 0.16101816972392985, 0.6116995217445491
    filters = {"and": [
        {"widthCompare": {"op": ">=", "value": 1}},
        {"metricRange": {"key": "quality_score", "min": lower, "max": upper}},
        {"categoricalIn": {"key": "review_group", "values": ["review-0", "review-2"]}},
    ]}
    query = urlencode({"filters": json.dumps(filters)})
    page.set_viewport_size({"width": 600, "height": 400})
    page.goto(f"{base_url}?{query}", wait_until="domcontentloaded")
    rail = page.locator("[data-grid-top-rail]")
    button = page.get_by_role("button", name="Clear filter quality_score 0.161–0.612", exact=True)
    button.wait_for()
    page.get_by_role("button", name="Clear filter review_group review-0 review-2", exact=True).wait_for()
    values = rail.evaluate("""rail => {
      const bounds = rail.querySelector('.filter-bounds');
      const options = rail.querySelector('.filter-options');
      const visible = node => node && node.clientWidth > 0 && node.scrollWidth <= node.clientWidth + 1
        && node.getBoundingClientRect().bottom <= rail.getBoundingClientRect().bottom;
      return {
        bounds: bounds?.textContent,
        approximate: Boolean(bounds?.querySelector('svg')?.getBoundingClientRect().width),
        options: Array.from(options?.children ?? [], option => option.textContent),
        fits: [rail, bounds, options, ...rail.querySelectorAll('.filter-summary .truncate')].every(visible)
      };
    }""")
    if (
        values["bounds"] != "0.161–0.612" or not values["fits"] or not values["approximate"]
        or values["options"] != ["review-0", "review-2"]
        or button.get_attribute("aria-description") != f"quality_score {lower}–{upper}"
        or button.get_attribute("title") != f"Clear filter quality_score {lower}–{upper}"
    ):
        raise SmokeFailure(f"Applied filters lost their active thresholds or categories: {values}")

    # A partially visible tab stop may not be scrolled into view by the browser.
    page.set_viewport_size({"width": 360, "height": 480})
    rail.focus()
    for _ in filters["and"]:
        page.keyboard.press("Tab")
        focused = rail.evaluate("""rail => new Promise(resolve => requestAnimationFrame(() => {
          const active = document.activeElement;
          const chip = active.getBoundingClientRect();
          const view = rail.getBoundingClientRect();
          resolve(active.matches('.filter-chip:focus-visible')
            && chip.left >= view.left - 1 && chip.right <= view.right + 1);
        }))""")
        if not focused:
            raise SmokeFailure("Keyboard focus left part of a filter chip out of view")
    offset = rail.evaluate("rail => rail.scrollLeft")
    if offset <= 0:
        raise SmokeFailure("Filter focus probe did not exercise horizontal overflow")
    page.keyboard.down("Enter")
    try:
        page.locator('[data-filter-count="2"]').wait_for()
        if not button.evaluate("button => button.matches(':focus-visible')"):
            raise SmokeFailure("Removing the last filter lost the adjacent keyboard target")
        page.keyboard.down("Enter")
    finally:
        page.keyboard.up("Enter")
    if not button.is_visible() or rail.locator(".filter-options").count():
        raise SmokeFailure("Removing the category filter changed the metric thresholds")
    page.get_by_role("button", name="Clear all", exact=True).click()
    rail.wait_for(state="hidden")
    _check_text_filters(page, base_url)
    return {**values, "focused_scroll_left": offset}


def _check_shared_filters(page: Any, base_url: str) -> None:
    """Shared links can describe one interval as two independently removable conditions."""
    name = {"nameContains": {"value": "item_"}}
    upper = {"metricRange": {"key": "quality_score", "max": 0.5}}
    filters = {"and": [name, {"metricRange": {"key": "quality_score", "min": 0.25}}, upper]}
    query = urlencode({"filters": json.dumps(filters), "tool": "metrics", "metric": "quality_score",
                       "sort": "builtin:row:asc"})
    page.set_viewport_size({"width": 1366, "height": 768})
    page.goto(f"{base_url}?{query}", wait_until="domcontentloaded")

    def wait_for_matches(tab: Any, total: int) -> None:
        tab.wait_for_function("""n => document.querySelector('.toolbar-count')?.textContent.startsWith(n + ' ')
          && document.querySelector('[data-metric-histogram-card] [data-count-role=filtered]')
            ?.textContent === 'Filtered: ' + n""", arg=total)

    wait_for_matches(page, 397)
    _wait_for_photos(page, "item_0396.jpg")
    minimum = page.get_by_label("quality_score minimum", exact=True)
    maximum = page.get_by_label("quality_score maximum", exact=True)
    if (minimum.input_value(), maximum.input_value()) != ("0.25", "0.5"):
        raise SmokeFailure("The metric editor lost a bound from the shared link")
    # A window with an opener inherits sessionStorage. Its newer analysis
    # must not permanently supersede the original window's filters.
    with page.expect_popup() as opened:
        page.evaluate("() => { window.open(location.href, '_blank') }")
    sibling = opened.value
    try:
        wait_for_matches(sibling, 397)
        sibling.locator(".filter-chip").nth(1).press("Enter")
        wait_for_matches(sibling, 793)
        other_limit = sibling.get_by_label("quality_score maximum", exact=True)
        other_limit.fill("0.25")
        other_limit.press("Enter")
        wait_for_matches(sibling, 397)
        page.bring_to_front()
        page.locator(".filter-chip").nth(1).press("Enter")
        wait_for_matches(page, 793)
    finally:
        sibling.close()
    _wait_for_photos(page, "item_0000.jpg")
    focused = page.locator(".filter-chip:focus-visible")
    if focused.count() != 1 or focused.get_attribute("title") != "Clear filter quality_score <= 0.5":
        raise SmokeFailure("Removing one limit failed to retain and focus the other")
    # Pressing another chip commits the field on blur. The release must hit
    # that same button even when the filter did not start at the front.
    maximum.fill("0.51")
    page.locator(".filter-chip").last.click(delay=125)
    page.locator('[data-filter-count="1"]').wait_for()
    if page.evaluate("() => JSON.parse(new URL(location).searchParams.get('filters'))") != {"and": [name]}:
        raise SmokeFailure("Editing then removing the upper bound changed another filter")


def _check_score_filters(page: Any, base_url: str) -> None:
    """Selecting a photo puts the result count beside four previously visible filters."""
    fields = ["quality_score", "contrast_score", "zz_probe_metric_00", "zz_probe_metric_01"]
    # The third field repeats quality_score, keeping the same 793 matches.
    minimum = -0.36666666666666
    filters = {"and": [
        {"metricRange": {"key": key, "min": minimum if key == "quality_score" else 0.25}}
        for key in fields
    ]}
    query = urlencode({"filters": json.dumps(filters)})
    page.set_viewport_size({"width": 680, "height": 420})
    page.goto(f"{base_url}?{query}", wait_until="domcontentloaded")
    row = page.locator('[role=grid]:not([aria-disabled]) [role=row]:has(.gallery-cell)').first
    row.wait_for()
    row.locator('.gallery-cell:not(:has(img[data-thumbnail-reveal=decoded]))').first.wait_for(state="hidden")
    page.evaluate("document.fonts.ready")
    row.evaluate(r"""row => {
      const rail = document.querySelector('[data-grid-top-rail]');
      const fits = el => !!el?.checkVisibility({opacityProperty: true, visibilityProperty: true})
        && el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1;
      const text = el => el.innerText.trim().replace(/\s+/g, ' ');
      const ctx = document.createElement('canvas').getContext('2d', {willReadFrequently: true});
      const photos = () => [...row.querySelectorAll('.gallery-cell')].map(cell => {
        const img = cell.querySelector('img[data-thumbnail-reveal=decoded]');
        if (!img?.complete || !img.naturalWidth || !img.currentSrc || !fits(img)) return null;
        if (getComputedStyle(img).opacity !== '1') return null;
        ctx.drawImage(img, 0, 0, 1, 1);
        return [cell.id, img.currentSrc, img.getBoundingClientRect(), getComputedStyle(img).transform,
          String(ctx.getImageData(0, 0, 1, 1).data)];
      });
      const label = chip => {
        const field = chip.querySelector('.filter-field');
        const bounds = chip.querySelector('.filter-bounds');
        const icon = chip.querySelector(':scope > svg');
        const box = icon?.getBoundingClientRect();
        return fits(field?.querySelector('.compact-label-key') ?? field) && fits(bounds)
          && fits(icon) && !chip.disabled
          && chip.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
          ? field.textContent + ' ' + bounds.textContent : null;
      };
      const before = photos();
      const frames = window.scoreFilterFrames = [];
      const sample = () => {
        const count = document.querySelector('[data-gallery-result-count]');
        frames.push({
          labels: [...rail.querySelectorAll('.filter-chip')].map(label),
          fits: fits(rail) && fits(rail.nextElementSibling),
          count: fits(count) && [...count.children].every(fits) && text(count) === '793 of ' + (1585).toLocaleString(),
          stable: before.length > 0 && !before.includes(null) && JSON.stringify(photos()) === JSON.stringify(before),
        });
        if (frames.length < 3) requestAnimationFrame(sample);
      };
      row.addEventListener('click', () => requestAnimationFrame(sample), {once: true, capture: true});
    }""")
    row.locator(".gallery-cell").first.click()
    page.wait_for_function("window.scoreFilterFrames.length === 3")
    labels = ["quality_score Min -0.36666667", *(f"{field} ≥ 0.25" for field in fields[1:])]
    for index, frame in enumerate(page.evaluate("window.scoreFilterFrames"), 1):
        if frame["labels"] != labels or not (frame["fits"] and frame["count"] and frame["stable"]):
            raise SmokeFailure(f"Selection clipped the score filters or changed the row on frame {index}: {frame}")

    page.set_viewport_size({"width": 320, "height": 540})
    first = page.get_by_role("button", name=f"Clear filter {labels[0]}", exact=True)
    if first.get_attribute("aria-description") != f"quality_score >= {minimum}" or not first.evaluate("""chip => {
      const bounds = chip.querySelector('.filter-bounds');
      const digits = bounds.querySelector('.truncate');
      return bounds.querySelector('svg') && digits.scrollWidth <= digits.clientWidth + 1
        && bounds.getBoundingClientRect().right < chip.querySelector(':scope > svg').getBoundingClientRect().left;
    }"""):
        raise SmokeFailure("The rounded minimum lost its exact value or ran into the clear icon")
    step = page.get_by_role("button", name="Scroll controls right")
    step.wait_for()
    for _ in fields:
        if not step.is_visible():
            break
        step.click()
    if not page.locator(".filter-chip").last.evaluate("""chip => {
      const rail = chip.parentElement;
      const key = chip.querySelector('.compact-label-key').getBoundingClientRect();
      return rail.scrollLeft > 0 && !chip.hasAttribute('data-rail-clipped')
        && key.left >= chip.getBoundingClientRect().left && key.right < chip.querySelector(':scope > svg').getBoundingClientRect().left
        && rail.closest('.grid-shell').scrollLeft === 0;
    }"""):
        raise SmokeFailure("Revealing the last metric hid its identifier or scrolled the gallery sideways")


def _check_text_filters(page: Any, base_url: str) -> None:
    filters = {"and": [
        {"widthCompare": {"op": ">=", "value": 1}},
        {"nameNotContains": {"value": "validation_0198"}},
        {"notesContains": {"value": "no match"}},
        {"heightCompare": {"op": ">=", "value": 1}},
    ]}
    query = urlencode({"filters": json.dumps(filters), "q": "item_"})
    page.goto(f"{base_url}?{query}", wait_until="domcontentloaded")
    page.locator('[data-grid-state="empty"]').wait_for()
    toggle = page.locator('[data-toolbar-control="search-toggle"]')
    toggle.press("Enter")
    page.get_by_role("button", name="Clear search for “item_”").focus()
    page.set_viewport_size({"width": 481, "height": 480})
    if not page.get_by_role("button", name="Clear search", exact=True).evaluate("el => el.matches(':focus-visible')"):
        raise SmokeFailure("Expanding the search chip lost its clear button")
    page.set_viewport_size({"width": 360, "height": 480})
    if not toggle.evaluate("el => el.matches(':focus-visible')"):
        raise SmokeFailure("Collapsing search lost the toolbar toggle")

    name = page.get_by_role("button", name="Clear filter Filename excludes “validation_0198”", exact=True)
    if not name.evaluate("""button => {
      const parts = button.querySelectorAll('.filter-field, bdi')
      return parts.length === 2 && [...parts].every(part =>
        part.clientWidth > 0 && part.scrollWidth <= part.clientWidth + 1)
    }"""):
        raise SmokeFailure("The active filename filter hid its criterion")
    target = page.get_by_role("button", name="Clear filter Height >= 1", exact=True)
    target.evaluate("""button => {
      const rail = button.parentElement
      rail.addEventListener('click', () => requestAnimationFrame(() => {
        const view = rail.getBoundingClientRect()
        const box = button.getBoundingClientRect()
        window.filterFocus = button.matches(':focus-visible') && box.left >= view.left - 1 && box.right <= view.right + 1
      }), {once: true, capture: true})
    }""")
    page.get_by_role("button", name="Clear filter Notes contain “no match”", exact=True).press("Enter")
    page.wait_for_function("window.filterFocus !== undefined")
    if not page.evaluate("window.filterFocus"):
        raise SmokeFailure("Clearing a middle filter did not keep the next action visible")

    # The partial selection message needs a disclosure only in a narrow gallery.
    page.locator('[role=grid]:not([aria-disabled]) .gallery-cell:has(img[data-thumbnail-reveal=decoded])').first.click()
    count = page.locator('[data-gallery-result-count]')
    if not count.evaluate("""button => button.firstElementChild?.textContent === (1585).toLocaleString()
      && button.scrollWidth <= button.clientWidth && button.scrollHeight <= button.clientHeight"""):
        raise SmokeFailure("Selecting a photo hid the full result count")
    page.keyboard.press("Control+a")
    page.get_by_role("button", name="Show full message").press("Enter")
    detail = page.get_by_role("dialog", name="Message details")
    detail.wait_for()
    page.set_viewport_size({"width": 1366, "height": 768})
    detail.wait_for(state="detached")
    if not page.locator('[data-grid-top-rail]').evaluate("rail => document.activeElement === rail"):
        raise SmokeFailure("Expanding a partial selection notice left the page shortcuts active")
