from __future__ import annotations

from typing import Any

from scripts.browser.overall_cleanup.grid import path_from_grid_cell_id, wait_for_visible_grid_cell_ids
from scripts.browser.overall_cleanup.support import OverallCleanupBrowserFailure
from scripts.browser.overall_cleanup.transforms import wait_for_image_ready


def start_grid_thumbnail_frame_probe(page: Any, timeout_ms: float) -> None:
    page.wait_for_function(
        """() => Array.from(document.querySelectorAll('[role="grid"][aria-label="Gallery"] img'))
          .some(image => image.complete && image.naturalWidth > 0)""",
        timeout=timeout_ms,
    )
    page.evaluate(
        """() => {
          const frames = []
          let active = true
          const sample = () => {
            const grid = document.querySelector('[role="grid"][aria-label="Gallery"]')
            const viewport = grid?.getBoundingClientRect()
            const decodedVisible = viewport
              ? Array.from(grid.querySelectorAll('img')).filter(image => {
                  const rect = image.getBoundingClientRect()
                  const intersects = rect.bottom > viewport.top && rect.top < viewport.bottom
                    && rect.right > viewport.left && rect.left < viewport.right
                  return intersects
                    && image.complete
                    && image.naturalWidth > 0
                    && Number.parseFloat(getComputedStyle(image).opacity) > 0
                }).length
              : 0
            frames.push(decodedVisible)
            if (active) requestAnimationFrame(sample)
          }
          window.__lensletGridThumbnailFrameProbe = {
            frames,
            stop: () => { active = false },
          }
          requestAnimationFrame(sample)
        }"""
    )


def stop_grid_thumbnail_frame_probe(page: Any) -> dict[str, Any]:
    page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
    return page.evaluate(
        """() => {
          const probe = window.__lensletGridThumbnailFrameProbe
          probe?.stop()
          const frames = probe?.frames ?? []
          delete window.__lensletGridThumbnailFrameProbe
          return {
            frameCount: frames.length,
            minDecodedVisible: frames.length ? Math.min(...frames) : 0,
            maxDecodedVisible: frames.length ? Math.max(...frames) : 0,
          }
        }"""
    )


def verify_browse_presentation_grace(page: Any, timeout_ms: float) -> dict[str, Any]:
    search_box = page.get_by_label("Search filename, tags, notes").first
    page.evaluate(
        """() => {
          if (window.__lensletDelayedQueryFetchInstalled) return
          const originalFetch = window.fetch.bind(window)
          window.__lensletDelayedQueryFetchInstalled = true
          window.__lensletDelayNextQueryMs = 0
          window.fetch = async (...args) => {
            const input = args[0]
            const rawUrl = input instanceof Request ? input.url : String(input)
            const response = await originalFetch(...args)
            const delayMs = window.__lensletDelayNextQueryMs
            if (new URL(rawUrl, location.href).pathname !== '/folders/query' || delayMs <= 0) {
              return response
            }
            window.__lensletDelayNextQueryMs = 0
            await new Promise(resolve => setTimeout(resolve, delayMs))
            return response
          }
        }"""
    )

    def run_transition(term: str, delay_ms: int) -> dict[str, Any]:
        page.wait_for_function(
            """() => {
              const image = document.querySelector('[role="gridcell"] img')
              return image && image.complete && image.naturalWidth && getComputedStyle(image).opacity === '1'
            }""",
            timeout=timeout_ms,
        )
        page.evaluate(
            """delayMs => {
              window.__lensletDelayNextQueryMs = delayMs
              const frames = []
              const gallery = () => document.querySelector('[role="grid"][aria-label="Gallery"]')
              const cells = grid => Array.from(grid?.querySelectorAll('[role="gridcell"]') ?? [])
              const ids = grid => JSON.stringify(cells(grid).map(cell => cell.id))
              const previous = ids(gallery())
              const source = gallery()?.querySelector('[role="gridcell"] img')?.currentSrc
              let active = true
              const sample = now => {
                const grid = gallery()
                const image = grid?.querySelector('[role="gridcell"] img')
                frames.push({
                  now,
                  phase: grid?.getAttribute('data-grid-presentation-phase') ?? null,
                  cells: cells(grid).length,
                  retained: ids(grid) === previous && image?.currentSrc === source
                    && image.complete && image.naturalWidth > 0 && getComputedStyle(image).opacity === '1',
                  inert: grid?.inert && grid?.getAttribute('aria-busy') === 'true',
                })
                if (active) requestAnimationFrame(sample)
              }
              window.__lensletBrowsePresentationProbe = {
                frames,
                stop: () => { active = false },
              }
              requestAnimationFrame(sample)
            }""",
            delay_ms,
        )
        search_box.fill(term)
        page.wait_for_function(
            """() => {
              const grid = document.querySelector('[role="grid"][aria-label="Gallery"]')
              return grid?.getAttribute('data-grid-presentation-phase') !== 'steady'
            }""",
            timeout=timeout_ms,
        )
        page.wait_for_function(
            """term => {
              const grid = document.querySelector('[role="grid"][aria-label="Gallery"]')
              const cells = Array.from(grid?.querySelectorAll('[role="gridcell"]') ?? [])
              return grid?.getAttribute('data-grid-presentation-phase') === 'steady'
                && grid.getAttribute('aria-busy') !== 'true'
                && cells.length > 0
                && cells.every(cell => decodeURIComponent(cell.id).includes(term))
            }""",
            arg=term,
            timeout=timeout_ms,
        )
        page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
        return page.evaluate(
            """() => {
              const probe = window.__lensletBrowsePresentationProbe
              probe?.stop()
              const frames = probe?.frames ?? []
              delete window.__lensletBrowsePresentationProbe
              return { frames }
            }"""
        )

    sub_grace = run_transition("nested", 600)
    slow = run_transition("cleanup", 1_050)

    sub_grace_frames = sub_grace["frames"]
    sub_grace_grace = [frame for frame in sub_grace_frames if frame["phase"] == "grace"]
    if not sub_grace_grace or any(not frame["retained"] or not frame["inert"] for frame in sub_grace_grace):
        raise OverallCleanupBrowserFailure(
            f"Sub-grace browse transition did not retain populated cells: {sub_grace!r}."
        )
    if any(frame["phase"] == "loading" for frame in sub_grace_frames):
        raise OverallCleanupBrowserFailure(
            f"Sub-grace browse transition exposed loading before its 600 ms response: {sub_grace!r}."
        )

    slow_frames = slow["frames"]
    slow_grace = [frame for frame in slow_frames if frame["phase"] == "grace"]
    slow_loading = [frame for frame in slow_frames if frame["phase"] == "loading"]
    if not slow_grace or not slow_loading:
        raise OverallCleanupBrowserFailure("Slow search missed grace or delayed loading status.")
    for frame in slow_grace + slow_loading:
        if not frame["retained"] or not frame["inert"]:
            raise OverallCleanupBrowserFailure(f"Slow search dropped its settled, inert photos: {frame!r}.")
    grace_duration_ms = float(slow_loading[0]["now"]) - float(slow_grace[0]["now"])
    if grace_duration_ms < 750:
        raise OverallCleanupBrowserFailure(
            f"Browse loading appeared before the 800 ms grace elapsed: {grace_duration_ms:.1f} ms."
        )

    search_box.fill("")
    page.wait_for_function(
        """() => {
          const grid = document.querySelector('[role="grid"][aria-label="Gallery"]')
          return grid?.getAttribute('data-grid-presentation-phase') === 'steady'
            && grid.getAttribute('aria-busy') !== 'true'
            && (grid.querySelectorAll('[role="gridcell"]').length ?? 0) > 1
        }""",
        timeout=timeout_ms,
    )
    return {
        "sub_grace_frame_count": len(sub_grace_frames),
        "sub_grace_retained_frames": len(sub_grace_grace),
        "slow_frame_count": len(slow_frames),
        "slow_retained_frames": len(slow_grace),
        "slow_loading_frames": len(slow_loading),
        "measured_grace_ms": round(grace_duration_ms, 1),
    }


def verify_browse_ctrl_wheel_and_slider(page: Any, timeout_ms: float) -> dict[str, Any]:
    page.set_viewport_size({"width": 1440, "height": 920})
    grid = page.get_by_role("grid", name="Gallery")
    grid.wait_for(state="visible", timeout=timeout_ms)
    slider = page.get_by_role("slider", name="Thumbnail size").first
    slider.wait_for(state="visible", timeout=timeout_ms)
    before_value = slider.input_value()
    before_anchor = wait_for_visible_grid_cell_ids(page, minimum_count=1, timeout_ms=timeout_ms)[0]
    before_viewport = page.evaluate(
        """() => {
          const rect = document.querySelector('.app-shell')?.getBoundingClientRect()
          return {
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            visualScale: window.visualViewport?.scale ?? 1,
            appWidth: rect?.width ?? 0,
            appHeight: rect?.height ?? 0,
          }
        }"""
    )
    grid_box = grid.bounding_box()
    if grid_box is None:
        raise OverallCleanupBrowserFailure("Gallery has no bounding box for Ctrl+wheel check.")
    page.mouse.move(
        float(grid_box["x"]) + float(grid_box["width"]) / 2,
        float(grid_box["y"]) + float(grid_box["height"]) / 2,
    )
    start_grid_thumbnail_frame_probe(page, timeout_ms)
    page.keyboard.down("Control")
    try:
        page.mouse.wheel(0, -120)
    finally:
        page.keyboard.up("Control")
    page.wait_for_function(
        """before => {
          const slider = document.querySelector('input[aria-label="Thumbnail size"]')
          return slider instanceof HTMLInputElement && slider.value !== before
        }""",
        arg=before_value,
        timeout=timeout_ms,
    )
    frame_probe = stop_grid_thumbnail_frame_probe(page)
    if frame_probe["frameCount"] < 1 or frame_probe["minDecodedVisible"] < 1:
        raise OverallCleanupBrowserFailure(
            f"Browse Ctrl+wheel painted a frame without a decoded visible thumbnail: {frame_probe!r}."
        )
    after_ctrl_wheel_value = slider.input_value()
    if int(after_ctrl_wheel_value) <= int(before_value):
        raise OverallCleanupBrowserFailure(
            f"Browse Ctrl+wheel did not increase thumbnail size: {before_value!r} -> {after_ctrl_wheel_value!r}."
        )
    after_ctrl_anchor = wait_for_visible_grid_cell_ids(page, minimum_count=1, timeout_ms=timeout_ms)[0]
    if after_ctrl_anchor != before_anchor:
        raise OverallCleanupBrowserFailure(
            f"Browse Ctrl+wheel moved the top-visible path: {before_anchor!r} -> {after_ctrl_anchor!r}."
        )
    after_viewport = page.evaluate(
        """() => {
          const rect = document.querySelector('.app-shell')?.getBoundingClientRect()
          return {
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            visualScale: window.visualViewport?.scale ?? 1,
            appWidth: rect?.width ?? 0,
            appHeight: rect?.height ?? 0,
          }
        }"""
    )
    for key in ("innerWidth", "innerHeight", "visualScale", "appWidth", "appHeight"):
        if abs(float(after_viewport[key]) - float(before_viewport[key])) > 1.0:
            raise OverallCleanupBrowserFailure(
                f"Browse Ctrl+wheel changed viewport geometry for {key}: "
                f"{before_viewport!r} -> {after_viewport!r}."
            )

    meta_result = grid.evaluate(
        """element => {
          const event = new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            metaKey: true,
            deltaY: 120,
          })
          element.dispatchEvent(event)
          return { defaultPrevented: event.defaultPrevented }
        }"""
    )
    if not meta_result.get("defaultPrevented"):
        raise OverallCleanupBrowserFailure(f"Browse Meta+wheel was not synchronously prevented: {meta_result!r}.")
    page.wait_for_function(
        """before => {
          const slider = document.querySelector('input[aria-label="Thumbnail size"]')
          return slider instanceof HTMLInputElement && slider.value !== before
        }""",
        arg=after_ctrl_wheel_value,
        timeout=timeout_ms,
    )
    after_meta_wheel_value = slider.input_value()
    if int(after_meta_wheel_value) >= int(after_ctrl_wheel_value):
        raise OverallCleanupBrowserFailure(
            "Browse Meta+wheel did not decrease thumbnail size: "
            f"{after_ctrl_wheel_value!r} -> {after_meta_wheel_value!r}."
        )

    explicit_value = "500"
    slider.evaluate(
        """(element, value) => {
          element.value = value
          element.dispatchEvent(new Event('input', { bubbles: true }))
          element.dispatchEvent(new Event('change', { bubbles: true }))
        }""",
        explicit_value,
    )
    page.wait_for_function(
        """({ selector, value }) => {
          const slider = document.querySelector(selector)
          return slider instanceof HTMLInputElement && slider.value === value
        }""",
        arg={"selector": 'input[aria-label="Thumbnail size"]', "value": explicit_value},
        timeout=timeout_ms,
    )
    ordinary_default_prevented = grid.evaluate(
        """element => {
          const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 })
          element.dispatchEvent(event)
          return event.defaultPrevented
        }"""
    )
    if ordinary_default_prevented:
        raise OverallCleanupBrowserFailure("Browse ordinary wheel was unexpectedly prevented.")
    grid.evaluate("element => { element.scrollTop = 0 }")
    page.mouse.move(
        float(grid_box["x"]) + float(grid_box["width"]) / 2,
        float(grid_box["y"]) + float(grid_box["height"]) / 2,
    )
    page.mouse.wheel(0, 480)
    page.wait_for_function(
        """() => (document.querySelector('[role="grid"][aria-label="Gallery"]')?.scrollTop ?? 0) > 0""",
        timeout=timeout_ms,
    )
    ordinary_scroll_top = float(grid.evaluate("element => element.scrollTop"))
    return {
        "initial_size": before_value,
        "after_ctrl_wheel_size": after_ctrl_wheel_value,
        "after_meta_wheel_size": after_meta_wheel_value,
        "explicit_slider_size": explicit_value,
        "ordinary_scroll_top": ordinary_scroll_top,
        "top_anchor_before": before_anchor,
        "top_anchor_after_ctrl_wheel": after_ctrl_anchor,
        "viewport_before": before_viewport,
        "viewport_after": after_viewport,
        "thumbnail_frame_probe": frame_probe,
    }

def _assert_mobile_return(page: Any, cell_id: str, scroll_top: float, timeout_ms: float) -> None:
    page.wait_for_function(
        """({id, top}) => {
          const grid = document.querySelector('[role="grid"][aria-label="Gallery"]')
          const selected = grid?.querySelectorAll('[role="gridcell"][aria-selected="true"]')
          return selected?.length === 1 && selected[0].id === id && selected[0] === document.activeElement
            && Math.abs(grid.scrollTop - top) <= 1 && !document.querySelector('.sidebar-pane[data-temporary="true"]')
        }""",
        arg={"id": cell_id, "top": scroll_top},
        timeout=timeout_ms,
    )


def _verify_mobile_dismissals(page: Any, cell_id: str, scroll_top: float, timeout_ms: float) -> None:
    # The second press lands on Folders or a thumbnail after the first
    # removes its target. It must leave both focus and selection intact.
    cell = page.locator(f'[id="{cell_id}"]')
    cell.dblclick()
    page.get_by_role("button", name="Back to grid", exact=True).dblclick(delay=65)
    _assert_mobile_return(page, cell_id, scroll_top, timeout_ms)

    opener = page.get_by_role("button", name="Open inspector", exact=True)
    opener.focus()
    page.keyboard.press("Enter")
    close = page.get_by_role("button", name="Close inspector", exact=True)
    box = close.bounding_box(timeout=timeout_ms)
    if not box:
        raise OverallCleanupBrowserFailure("The Inspector close button is missing.")
    for _ in range(2):
        page.touchscreen.tap(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
    close.wait_for(state="hidden", timeout=timeout_ms)
    if not opener.evaluate("button => button === document.activeElement") or cell.get_attribute("aria-selected") != "true":
        raise OverallCleanupBrowserFailure("Double-tapping Close inspector activated a gallery item underneath.")


def verify_mobile_viewer_navigation(page: Any, timeout_ms: float) -> dict[str, Any]:
    page.set_viewport_size({"width": 390, "height": 844})
    grid = page.get_by_role("grid", name="Gallery")
    first, second = wait_for_visible_grid_cell_ids(page, minimum_count=2, timeout_ms=timeout_ms)[:2]
    first_path, second_path = path_from_grid_cell_id(first), path_from_grid_cell_id(second)
    scroll_top = grid.evaluate("grid => grid.scrollTop")
    page.locator(f'[id="{first}"]').press("Enter")
    dialog_selector = '[role="dialog"][aria-label="Image viewer"]'
    image_selector = f"{dialog_selector} img[data-viewer-image='preview']"
    page.locator(dialog_selector).first.wait_for(state="visible", timeout=timeout_ms)
    wait_for_image_ready(page, image_selector, timeout_ms, expected_path=first_path)
    nav_display = page.locator('[data-toolbar-slot="nav"][data-image-navigation]').evaluate(
        "(element) => window.getComputedStyle(element).display"
    )
    if nav_display == "none":
        raise OverallCleanupBrowserFailure("Mobile viewer navigation is not visible at 390x844.")
    before_path = page.locator(dialog_selector).first.get_attribute("data-current-path")
    next_button = page.get_by_role("button", name="Next image", exact=True)
    if next_button.is_disabled():
        raise OverallCleanupBrowserFailure("Mobile viewer Next button is unexpectedly disabled.")
    next_button.tap()
    wait_for_image_ready(page, image_selector, timeout_ms, expected_path=second_path)
    after_path = page.locator(dialog_selector).first.get_attribute("data-current-path")
    if (before_path, after_path) != (first_path, second_path):
        raise OverallCleanupBrowserFailure(f"Mobile viewer order changed: {before_path!r} → {after_path!r}.")
    page.keyboard.press("Escape")
    page.locator(dialog_selector).first.wait_for(state="hidden", timeout=timeout_ms)
    _assert_mobile_return(page, second, scroll_top, timeout_ms)
    _verify_mobile_dismissals(page, first, scroll_top, timeout_ms)
    return {"display": nav_display, "before_path": before_path, "after_path": after_path, "focus_restored": True}

def exercise_touch_menus(page: Any, timeout_ms: float) -> dict[str, Any]:
    grid = page.get_by_role("grid", name="Gallery")
    first = wait_for_visible_grid_cell_ids(page, minimum_count=1, timeout_ms=timeout_ms)[0]
    cell = page.locator(f'[id="{first}"]')
    top = grid.evaluate("grid => grid.scrollTop")

    def open_and_dismiss(button: Any, name: str) -> None:
        button.tap()
        menu = page.get_by_role("menu", name=name, exact=True)
        menu.get_by_role("menuitem").first.wait_for(state="visible", timeout=timeout_ms)
        page.keyboard.press("Escape")
        menu.wait_for(state="hidden", timeout=timeout_ms)
        button.and_(page.locator(":focus")).wait_for(state="visible", timeout=timeout_ms)
        selected = grid.locator('[aria-selected="true"]').evaluate_all("cells => cells.map(c => c.id)")
        if selected != [first] or abs(grid.evaluate("grid => grid.scrollTop") - top) > 1:
            raise OverallCleanupBrowserFailure(f"{name} moved the gallery or changed the selection: {selected!r}.")

    open_and_dismiss(cell.get_by_role("button", name="Open actions for"), "Image actions")
    # Releasing a hold must not click through to a command under the finger.
    point = cell.locator(".gallery-media").evaluate("""element => {
      const rect = element.getBoundingClientRect()
      return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2}
    }""")
    session = page.context.new_cdp_session(page)
    try:
        session.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [point]})
        page.get_by_role("menuitem").first.wait_for(timeout=timeout_ms)
        session.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
        page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
        if not page.evaluate("document.activeElement === document.querySelector('[role=menuitem]')"):
            raise OverallCleanupBrowserFailure("Releasing a long press moved focus or dismissed the image menu.")
        page.keyboard.press("Escape")
    finally:
        session.detach()

    # At 900px the folder pane starts closed. Check both targets in the
    # actual layout where the reader can reach them.
    page.get_by_role("button", name="Open folders", exact=True).tap()
    folder = page.get_by_role("button", name="Open actions for All images", exact=True)
    folder.wait_for(state="visible", timeout=timeout_ms)
    snapshot = verify_coarse_pointer_actions(page, timeout_ms)
    open_and_dismiss(folder, "Folder actions")
    return snapshot


def verify_coarse_pointer_actions(page: Any, timeout_ms: float) -> dict[str, Any]:
    page.set_viewport_size({"width": 900, "height": 700})
    page.get_by_role("grid", name="Gallery").wait_for(state="visible", timeout=timeout_ms)
    snapshot = page.evaluate(
        """() => {
          const read = (selector) => {
            const element = document.querySelector(selector)
            if (!(element instanceof HTMLElement)) return null
            const rect = element.getBoundingClientRect()
            const style = window.getComputedStyle(element)
            return {
              selector,
              opacity: style.opacity,
              width: rect.width,
              height: rect.height,
              visible: rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none',
            }
          }
          return {
            coarse: window.matchMedia('(pointer: coarse)').matches,
            gridAction: read('.grid-item-action-btn'),
            folderAction: read('.tree-row-action-btn'),
          }
        }"""
    )
    if not isinstance(snapshot, dict) or not snapshot.get("coarse"):
        raise OverallCleanupBrowserFailure(f"Coarse pointer emulation did not activate: {snapshot!r}.")
    for key in ("gridAction", "folderAction"):
        entry = snapshot.get(key)
        if not isinstance(entry, dict) or not entry.get("visible") or float(entry.get("opacity", 0)) < 0.95:
            raise OverallCleanupBrowserFailure(f"{key} is not visible under coarse pointer: {snapshot!r}.")
    return snapshot

def verify_reduced_motion(page: Any, timeout_ms: float) -> dict[str, Any]:
    page.emulate_media(reduced_motion="reduce")
    page.goto(page.url or "about:blank")
    page.get_by_role("grid", name="Gallery").wait_for(state="visible", timeout=timeout_ms)
    snapshot = page.evaluate(
        """() => {
          const target = document.querySelector('.btn, .grid-item-action-btn') || document.body
          const style = window.getComputedStyle(target)
          const animated = Array.from(document.querySelectorAll('*')).filter((element) => {
            const computed = window.getComputedStyle(element)
            return computed.animationName !== 'none' || computed.transitionDuration !== '0s'
          }).slice(0, 5).map((element) => ({
            tag: element.tagName,
            className: element instanceof HTMLElement ? element.className : '',
            animationName: window.getComputedStyle(element).animationName,
            transitionDuration: window.getComputedStyle(element).transitionDuration,
          }))
          return {
            reduced: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
            probeTransitionDuration: style.transitionDuration,
            probeAnimationName: style.animationName,
            animated,
          }
        }"""
    )
    if not isinstance(snapshot, dict) or not snapshot.get("reduced"):
        raise OverallCleanupBrowserFailure(f"Reduced-motion emulation did not activate: {snapshot!r}.")
    if snapshot.get("animated"):
        raise OverallCleanupBrowserFailure(f"Reduced-motion CSS left active animation/transition styles: {snapshot!r}.")
    return snapshot
