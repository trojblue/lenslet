"""Exercise gallery preferences and zoom notice dismissal from first paint through reload."""

from __future__ import annotations

from typing import Any

from scripts.smoke_harness import SmokeFailure


# Register before the app starts so a passive restoration cannot go unnoticed.
_FIRST_PAINT = """(() => {
  const watch = window.tileWatch = { cold: 0 };
  function sample() {
    if (document.querySelector('[aria-label="Dismiss browser zoom warning"]')) watch.zoomNotice = true;
    const cell = document.querySelector('.gallery-cell');
    if (cell) {
      const image = cell.querySelector('img');
      const caption = cell.querySelector('.thumb-caption');
      const menu = cell.querySelector('[data-grid-action] svg');
      const icon = cell.querySelector('.grid-item-preview-corner');
      const box = cell.querySelector('.gallery-media').getBoundingClientRect();
      const corner = icon?.getBoundingClientRect();
      const ready = image?.complete && image.naturalWidth > 0 &&
        image.dataset.thumbnailReveal === 'decoded' && getComputedStyle(image).opacity === '1';
      const style = getComputedStyle(caption);
      const current = {
        name: cell.querySelector('.thumb-filename').textContent,
        theme: document.documentElement.dataset.lensletTheme,
        compact: style.flexDirection === 'row', align: style.textAlign,
        magnifier: !!icon, height: caption.clientHeight
      };
      watch.first ??= current;
      if (icon && getComputedStyle(icon.parentElement).opacity !== '0') watch.flash = current;
      if (!ready) {
        watch.cold++;
        if (style.visibility === 'visible' || getComputedStyle(menu).visibility === 'visible' ||
            (icon && getComputedStyle(icon).visibility === 'visible')) {
          watch.flash = current;
        }
      } else if (image.alt === current.name && style.visibility === 'visible' &&
          (!corner || (Math.abs(box.bottom - corner.bottom) <= 1 && Math.abs(box.right - corner.right) <= 1 &&
            getComputedStyle(icon).visibility === 'visible'))) {
        const dots = menu.getBoundingClientRect();
        if (Math.abs(box.top - dots.top) > 1 || Math.abs(box.right - dots.right) > 1 ||
            (corner && dots.bottom > corner.top)) watch.badCorners = { box, dots, corner };
        watch.ready = current;
        return;
      }
    }
    requestAnimationFrame(sample);
  }
  requestAnimationFrame(sample);
})();"""


def _check_paint(page: Any, compact: bool, magnifier: bool) -> dict[str, Any]:
    page.wait_for_function("() => tileWatch.ready")
    watch = page.evaluate("tileWatch")
    state = watch["ready"]
    if (
        watch.get("flash") or watch.get("badCorners") or watch["first"] != state
        or state["compact"] != compact or state["magnifier"] != magnifier
        or state["align"] != ("left" if compact else "center")
    ):
        raise SmokeFailure(f"Unexpected gallery preferences on first paint {watch!r}")
    return state


def _check_magnifier(page: Any) -> None:
    cells = page.locator(".gallery-cell")
    for index in (0, 1):
        cells.nth(index).locator('img[data-thumbnail-reveal="decoded"]').wait_for()

    def check(index: int | None) -> None:
        shown = cells.evaluate_all("""cells => cells.flatMap((cell, index) => {
          const button = cell.querySelector('.grid-item-preview-hotspot');
          const icon = button.firstElementChild;
          const image = cell.querySelector('img');
          if (!button.offsetWidth || getComputedStyle(button).opacity === '0' ||
              getComputedStyle(icon).visibility !== 'visible' || getComputedStyle(icon).opacity === '0') return [];
          return [image.complete && image.naturalWidth && image.dataset.thumbnailReveal === 'decoded' &&
            image.alt === cell.querySelector('.thumb-filename').textContent ? index : 'wrong photo'];
        })""")
        if shown != ([] if index is None else [index]):
            raise SmokeFailure(f"Expected a magnifier on {index}, got {shown!r}")

    check(None)
    cells.first.locator(".gallery-media").hover()
    check(0)
    page.mouse.move(1, 1)
    check(None)
    cells.first.locator("[data-grid-action]").press("Tab")
    check(0)
    page.keyboard.press("Enter")
    page.locator('img[data-viewer-image="full"]').first.wait_for()
    page.keyboard.press("Escape")
    cells.first.locator('img[data-thumbnail-reveal="decoded"]').wait_for()
    cells.nth(1).locator(".gallery-media").hover()
    check(1)
    page.mouse.move(1, 1)
    check(None)


def _check_larger_text(page: Any) -> None:
    # Exercise the first reflow after a text-size change, including the row
    # below the caption. Page zoom alone scales fixed heights with the text.
    page.locator(".tree-row-count:not(:empty)").first.wait_for()
    result = page.evaluate("""async () => {
      const cell = document.querySelector('.gallery-cell');
      const image = cell.querySelector('img');
      const source = image.currentSrc;
      const style = document.createElement('style');
      style.textContent = `.gallery-grid span, .thumb-caption, .tree-row-count, .smart-folders h2 {
        font-size: 20px !important;
      }`;
      await new Promise(done => requestAnimationFrame(() => {
        document.head.append(style);
        requestAnimationFrame(done);
      }));
      const caption = cell.querySelector('.thumb-caption');
      const next = cell.closest('[role=row]').nextElementSibling;
      const labels = document.querySelectorAll(
        '.thumb-filename, .thumb-dimensions, .tree-row-count, .smart-folders header'
      );
      const result = {
        clipped: [...new Set([...labels].filter(el => el.scrollHeight > el.clientHeight + 1)
          .map(el => el.className || el.tagName))],
        filenameHeight: cell.querySelector('.thumb-filename').clientHeight,
        overlap: next && next.getBoundingClientRect().top < caption.getBoundingClientRect().bottom,
        retained: image.isConnected && image.complete && image.naturalWidth > 0 &&
          image.currentSrc === source && image.dataset.thumbnailReveal === 'decoded' &&
          image.alt === cell.querySelector('.thumb-filename').textContent
      };
      style.remove();
      return result;
    }""")
    if result["clipped"] or result["filenameHeight"] < 20 or result["overlap"] or not result["retained"]:
        raise SmokeFailure(f"Gallery labels or images broke with enlarged text {result!r}")


def exercise_grid_preferences(browser: Any, base_url: str, timeout_ms: float) -> dict[str, Any]:
    with browser.new_context(viewport={"width": 1366, "height": 768}) as context:
        page = context.new_page()
        page.set_default_timeout(timeout_ms)
        page.add_init_script(_FIRST_PAINT)
        # Hold the first cold window to distinguish a neutral tile from a
        # filename or magnifier appearing before its image.
        held: list[Any] = []
        released = False

        def hold(route: Any) -> None:
            if released:
                route.fallback()
            else:
                held.append(route)

        page.route("**/thumb?*", hold)
        page.goto(base_url, wait_until="domcontentloaded")
        page.wait_for_function("() => tileWatch.cold >= 3")
        released = True
        for route in held:
            route.continue_()
        page.unroute("**/thumb?*", hold)
        default = _check_paint(page, compact=False, magnifier=True)
        _check_magnifier(page)
        _check_larger_text(page)
        settings = page.locator('button[aria-label^="Settings ("]:visible').first
        settings.click()
        theme = page.get_by_role("button", name="Charcoal", exact=True)
        theme.press("Enter")
        if not theme.is_visible() or not theme.evaluate(
            "button => document.activeElement === button && button.getAttribute('aria-pressed') === 'true'"
        ):
            raise SmokeFailure("Choosing a theme closed Settings or lost keyboard focus.")
        page.get_by_role("switch", name="Single-line captions").click()
        page.locator(".gallery-grid[data-compact-captions] .grid-item-preview-corner").first.wait_for()
        toggle = page.get_by_role("switch", name="Show magnifier")
        toggle.focus()
        page.keyboard.press("Space")
        page.locator(".grid-item-preview-hotspot").first.wait_for(state="detached")
        page.keyboard.press("Escape")
        page.reload(wait_until="domcontentloaded")
        compact = _check_paint(page, compact=True, magnifier=False)
        if compact["theme"] != "charcoal":
            raise SmokeFailure(f"Theme did not persist through the caption change: {compact!r}")
        _check_larger_text(page)
        if compact["height"] >= default["height"]:
            raise SmokeFailure("The single-line preference did not give space back to the gallery.")
        settings.click()
        page.get_by_role("switch", name="Single-line captions").click()
        page.keyboard.press("Escape")
        if browser.browser_type.name == "chromium":
            cdp = context.new_cdp_session(page)
            cdp.send("Emulation.setPageScaleFactor", {"pageScaleFactor": 1.25})
            dismiss = page.get_by_role("button", name="Dismiss browser zoom warning")
            dismiss.press("Enter")
            dismiss.wait_for(state="hidden")
        page.reload(wait_until="domcontentloaded")
        restored = _check_paint(page, compact=False, magnifier=False)
        if browser.browser_type.name == "chromium":
            if page.evaluate("visualViewport.scale !== 1.25 || !!tileWatch.zoomNotice"):
                raise SmokeFailure("Dismissed zoom notice did not stay hidden at the same scale on reload.")
            cdp.send("Emulation.setPageScaleFactor", {"pageScaleFactor": 1.5})
            page.get_by_text("Browser zoom 150%", exact=True).first.wait_for()
        return {"default": default, "compact": compact, "restored": restored}
