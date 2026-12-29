"""Keep shared image links and private comparisons on the images they describe."""

from __future__ import annotations

from typing import Any
from urllib.parse import parse_qs, unquote, urlsplit

from scripts.smoke_harness import SmokeFailure


def prepare_column_review(page: Any, timeout_ms: float) -> tuple[Any, str, str]:
    """Leave a real comparison in a second tab's Forward history."""
    peer = page.context.new_page()
    peer.set_default_timeout(timeout_ms)
    peer.goto(page.url, wait_until="domcontentloaded")
    # During the typing debounce the URL already contains "jpg", but the
    # previous grid can still be steady with two PNGs in the first row.
    with peer.expect_response(lambda response: response.url.endswith("/folders/query")
                              and response.request.post_data_json.get("text_query") == "jpg"):
        peer.get_by_label("Search filename, tags, notes").first.fill("jpg")
    peer.wait_for_function("""() => new URLSearchParams(location.search).get('q') === 'jpg'
        && document.querySelector('[data-grid-presentation-phase="steady"] img[data-thumbnail-reveal="decoded"]')""")
    view = peer.url
    cells = peer.locator('[role="gridcell"][id^="cell-"]')
    cells.first.press("Enter")
    peer.wait_for_function("""() => {
      const image = document.querySelector('img[data-viewer-image="preview"]')
      return image?.complete && image.naturalWidth && image.getBoundingClientRect().width
        && image.dataset.currentPath === decodeURIComponent(location.hash.replace(/^#![0-9]*/, ''))
    }""")
    address = peer.url
    column = peer.evaluate("history.state.imageColumnId")
    if not column or any(parse_qs(urlsplit(link).query).get("column") != [column] for link in (address, view)):
        raise SmokeFailure("The viewer or filtered view did not identify the active image column.")
    peer.keyboard.press("Escape")
    peer.locator('[data-viewer-loading-state]').wait_for(state="detached")
    cells.first.click()
    cells.nth(1).click(modifiers=["ControlOrMeta"])
    peer.get_by_role("button", name="Compare selection", exact=True).click()
    peer.locator('[data-compare-a-path]').wait_for()
    peer.keyboard.press("Escape")
    peer.wait_for_function("""() => !history.state.compare && !document.querySelector('[data-compare-a-path]')""")
    page.bring_to_front()
    return peer, address, view


def choose_image_column(page: Any, option: Any, timeout_ms: float) -> int:
    """Hold the write through the delayed status and check every painted frame."""
    pending: list[Any] = []
    page.route("**/table/source-column", lambda route: pending.append(route), times=1)
    page.evaluate("""() => {
      const grid = document.querySelector('[role="grid"][aria-label="Gallery"]')
      const image = grid.querySelector('img[data-thumbnail-reveal="decoded"]')
      const inspector = document.querySelector('[data-inspector-panel]')
      const photo = inspector?.dataset.inspectorPresentedPath
      const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
      const snapshot = () => {
        if (!image?.isConnected || !image.complete || !image.naturalWidth) return null
        context.drawImage(image, 0, 0, 1, 1)
        const style = getComputedStyle(image)
        return JSON.stringify([image.currentSrc, image.getBoundingClientRect(), grid.getBoundingClientRect(),
          style.opacity, style.transform, context.getImageData(0, 0, 1, 1).data])
      }
      const initial = snapshot()
      const start = performance.now()
      const check = window.columnProgress = { frames: 0 }
      const sample = () => {
        check.frames++
        if (!initial || initial !== snapshot()) { check.shifted = true; return }
        const progress = document.querySelector('.gallery-notice[data-floating][role="status"]')
        if (progress?.innerText.includes('Switching image column')) {
          check.delay = performance.now() - start
          check.visible = progress.getBoundingClientRect().width > 0 && getComputedStyle(progress).opacity === '1'
          check.passive = getComputedStyle(progress).pointerEvents === 'none'
          check.locked = !!photo && inspector.inert && inspector.dataset.inspectorPresentedPath === photo
            && inspector.querySelector('button[aria-label="5 stars"]')?.disabled
          return
        }
        requestAnimationFrame(sample)
      }
      requestAnimationFrame(sample)
    }""")
    option.click()
    page.wait_for_function("() => columnProgress.shifted || columnProgress.delay != null", timeout=timeout_ms)
    result = page.evaluate("window.columnProgress")
    ready = all(result.get(key) for key in ("visible", "passive", "locked"))
    if len(pending) != 1 or result.get("delay", 0) < 800 or not ready:
        for route in pending:
            route.abort()
        raise SmokeFailure(f"Switching the image column disturbed the gallery or its progress: {result}")
    pending[0].fallback()
    return result["frames"]


_WATCH = """() => {
  const watch = window.reviewCheck = { frames: 0, ready: 0 }
  const sample = () => {
    watch.frames++
    if (document.querySelector('[data-viewer-loading-state], [data-compare-a-path], [aria-label="Compare images"]')) {
      watch.failure = watch.frames
      return
    }
    const grid = document.querySelector('[role="grid"][data-grid-presentation-phase="steady"]')
    const image = grid?.querySelector('img[data-thumbnail-reveal="decoded"]')
    if (image?.complete && image.naturalWidth > 0 && getComputedStyle(image).opacity === '1') watch.ready++
    if (watch.ready < 3) requestAnimationFrame(sample)
  }
  requestAnimationFrame(sample)
}"""


def _check_grid(peer: Any) -> int:
    peer.wait_for_function("() => window.reviewCheck?.ready >= 3 || window.reviewCheck?.failure")
    result = peer.evaluate("window.reviewCheck")
    restored = peer.evaluate("""() => !!(history.state.compare || history.state.viewer ||
        new URLSearchParams(location.search).has('column') ||
        document.querySelector('[role="gridcell"][aria-selected="true"]'))""")
    if result.get("failure") or restored:
        raise SmokeFailure(f"Retired images were reopened after switching columns: {result}")
    return result["frames"]


def _check_column_recovery(peer: Any, column: str) -> int:
    """A peer switched back. Confirm the Inspector too before enabling edits."""
    reads: list[Any] = []
    writes: list[Any] = []

    def guard(route: Any) -> None:
        if route.request.method == "PATCH":
            writes.append(route)
            route.abort()
        else:
            route.fallback()

    peer.route("**/item?*", guard)
    peer.route("**/item/detail?*", lambda route: reads.append(route))
    cell = peer.locator('[role="gridcell"][id^="cell-"]').first
    path = unquote(cell.get_attribute("id")[5:])
    with peer.expect_request("**/item/detail?*"):
        cell.click()
    peer.wait_for_function("p => document.querySelector('[data-inspector-panel]')?.dataset.inspectorRequestedPath === p", arg=path)
    with peer.expect_request("**/item/detail?*"):
        reads[0].fulfill(status=409, json={"detail": "image_column_changed"})
    peer.get_by_role("button", name="Retry", exact=True).wait_for()
    peer.keyboard.press("3")
    frames = peer.evaluate("""async () => {
      const image = document.querySelector('[role="gridcell"][aria-selected=true] img[data-thumbnail-reveal=decoded]')
      const src = image?.currentSrc
      for (let i = 0; i < 4; i++) {
        await new Promise(requestAnimationFrame)
        if (!src || !image.isConnected || image.currentSrc !== src || !image.complete || !image.naturalWidth ||
            getComputedStyle(image).opacity !== '1' || !image.closest('[data-grid-interaction-disabled=true]') ||
            !document.querySelector('[data-inspector-panel] [role=alert]')?.innerText.includes('image column changed')) return i
      }
      return 4
    }""")
    headers = [r.request.headers.get("x-lenslet-image-column") for r in reads]
    if frames != 4 or writes or headers != [column, column]:
        raise SmokeFailure(f"Image column recovery released stale actions or pixels on frame {frames}.")
    reads[1].fallback()
    peer.wait_for_function("""path => {
      const image = document.querySelector('[data-inspector-item-state=ready] img[data-preview-path]')
      return image?.dataset.previewPath === path && image.complete && image.naturalWidth > 0
        && document.querySelector('[role=grid][data-grid-interaction-disabled=false]')
    }""", arg=path)
    return frames


def check_column_review(peer: Any, address: str, view: str) -> dict[str, int]:
    try:
        peer.bring_to_front()
        link = urlsplit(address)
        old = parse_qs(link.query)["column"][0]
        peer.wait_for_function("old => history.state.imageColumnId && history.state.imageColumnId !== old", arg=old)
        stale_requests: list[str] = []

        def record(request: Any) -> None:
            if request.method != "POST":
                return
            path = urlsplit(request.url).path
            replay = path.endswith("/folders/query") and request.post_data_json.get("text_query") == "jpg"
            if replay or path.endswith("/table/source-column"):
                stale_requests.append(path)

        peer.on("request", record)
        peer.evaluate(f"() => addEventListener('popstate', {_WATCH}, {{ once: true }})")
        peer.go_forward(wait_until="commit")
        forward = _check_grid(peer)
        if stale_requests:
            raise SmokeFailure("Forward sent a request for the old review.")

        # Old public links also need to be checked without private history.
        peer.add_init_script(f"({_WATCH})()")
        # Both links were copied from the same recursive review.
        folder = unquote(urlsplit(view).fragment) or "/"
        evidence = {"forward_frames": forward}
        for kind, url in (("image", address), ("view", view)):
            peer.goto(url, wait_until="domcontentloaded")
            peer.get_by_role("status").filter(has_text="different image column").wait_for()
            evidence[f"{kind}_frames"] = _check_grid(peer)
            current = peer.evaluate("history.state.imageColumnId")
            if stale_requests or unquote(urlsplit(peer.url).fragment) != folder or not current or current == old:
                raise SmokeFailure(f"The old {kind} link did not open the unfiltered folder on the new column.")
        evidence["recovery_frames"] = _check_column_recovery(peer, current)
        return evidence
    finally:
        peer.close()
