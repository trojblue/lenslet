"""Exercise a first visit to a folder with slow incoming thumbnail decodes."""

from __future__ import annotations

from typing import Any

from scripts.smoke_harness import SmokeFailure

_PICKS = ["/quick_02_plain.png", "/quick_00_meta.png"]
_LABELS = "Baseline\nCandidate"

# Start sampling before the click, including the first animation frame
# afterwards. Hold the real decoder even after all HTTP requests complete.
_TRACE = """() => {
  const ctx = document.createElement('canvas').getContext('2d', {willReadFrequently: true});
  const probe = window.folderSwitch = {frames: [], waiting: false, released: false};
  const decode = HTMLImageElement.prototype.decode;
  const barrier = new Promise(resolve => {
    probe.release = () => {
      HTMLImageElement.prototype.decode = decode;
      probe.released = true;
      resolve();
    };
  });
  HTMLImageElement.prototype.decode = async function() {
    await decode.call(this);
    probe.waiting = true;
    await barrier;
  };
  function sample() {
    const grid = document.querySelector('.gallery-grid');
    const box = grid?.getBoundingClientRect();
    const cells = [];
    for (const cell of grid?.querySelectorAll('.gallery-cell') || []) {
      const rect = cell.querySelector('.gallery-media').getBoundingClientRect();
      if (rect.bottom <= box.top || rect.top >= box.bottom) continue;
      const img = cell.querySelector('img');
      const name = cell.querySelector('.thumb-filename');
      const size = cell.querySelector('.thumb-dimensions');
      const visible = el => el?.checkVisibility({opacityProperty: true, visibilityProperty: true});
      const ready = visible(img) && img.dataset.thumbnailReveal === 'decoded' && img.currentSrc
        && img.complete && img.naturalWidth && getComputedStyle(img).opacity === '1';
      if (ready) ctx.drawImage(img, 0, 0, 1, 1);
      cells.push({
        path: decodeURIComponent(cell.id.slice(5)), selected: cell.ariaSelected,
        order: cell.querySelector('.grid-selection-order-badge')?.textContent,
        name: visible(name) && name.textContent, size: visible(size) && size.textContent,
        actions: cell.querySelector('[data-grid-action]')?.ariaLabel,
        zoom: cell.querySelector('button[aria-label$="in viewer"]')?.ariaLabel,
        pixel: ready ? Array.from(ctx.getImageData(0,0,1,1).data.slice(0,3)) : null,
        top: rect.top, src: img?.currentSrc, width: img?.naturalWidth,
        opacity: img && getComputedStyle(img).opacity, transform: img && getComputedStyle(img).transform
      });
    }
    return {
      cells, top: grid?.scrollTop,
      folder: document.querySelector('.tree-row[aria-selected="true"]')?.dataset.path,
      title: document.querySelector('main h1')?.textContent,
      inspector: document.querySelector('[data-inspector-panel]')?.dataset.inspectorPath,
      count: document.querySelector('.toolbar-count')?.textContent,
      picks: JSON.parse(grid.closest('[data-browse-shell]').dataset.selectedPaths),
      labels: document.querySelector('.selection-export textarea')?.value,
      selecting: document.querySelector('[data-toolbar-control="select"]')?.ariaPressed,
      selected: document.querySelector('.gallery-selection')?.textContent || null
    };
  }
  probe.before = sample();
  function capture() {
    const grid = document.querySelector('.gallery-grid');
    probe.frames.push({
      presentation: sample(), waiting: probe.waiting && !probe.released,
      released: probe.released, busy: grid?.ariaBusy === 'true', blocked: grid?.inert,
      disabled: ['selection', 'select', 'compare'].map(name => {
        const el = document.querySelector(`[data-toolbar-control="${name}"]`);
        return el?.checkVisibility({opacityProperty: true, visibilityProperty: true}) ? el.disabled : null;
      }),
    });
    if (!probe.stop) requestAnimationFrame(capture);
  }
  requestAnimationFrame(capture);
}"""


def _check_frame(frame: dict[str, Any], *, root: bool) -> None:
    names = ["quick_00_meta.png", "quick_01_meta.png"] if root else ["scope_00.jpg", "scope_01.jpg"]
    colors = [(72, 36, 120), (36, 126, 74)] if root else [(160, 64, 48), (190, 64, 88)]
    prefix = "/" if root else "/scope_a/"
    if (
        frame.get("folder") != ("/" if root else "/scope_a")
        or frame.get("title") != ("All images" if root else "scope_a")
        or frame.get("inspector") != ("" if root else prefix + names[1])
        or frame.get("count") != ("18 items" if root else "2 items")
        or frame.get("selected") != (None if root else "1 selected")
        or (frame["top"] == 0) != root
        or len(frame["cells"]) != 2
    ):
        raise SmokeFailure(f"Incomplete folder presentation {frame!r}")
    for cell, name, rgb in zip(frame["cells"], names, colors, strict=True):
        if (
            cell.get("path") != prefix + name or cell.get("name") != name
            or cell.get("size") != "48 × 32"
            or cell.get("actions") != f"Open actions for {name}"
            or cell.get("zoom") != f"Open {name} in viewer"
            or cell.get("selected") != ("true" if not root and name == names[1] else "false")
            or not cell["pixel"] or max(abs(a - b) for a, b in zip(cell["pixel"], rgb, strict=True)) > 8
        ):
            raise SmokeFailure(f"Folder change mixed thumbnail pixels, labels or actions {cell!r}")


def _open_cold_folder(page: Any, base_url: str) -> None:
    held: list[Any] = []
    page.route("**/thumb?*", lambda route: held.append(route))
    page.goto(f"{base_url.rstrip('/')}/?sort=builtin:name:asc#/scope_a", wait_until="domcontentloaded")
    first = page.locator(".gallery-cell").first
    first.click()
    if first.get_attribute("aria-selected") != "false":
        raise SmokeFailure("An undecoded thumbnail accepted a click.")
    first.press("Space")
    if first.get_attribute("aria-selected") != "false":
        raise SmokeFailure("Space selected a thumbnail before it decoded.")
    if not held:
        raise SmokeFailure("No cold thumbnail requests were observed.")
    for route in held:
        route.continue_()
    page.unroute("**/thumb?*")


def _open_pending_folder(page: Any) -> Any:
    held: list[Any] = []
    page.route("**/folders/query", lambda route: held.append(route), times=1)
    with page.expect_request("**/folders/query"):
        page.locator('.tree-row[data-path="/scope_a"] .folder-name').click()
    page.locator(".gallery-grid[inert]").wait_for(state="attached")
    if not held or held[0].request.post_data_json["path"] != "/scope_a":
        raise SmokeFailure("No pending folder request to cancel.")
    return held[0]


def _cancel_folder_change(page: Any, *, back: bool) -> int:
    """An unvisited folder must never take the current gallery's picks or viewport."""
    grid = page.locator(".gallery-grid")
    if back:
        grid.evaluate("grid => grid.scrollTop = grid.scrollHeight")
    page.wait_for_function("""() => {
      const grid = document.querySelector('.gallery-grid').getBoundingClientRect();
      const photos = [...document.querySelectorAll('.gallery-media')].filter(e => {
        const r = e.getBoundingClientRect();
        return r.bottom > grid.top && r.top < grid.bottom;
      });
      return photos.length && photos.every(e => e.querySelector('img[data-thumbnail-reveal=decoded]')?.naturalWidth);
    }""")
    page.evaluate(_TRACE)
    held = _open_pending_folder(page)
    page.wait_for_function("() => folderSwitch.frames.filter(f => f.blocked).length >= 3")
    if back:
        page.go_back()
    else:
        page.locator('.tree-row[data-path="/"] .folder-name').click()
    page.evaluate("folderSwitch.release()")
    held.continue_()
    page.wait_for_function("() => folderSwitch.frames.slice(-5).every(f => f.released && !f.busy)")
    check = page.evaluate("() => { folderSwitch.stop = true; return folderSwitch }")
    before = check["before"]
    if (
        before["picks"] != _PICKS or before["selecting"] != "true" or before["inspector"] != _PICKS[0]
        or before["labels"] != _LABELS or bool(before["top"]) != back or any(not cell["pixel"] for cell in before["cells"])
    ):
        raise SmokeFailure(f"Resizing interrupted Select mode or its ordered picks: {before!r}")
    for frame in check["frames"]:
        if (
            frame["presentation"] != before or frame["blocked"] != frame["busy"]
            or frame["disabled"] != [frame["busy"]] * 3
        ):
            raise SmokeFailure(f"Canceling a folder change interrupted review: {frame!r}")
    return len(check["frames"])


def _selected_paths(page: Any) -> list[str]:
    return page.locator("[data-browse-shell]").evaluate("e => JSON.parse(e.dataset.selectedPaths)")


def _check_preview_return(page: Any) -> None:
    # Preview an unpicked photo, then use the current folder as a new
    # history entry. The last pick still anchors the next Shift range.
    page.locator(".gallery-grid").evaluate("grid => grid.scrollTop = 0")
    origin = page.locator('[id="cell-%2Fquick_01_meta.png"]')
    origin.locator('img[data-thumbnail-reveal="decoded"]').wait_for()
    origin.focus()
    page.set_viewport_size({"width": 480, "height": 640})
    page.get_by_role("button", name="Open folders", exact=True).wait_for()
    origin.press("Enter")
    page.locator('img[data-viewer-image="preview"][data-current-path="/quick_01_meta.png"]').wait_for()
    page.keyboard.press("ArrowRight")
    page.keyboard.press("ArrowRight")
    last = page.locator('img[data-viewer-image="preview"][data-current-path="/quick_03_meta.png"]')
    last.wait_for()
    page.get_by_role("button", name="Open folders", exact=True).click()
    page.locator('.tree-row[data-path="/"] .folder-name').click()
    last.wait_for(state="detached")
    if not origin.evaluate("cell => cell === document.activeElement") or _selected_paths(page) != _PICKS:
        raise SmokeFailure("Returning through the folder tree lost the preview's picks or focused photo.")
    page.set_viewport_size({"width": 1140, "height": 634})
    page.go_back()
    last.wait_for()
    page.go_forward()
    last.wait_for(state="detached")
    # Leaving a preview for another folder must not retire the gallery's
    # labels when the new folder never appears.
    page.go_back()
    last.wait_for()
    held = _open_pending_folder(page)
    page.go_back()
    held.continue_()
    last.wait_for()
    page.keyboard.press("Escape")
    last.wait_for(state="detached")
    if page.get_by_role("textbox", name="Selection export labels").input_value() != _LABELS:
        raise SmokeFailure("Returning to the selection lost its export labels.")
    page.locator(".gallery-cell").nth(3).click(modifiers=["Shift"])
    expected = [_PICKS[1], "/quick_01_meta.png", _PICKS[0], "/quick_03_meta.png"]
    if _selected_paths(page) != expected:
        raise SmokeFailure("Returning through folder history lost the selection's range anchor.")


def _review_picks(browser: Any, base_url: str, timeout_ms: float) -> int:
    page = browser.new_page(viewport={"width": 890, "height": 640}, reduced_motion="reduce")
    page.set_default_timeout(timeout_ms)
    try:
        page.add_init_script("""Object.assign(localStorage, {
          viewMode: 'grid', gridItemSize: '208', leftOpen: '1', rightOpen: '1'
        })""")
        page.goto(f"{base_url.rstrip('/')}/?sort=builtin:name:asc#/", wait_until="domcontentloaded")
        page.get_by_role("button", name="Select", exact=True).click()
        cells = page.locator(".gallery-cell")
        cells.nth(2).locator('img[data-thumbnail-reveal="decoded"]').wait_for()
        cells.nth(2).click()
        page.set_viewport_size({"width": 1140, "height": 634})
        page.get_by_role("button", name="Done", exact=True).wait_for()
        cells.first.locator('img[data-thumbnail-reveal="decoded"]').wait_for()
        cells.first.click()
        page.locator('[data-inspector-path="/quick_02_plain.png"]').wait_for()
        page.get_by_role("textbox", name="Selection export labels").fill(_LABELS)
        frames = _cancel_folder_change(page, back=False) + _cancel_folder_change(page, back=True)

        _check_preview_return(page)
        page.locator('.tree-row[data-path="/scope_a"] .folder-name').click()
        page.locator('.tree-row[data-path="/scope_a"][aria-selected="true"]').wait_for()
        if _selected_paths(page) or page.locator('.toolbar-select[aria-pressed="true"]').count():
            raise SmokeFailure("A completed folder change inherited the previous review.")
        return frames
    finally:
        page.context.close()


def exercise_folder_switch(browser: Any, base_url: str, timeout_ms: float) -> dict[str, int]:
    page = browser.new_page(viewport={"width": 1140, "height": 634}, reduced_motion="reduce")
    page.set_default_timeout(timeout_ms)
    try:
        page.add_init_script("""Object.assign(localStorage, {
          viewMode: 'grid', gridItemSize: '480', leftOpen: '1', rightOpen: '1'
        })""")
        _open_cold_folder(page, base_url)
        page.locator('.gallery-cell:has(img[data-thumbnail-reveal="decoded"])').nth(1).click()
        page.locator('[data-inspector-path="/scope_a/scope_01.jpg"]').wait_for()
        page.locator(".gallery-grid").evaluate("grid => grid.scrollTop = grid.scrollHeight")
        page.evaluate(_TRACE)
        page.locator('.tree-row[data-path="/"] .folder-name').click()
        page.wait_for_function("() => folderSwitch.frames.filter(f => f.waiting).length >= 3")
        page.evaluate("folderSwitch.release()")
        page.wait_for_function("""() => folderSwitch.frames.slice(-5).every(f =>
            f.released && f.presentation.folder === '/' && !f.busy)""")
        result = page.evaluate("() => { folderSwitch.stop = true; return folderSwitch }")
        # A second trip to the parent starts with no selection. Keep the
        # keyboard in the gallery even as its focused row becomes inert.
        page.go_back()
        page.locator('.tree-row[data-path="/scope_a"][aria-selected="true"]').wait_for()
        cell = page.locator('.gallery-cell[aria-selected="false"]').first
        cell.focus()
        page.keyboard.press("Backspace")
        page.locator('.tree-row[data-path="/"][aria-selected="true"]').wait_for()
        page.locator(".gallery-cell:focus-visible").wait_for()
    finally:
        page.context.close()

    before = result["before"]
    frames = result["frames"]
    after = frames[-1]["presentation"]
    _check_frame(before, root=False)
    _check_frame(after, root=True)
    promoted = False
    held = 0
    for row in frames:
        if row["presentation"] == after and row["released"] and not row["busy"] and not row["blocked"]:
            promoted = True
        elif promoted or row["presentation"] != before or row["busy"] != row["blocked"]:
            raise SmokeFailure(f"Unsettled frame during folder switch {row!r}")
        elif row["waiting"]:
            if not row["blocked"]:
                raise SmokeFailure("Gallery actions became available before the destination decoded.")
            held += 1
    return {
        "frames": len(frames), "held_during_decode": held,
        "canceled_frames": _review_picks(browser, base_url, timeout_ms),
    }
