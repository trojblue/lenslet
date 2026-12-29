"""Verify that collapsing the sidebars fills the first enlarged gallery frame."""

from __future__ import annotations

from typing import Any
from urllib.parse import parse_qs, unquote, urlsplit

from scripts.smoke_harness import SmokeFailure


_SELECTED_CELL = '[role="gridcell"][aria-selected="true"][tabindex="0"]'
_PICKER_FOCUS = '[role="gridcell"][aria-selected="false"][tabindex="0"]:focus-visible'
_WATCH_RESIZE = """(selector) => {
  const grid = document.querySelector('[role="grid"]');
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  const sample = (phase) => {
    const row = grid.querySelector('[role="row"]');
    const cells = Array.from(grid.querySelectorAll(selector || '[role="gridcell"][id]')).slice(0, 4);
    const images = cells.map(cell => {
      const image = cell.querySelector('img');
      if (!image?.complete || !image.naturalWidth || !image.currentSrc ||
          image.dataset.thumbnailReveal !== 'decoded' || getComputedStyle(image).opacity !== '1') {
        return null;
      }
      if (selector) {
        const bounds = grid.getBoundingClientRect();
        const photo = cell.querySelector('.gallery-media').getBoundingClientRect();
        if (photo.height < 1 || photo.top < bounds.top - 1 || photo.bottom > bounds.bottom + 1) return null;
      }
      context.clearRect(0, 0, 1, 1);
      context.drawImage(image, 0, 0, 1, 1);
      return {
        id: cell.id, src: image.currentSrc, width: image.naturalWidth,
        pixel: Array.from(context.getImageData(0, 0, 1, 1).data),
      };
    });
    const active = document.activeElement;
    const control = cells[0]?.contains(active) && active.matches('button:focus-visible')
        && getComputedStyle(active).visibility === 'visible'
      ? active.getAttribute('aria-label') : null;
    return {
      phase, images, control, width: grid.clientWidth, top: grid.scrollTop, columns: row?.children.length || 0,
      gap: row?.lastElementChild
        ? row.getBoundingClientRect().right - row.lastElementChild.getBoundingClientRect().right
        : null,
    };
  };

  const initial = sample('initial');
  if (initial.images.length !== (selector ? 1 : 4) || initial.images.includes(null)) return false;
  const frames = window.__lensletResizeFrames = [initial];
  // A resize rAF precedes ResizeObserver delivery. Register after the app's
  // observer so the first sample sees the layout about to be painted.
  const observer = new ResizeObserver(() => {
    if (grid.clientWidth === initial.width) return;
    observer.disconnect();
    frames.push(sample('resize'));
    requestAnimationFrame(() => {
      frames.push(sample('next'));
      requestAnimationFrame(() => frames.push(sample('settled')));
    });
  });
  observer.observe(grid);
  return true;
}"""


_WATCH_VIEWER = """(button) => {
  const sample = () => {
    const image = document.querySelector('img[data-viewer-image="full"]');
    if (!image?.complete || !image.naturalWidth || !image.currentSrc ||
        getComputedStyle(image).opacity !== '1' || !image.getClientRects().length) return null;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0, 1, 1);
    const layout = document.querySelector('[data-effective-left-width]').dataset;
    return {
      ...button && { left: +layout.effectiveLeftWidth, right: +layout.effectiveRightWidth },
      path: image.dataset.currentPath, src: image.currentSrc, width: image.naturalWidth,
      pixel: Array.from(context.getImageData(0, 0, 1, 1).data),
    };
  };
  const initial = sample();
  if (!initial) return false;
  const frames = window.__lensletViewerFrames = [initial];
  (button || window).addEventListener(button ? 'click' : 'resize', () => {
    requestAnimationFrame(function capture() {
      frames.push(sample());
      if (frames.length < 4) requestAnimationFrame(capture);
    });
  }, { once: true, capture: true });
  return true;
}"""


def _rotate_with_viewer(browser: Any, base_url: str, timeout_ms: float) -> list[dict[str, Any]]:
    # Mobile Chromium can report transient viewport sizes during rotation,
    # triggering an update loop in the gallery beneath the open viewer.
    context = browser.new_context(viewport={"width": 1366, "height": 768}, is_mobile=True, has_touch=True)
    try:
        page = context.new_page()
        page.set_default_timeout(timeout_ms)
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(base_url, wait_until="domcontentloaded")
        page.locator('[role="gridcell"][id^="cell-"] [data-media-state]').first.dblclick()
        page.wait_for_function(_WATCH_VIEWER)
        page.set_viewport_size({"width": 390, "height": 845})
        page.wait_for_function("window.__lensletViewerFrames.length === 4")
        frames = page.evaluate("window.__lensletViewerFrames")
        if errors or any(frame != frames[0] for frame in frames):
            raise SmokeFailure(f"Mobile rotation lost the open image: {errors}, {frames}")
        page.keyboard.press("Escape")
        page.locator('img[data-viewer-image="full"]').wait_for(state="detached")
        page.locator('[role="gridcell"][aria-selected="true"]').first.wait_for()
        return frames
    finally:
        context.close()


def _split_desktop(browser: Any, base_url: str, timeout_ms: float) -> list[dict[str, Any]]:
    """An automatic folder pane makes room for the Inspector. Pinning both is an explicit choice."""
    context = browser.new_context(viewport={"width": 901, "height": 670})
    try:
        page = context.new_page()
        page.set_default_timeout(timeout_ms)
        page.goto(base_url, wait_until="domcontentloaded")
        page.locator('[role="gridcell"][id^="cell-"] [data-media-state]').first.dblclick()
        toggle = page.locator('button[aria-controls="sidebar-right"]')
        page.wait_for_function(_WATCH_VIEWER, arg=toggle.element_handle())
        toggle.click()
        page.wait_for_function("window.__lensletViewerFrames.length === 4")
        frames = page.evaluate("window.__lensletViewerFrames")
        expected = {**frames[0], "left": 48, "right": 280}
        if frames[0]["left"] != 260 or any(frame != expected for frame in frames[1:]):
            raise SmokeFailure(f"Opening the Inspector squeezed or changed the photo: {frames}")
        page.locator('button[aria-controls="sidebar-left"]').click()
        page.reload(wait_until="domcontentloaded")
        page.locator('img[data-viewer-image="full"]').wait_for()
        page.locator('[data-effective-left-width="260"][data-effective-right-width="280"]').wait_for()
        return frames
    finally:
        context.close()


def _dismiss_temporary_inspector(page: Any) -> None:
    shell = page.locator("main[data-browse-shell]")
    selection = shell.get_attribute("data-selected-paths")
    page.set_viewport_size({"width": 640, "height": 420})
    toggle = page.locator('button[aria-controls="sidebar-right"]')
    panel = page.get_by_role("dialog", name="Inspector")
    focused = "el => document.hasFocus() && document.activeElement === el"
    for source in ("heading", "tags"):
        toggle.click()
        if source == "heading":
            # Clicking plain text moves focus outside the dialog subtree.
            panel.get_by_role("heading", name="Inspector").click()
        else:
            tags = panel.get_by_label("Tags for selected items", exact=True)
            tags.press("Tab")
            if not panel.get_by_role("button", name="Basics", exact=True).evaluate(focused):
                raise SmokeFailure("Tab after Tags did not reach Basics")
            page.keyboard.press("Shift+Tab")
            if not tags.evaluate(focused):
                raise SmokeFailure("Shift+Tab did not return to Tags")
            # A pair ends with the metadata comparison. Its last action
            # depends on which fields the two photos have in common.
            last = panel.locator('button:enabled:visible, input:enabled:visible, textarea:enabled:visible').last
            last.press("Tab")
            if not toggle.evaluate(focused):
                raise SmokeFailure("Tab from the last action did not reach the Inspector button")
            page.keyboard.press("Shift+Tab")
            if not last.evaluate(focused):
                raise SmokeFailure("Shift+Tab did not return to the last Inspector action")
            page.keyboard.press("Tab")
        page.keyboard.press("Escape")
        panel.wait_for(state="hidden")
        if not toggle.evaluate(focused) or shell.get_attribute("data-selected-paths") != selection:
            raise SmokeFailure(f"Escape from {source} lost focus or changed the gallery selection")


def _dismiss_docked_panels(page: Any) -> None:
    # A shortcut can hide the button or tree item that has focus. Leaving
    # focus on the document would let the next digit rate the selected photo.
    for side, control, shortcut in (
        ("right", page.get_by_role("button", name="3 stars", exact=True), "ControlOrMeta+Alt+b"),
        ("left", page.get_by_role("treeitem").first, "ControlOrMeta+b"),
    ):
        toggle = page.locator(f'button[aria-controls="sidebar-{side}"]')
        toggle.press("Enter")
        control.press(shortcut)
        if not toggle.evaluate("el => el.matches(':focus-visible') && el.ariaExpanded === 'false'"):
            raise SmokeFailure(f"{shortcut} lost keyboard focus instead of returning it to the {side} opener")


def _resize_focused_inspector(page: Any) -> None:
    # A lost Space or Enter would act on the selected photo behind the pane.
    toggle = page.locator('button[aria-controls="sidebar-right"]')
    toggle.press("Enter")
    page.get_by_role("button", name="3 stars", exact=True).press("Tab")
    page.wait_for_function("""() => {
      const preview = document.querySelector('.inspector-preview-image');
      return preview?.complete && preview.naturalWidth && document.activeElement.ariaLabel === '4 stars';
    }""")
    for width, height in ((639, 634), (684, 560), (684, 559)):
        page.evaluate("""() => {
          const star = document.activeElement;
          const pressed = star.ariaPressed;
          const src = document.querySelector('.inspector-preview-image').currentSrc;
          const frames = window.inspectorFocus = [];
          function sample() {
            const photo = document.querySelector('.inspector-preview-image');
            const inView = star.getBoundingClientRect();
            frames.push(star.matches(':focus-visible:enabled') && star.ariaPressed === pressed
              && inView.width > 0 && inView.top >= 0 && inView.bottom <= innerHeight
              && photo?.currentSrc === src && photo.complete && photo.naturalWidth > 0);
            if (frames.length < 4) requestAnimationFrame(sample);
          }
          window.addEventListener('resize', () => requestAnimationFrame(sample), {once: true});
        }""")
        page.set_viewport_size({"width": width, "height": height})
        page.wait_for_function("inspectorFocus.length === 4")
        if not all(page.evaluate("inspectorFocus")):
            raise SmokeFailure(f"Inspector lost the focused rating or selected preview at {width} × {height}")
    page.keyboard.press("Tab")
    if page.evaluate("document.activeElement.ariaLabel") != "5 stars":
        raise SmokeFailure("Tab left the star controls after resizing the Inspector")
    page.keyboard.press("Escape")
    if not toggle.evaluate("el => el === document.activeElement"):
        raise SmokeFailure("Escape after resize did not return focus to the Inspector button")


def _dock_inspector(browser: Any, base_url: str, timeout_ms: float, *, pair: bool = False) -> list[dict[str, Any]]:
    # The third photo goes from the second row to the third, below the fold.
    # Keep its decoded pixels in view and undo the scroll on return.
    context = browser.new_context(viewport={"width": 704, "height": 665})
    try:
        page = context.new_page()
        page.set_default_timeout(timeout_ms)
        page.goto(base_url, wait_until="domcontentloaded")
        photos = page.locator('[role="gridcell"][id] .gallery-media')
        photos.nth(2).click()
        if pair:
            photos.nth(3).click(modifiers=["ControlOrMeta"])
        frames: list[dict[str, Any]] = []
        for action in ("Open inspector", "Hide inspector"):
            page.wait_for_function(_WATCH_RESIZE, arg=_SELECTED_CELL)
            page.get_by_role("button", name=action, exact=True).click()
            page.wait_for_function("window.__lensletResizeFrames.length === 4")
            frames.extend(page.evaluate("window.__lensletResizeFrames"))
            if pair and action == "Open inspector":
                # The selected photos previously moved entirely below the fold.
                # Esc followed by Enter would open an unrelated, unselected one.
                page.get_by_role("button", name="Compare selection").click()
                page.locator('[data-compare-image="b"]').wait_for()
                page.keyboard.press("Escape")
                page.wait_for_function(
                    "id => document.activeElement.id === id",
                    arg=frames[0]["images"][0]["id"],
                )
        if pair:
            _dismiss_temporary_inspector(page)
        else:
            _dismiss_docked_panels(page)
            _resize_focused_inspector(page)
    finally:
        context.close()
    first, opened, closed = frames[0], frames[1], frames[-1]
    if opened["width"] >= first["width"] or opened["top"] <= first["top"]:
        raise SmokeFailure(f"Inspector did not trigger gallery reflow: {frames}")
    if closed["width"] != first["width"] or abs(closed["top"] - first["top"]) > 1:
        raise SmokeFailure(f"Gallery position drifted after closing Inspector: {frames}")
    if any(frame["images"] != first["images"] for frame in frames):
        raise SmokeFailure(f"Selected photo left the visible gallery during reflow: {frames}")
    return frames


def _regroup_cell_controls(page: Any) -> list[dict[str, Any]]:
    # The third photo changes rows in both directions. Enter on the actions
    # button must open its menu even though the original button was removed.
    photo = page.locator('[role="gridcell"][id]').nth(2)
    photo.click()
    samples: list[dict[str, Any]] = []
    for selector, width, height in (("[data-grid-action]", 1093, 614), (".grid-item-preview-hotspot", 911, 512)):
        label = photo.locator(selector).get_attribute("aria-label")
        page.keyboard.press("Tab")
        page.wait_for_function(_WATCH_RESIZE, arg=_SELECTED_CELL)
        page.set_viewport_size({"width": width, "height": height})
        page.wait_for_function("window.__lensletResizeFrames.length === 4")
        frames = page.evaluate("window.__lensletResizeFrames")
        if frames[0]["columns"] == frames[-1]["columns"]:
            raise SmokeFailure(f"Focused photo did not change rows: {frames}")
        if not label or any(f["control"] != label or f["images"] != frames[0]["images"] for f in frames):
            raise SmokeFailure(f"Gallery reflow lost the focused control {label}: {frames}")
        samples.extend(frames)
        if selector == "[data-grid-action]":
            page.keyboard.press("Enter")
            menu = page.get_by_role("menu", name="Image actions")
            menu.wait_for()
            page.keyboard.press("Escape")
            menu.wait_for(state="hidden")
    return samples


def exercise_picker_resize(
    browser: Any, base_url: str, timeout_ms: float, *, paged: bool = False,
) -> list[dict[str, Any]]:
    """Keep an unpicked keyboard target through three, two and one column layouts."""
    page = browser.new_page(viewport={"width": 900, "height": 640})
    try:
        page.set_default_timeout(timeout_ms)
        page.add_init_script("Object.assign(localStorage, {viewMode: 'grid', gridItemSize: '260'})")
        page.goto(base_url, wait_until="domcontentloaded")
        page.get_by_role("button", name="Select", exact=True).click()
        cells = page.locator(".gallery-cell")
        cells.first.locator('img[data-thumbnail-reveal="decoded"]').wait_for()
        if paged:
            # At this depth the old pixel offset would request unrelated rows.
            page.locator(".gallery-grid").evaluate("grid => grid.scrollTop = grid.scrollHeight / 2")
            page.wait_for_function("Number(document.querySelector('.gallery-grid [aria-rowindex]')?.ariaRowIndex) > 100")
        active = page.locator('.gallery-cell[tabindex="0"]')
        active.locator('img[data-thumbnail-reveal="decoded"]').wait_for()
        first = active.get_attribute("id")
        active.press("Space")
        for _ in range(3):
            page.keyboard.press("ArrowRight")
        mounted = set(cells.evaluate_all("cells => cells.map(c => decodeURIComponent(c.id.slice(5)))"))
        requested: set[str] = set()

        def record_request(request: Any) -> None:
            url = urlsplit(request.url)
            if url.path == "/thumb":
                requested.update(parse_qs(url.query).get("path", []))

        page.on("request", record_request)
        frames = []
        for width, columns in ((480, 2), (360, 1)):
            page.wait_for_function(_WATCH_RESIZE, arg=_PICKER_FOCUS)
            page.set_viewport_size({"width": width, "height": 640})
            page.wait_for_function("window.__lensletResizeFrames.length === 4")
            initial, *resized = page.evaluate("window.__lensletResizeFrames")
            if initial["columns"] != columns + 1 or any(f["columns"] != columns for f in resized):
                raise SmokeFailure(f"Unexpected density at {width}px: {initial}, {resized}")
            frames.extend([initial, *resized])
        if unexpected := requested - mounted:
            raise SmokeFailure(f"Narrowing the grid requested unrelated thumbnails: {sorted(unexpected)}")
        if frames[-1]["top"] <= frames[0]["top"] or any(frame["images"] != frames[0]["images"] for frame in frames):
            raise SmokeFailure(f"Resizing lost the focused photo in Select mode: {frames}")
        page.keyboard.press("Space")
        picks = page.locator("[data-browse-shell]").evaluate("e => JSON.parse(e.dataset.selectedPaths)")
        if picks != [unquote(cell[5:]) for cell in (first, frames[0]["images"][0]["id"])]:
            raise SmokeFailure(f"Space toggled the wrong photo after resizing: {picks}")
        return frames
    finally:
        page.close()


_WATCH_ENLARGEMENT = """() => {
  const result = window.thumbResize = {small: 0, large: 0};
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d', {willReadFrequently: true});
  function sample() {
    const cell = document.querySelector('.gallery-cell');
    const img = cell?.querySelector('img[data-thumbnail-reveal="decoded"]');
    const edge = img && Math.min(img.naturalWidth, img.naturalHeight);
    if (!img?.complete || !edge || img.alt !== 'sample_011.jpg' ||
        getComputedStyle(img).opacity !== '1' || img.getBoundingClientRect().width < 1 ||
        cell.querySelector('.thumb-filename')?.getAttribute('aria-label') !== img.alt ||
        cell.querySelector('.thumb-dimensions')?.textContent !== '1152 × 768') {
      result.failure = 'The first photo or its caption disappeared while resizing';
      return;
    }
    ctx.drawImage(img, 0, 0, 1, 1);
    const pixel = ctx.getImageData(0, 0, 1, 1).data;
    if ([164, 127, 100].some((value, i) => Math.abs(value - pixel[i]) > 12)) {
      result.failure = 'An unrelated photo replaced the first image';
    } else if (edge === 256 && !result.large) result.small++;
    else if (edge === 384) result.large++;
    else result.failure = 'Unexpected size or downgrade to ' + edge;
    if (!result.failure) requestAnimationFrame(sample);
  }
  sample();
}"""


def exercise_thumbnail_resize(browser: Any, base_url: str, timeout_ms: float) -> dict[str, Any]:
    """Run first so the larger fixture has no warm standard rendition."""
    with browser.new_page(viewport={"width": 1100, "height": 660}) as page:
        page.set_default_timeout(timeout_ms)
        page.add_init_script("""
            Object.assign(localStorage, {leftOpen:'0',rightOpen:'0',viewMode:'grid',gridItemSize:'160'})
        """)
        page.goto(f"{base_url.rstrip('/')}/?q=sample_011.jpg", wait_until="domcontentloaded")
        page.locator('.gallery-cell img[data-thumbnail-reveal="decoded"]').first.wait_for()
        page.evaluate(_WATCH_ENLARGEMENT)
        slider = page.get_by_role("slider", name="Thumbnail size")

        def resize(value: int) -> None:
            slider.evaluate("""(input,value) => {
              Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value);
              input.dispatchEvent(new Event('input',{bubbles:true}));
            }""", value)

        held: list[Any] = []
        path = "**/thumb?*sample_011.jpg*"
        page.route(path, lambda route: held.append(route), times=1)
        with page.expect_request(path):
            resize(500)
        page.wait_for_function("thumbResize.failure || thumbResize.small >= 4")
        held.pop().continue_()
        page.wait_for_function("thumbResize.failure || thumbResize.large >= 4")
        resize(160)
        page.wait_for_function("thumbResize.failure || thumbResize.large >= 12")
        result = page.evaluate("thumbResize")
        if result.get("failure") or result["small"] < 4:
            raise SmokeFailure(f"Thumbnail sizing lost the displayed image {result!r}")
        return result


def exercise_grid_resize(browser: Any, base_url: str, timeout_ms: float) -> dict[str, Any]:
    # CSS viewport sizes of a 1366 × 768 window at 125% and 150% page zoom.
    # The narrower window has a wider gallery as both docked panels disappear.
    context = browser.new_context(viewport={"width": 1093, "height": 614})
    try:
        page = context.new_page()
        page.set_default_timeout(timeout_ms)
        # Pin the two-to-four-column case independently of fresh layout defaults.
        page.add_init_script("""
          localStorage.setItem('leftOpen', '1');
          localStorage.setItem('rightOpen', '1');
          localStorage.setItem('gridItemSize', '160');
        """)
        page.goto(base_url, wait_until="domcontentloaded")
        page.wait_for_selector('[role="gridcell"][id^="cell-"]')
        page.wait_for_function(_WATCH_RESIZE)
        page.set_viewport_size({"width": 911, "height": 512})
        page.wait_for_function("window.__lensletResizeFrames.length === 4")
        initial, *frames = page.evaluate("window.__lensletResizeFrames")
        controls = _regroup_cell_controls(page)
    finally:
        context.close()

    for frame in frames:
        if (
            frame["width"] <= initial["width"]
            or frame["columns"] <= initial["columns"]
            or frame["gap"] is None
            or abs(frame["gap"]) > 1
        ):
            raise SmokeFailure(f"Gallery did not fill the {frame['phase']} frame: {frame}")
        if frame["images"] != initial["images"]:
            raise SmokeFailure(f"Decoded thumbnails changed in the {frame['phase']} frame: {frame}")
    return {
        "initial": initial,
        "frames": frames,
        "controls": controls,
        "picker": exercise_picker_resize(browser, base_url, timeout_ms),
        "inspector": _dock_inspector(browser, base_url, timeout_ms),
        "comparison": _dock_inspector(browser, base_url, timeout_ms, pair=True),
        "split_desktop": _split_desktop(browser, base_url, timeout_ms),
        "rotation": _rotate_with_viewer(browser, base_url, timeout_ms),
    }
