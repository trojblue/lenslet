"""Trace first frames and delayed loading messages for Inspector and Compare."""

from __future__ import annotations

import time
from typing import Any
from urllib.parse import quote

from scripts.browser.gui_jitter.shared import wait_for_grid, wait_for_selectable_cell


LAZY_SURFACE_FRAME_INIT_SCRIPT = r"""
(() => {
  window.__lensletLazySurfaceFrames = [];
  window.__lensletLazySurfaceTraceRunning = true;
  // The 800ms clock starts at mount. A busy frame may delay the first
  // animation callback considerably. Timestamp the insertion separately.
  const mounted = new WeakMap();
  const observer = new MutationObserver(() => {
    for (const element of document.querySelectorAll('[data-lazy-surface]')) {
      if (!mounted.has(element)) mounted.set(element, performance.now());
    }
  });
  observer.observe(document, {subtree: true, childList: true});
  const sample = () => {
    if (!window.__lensletLazySurfaceTraceRunning) return observer.disconnect();
    const inspector = document.querySelector('[data-lazy-surface="inspector"]');
    const overlay = document.querySelector('[data-lazy-surface="overlay"]');
    window.__lensletLazySurfaceFrames.push({
      now: performance.now(),
      inspectorFallback: mounted.get(inspector),
      inspectorCopy: inspector?.getAttribute('data-loading-copy-visible') === 'true',
      overlayFallback: mounted.get(overlay),
      overlayCopy: overlay?.getAttribute('data-loading-copy-visible') === 'true',
      text: document.body?.innerText || '',
    });
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
})();
"""


def stop_lazy_surface_trace(page: Any) -> list[dict[str, Any]]:
    return page.evaluate(
        """() => {
          window.__lensletLazySurfaceTraceRunning = false;
          return window.__lensletLazySurfaceFrames || [];
        }"""
    )


def lazy_surface_timing(
    frames: list[dict[str, Any]],
    *,
    fallback_key: str,
    copy_key: str,
) -> dict[str, Any]:
    fallback_frames = [frame for frame in frames if frame.get(fallback_key) is not None]
    copy_frames = [frame for frame in fallback_frames if frame.get(copy_key)]
    mounted = min((float(frame[fallback_key]) for frame in fallback_frames), default=0.0)
    first_copy = min((float(frame["now"]) for frame in copy_frames), default=0.0)
    return {
        "fallback_frame_count": len(fallback_frames),
        "loading_copy_frame_count": len(copy_frames),
        "first_frame_offset_ms": fallback_frames[0]["now"] - mounted if fallback_frames else None,
        "first_loading_copy_offset_ms": first_copy - mounted if copy_frames else None,
    }


def exercise_tool_retry(
    browser: Any, gallery_url: str, timeout_ms: float, first_path: str, second_path: str,
) -> list[str]:
    """Recover from a lost stylesheet and a lost module without losing the selection."""
    context = browser.new_context(viewport={"width": 683, "height": 620})
    context.add_init_script("window.requestIdleCallback = () => 1; window.cancelIdleCallback = () => {}")
    page = context.new_page()
    page.set_default_timeout(timeout_ms)
    violations: list[str] = []

    def unavailable(route: Any) -> None:
        route.fulfill(status=503, headers={"Cache-Control": "no-store"}, body="")

    try:
        page.route("**/Inspector-*.css", unavailable, times=1)
        # Chromium can retry a failed module preload during the same import.
        # Simulate an outage until the user explicitly retries the operation.
        compare_script = "**/CompareViewer-*.js"
        page.route(compare_script, unavailable)
        page.goto(gallery_url, wait_until="domcontentloaded")
        wait_for_grid(page, timeout_ms)
        first = page.locator(f'[id="cell-{quote(first_path, safe="")}"]')
        second = page.locator(f'[id="cell-{quote(second_path, safe="")}"]')
        wait_for_selectable_cell(first)
        first.click()
        toggle = page.locator('[data-toolbar-control="inspector"]:visible')
        toggle.click()
        page.locator('[data-lazy-surface="inspector"]').get_by_role("button", name="Retry").press("Enter")
        preview = page.locator(".inspector-preview-image")
        preview.wait_for()
        if preview.get_attribute("data-preview-path") != first_path or not preview.evaluate(
            "image => image.naturalWidth > 0 && getComputedStyle(image).objectFit === 'contain'"
        ):
            violations.append("Inspector retry did not recover its styled preview of the selected image")
        if not toggle.evaluate("element => element === document.activeElement"):
            violations.append("Inspector lost keyboard focus after retry")
        wait_for_selectable_cell(second)
        second.click(modifiers=["Control"])
        # Take focus as soon as Retry mounts. A delayed modal focus handler
        # used to move it back to Close between focus and the Enter key.
        page.evaluate("""() => {
          const observer = new MutationObserver(() => {
            const buttons = document.querySelectorAll('[data-lazy-surface="overlay"] button')
            const retry = Array.from(buttons).find(button => button.textContent === 'Retry')
            if (!retry) return
            observer.disconnect()
            retry.focus()
            requestAnimationFrame(() => requestAnimationFrame(() => {
              window.retryFocused = document.activeElement === retry
            }))
          })
          observer.observe(document.body, { childList: true, subtree: true })
        }""")
        page.get_by_role("button", name="Compare selection", exact=True).click()
        page.wait_for_function("typeof window.retryFocused === 'boolean'")
        if not page.evaluate("window.retryFocused"):
            violations.append("Compare moved focus away from Retry before Enter")
            return violations
        page.unroute(compare_script, unavailable)
        page.keyboard.press("Enter")
        page.locator('[data-compare-image="b"]').wait_for()
        paths = page.locator("[data-compare-image]").evaluate_all(
            "images => images.filter(image => image.naturalWidth).map(image => image.dataset.currentPath)"
        )
        if paths != [first_path, second_path]:
            violations.append(f"Compare retry presented the wrong pair: {paths}")
        if not page.locator("[data-compare-presented-pair]").evaluate(
            "dialog => dialog.contains(document.activeElement)"
        ):
            violations.append("Compare lost keyboard focus after retry")
    finally:
        context.close()
    return violations


def exercise_lazy_surfaces(
    browser: Any,
    base_url: str,
    browser_timeout_ms: float,
    first_path: str,
    second_path: str,
) -> dict[str, Any]:
    def delayed_chunk(chunk_name: str):
        def handle(route: Any) -> None:
            if chunk_name in route.request.url:
                time.sleep(1.2)
            route.continue_()

        return handle

    # Date added can put the second photo outside the virtual window when
    # the Inspector opens. Keep both targets together for the retry checks.
    gallery_url = f"{base_url}?sort=builtin:name:asc"
    inspector_context = browser.new_context(viewport={"width": 1280, "height": 900})
    inspector_context.add_init_script(LAZY_SURFACE_FRAME_INIT_SCRIPT)

    def handle_inspector_chunk(route: Any) -> None:
        if "CompareViewer-" in route.request.url:
            route.abort()
            return
        delayed_chunk("Inspector-")(route)

    inspector_context.route("**/*.js", handle_inspector_chunk)
    inspector_page_errors: list[str] = []
    try:
        inspector_page = inspector_context.new_page()
        inspector_page.on("pageerror", lambda error: inspector_page_errors.append(str(error)))
        inspector_page.set_default_timeout(browser_timeout_ms)
        inspector_page.goto(gallery_url, wait_until="domcontentloaded")
        wait_for_grid(inspector_page, browser_timeout_ms)
        first = inspector_page.locator(f'[id="cell-{quote(first_path, safe="")}"]')
        wait_for_selectable_cell(first)
        first.click()
        inspector_page.locator(".inspector-preview-shell").wait_for(
            state="visible",
            timeout=browser_timeout_ms,
        )
        inspector_page.wait_for_timeout(80)
        inspector_frames = stop_lazy_surface_trace(inspector_page)
    finally:
        inspector_context.close()

    compare_browser = browser.browser_type.launch(headless=True)
    compare_context = compare_browser.new_context(viewport={"width": 1280, "height": 900})
    compare_context.add_init_script(LAZY_SURFACE_FRAME_INIT_SCRIPT)
    compare_context.add_init_script(
        """(() => {
          window.requestIdleCallback = callback => {
            window.__lensletDeferredIdleCallback = callback;
            return 1;
          };
          window.cancelIdleCallback = () => {};
        })();"""
    )
    compare_context.route("**/*.js", delayed_chunk("CompareViewer-"))
    compare_page_errors: list[str] = []
    try:
        compare_page = compare_context.new_page()
        compare_page.on("pageerror", lambda error: compare_page_errors.append(str(error)))
        compare_page.set_default_timeout(browser_timeout_ms)
        compare_page.goto(gallery_url, wait_until="domcontentloaded")
        wait_for_grid(compare_page, browser_timeout_ms)
        for path in (first_path, second_path):
            cell = compare_page.locator(f'[id="cell-{quote(path, safe="")}"]')
            wait_for_selectable_cell(cell)
            cell.click(modifiers=["Control"])
        compare_page.get_by_role("button", name="Compare selection", exact=True).click()
        compare_page.wait_for_function(
            """() => Boolean(document.querySelector('[aria-label="Compare images"]')?.getAttribute('data-compare-presented-pair'))""",
            timeout=browser_timeout_ms,
        )
        compare_page.wait_for_timeout(80)
        compare_frames = stop_lazy_surface_trace(compare_page)
    finally:
        compare_context.close()
        compare_browser.close()

    inspector_timing = lazy_surface_timing(
        inspector_frames,
        fallback_key="inspectorFallback",
        copy_key="inspectorCopy",
    )
    compare_timing = lazy_surface_timing(
        compare_frames,
        fallback_key="overlayFallback",
        copy_key="overlayCopy",
    )
    violations: list[str] = []
    for name, timing in (("Inspector", inspector_timing), ("Compare", compare_timing)):
        if timing["fallback_frame_count"] == 0:
            violations.append(f"{name} cold chunk did not reproduce a lazy fallback")
        if timing["loading_copy_frame_count"] == 0:
            violations.append(f"{name} slow chunk never painted delayed loading copy")
        offset = timing["first_loading_copy_offset_ms"]
        if offset is not None and float(offset) < 780.0:
            violations.append(f"{name} lazy loading copy painted before 800ms")
    if any(
        "Loading inspector" in str(frame.get("text", "")) and not frame.get("inspectorCopy")
        for frame in inspector_frames
    ):
        violations.append("Inspector painted loading copy before its delayed slot enabled")
    if any(
        "Loading images" in str(frame.get("text", "")) and frame.get("overlayFallback") is not None
        and not frame.get("overlayCopy")
        for frame in compare_frames
    ):
        violations.append("Compare painted loading copy before its delayed slot enabled")
    if inspector_page_errors:
        violations.append(f"Inspector cold chunk raised page errors: {inspector_page_errors}")
    if compare_page_errors:
        violations.append(f"Compare cold chunk raised page errors: {compare_page_errors}")
    violations.extend(exercise_tool_retry(browser, gallery_url, browser_timeout_ms, first_path, second_path))
    return {
        "inspector": inspector_timing,
        "compare": compare_timing,
        "page_errors": {
            "inspector": inspector_page_errors,
            "compare": compare_page_errors,
        },
        "violations": violations,
    }
