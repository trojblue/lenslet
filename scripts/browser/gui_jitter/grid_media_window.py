"""Require a decoded first thumbnail when a search or peer edit changes the grid."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any
from urllib.parse import parse_qs, urlsplit

from scripts.browser.gui_jitter.fixtures import jpeg_payload
from scripts.browser.gui_jitter.shared import open_filtered_anchor, set_peer_rating
from scripts.smoke_harness import SmokeFailure


# Begin before the input handler. The table fixture uses the same physical image
# for every row, so the controlled responses supply visibly different pixels.
_TRACE = """(action) => {
  const peer = typeof action === 'string';
  const retry = !peer && action;
  const expected = peer ? action : 'item_0752.jpg';
  const probe = window.coldWindow = { frames: 0, held: 0, fresh: 0 };
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d', {willReadFrequently: true});
  function sample() {
    const grid = document.querySelector('[role=grid][aria-label=Gallery]');
    const cell = grid?.querySelector('[role=gridcell]');
    const img = cell?.querySelector('img');
    const decoded = img?.complete && img.naturalWidth > 0 &&
      img.dataset.thumbnailReveal === 'decoded' && getComputedStyle(img).opacity === '1' &&
      img.getBoundingClientRect().width > 0;
    if (decoded) ctx.drawImage(img, 0, 0, 1, 1);
    return {
      name: cell?.querySelector('.thumb-filename')?.textContent,
      path: decodeURIComponent(cell?.id.slice(5) ?? ''),
      count: document.querySelector('.toolbar-count')?.textContent,
      rgb: decoded ? Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)) : null,
      src: img?.currentSrc
    };
  }
  const before = sample();
  if (retry) {
    // Hold the browser's decoded image separately from the HTTP response.
    const decode = HTMLImageElement.prototype.decode;
    const pending = new Promise(resolve => {
      window.releaseGridDecode = () => {
        HTMLImageElement.prototype.decode = decode;
        resolve();
        delete window.releaseGridDecode;
      };
    });
    probe.decoding = 0;
    HTMLImageElement.prototype.decode = async function() {
      await decode.call(this);
      if (!this.closest('.gallery-cell')) return;
      probe.waiting = true;
      await pending;
    };
  }
  const frame = () => {
    if (probe.stop) return;
    const now = sample();
    probe.frames++;
    if (retry) {
      const same = now.name === 'item_0753.jpg' && now.path === '/metrics/item_0753.jpg' &&
        now.count === before.count;
      if (same && !probe.fresh && !now.rgb && retry === document.activeElement &&
          retry.matches('[aria-disabled="true"][aria-busy="true"]') && retry.offsetWidth) {
        if (probe.waiting) probe.decoding++;
        else probe.held++;
      } else if (same && !retry.isConnected && document.activeElement?.matches('.gallery-cell') &&
          now.rgb?.[0] > 180 && now.rgb[1] < 90 && now.rgb[2] < 70) {
        probe.fresh++;
      } else {
        probe.failure = { now, frame: probe.frames };
        return;
      }
    } else if (!probe.fresh && before.rgb && JSON.stringify(before) === JSON.stringify(now)) {
      if (document.querySelector('[data-grid-interaction-disabled=true]')) probe.held++;
    } else if (probe.release && now.count === (peer ? before.count : '1 / 1,585 items') &&
        now.name === expected && now.path === '/metrics/' + expected &&
        now.rgb?.[1] > 185 && now.rgb[0] < 85 && now.rgb[2] < 120) {
      probe.fresh++;
    } else {
      probe.failure = { before, now, frame: probe.frames };
      return;
    }
    requestAnimationFrame(frame);
  };
  if (peer) requestAnimationFrame(frame);
  else document.addEventListener(retry ? 'click' : 'input', () => requestAnimationFrame(frame),
    {once:true, capture:true});
}"""


def move_peer_photo_to_front(page: Any, base_url: str, path: str, rate: Callable[[int], None]) -> int:
    """Replay a peer reorder made after the first query but before the stream opens."""
    held: list[Any] = []
    stream: list[Any] = []

    def is_target(url: str) -> bool:
        parts = urlsplit(url)
        return parts.path == "/thumb" and parse_qs(parts.query).get("path") == [path]

    page.route("**/events*", lambda route: stream.append(route), times=1)
    with page.expect_request("**/events*"):
        page.goto(f"{base_url}?sort=builtin:rating:desc", wait_until="domcontentloaded")
    first = page.locator(".gallery-cell").first
    first.locator('img[data-thumbnail-reveal="decoded"]').wait_for()
    page.route(is_target, lambda route: held.append(route), times=1)
    page.evaluate(_TRACE, path.rsplit("/", 1)[1])
    with page.expect_request(lambda request: is_target(request.url)):
        rate(5)
        stream.pop().continue_()
    page.wait_for_function("() => coldWindow.held >= 3 || coldWindow.failure")
    page.evaluate("coldWindow.release = true")
    held.pop().fulfill(body=jpeg_payload((52, 204, 88)), content_type="image/jpeg")
    page.wait_for_function("() => coldWindow.fresh >= 5 || coldWindow.failure")
    probe = page.evaluate("() => { coldWindow.stop = true; return coldWindow }")
    if probe.get("failure"):
        raise SmokeFailure(f"A peer reorder exposed a different photo or a blank cell: {probe!r}")
    return int(probe["held"])


def _check_pending_photo(page: Any, base_url: str) -> dict[str, Any]:
    held: list[Any] = []

    def first_photo(url: str) -> bool:
        parts = urlsplit(url)
        return parts.path == "/thumb" and parse_qs(parts.query).get("path") == ["/metrics/item_0000.jpg"]

    page.route(first_photo, lambda route: held.append(route), times=1)
    with page.expect_request(lambda request: first_photo(request.url)):
        page.goto(f"{base_url}?sort=builtin:row:asc", wait_until="domcontentloaded")
    cell = page.locator(".gallery-cell").first
    cell.evaluate("""cell => {
      const grid = cell.closest('[role=grid]');
      const caption = cell.querySelector('.thumb-caption');
      const actions = cell.querySelector('[data-grid-action]');
      const top = caption.getBoundingClientRect().top;
      const probe = window.pendingPhoto = { ready: 0, rows: 0 };
      cell.addEventListener('focus', () => {
        const start = Date.now();
        const sample = () => {
          const note = cell.querySelector('.thumbnail-progress[role=status]');
          const busy = cell.querySelector('.thumb-card[aria-busy=true]');
          const disabled = cell.matches('[aria-disabled=true]');
          const hidden = getComputedStyle(caption).visibility === 'hidden';
          const blocked = getComputedStyle(actions).visibility === 'hidden';
          const rows = [...grid.querySelectorAll('[role=row]:not([data-grid-state])')];
          const origin = rows[0].getBoundingClientRect().top;
          probe.rows = rows.length;
          if (grid.clientHeight > grid.parentElement.clientHeight || grid.scrollHeight <= grid.clientHeight) {
            probe.failure = 'gallery expanded to its contents instead of scrolling inside the viewport';
          } else if (rows.some(row => {
            const delta = (row.getBoundingClientRect().top - origin) * devicePixelRatio;
            return Math.abs(delta - Math.round(delta)) > 0.03;
          })) {
            probe.failure = 'fractional row translation blurs the photo and caption';
          } else if (document.activeElement !== cell || cell.matches('[aria-selected=true]') ||
              Math.abs(caption.getBoundingClientRect().top - top) > 1) {
            probe.failure = 'focus, selection or caption moved';
          } else if (busy) {
            if (!disabled || !hidden || !blocked || !note || !cell.getAttribute('aria-labelledby').includes(note.id) ||
                document.querySelectorAll('.thumbnail-progress').length !== 1) {
              probe.failure = 'pending photo exposed actions or lost its status';
            }
            if (note?.innerText && !probe.delay) probe.delay = Date.now() - start;
          } else {
            const img = cell.querySelector('img[data-thumbnail-reveal=decoded]');
            if (note || hidden || blocked || disabled || !img?.currentSrc || !img.complete || !img.naturalWidth ||
                getComputedStyle(img).opacity !== '1') probe.failure = 'loading feedback outlived decoded pixels';
            probe.ready++;
          }
          if (!probe.failure && probe.ready < 3) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      }, {once: true});
    }""")
    cell.click()
    page.keyboard.press("Enter")
    page.wait_for_function("() => pendingPhoto.delay || pendingPhoto.failure")
    held.pop().continue_()
    page.wait_for_function("() => pendingPhoto.ready >= 3 || pendingPhoto.failure")
    check = page.evaluate("() => window.pendingPhoto")
    if check.get("failure") or check.get("delay", 0) < 800 or check["rows"] < 2:
        raise SmokeFailure(f"Focused photo feedback changed before it was ready: {check!r}")
    return check


def _check_scroll_reveal(page: Any) -> dict[str, Any]:
    """Check the first frame of a nearby scroll and a return to rows that unmounted."""
    result = page.locator('.gallery-grid').evaluate("""async grid => {
      const edge = grid.getBoundingClientRect().bottom;
      const rows = [...grid.querySelectorAll('[role=row]:not([data-grid-state])')];
      const next = rows.filter(row => row.getBoundingClientRect().top >= edge).slice(0, 2);
      const photos = next.flatMap(row => [...row.querySelectorAll('.gallery-cell')]);
      // Hold the actual nodes so this checks reuse independently of garbage collection.
      const images = photos.map(cell => cell.querySelector('img'));
      const sources = images.map(image => image?.currentSrc);
      const probe = { rows: next.length, photos: photos.length, frames: 0 };
      if (next.length !== 2 || !photos.length || sources.some(src => !src)) {
        return { ...probe, failure: 'nearby rows missing before scroll' };
      }
      const top = grid.scrollTop;
      grid.scrollTop += next[1].getBoundingClientRect().top - edge + 48;
      for (let i = 0; i < 4; i++) {
        if (i === 2 && typeof WeakRef !== 'undefined') {
          const offset = grid.scrollTop;
          grid.scrollTop += 5 * grid.clientHeight;
          await new Promise(requestAnimationFrame);
          if (images.some(img => img.parentNode)) return { ...probe, failure: 'row never unmounted' };
          grid.scrollTop = offset;
        }
        await new Promise(requestAnimationFrame);
        probe.frames++;
        for (const [index, original] of photos.entries()) {
          const cell = document.getElementById(original.id);
          const img = cell?.querySelector('img[data-thumbnail-reveal=decoded]');
          const name = cell?.querySelector('.thumb-filename');
          if (!img?.naturalWidth || img !== images[index] || img.currentSrc !== sources[index] ||
              img.getBoundingClientRect().top >= edge || getComputedStyle(img).opacity !== '1' ||
              !name || getComputedStyle(name).visibility !== 'visible' || img.alt !== name.textContent) {
            return { ...probe, failure: original.id };
          }
        }
      }
      grid.scrollTop = top;
      await new Promise(requestAnimationFrame);
      return probe;
    }""")
    if result.get("failure"):
        raise SmokeFailure(f"Prepared rows changed on first reveal: {result!r}")
    return result


def exercise_anchor_refill(page: Any, base_url: str) -> dict[str, Any]:
    """Rating the first Unrated photo shifts this centered page one row earlier."""
    page.set_viewport_size({"width": 660, "height": 520})
    open_filtered_anchor(page, base_url, "/metrics/item_0792.jpg")
    grid = page.locator(".gallery-grid")
    grid.evaluate("el => el.scrollTop = 0")
    grid.locator('[id$="item_0293.jpg"] img[data-thumbnail-reveal="decoded"]').wait_for()
    first = grid.locator('.gallery-cell[id$="item_0292.jpg"]')
    first.locator('img[data-thumbnail-reveal="decoded"]').wait_for()
    first.click()
    held: list[Any] = []
    incoming = "**/thumb?*item_0291.jpg*"
    page.route(incoming, lambda route: held.append(route), times=1)
    try:
        grid.evaluate("""grid => {
          const check = window.refill = { frames: 0, held: 0, settled: 0 };
          const cell = n => grid.querySelector('[id$="item_0' + n + '.jpg"]');
          const ctx = document.createElement('canvas').getContext('2d', {willReadFrequently: true});
          function photo(n) {
            const img = cell(n)?.querySelector('img[data-thumbnail-reveal=decoded]');
            if (!img?.complete || !img.naturalWidth || img.alt !== 'item_0' + n + '.jpg' ||
                !img.offsetWidth || getComputedStyle(img).opacity !== '1' ||
                img.getBoundingClientRect().top >= grid.getBoundingClientRect().bottom) return null;
            ctx.drawImage(img, 0, 0, 1, 1);
            const [r,g,b] = ctx.getImageData(0, 0, 1, 1).data;
            return n === 291 ? r > 180 && g < 80 && b < 60 : img.currentSrc;
          }
          const rated = photo(292), neighbor = photo(293);
          function frame() {
            const range = document.querySelector('[data-gallery-range] [role=status]')?.textContent;
            const old = !!cell(292);
            const selected = grid.querySelector('[aria-selected=true]');
            check.frames++;
            if (!neighbor || photo(293) !== neighbor ||
                (old && (check.settled || !rated || photo(292) !== rated || selected !== cell(292))) ||
                (!old && (!check.released || selected || !photo(291) || document.activeElement !== cell(293))) ||
                range !== (old ? 'Loaded 293–' + (1292).toLocaleString() : 'Loaded 292–' + (1291).toLocaleString())) {
              check.failure = {range, active: document.activeElement.id, old, selected: selected?.id};
              return;
            }
            if (old && grid.ariaDisabled === 'true') check.held++;
            if (!old) check.settled++;
            if (check.settled < 3) requestAnimationFrame(frame);
          }
          grid.addEventListener('keydown', () => requestAnimationFrame(frame), {capture:true, once:true});
        }""")
        with page.expect_request(incoming):
            page.keyboard.press("4")
        page.wait_for_function("refill.held >= 3 || refill.failure")
        page.evaluate("refill.released = true")
        held.pop().fulfill(body=jpeg_payload((215, 50, 20)), content_type="image/jpeg")
        page.wait_for_function("refill.settled >= 3 || refill.failure")
        result = page.evaluate("refill")
        if result.get("failure") or result["held"] < 3:
            raise SmokeFailure(f"Unrated page showed an intermediate row, lost pixels or changed focus: {result}")
        return result
    finally:
        for route in held:
            route.continue_()
        page.goto("about:blank")
        set_peer_rating(page, base_url, "/metrics/item_0292.jpg", None)


def exercise_grid_media_window(page: Any, base_url: str) -> dict[str, Any]:
    held: dict[str, Any] = {}
    reads: list[str] = []

    def control(route: Any) -> None:
        path = parse_qs(urlsplit(route.request.url).query)["path"][0]
        name = path.rsplit("/", 1)[-1]
        if name in {"item_0750.jpg", "item_0751.jpg", "item_0752.jpg", "item_0753.jpg"}:
            reads.append(name)
            held[name] = route
        else:
            route.fallback()

    page.route("**/thumb?*", control)
    focus = _check_pending_photo(page, base_url)
    scroll = _check_scroll_reveal(page)
    page.locator('.gallery-cell img[data-thumbnail-reveal="decoded"]').first.wait_for()
    page.wait_for_function("""() => document.querySelector('.gallery-cell img')?.naturalWidth > 0
      && document.querySelector('.toolbar-count')?.textContent === '1,585 items'""")
    search = page.get_by_label("Search filename, tags, notes").first
    page.evaluate(_TRACE)

    def request(name: str, *, release_previous: str | None = None) -> None:
        with page.expect_request(lambda r: "/thumb?" in r.url and name in r.url):
            search.fill(name)
            # Deliver obsolete pixels after the keystroke but before the
            # next query starts. The original grid must remain intact.
            if release_previous:
                held.pop(release_previous).fulfill(body=jpeg_payload((200, 100, 30)), content_type="image/jpeg")
        page.wait_for_function("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
        if name not in held:
            raise SmokeFailure(f"Cold query did not issue a new thumbnail request for {name}")

    request("item_0750.jpg")
    page.wait_for_function("() => coldWindow.held >= 3 || coldWindow.failure")
    request("item_0751.jpg", release_previous="item_0750.jpg")
    request("item_0752.jpg")
    page.evaluate("coldWindow.release = true")
    held.pop("item_0752.jpg").fulfill(body=jpeg_payload((52, 204, 88)), content_type="image/jpeg")
    page.wait_for_function("() => coldWindow.fresh >= 2 || coldWindow.failure")
    held.pop("item_0751.jpg").fulfill(body=jpeg_payload((218, 44, 52)), content_type="image/jpeg")
    page.wait_for_function("() => coldWindow.fresh >= 8 || coldWindow.failure")
    probe = page.evaluate("() => { coldWindow.stop = true; return coldWindow; }")
    if probe.get("failure") or not probe["held"]:
        raise SmokeFailure(f"Cold grid search mixed old and new content {probe!r}")

    request("item_0753.jpg")
    held.pop("item_0753.jpg").fulfill(status=503, json={"detail": "temporary thumbnail failure"})
    retry = page.locator(".gallery-cell").get_by_role("button", name="Retry", exact=True)
    retry.focus()
    retry.evaluate(_TRACE)
    try:
        with page.expect_request(lambda r: "/thumb?" in r.url and "item_0753.jpg" in r.url):
            page.keyboard.down("Enter")
        page.wait_for_function("() => coldWindow.held >= 3 || coldWindow.failure")
        held.pop("item_0753.jpg").fulfill(body=jpeg_payload((196, 72, 50)), content_type="image/jpeg")
        page.wait_for_function("() => coldWindow.decoding >= 3 || coldWindow.failure")
        page.evaluate("releaseGridDecode()")
        page.wait_for_function("() => coldWindow.fresh >= 2 || coldWindow.failure")
        page.keyboard.down("Enter")  # A held key must not open Viewer when focus returns.
        page.wait_for_function("() => coldWindow.fresh >= 8 || coldWindow.failure")
    finally:
        page.keyboard.up("Enter")
        recovery = page.evaluate("() => { window.releaseGridDecode?.(); coldWindow.stop = true; return coldWindow; }")
    page.unroute("**/thumb?*", control)
    if recovery.get("failure") or not recovery["held"] or not recovery["decoding"]:
        raise SmokeFailure(f"Thumbnail retry lost its action, focus or decoded pixels {recovery!r}")
    if reads != ["item_0750.jpg", "item_0751.jpg", "item_0752.jpg", "item_0753.jpg", "item_0753.jpg"]:
        raise SmokeFailure(f"Unexpected cold thumbnail requests {reads!r}")
    return {**probe, "reads": reads, "recovery": recovery, "pending_focus": focus, "scroll": scroll}
