"""Exercise a first visit to a folder with slow incoming thumbnail decodes."""

from __future__ import annotations

from typing import Any

from scripts.smoke_harness import SmokeFailure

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
      const ready = visible(img) && img.complete && img.naturalWidth && getComputedStyle(img).opacity === '1';
      if (ready) ctx.drawImage(img, 0, 0, 1, 1);
      cells.push({
        path: decodeURIComponent(cell.id.slice(5)), selected: cell.ariaSelected,
        name: visible(name) && name.textContent, size: visible(size) && size.textContent,
        actions: cell.querySelector('[data-grid-action]')?.ariaLabel,
        zoom: cell.querySelector('button[aria-label$="in viewer"]')?.ariaLabel,
        pixel: ready ? Array.from(ctx.getImageData(0,0,1,1).data.slice(0,3)) : null,
        top: rect.top, opacity: img && getComputedStyle(img).opacity
      });
    }
    return {
      cells, top: grid?.scrollTop,
      folder: document.querySelector('.tree-row[aria-selected="true"]')?.dataset.path,
      title: document.querySelector('main h1')?.textContent,
      inspector: document.querySelector('[data-inspector-panel]')?.dataset.inspectorPath,
      count: document.querySelector('.toolbar-count')?.textContent,
      selected: document.querySelector('.gallery-selection')?.textContent || null
    };
  }
  probe.before = sample();
  function capture() {
    const grid = document.querySelector('.gallery-grid');
    probe.frames.push({
      presentation: sample(), waiting: probe.waiting && !probe.released,
      released: probe.released, busy: grid?.ariaBusy === 'true', blocked: grid?.inert,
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
    return {"frames": len(frames), "held_during_decode": held}
