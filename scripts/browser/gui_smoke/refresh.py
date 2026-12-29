"""Refresh a deep gallery position or a search whose rows left the cache."""

from __future__ import annotations

from contextlib import nullcontext
from typing import TYPE_CHECKING
from urllib.parse import parse_qs, urlsplit

from scripts.browser.gui_smoke.fixtures import _build_jpeg_payload
from scripts.smoke_harness import SmokeFailure

if TYPE_CHECKING:
    from playwright.sync_api import Browser, Page, Route

_PATH = "/alpha/alpha_1512.jpg"


def check_search_return(browser: Browser, base_url: str, timeout_ms: float) -> None:
    """Restore the starting row without replaying four pages after a disjoint search."""
    page = browser.new_page(viewport={"width": 1160, "height": 670})
    page.set_default_timeout(timeout_ms)
    try:
        page.goto(f"{base_url}/?sort=builtin%3Aname%3Aasc", wait_until="domcontentloaded")
        grid = page.get_by_role("grid", name="Gallery")
        for count in (1000, 2000, 3000):
            page.locator(f'[role=grid][data-grid-loaded-count="{count}"]').wait_for()
            grid.evaluate("el => el.scrollTop = el.scrollHeight")
        page.locator('[role=grid][data-grid-loaded-count="4000"]').wait_for()
        search = page.get_by_role("textbox", name="Search filename, tags, notes")
        # Start typing at the top before the browser has delivered the
        # scroll event. The previous leading photo is three pages away.
        search.evaluate("""input => input.addEventListener('input', () => {
          document.querySelector('[role=grid]').scrollTop = 0
        }, {once:true})""")
        search.fill("item_4")
        page.locator('[role=gridcell][id$="item_4000.jpg"] img[data-thumbnail-reveal="decoded"]').wait_for()
        page.evaluate("""() => {
          const check = window.searchReturn = { held: 0, ready: 0 };
          const sample = () => {
            const grid = document.querySelector('[role=grid]');
            const first = grid?.querySelector('[role=gridcell][id]');
            const image = first?.querySelector('img');
            const count = Number(grid?.dataset.gridLoadedCount);
            const phase = grid?.dataset.gridPresentationPhase;
            const name = first?.querySelector('.thumb-filename')?.textContent;
            const total = document.querySelector('.toolbar-count')?.textContent.trim();
            const previous = name === 'item_4000.jpg' && total === '1,000 / 5,006 items';
            const next = name === 'item_0000.jpg' && total === '5,006 items'
                && grid.scrollTop === 0 && phase === 'steady';
            if (count !== 1000 || !image?.naturalWidth || image.dataset.thumbnailReveal !== 'decoded'
                || !first.id.endsWith(name) || (!previous && !next) || (check.ready && !next)) {
              check.failure = {count, total, name, phase, cell: first?.id, image: image?.dataset.thumbnailReveal};
              return;
            }
            if (previous && phase !== 'steady') check.held++;
            if (next) check.ready++;
            if (check.ready < 3) requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        }""")
        pending: list[Route] = []
        offsets: list[int] = []
        page.on("request", lambda req: offsets.append(req.post_data_json["offset"])
                if urlsplit(req.url).path == "/folders/query" else None)
        page.route("**/folders/query", lambda route: pending.append(route), times=1)
        with page.expect_request("**/folders/query"):
            search.fill("")
        page.wait_for_function("searchReturn.held >= 3 || searchReturn.failure")
        if pending:
            pending.pop().continue_()
        page.wait_for_function("searchReturn.ready >= 3 || searchReturn.failure")
        check = page.evaluate("searchReturn")
        if check.get("failure") or check["held"] < 3:
            raise SmokeFailure(f"Search re-entry exposed a partial window: {check}")
        if offsets != [0]:
            raise SmokeFailure(f"Clearing search replayed old pages: {offsets}")
        grid.evaluate("el => el.scrollTop = el.scrollHeight")
        page.locator('[role=grid][data-grid-loaded-count="2000"]').wait_for()
        if offsets != [0, 1000]:
            raise SmokeFailure(f"Unexpected pages after scrolling the restored result: {offsets}")
    finally:
        page.close()

# Record the first invalid frame, including stale pixels at the same path.
_WATCH_REFRESH = r"""
({path, multi}) => {
  const selected = () => document.getElementById('cell-' + encodeURIComponent(path))
  const top = selected().getBoundingClientRect().top
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const ctx = canvas.getContext('2d', {willReadFrequently: true})
  function color(img) {
    if (!img?.currentSrc || !img.complete || !img.naturalWidth || !img.getBoundingClientRect().width
        || getComputedStyle(img).opacity !== '1' || getComputedStyle(img).visibility !== 'visible') return null
    ctx.drawImage(img, 0, 0, 1, 1)
    const [red, , blue] = ctx.getImageData(0, 0, 1, 1).data
    return red > blue ? 'red' : 'blue'
  }
  const before = multi ? 'red' : 'blue'
  const state = window.refreshPaint = {pending: 0, settled: 0}
  function capture() {
    const card = selected()
    const panel = document.querySelector('[data-inspector-panel]')
    const phase = document.querySelector('[role=grid]')?.dataset.gridPresentationPhase
    const y = card?.getBoundingClientRect().top
    const image = card?.querySelector('img')
    const photo = multi ? image : panel?.querySelector('img[data-preview-path]')
    const thumb = color(image)
    const preview = color(photo)
    const heading = panel?.querySelector('h2')?.textContent
    const expected = path.slice(1)
    const labels = panel?.querySelector('.selection-export textarea')?.value
    const embed = panel?.querySelector('.selection-export input')?.checked
    const action = panel?.querySelector(multi ? 'button[data-format=png]' : '[aria-label="Copy all metadata"]')
    if (phase !== 'steady') state.pending++
    const loading = phase !== 'steady' || !state.pending
    if (!phase || card?.ariaSelected !== 'true' || Math.abs(y - top) > 1
        || !thumb || preview !== thumb || image.currentSrc !== photo.currentSrc
        || (loading ? thumb !== before : thumb === before)
        || (phase !== 'steady' && !panel?.inert)
        || panel?.dataset.inspectorPresentedPath !== path
        || heading !== expected || (!multi && photo.alt !== expected)
        || !action?.getBoundingClientRect().width || getComputedStyle(action).visibility !== 'visible'
        || (!multi && !panel.querySelector('[aria-label="Image metadata"]')?.textContent.includes('Lenslet'))
        || (multi && (labels !== 'A\nB' || embed !== false))) {
      state.failure = {phase, top, y, thumb, preview, heading, labels, embed, action: !!action, inert: panel?.inert}
      return
    }
    if (!loading && !panel.inert && ++state.settled === 3) return
    requestAnimationFrame(capture)
  }
  capture()
}
"""


def _refresh(page: Page, *, multi: bool) -> None:
    # Exercise both arrival orders. The gallery finishes first for an image,
    # Inspector can finish first for a comparison.
    dependency = "**/folders/query" if multi else "**/metadata?*"
    held: list[Route] = []
    page.route(dependency, lambda route: held.append(route), times=1)
    page.evaluate(_WATCH_REFRESH, {"path": _PATH, "multi": multi})
    # A nearby thumbnail confirms the incoming grid has begun decoding even
    # though the image's metadata response has not been released.
    neighbor = nullcontext() if multi else page.expect_response("**/thumb?*alpha_1511.jpg*")
    with page.expect_request(dependency), neighbor:
        page.get_by_role("button", name="Refresh root folder", exact=True).click()
    page.wait_for_function(
        "before => refreshPaint.failure || refreshPaint.pending >= before + 6",
        arg=page.evaluate("refreshPaint.pending"),
    )
    for route in held:
        route.continue_()
    page.wait_for_function("() => refreshPaint.failure || refreshPaint.settled >= 3")
    if failure := page.evaluate("refreshPaint.failure"):
        raise SmokeFailure(f"Interrupted {'comparison' if multi else 'image'} on refresh: {failure}")


def check_folder_refresh(browser: Browser, base_url: str, timeout_ms: float) -> None:
    with browser.new_context(viewport={"width": 1366, "height": 768}) as context:
        page = context.new_page()
        page.set_default_timeout(timeout_ms)
        page.goto(f"{base_url.rstrip('/')}/?sort=builtin:name:asc#!{_PATH}", wait_until="domcontentloaded")
        page.locator("[data-viewer-image=preview]").wait_for()
        page.locator('[role=grid][data-grid-loaded-count="1600"]').wait_for(state="attached")
        page.keyboard.press("Escape")
        page.locator(
            '[role=grid][data-grid-loaded-count="1600"][data-grid-presentation-phase="steady"] '
            '[role=gridcell][aria-selected="true"][id$="alpha_1512.jpg"] img[data-thumbnail-reveal="decoded"]'
        ).wait_for()
        page.locator('[data-inspector-transitioning="false"] img[data-preview-path]').wait_for()

        # Simulate a replacement without mutating a shared source folder.
        def changed_image(route: Route) -> None:
            if parse_qs(urlsplit(route.request.url).query).get("path") == [_PATH]:
                route.fulfill(body=_build_jpeg_payload(color=(191, 55, 91)), content_type="image/jpeg")
            else:
                route.fallback()

        page.route("**/thumb?*", changed_image)
        _refresh(page, multi=False)
        page.unroute("**/thumb?*", changed_image)
        page.locator('[role=gridcell][id$="alpha_1511.jpg"]').click(modifiers=["ControlOrMeta"])
        page.get_by_role("textbox", name="Selection export labels").fill("A\nB")
        page.get_by_role("checkbox", name="Embed metadata").uncheck()
        _refresh(page, multi=True)
