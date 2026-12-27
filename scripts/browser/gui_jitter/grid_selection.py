"""Exercise gallery selection, pending ratings and off-page navigation."""

from __future__ import annotations

import json
from collections.abc import Callable
from functools import partial
from typing import Any
from urllib.parse import parse_qs, quote, urljoin, urlsplit

from PIL import Image

from scripts.browser.gui_jitter.grid_media_window import move_peer_photo_to_front
from scripts.browser.gui_jitter.shared import open_filtered_anchor, set_peer_rating
from scripts.smoke_harness import SmokeFailure


def exercise_peer_reorder_draft(page: Any, base_url: str) -> dict[str, int]:
    """A peer moving the selected photo off-page must not end an edit."""
    path = "/metrics/item_1584.jpg"
    rate = partial(set_peer_rating, page, base_url, path)
    page.set_viewport_size({"width": 1366, "height": 768})
    peer_frames = move_peer_photo_to_front(page, base_url, path, rate)
    page.locator(f'[id="cell-{quote(path, safe="")}"] .gallery-media').click()
    notes = page.get_by_role("textbox", name="Notes", exact=True)
    notes.fill("Draft note")
    notes.evaluate(_RECORD_PEER_REORDER)
    held: list[Any] = []

    def hold_window(route: Any) -> None:
        if route.request.post_data_json.get("window_paths") == [path]:
            held.append(route)
        else:
            route.fallback()

    page.route("**/folders/query", hold_window)
    try:
        with page.expect_request(lambda r: r.url.endswith("/folders/query") and "window_paths" in (r.post_data or "")):
            rate(None)
        page.wait_for_function("draftCheck.held >= 3 || draftCheck.failure")
        # Body focus during a disabled editor must not invoke gallery commands.
        for key in ("Backspace", "Delete", "/", "Escape", "ControlOrMeta+a"):
            page.keyboard.press(key)
    finally:
        for route in held:
            route.continue_()
        page.unroute("**/folders/query", hold_window)
    page.wait_for_function("draftCheck.ready >= 3 || draftCheck.failure")
    frames = page.evaluate("draftCheck")
    if len(held) != 1 or frames.get("failure"):
        raise SmokeFailure(f"Peer sort interrupted Notes: {frames}")
    if page.request.get(urljoin(base_url, f"item?path={path}")).json().get("notes"):
        raise SmokeFailure("The membership check submitted an unfinished note")
    page.keyboard.insert_text("text")
    if notes.input_value() != "Draft text":
        raise SmokeFailure("Typing did not resume at the previous selection")
    notes.fill("")
    return {**frames, "held_before_decode": peer_frames}


_RECORD_PEER_REORDER = """editor => {
  const check = window.draftCheck = { held: 0, ready: 0 };
  const panel = editor.closest('[data-inspector-panel]');
  const image = panel.querySelector('.inspector-preview-image');
  const source = image.currentSrc;
  const grid = document.querySelector('.gallery-grid');
  editor.setSelectionRange(6, 10, 'backward');
  const sample = () => {
    const focused = document.activeElement === editor;
    if (!image.isConnected || !image.naturalWidth || image.currentSrc !== source || grid.scrollTop ||
        editor.value !== 'Draft note' || editor.selectionStart !== 6 || editor.selectionEnd !== 10 ||
        editor.selectionDirection !== 'backward' || editor.disabled !== panel.inert || (!panel.inert && !focused)) {
      check.failure = {focused, value: editor.value, held: panel.inert, scroll: grid.scrollTop};
      return;
    }
    if (panel.inert) check.held++;
    else if (check.held) check.ready++;
    if (check.ready < 3) requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
}"""


def exercise_queued_rating(page: Any, five_star: Any, timeout_ms: int) -> None:
    """The first save must not undo the second rating in the gallery or Inspector."""
    pending: list[Any] = []

    def hold_rating(route: Any) -> None:
        if route.request.method == "PATCH":
            pending.append(route)
        else:
            route.fallback()

    def rating_request(request: Any) -> bool:
        return request.method == "PATCH" and urlsplit(request.url).path.endswith("/item")

    page.route("**/item?*", hold_rating)
    try:
        with page.expect_request(rating_request, timeout=timeout_ms):
            page.locator('.app-right-panel button[aria-label="3 stars"]').first.click()
        five_star.evaluate("""button => {
          const check = window.ratingCheck = { frames: 0 };
          const sample = () => {
            const shell = document.querySelector('[data-browse-shell]');
            const counts = JSON.parse(shell?.dataset.browseRatingCounts || '{}');
            const pressed = document.querySelector('.app-right-panel .rating-slot [aria-pressed="true"]')?.ariaLabel;
            check.frames++;
            if (pressed !== '5 stars' || counts['5'] !== 1 || counts['3']) {
              check.failure = { frame: check.frames, pressed, counts };
            } else if (!check.done) requestAnimationFrame(sample);
          };
          button.addEventListener('click', () => requestAnimationFrame(sample), { once: true, capture: true });
        }""")
        five_star.click()
        page.wait_for_function("ratingCheck.frames >= 2 || ratingCheck.failure", timeout=timeout_ms)
        with page.expect_request(rating_request, timeout=timeout_ms):
            pending.pop().continue_()
        start = page.evaluate("ratingCheck.frames")
        page.wait_for_function("n => ratingCheck.frames >= n + 3 || ratingCheck.failure", arg=start, timeout=timeout_ms)
        with page.expect_response(lambda response: rating_request(response.request), timeout=timeout_ms) as saved:
            pending.pop().continue_()
        check = page.evaluate("() => { ratingCheck.done = true; return ratingCheck }")
        if check.get("failure") or not saved.value.ok or saved.value.json()["sidecar"]["star"] != 5:
            raise SmokeFailure(f"Queued rating lost its latest value during a pending sort: {check}")
    finally:
        for route in pending:
            route.continue_()
        page.unroute("**/item?*", hold_rating)


# Arm before the click and include the first paint. The old result can stay
# visible, but no frame may publish a subset or mix selected cells and badges.
_RECORD_SORT = """({ paths, first, last }) => {
  const grid = document.querySelector('[role="grid"][aria-label="Gallery"]');
  const shell = grid.closest('[data-browse-shell]');
  const check = window.selectionCheck = { frames: 0, held: 0, ready: false };
  const record = () => {
    const selected = JSON.parse(shell.dataset.selectedPaths);
    const cells = [...grid.querySelectorAll('[role="gridcell"][id]')];
    const path = cell => decodeURIComponent(cell.id.slice(5));
    const leading = cells.length ? path(cells[0]) : null;
    const before = leading === first;
    const badges = cells.filter(c => c.getAttribute('aria-selected') === 'true')
      .map(c => [path(c), Number(c.querySelector('.grid-selection-order-badge')?.lastChild.textContent)])
      .sort((a, b) => a[1] - b[1]);
    const expected = before ? paths.map((p, i) => [p, i + 1]) : [];
    const compare = document.querySelector('[aria-label="Compare selection"]');
    const blocked = document.querySelector('[data-inspector-panel]')?.inert;
    check.frames++;
    if (before && blocked && compare?.disabled) check.held++;
    if (JSON.stringify(selected) !== JSON.stringify(paths) ||
        JSON.stringify(badges) !== JSON.stringify(expected) ||
        (!before && leading !== last) || grid.dataset.gridLoadedCount !== '1000' || !compare) {
      check.failure = { leading, selected, badges, frame: check.frames };
      return;
    }
    check.ready = leading === last && !blocked && !compare.disabled;
    if (!check.ready) requestAnimationFrame(record);
  };
  document.querySelector('[aria-label="Toggle sort direction"]')
    .addEventListener('click', () => requestAnimationFrame(record), { capture: true, once: true });
}"""


def _wait_for_pair(page: Any, paths: list[str]) -> None:
    page.wait_for_function(
        """paths => {
          const panel = document.querySelector('[data-compare-a-path]');
          if (!panel || panel.dataset.compareAPath !== paths[0] ||
              panel.dataset.compareBPath !== paths[1]) return false;
          return paths.every((path, index) => {
            const side = index ? 'b' : 'a';
            const img = panel.querySelector('[data-compare-image="' + side + '"]');
            return img?.dataset.currentPath === path && img.complete && img.naturalWidth > 0
              && img.getBoundingClientRect().width > 0 && getComputedStyle(img).visibility === 'visible';
          });
        }""",
        arg=paths,
    )


def _check_private_history(page: Any, paths: list[str]) -> None:
    """Back and Forward across overlapping results must preserve the score and the selected image."""
    page.get_by_role("gridcell").nth(1).press("Enter")
    score = '[aria-label="Copy Similarity"]'
    page.locator(f'{score}[title="0.9"]').wait_for()
    page.get_by_role("button", name="Find similar", exact=True).first.click()
    dialog = page.get_by_role("dialog", name="Find similar")
    dialog.get_by_role("button", name="Vector input").click()
    vector = "AAAAAAAAgD8AAAAA"
    dialog.get_by_label("Vector (base64 float32)").fill(vector)
    dialog.get_by_label("Result limit").fill("2")
    dialog.get_by_role("button", name="Find similar").click()
    dialog.wait_for(state="hidden")
    page.locator(f'{score}[title="0.75"]').wait_for()
    if vector in page.evaluate("JSON.stringify([location.href, history.state, sessionStorage, localStorage])"):
        raise SmokeFailure("A pasted vector escaped into persistent review state.")

    for direction, path, expected in (("back", paths[1], "0.9"), ("forward", paths[0], "0.75")):
        page.evaluate("""direction => {
          window.privateFrames = [];
          function sample() {
            const score = document.querySelector('[aria-label="Copy Similarity"]');
            const img = document.querySelector('img[data-preview-path]');
            const viewer = document.querySelector('img[data-viewer-image="full"]');
            const ready = image => !!image?.complete && image.naturalWidth > 0;
            const frame = [ready(img) && img.dataset.previewPath, score?.title, ready(viewer) && viewer.dataset.currentPath];
            window.privateFrames.push(frame);
            if (!window.endPrivateFrames) requestAnimationFrame(sample);
          }
          window.endPrivateFrames = false;
          window.addEventListener('popstate', () => requestAnimationFrame(sample), { once: true });
          history[direction]();
        }""", direction)
        page.wait_for_function("""([path, score, viewer]) => {
          const frame = window.privateFrames.at(-1);
          return frame?.[0] === path && frame[1] === score && (viewer ? frame[2] === path : !frame[2]);
        }""", arg=[path, expected, direction == "back"])
        frames = page.evaluate("() => { window.endPrivateFrames = true; return window.privateFrames }")
        if any((image, value) not in ((paths[1], "0.9"), (paths[0], "0.75")) for image, value, _ in frames):
            raise SmokeFailure(f"{direction} showed a private score on the wrong result: {frames[:8]}")


def exercise_similarity_comparison(page: Any, base_url: str) -> dict[str, Any]:
    """A restored Compare entry depends on the same search as the gallery."""
    paths = ["/sample_000.jpg", "/sample_001.jpg"]
    seed = {"folder": "", "path": paths[0][1:], "embedding": "probe_embedding", "limit": 3, "minimum": None}
    page.goto(f"{base_url}/?similar={quote(json.dumps(seed))}", wait_until="domcontentloaded")

    def compare_first_pair() -> None:
        cells = page.get_by_role("gridcell")
        cells.first.click()
        cells.nth(1).click(modifiers=["Control"])
        page.get_by_role("button", name="Compare selection").click()
        _wait_for_pair(page, paths)

    compare_first_pair()
    page.route("**/embeddings/search", lambda route: route.fulfill(status=503, json={"detail": "Offline"}), times=1)
    page.reload(wait_until="domcontentloaded")
    fallback = page.get_by_role("dialog", name="Compare images")
    retry = fallback.get_by_role("button", name="Retry")
    retry.wait_for()
    with page.expect_request("**/embeddings/search") as request:
        retry.click()
    if request.value.post_data_json["query"].get("path") != paths[0]:
        raise SmokeFailure("Compare retried the wrong similarity search.")
    _wait_for_pair(page, paths)
    page.keyboard.press("Escape")

    page.get_by_role("button", name="adjust search").click()
    dialog = page.get_by_role("dialog", name="Find similar")
    dialog.get_by_role("button", name="Vector input").click()
    dialog.get_by_label("Vector (base64 float32)").fill("AACAPwAAAAAAAAAA")
    dialog.get_by_role("button", name="Find similar").click()
    dialog.wait_for(state="hidden")
    # Keep the score visible beside the viewer, then return to the narrow
    # layout for the comparison's reload and dismissal.
    viewport = page.viewport_size
    page.set_viewport_size({"width": 1280, "height": 840})
    _check_private_history(page, paths)
    page.set_viewport_size(viewport)
    compare_first_pair()
    page.reload(wait_until="domcontentloaded")
    fallback.get_by_text("This search is private").wait_for()
    if fallback.get_attribute("aria-busy") == "true" or retry.count():
        raise SmokeFailure("Compare treated a private vector as a request it could repeat.")
    page.evaluate("""() => {
      function check() {
        if (document.querySelector('[data-lazy-surface="overlay"]')) return requestAnimationFrame(check);
        window.privateExit = {
          selection: document.querySelector('[data-browse-shell]')?.dataset.selectedPaths,
          stale: !!document.querySelector('.gallery-selection, [data-inspector-presented-path]:not([data-inspector-presented-path=""])'),
        };
      }
      requestAnimationFrame(check);
    }""")
    page.keyboard.press("Escape")
    result = page.wait_for_function("() => window.privateExit").json_value()
    if result != {"selection": "[]", "stale": False}:
        raise SmokeFailure(f"Private search kept a selection after closing Compare: {result}")
    return {"retry_pair": paths, "private_exit": result}


def _rapid_comparison(page: Any) -> int:
    """Interrupt decodes, reverse direction and save the last pair in this tab."""
    page.get_by_role("button", name="Compare selection", exact=True).click()
    _wait_for_pair(page, ["/metrics/item_0000.jpg", "/metrics/item_0001.jpg"])
    page.evaluate("""() => {
      const check = window.rapidPairs = { frames: 0 };
      function paint() {
        if (check.done) return;
        const pair = document.querySelector('[data-compare-a-path]');
        for (const side of ['A', 'B']) {
          const path = pair?.dataset['compare' + side + 'Path'];
          const label = pair?.querySelector('.compare-label[data-side="' + side + '"] [title]');
          const img = pair?.querySelector('[data-compare-image="' + side.toLowerCase() + '"]');
          if (!path || label?.title !== path || img?.dataset.currentPath !== path ||
              !img.complete || !img.naturalWidth || getComputedStyle(img).opacity !== '1' ||
              !img.getBoundingClientRect().width) {
            check.failure = { side, path, label: label?.title, pixels: img?.dataset.currentPath };
            return;
          }
        }
        check.frames++;
        requestAnimationFrame(paint);
      }
      paint();
    }""")
    for index in range(114):
        page.keyboard.press("ArrowRight" if index < 109 else "ArrowLeft", delay=16)
    _wait_for_pair(page, ["/metrics/item_0104.jpg", "/metrics/item_0105.jpg"])
    page.wait_for_function("() => history.state?.compare?.index === 104")
    check = page.evaluate("() => { rapidPairs.done = true; return rapidPairs }")
    if check.get("failure") or check["frames"] < 2:
        raise SmokeFailure(f"Rapid comparison lost a decoded pair: {check!r}")
    page.keyboard.press("Escape")
    page.wait_for_function("() => !history.state?.compare && !document.querySelector('[data-compare-a-path]')")
    return check["frames"]


def _select_loaded_images(page: Any, grid: Any) -> int:
    grid.focus()
    page.keyboard.press("Control+a")
    dismiss = page.get_by_role("button", name="Dismiss selection status", exact=True)
    dismiss.wait_for()
    valid = dismiss.evaluate(
        """button => {
          const shell = button.closest('[data-browse-shell]');
          const selected = JSON.parse(shell.dataset.selectedPaths);
          const message = button.closest('[role="status"]').textContent;
          const live = shell.querySelector(':scope > [aria-live="polite"]');
          return selected.length === 1000 && selected.every((path, index) =>
            path === '/metrics/item_' + String(index).padStart(4, '0') + '.jpg')
            && message.includes((1000).toLocaleString() + ' of ' + (1585).toLocaleString())
            && message === live?.textContent;
        }"""
    )
    if not valid:
        raise SmokeFailure("Select all did not report the loaded images and full gallery count")
    dismiss.press("Enter")
    if not grid.evaluate("grid => grid.querySelector('[role=gridcell][tabindex=\"0\"]') === document.activeElement"):
        raise SmokeFailure("Dismissing selection status lost gallery focus")
    frames = _rapid_comparison(page)
    page.keyboard.press("Escape")
    return frames


def _sort_off_page(page: Any, paths: list[str], last: str) -> dict[str, Any]:
    pending: list[Any] = []
    requests: list[dict[str, Any]] = []

    def hold_window(route: Any) -> None:
        body = route.request.post_data_json
        requests.append(body)
        if body.get("window_paths"):
            pending.append(route)
        else:
            route.continue_()

    page.route("**/folders/query", hold_window)
    page.evaluate(_RECORD_SORT, {"paths": paths, "first": paths[1], "last": last})
    try:
        with page.expect_request(lambda r: r.url.endswith("/folders/query") and "window_paths" in (r.post_data or "")):
            page.get_by_role("button", name="Toggle sort direction").click()
        page.wait_for_function("() => selectionCheck.held >= 3 || selectionCheck.failure")
        # A toolbar button owns its own shortcuts. Exercise the retained grid.
        page.evaluate("document.activeElement.blur()")
        page.keyboard.press("Control+a")
        held = page.evaluate("selectionCheck.held")
        page.wait_for_function("n => selectionCheck.held > n || selectionCheck.failure", arg=held)
    finally:
        for route in pending:
            route.continue_()
        page.unroute("**/folders/query", hold_window)
    page.wait_for_function("() => selectionCheck.ready || selectionCheck.failure")
    frames = page.evaluate("window.selectionCheck")
    if frames.get("failure") or not frames["frames"]:
        raise SmokeFailure(f"Off-page sort split the selection across frames: {frames}")
    windows = [q["window_paths"] for q in requests if q.get("window_paths")]
    if len(windows) != 1 or sorted(windows[0]) != sorted(paths) or any(q["offset"] for q in requests):
        raise SmokeFailure(f"Unexpected page or selection lookup: windows={windows}, requests={len(requests)}")
    return frames


def _clear_from_toolbar(page: Any, grid: Any) -> dict[str, Any]:
    page.keyboard.press("Escape")
    grid.locator('[role="gridcell"][tabindex="0"]:focus').wait_for()
    # Keep the old focus in overscan. Scroll in the Enter handler so the
    # virtualizer cannot update its cached tab stop before the click.
    offset = grid.evaluate("grid => grid.clientHeight")
    clear = page.get_by_role("button", name="Clear selection, 3 selected", exact=True)
    clear.evaluate(
        """button => {
          const grid = document.querySelector('[role="grid"][aria-label="Gallery"]');
          const shell = grid.closest('[data-browse-shell]');
          button.addEventListener('keydown', () => { grid.scrollTop = grid.clientHeight }, { once: true });
          button.addEventListener('click', () => requestAnimationFrame(() => {
            const cell = document.activeElement;
            const box = cell.getBoundingClientRect();
            const view = grid.getBoundingClientRect();
            window.clearSelectionFrame = {
              focused: cell === grid.querySelector('[role="gridcell"][tabindex="0"]')
                && box.bottom > view.top && box.top < view.bottom,
              cleared: !button.isConnected && JSON.parse(shell.dataset.selectedPaths).length === 0,
              scrollTop: grid.scrollTop,
            };
          }), { capture: true, once: true });
        }"""
    )
    clear.press("Enter")
    frame = page.wait_for_function("() => window.clearSelectionFrame").json_value()
    if not frame["focused"] or not frame["cleared"] or abs(frame["scrollTop"] - offset) > 1:
        raise SmokeFailure(f"Clearing the selection lost gallery focus or moved the grid from {offset}: {frame}")
    return frame


_RECORD_VIEWER_EXIT = """({ path, picks }) => {
  const grid = document.querySelector('[role=grid]');
  const shell = grid.closest('[data-browse-shell]');
  const check = window.viewerExit = { frames: 0, ready: false };
  const record = () => {
    const cell = document.getElementById('cell-' + encodeURIComponent(path));
    const img = cell?.querySelector('img');
    const box = img?.getBoundingClientRect();
    const view = grid.getBoundingClientRect();
    check.frames++;
    const selected = JSON.parse(shell.dataset.selectedPaths);
    if (cell?.ariaSelected !== String(!picks || picks.includes(path)) ||
        (picks && (JSON.stringify(selected) !== JSON.stringify(picks) ||
          !cell.matches(':focus-visible') || cell.tabIndex !== 0)) ||
        !img?.currentSrc || !img.complete || !img.naturalWidth ||
        img.dataset.thumbnailReveal !== 'decoded' || getComputedStyle(img).opacity !== '1' ||
        getComputedStyle(img).transform !== 'none' || box.bottom <= view.top || box.top >= view.bottom) {
      check.failure = { frame: check.frames, top: grid.scrollTop, loaded: grid.dataset.gridLoadedCount,
        selected, focus: document.activeElement.id };
      return;
    }
    check.ready = (picks ? check.frames >= 3 : grid.dataset.gridLoadedCount === '1585') &&
      document.activeElement === cell;
    if (!check.ready) requestAnimationFrame(record);
  };
  window.addEventListener('keydown', () => requestAnimationFrame(record), { once: true, capture: true });
}"""


def _navigate_and_close(
    page: Any,
    start: str,
    adjacent: str,
    key: str,
    release_prefix: Callable[[], None] | None = None,
) -> None:
    def wait_for_image(path: str) -> None:
        page.wait_for_function(
            """path => {
              const img = document.querySelector('img[data-viewer-image="full"]');
              return img?.dataset.currentPath === path && img.complete && img.naturalWidth > 0;
            }""",
            arg=path,
        )

    wait_for_image(start)
    count = 1000 if release_prefix else 1585
    page.locator(f'[data-grid-loaded-count="{count}"]').wait_for(state="attached")
    page.keyboard.press(key)
    wait_for_image(adjacent)
    if release_prefix:
        # Let the earlier rows and Escape reach the same presentation. The
        # viewer's destination must beat the old first visible row on return.
        page.wait_for_function("""path => document.getElementById('cell-' + encodeURIComponent(path))
          ?.querySelector('img')?.dataset.thumbnailReveal === 'decoded'""", arg=adjacent)
        page.evaluate(_RECORD_VIEWER_EXIT, {"path": adjacent})
        release_prefix()
    page.keyboard.press("Escape")
    if release_prefix:
        page.wait_for_function("() => viewerExit.ready || viewerExit.failure")
        if failure := page.evaluate("viewerExit.failure"):
            raise SmokeFailure(f"Earlier images displaced the viewer destination: {failure}")
    _wait_for_focused_selection(page, adjacent)


def _wait_for_focused_selection(page: Any, path: str) -> None:
    cell = page.locator(f'[id="cell-{quote(path, safe="")}"][aria-selected="true"]:focus')
    cell.wait_for()
    if not cell.evaluate("""cell => {
      const img = cell.querySelector('img');
      const rect = img?.getBoundingClientRect();
      const view = cell.closest('[role="grid"]').getBoundingClientRect();
      return img?.currentSrc && img.complete && img.naturalWidth > 0 &&
        rect.bottom > view.top && rect.top < view.bottom;
    }"""):
        raise SmokeFailure(f"Gallery focus returned to an unseen image: {path}")


_WATCH_ANCHOR_REMOVAL = """({path, adjacent}) => {
  const grid = document.querySelector('.gallery-grid');
  const shell = grid.closest('[data-browse-shell]');
  const check = window.removal = { frames: 0, removed: 0, settled: 0 };
  const cell = path => document.getElementById('cell-' + encodeURIComponent(path));
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const photo = path => {
    const img = cell(path)?.querySelector('img[data-thumbnail-reveal="decoded"]');
    const box = img?.getBoundingClientRect(), view = grid.getBoundingClientRect();
    if (!img?.complete || !img.naturalWidth || !img.currentSrc || img.alt !== path.split('/').pop() ||
        getComputedStyle(img).opacity !== '1' || getComputedStyle(img).transform !== 'none' ||
        Math.min(view.bottom, box.bottom) - Math.max(view.top, box.top) < 24) return null;
    ctx.drawImage(img, 0, 0, 1, 1);
    return img.currentSrc + String(ctx.getImageData(0, 0, 1, 1).data);
  };
  const original = photo(path), neighbor = photo(adjacent);
  const frame = () => {
    const selected = JSON.parse(shell.dataset.selectedPaths);
    const range = document.querySelector('[data-gallery-range] [role=status]')?.textContent;
    const before = !!cell(path);
    const active = cell(before ? path : adjacent);
    const caption = active?.querySelector('.thumb-filename')?.getBoundingClientRect();
    check.frames++;
    if (!neighbor || photo(adjacent) !== neighbor || !caption || caption.bottom > grid.getBoundingClientRect().bottom ||
        range !== 'Loaded 586–' + (before ? 1585 : 1584).toLocaleString() ||
        (before && (check.removed || !original || photo(path) !== original || selected[0] !== path)) ||
        (!before && (selected.length || grid.querySelector('.gallery-status'))) ||
        (!grid.inert && (document.activeElement !== active || (!before && !active.matches(':focus-visible'))))) {
      check.failure = { selected, range, focus: document.activeElement.id, before };
      return;
    }
    if (!before) {
      check.removed++;
      if (check.released && !grid.inert && grid.ariaBusy !== 'true') check.settled++;
    }
    if (check.settled < 3) requestAnimationFrame(frame);
  };
  grid.addEventListener('keydown', () => requestAnimationFrame(frame), { capture: true, once: true });
}"""


def exercise_anchor_removal(page: Any, base_url: str) -> dict[str, Any]:
    """Keep the neighboring photo visible when rating the last Unrated result."""
    path, adjacent = "/metrics/item_1584.jpg", "/metrics/item_1583.jpg"
    page.set_viewport_size({"width": 660, "height": 520})
    open_filtered_anchor(page, base_url, path)
    _wait_for_focused_selection(page, path)
    held: list[Any] = []
    page.route("**/folders/query", lambda route: held.append(route), times=1)
    try:
        page.evaluate(_WATCH_ANCHOR_REMOVAL, {"path": path, "adjacent": adjacent})
        with page.expect_request("**/folders/query"):
            page.keyboard.press("5")
        page.wait_for_function("removal.removed >= 3 || removal.failure")
        with page.expect_response("**/folders/query") as refresh:
            held.pop().continue_()
        page.evaluate("removal.released = true")
        page.wait_for_function("removal.settled >= 3 || removal.failure")
        frames = page.evaluate("removal")
        if frames.get("failure") or refresh.value.json()["offset"] != 585:
            raise SmokeFailure(f"Rating a filtered anchor displaced the neighboring photo: {frames}")
        page.keyboard.press("Enter")
        page.locator(f'img[data-viewer-image="full"][data-current-path="{adjacent}"]').wait_for()
        page.keyboard.press("Escape")
        _wait_for_focused_selection(page, adjacent)
        return frames
    finally:
        for route in held:
            route.continue_()
        set_peer_rating(page, base_url, path, None)


def exercise_filtered_viewer_paging(page: Any, base_url: str) -> list[str]:
    """Keep a rated photo in the visit and continue into a previously unloaded page."""
    page.set_viewport_size({"width": 660, "height": 520})
    open_filtered_anchor(page, base_url, "/metrics/item_0792.jpg")
    grid = page.locator(".gallery-grid")
    grid.evaluate("el => el.scrollTop = 0")
    rated = "/metrics/item_0295.jpg"
    cell = grid.locator('.gallery-cell[id$="item_0295.jpg"]')
    cell.locator('img[data-thumbnail-reveal="decoded"]').wait_for()
    cell.dblclick()
    visited: list[str] = []

    def check_image(path: str) -> None:
        photo = page.locator(f'img[data-viewer-image="full"][data-current-path="{path}"]')
        photo.wait_for()
        if not photo.evaluate("""img => img.complete && img.naturalWidth && getComputedStyle(img).opacity === '1'
            && img.alt === 'Image viewer: ' + img.dataset.currentPath.slice(1)"""):
            raise SmokeFailure(f"Viewer lost the image or its gallery path: {path}")
        visited.append(path)

    try:
        check_image(rated)
        with page.expect_response(lambda response: response.request.method == "PATCH"):
            page.keyboard.press("5")
        grid.locator('.gallery-cell[id$="item_0291.jpg"]').wait_for(state="attached")
        for index in (294, 295, 294, 293, 292, 291, 290):
            if index == 290:
                # Prepend 291 earlier matches without fetching the unused tail.
                page.locator('[data-grid-loaded-count="1291"]').wait_for(state="attached")
            page.keyboard.press("ArrowRight" if index == 295 else "ArrowLeft")
            check_image(f"/metrics/item_{index:04d}.jpg")
        page.keyboard.press("Escape")
        _wait_for_focused_selection(page, visited[-1])
        return visited
    finally:
        page.goto("about:blank")
        set_peer_rating(page, base_url, rated, None)


def _jump_after_select_all(context: Any, base_url: str) -> dict[str, Any]:
    """Dismissing the partial-selection status resizes the grid during Ctrl+End."""
    page = context.new_page()
    path = "/metrics/item_0999.jpg"
    held: list[Any] = []
    writes: list[str] = []

    def hold_target(route: Any) -> None:
        if parse_qs(urlsplit(route.request.url).query).get("path") == [path]:
            held.append(route)
        else:
            route.continue_()

    def prevent_write(route: Any) -> None:
        if route.request.method == "PATCH":
            writes.append(route.request.url)
            route.abort()
        else:
            route.continue_()

    try:
        page.set_viewport_size({"width": 1366, "height": 768})
        page.route("**/thumb?*", hold_target)
        page.route("**/item?*", prevent_write)
        page.goto(f"{base_url}?sort=builtin%3Aname%3Aasc#/metrics", wait_until="domcontentloaded")
        grid = page.get_by_role("grid", name="Gallery")
        first = grid.locator(".gallery-cell").first
        first.locator('img[data-thumbnail-reveal="decoded"]').wait_for()
        first.click()
        page.keyboard.press("Control+a")
        page.get_by_role("button", name="Dismiss selection status").wait_for()
        grid.evaluate("""(grid, path) => {
          const jump = window.partialJump = { pending: 0, ready: 0 };
          function paint() {
            const cell = grid.querySelector('[aria-selected=true]');
            const img = cell?.querySelector('img');
            const card = cell?.querySelector('.thumb-card');
            const rect = card?.getBoundingClientRect(), view = grid.getBoundingClientRect();
            if (!cell || cell !== document.activeElement || decodeURIComponent(cell.id.slice(5)) !== path ||
                !(rect?.bottom > view.top && rect?.top < view.bottom)) {
              jump.failure = { selection: cell?.id, focus: document.activeElement.id, top: grid.scrollTop };
            } else if (!jump.ready && card.ariaBusy === 'true') {
              jump.pending++;
            } else if (img?.complete && img.currentSrc && img.naturalWidth && getComputedStyle(img).opacity === '1'
                && img.alt === path.split('/').pop() && img.dataset.thumbnailReveal === 'decoded') {
              jump.ready++;
            } else jump.failure = { path, busy: card.ariaBusy, image: img?.alt };
            if (!jump.failure && jump.ready < 3) requestAnimationFrame(paint);
          }
          grid.addEventListener('keydown', event => {
            if (event.key === 'End') requestAnimationFrame(paint);
          }, true);
        }""", path)
        page.keyboard.press("Control+End")
        page.wait_for_function("partialJump.failure || partialJump.pending >= 3 || partialJump.ready")
        if not held or page.evaluate("partialJump.failure"):
            raise SmokeFailure(f"Ctrl+End lost its target before decode: {page.evaluate('partialJump')}")
        page.keyboard.press("5")
        held.pop().continue_()
        page.wait_for_function("partialJump.failure || partialJump.ready >= 3")
        jump = page.evaluate("partialJump")
        if jump.get("failure"):
            raise SmokeFailure(f"Ctrl+End lost the decoded selection: {jump}")
        _wait_for_focused_selection(page, path)
        page.locator(f'[data-inspector-presented-path="{path}"]').wait_for()
        grid.evaluate("grid => { document.activeElement.blur(); grid.scrollTop = 0 }")
        grid.locator(f'[id="cell-{quote(path, safe="")}"]').wait_for(state="detached")
        page.keyboard.press("4")
        page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
        if writes:
            raise SmokeFailure(f"Rated an unseen keyboard destination: {writes!r}")
        return jump
    finally:
        page.close()


def _rate_after_scroll(page: Any, grid: Any) -> str:
    """The visible tab stop is the edit target, even while its Inspector is cold."""
    # A fake boot epoch triggers restart recovery and a reload of the unmodified fixture.
    watermark = page.request.get(urljoin(page.url, "sync/state")).json()["durable_watermark"]
    grid.evaluate("""grid => {
      document.activeElement.blur();
      grid.scrollTop += grid.clientHeight * 6;
    }""")
    target = page.wait_for_function("""() => {
      const grid = document.querySelector('.gallery-grid');
      const cell = grid.querySelector('[role=gridcell][tabindex="0"]');
      const img = cell?.querySelector('img[data-thumbnail-reveal="decoded"]');
      const box = img?.getBoundingClientRect();
      const view = grid.getBoundingClientRect();
      return img?.naturalWidth && box.bottom > view.top && box.top < view.bottom
        && document.activeElement === document.body && decodeURIComponent(cell.id.slice(5));
    }""").json_value()
    held: list[Any] = []

    def hold_detail(route: Any) -> None:
        held.append(route)

    def capture_rating(route: Any) -> None:
        if route.request.method != "PATCH":
            route.continue_()
            return
        data = route.request.post_data_json
        route.fulfill(json={
            "sidecar": {"version": data["base_version"] + 1, "star": data["set_star"], "notes": "", "tags": []},
            "persistence": "saved", "mutation_id": "shortcut",
            "durable_watermark": watermark,
        })

    page.route("**/item/detail?*", hold_detail)
    page.route("**/item?*", capture_rating)
    try:
        page.keyboard.press("Space")
        _wait_for_focused_selection(page, target)
        page.locator('[data-inspector-transitioning="true"]').wait_for()
        with page.expect_response(lambda response: response.request.method == "PATCH") as sent:
            page.keyboard.press("3")
        request = sent.value.request
        path = parse_qs(urlsplit(request.url).query)["path"][0]
        if not held or path != target or request.post_data_json.get("set_star") != 3:
            raise SmokeFailure(f"Keyboard rating did not follow the visible selection: {target=}, {path=}, {len(held)=}")
    finally:
        for route in held:
            route.continue_()
        page.unroute("**/item?*", capture_rating)
        page.unroute("**/item/detail?*", hold_detail)
    panel = page.locator(f'[data-inspector-presented-path="{target}"]')
    panel.locator('.rating-slot [aria-pressed="true"][aria-label="3 stars"]').wait_for()
    return target


def _open_shared_image(page: Any, base_url: str) -> list[tuple[int, int, str | None]]:
    linked, adjacent = "/metrics/item_1583.jpg", "/metrics/item_1584.jpg"
    windows: list[tuple[int, int, str | None]] = []
    pending: list[Any] = []

    def hold_prefix(route: Any) -> None:
        body = route.request.post_data_json
        windows.append((body["offset"], body["limit"], body.get("anchor_path")))
        if body["limit"] == 585:
            pending.append(route)
        else:
            route.continue_()

    def release_prefix() -> None:
        if len(pending) != 1:
            raise SmokeFailure(f"Expected one early page: {windows}")
        route = pending.pop()
        route.fulfill(response=route.fetch())

    page.route("**/folders/query", hold_prefix)
    try:
        page.goto(f"{base_url.rstrip('/')}/?sort=builtin%3Aname%3Aasc#!{linked}", wait_until="domcontentloaded")
        _navigate_and_close(page, linked, adjacent, "ArrowRight", release_prefix)
    finally:
        for route in pending:
            route.continue_()
        page.unroute("**/folders/query", hold_prefix)
    if windows != [(0, 1000, linked), (0, 585, None)]:
        raise SmokeFailure(f"Unexpected shared image windows: {windows}")
    return windows


_RECORD_SINGLE_SORT = """(button, path) => {
  const grid = document.querySelector('[role="grid"][aria-label="Gallery"]');
  const check = window.singleSort = { frames: 0, held: 0, ready: false };
  const pixel = img => {
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.drawImage(img, 0, 0, 1, 1);
    return String(ctx.getImageData(0, 0, 1, 1).data);
  };
  const initialPixel = pixel(grid.querySelector('[aria-selected="true"] img'));
  const record = () => {
    const cell = grid.querySelector('[role="gridcell"][aria-selected="true"][id]');
    const img = cell?.querySelector('img');
    const box = cell?.getBoundingClientRect();
    const view = grid.getBoundingClientRect();
    const range = document.querySelector('[data-gallery-range] [role=status]')?.textContent;
    check.frames++;
    if (!cell || decodeURIComponent(cell.id.slice(5)) !== path ||
        box.bottom <= view.top || box.top >= view.bottom ||
        !img?.currentSrc || !img.complete || !img.naturalWidth || getComputedStyle(img).opacity !== '1' ||
        pixel(img) !== initialPixel || getComputedStyle(img).transform !== 'none') {
      check.failure = { frame: check.frames, cell: cell?.id, scroll: grid.scrollTop, range };
      return;
    }
    if (grid.ariaDisabled === 'true' && !range && grid.scrollTop === 0) check.held++;
    check.ready = grid.ariaDisabled !== 'true' && grid.scrollTop > 0 &&
      grid.dataset.gridLoadedCount === '1000' && range?.endsWith('586–' + (1585).toLocaleString());
    if (!check.ready) requestAnimationFrame(record);
  };
  button.addEventListener('click', () => requestAnimationFrame(record), { capture: true, once: true });
}"""


def _reorder_selected_image(page: Any, path: str) -> dict[str, Any]:
    """Move one selected photo from first to last without promoting the wrong page."""
    requests: list[tuple[str, int, int, str | None]] = []
    pending: list[Any] = []

    def hold_ascending(route: Any) -> None:
        body = route.request.post_data_json
        direction = body["sort"]["dir"]
        requests.append((direction, body["offset"], body["limit"], body.get("anchor_path")))
        if direction == "asc" and len(requests) == 2:
            pending.append(route)
        else:
            route.continue_()

    flip = page.get_by_role("button", name="Toggle sort direction")
    page.route("**/folders/query", hold_ascending)
    try:
        flip.click()
        page.wait_for_function("""path => {
          const grid = document.querySelector('[role="grid"][data-grid-loaded-count="1000"]');
          const first = grid?.querySelector('[role="gridcell"][id]');
          return grid?.scrollTop === 0 && first?.ariaSelected === 'true'
            && decodeURIComponent(first.id.slice(5)) === path && first.querySelector('img')?.naturalWidth;
        }""", arg=path)
        flip.evaluate(_RECORD_SINGLE_SORT, path)
        with page.expect_request(lambda r: r.url.endswith("/folders/query")):
            flip.click()
        page.wait_for_function("() => singleSort.held >= 3 || singleSort.failure")
        if pending:
            pending.pop().continue_()
        page.wait_for_function("() => singleSort.ready || singleSort.failure")
        frames = page.evaluate("window.singleSort")
        if frames.get("failure") or requests != [("desc", 0, 1000, path), ("asc", 0, 1000, path)]:
            raise SmokeFailure(f"Single-photo reorder lost its destination: {frames}, requests={requests}")

        # The first loaded photo still has a neighbor in the full order.
        edge = "/metrics/item_0585.jpg"
        page.locator('[role="grid"]').evaluate("grid => grid.scrollTop = 0")
        page.locator(f'[id="cell-{quote(edge, safe="")}"]').dblclick()
        _navigate_and_close(page, edge, "/metrics/item_0584.jpg", "ArrowLeft")
    finally:
        for route in pending:
            route.continue_()
        page.unroute("**/folders/query", hold_ascending)
    if requests[2:] != [("asc", 0, 585, None)]:
        raise SmokeFailure(f"Unexpected page lookup at viewer boundary: {requests[2:]}")
    return frames


def _retry_reorder(page: Any, path: str) -> int:
    # Simulate the two failures in fetch, leaving unrelated errors and the
    # browser's console untouched. The manual retry uses the real endpoint.
    page.evaluate("""path => {
      const probe = window.retryProbe = { fetch: window.fetch, failures: 0 };
      window.fetch = async (...args) => {
        const [input, init] = args;
        const url = input instanceof Request ? input.url : input;
        if (new URL(url, location.href).pathname === '/folders/query') {
          const body = input instanceof Request ? await input.clone().json() : JSON.parse(init.body);
          if (body.anchor_path === path && body.sort.dir === 'desc' && probe.failures < 2) {
            probe.failures++;
            return new Response(JSON.stringify({ detail: 'Forced reorder failure' }), {
              status: 503, headers: { 'content-type': 'application/json' },
            });
          }
        }
        return probe.fetch.call(window, ...args);
      };
    }""", path)
    retry = page.get_by_role("grid").get_by_role("button", name="Retry", exact=True)
    try:
        page.get_by_role("button", name="Toggle sort direction").click()
        retry.wait_for()
    finally:
        failures = page.evaluate("""() => {
          const probe = window.retryProbe;
          window.fetch = probe.fetch;
          delete window.retryProbe;
          return probe.failures;
        }""")
    if failures != 2:
        raise SmokeFailure(f"Unexpected failed reorder requests: {failures}")
    retry.press("Enter")
    _wait_for_focused_selection(page, path)
    return failures


def _preview_another_image(page: Any, grid: Any, picks: list[str]) -> int:
    """An inspection can move keyboard focus independently of numbered picks."""
    viewport = page.viewport_size
    path = "/metrics/item_0002.jpg"
    page.set_viewport_size({"width": 790, "height": 540})
    page.get_by_role("button", name="Select", exact=True).click()
    cell = grid.locator(f'[id="cell-{quote(path, safe="")}"]')
    cell.locator('img[data-thumbnail-reveal="decoded"]').wait_for()
    frames = 0
    for open_preview in (lambda: cell.press("Enter"), cell.locator(".grid-item-preview-hotspot").click):
        open_preview()
        page.locator(f'img[data-viewer-image="full"][data-current-path="{path}"]').wait_for()
        page.evaluate(_RECORD_VIEWER_EXIT, {"path": path, "picks": picks})
        page.keyboard.press("Escape")
        page.wait_for_function("() => viewerExit.ready || viewerExit.failure")
        result = page.evaluate("viewerExit")
        if result.get("failure"):
            raise SmokeFailure(f"Previewing another image lost the ordered selection or focus: {result!r}")
        frames += result["frames"]
    page.get_by_role("button", name="Done", exact=True).click()
    page.set_viewport_size(viewport)
    return frames


def exercise_off_page_selection(page: Any, base_url: str) -> dict[str, Any]:
    page.goto(f"{base_url.rstrip('/')}/?sort=metric%3Aasc%3Aquality_score", wait_until="domcontentloaded")
    grid = page.locator('[role="grid"][data-grid-presentation-phase="steady"][data-grid-loaded-count="1000"]')
    grid.wait_for(state="visible")
    paths = [f"/metrics/item_{index:04d}.jpg" for index in (1, 0, 1584)]

    def select(index: int) -> None:
        cell = grid.locator(f'[id="cell-{quote(paths[index], safe="")}"]')
        cell.click(modifiers=["Control"] if index else [])

    comparison_frames = _select_loaded_images(page, grid)
    select(0)
    select(1)
    page.get_by_role("button", name="Compare selection", exact=True).wait_for()
    preview = _preview_another_image(page, grid, paths[:2])
    frames = _sort_off_page(page, paths[:2], paths[2])
    select(2)
    with page.expect_download() as event:
        page.get_by_role("button", name="Export PNG", exact=True).click()
    with Image.open(event.value.path()) as png:
        png.load()
        exported = json.loads(png.info["lenslet:comparison"])["paths"]
    if exported != paths:
        raise SmokeFailure(f"Exported a partial or reordered selection: {exported!r}")

    page.get_by_role("button", name="Compare selection", exact=True).click()
    _wait_for_pair(page, paths[:2])
    page.get_by_role("button", name="Next pair", exact=True).click()
    _wait_for_pair(page, paths[1:])
    page.reload(wait_until="domcontentloaded")
    _wait_for_pair(page, paths[1:])
    cleared = _clear_from_toolbar(page, grid)
    rated = _rate_after_scroll(page, grid)
    shared_windows = _open_shared_image(page, base_url)
    single_sort = _reorder_selected_image(page, paths[2])
    return {
        "rapid_comparison_frames": comparison_frames,
        "preview_return": preview,
        "sort": frames,
        "exported": exported,
        "reloaded_pair": paths[1:],
        "cleared": cleared,
        "shortcut_target": rated,
        "jump_after_select_all": _jump_after_select_all(page.context, base_url),
        "shared_windows": shared_windows,
        "single_sort": single_sort,
        "recovered_failures": _retry_reorder(page, "/metrics/item_0584.jpg"),
    }
