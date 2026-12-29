"""Browser init scripts for Sprint 6 media and boot stability evidence."""

from __future__ import annotations

import json
from collections.abc import Callable
from io import BytesIO
from typing import Any
from urllib.parse import parse_qs, quote, unquote, urlparse

from PIL import Image

from scripts.browser.gui_jitter.fixtures import jpeg_payload
from scripts.browser.gui_jitter.shared import wait_for_grid, wait_for_selectable_cell
from scripts.smoke_harness import SmokeFailure

COMPARE_EXPECTED_RGB = {
    "/quick_00_meta.png": (72, 36, 120),
    "/quick_01_meta.png": (36, 126, 74),
    "/sample_001.jpg": (44, 77, 140),
}
RANKING_EXPECTED_RGB = {
    "0": (48, 92, 156),
    "1": (168, 62, 52),
}
PIXEL_TOLERANCE = 24

MEDIA_DELAY_INIT_SCRIPT = r"""
(() => {
  window.__lensletMediaDelays = window.__lensletMediaDelays || {};
  window.__lensletMediaFailures = window.__lensletMediaFailures || {};
  window.__lensletMediaFailureDeliveries = window.__lensletMediaFailureDeliveries || [];
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const raw = typeof input === 'string' ? input : input.url;
    const url = new URL(raw, window.location.href);
    const path = url.searchParams.get('path') || '';
    const identity = `${url.pathname}\u0000${path}`;
    const delay = Number(window.__lensletMediaDelays[identity] || 0);
    const response = await originalFetch(input, init);
    if (delay > 0) await new Promise(resolve => window.setTimeout(resolve, delay));
    if (window.__lensletMediaFailures[identity]) {
      window.__lensletMediaFailureDeliveries.push(identity);
      return new Response(new Uint8Array([0, 1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'image/jpeg' },
      });
    }
    return response;
  };
})();
"""

BOOT_FRAME_INIT_SCRIPT = r"""
(() => {
  window.__lensletBootFrames = [];
  window.__lensletBootTraceRunning = true;
  const sample = () => {
    if (!window.__lensletBootTraceRunning) return;
    const shell = document.querySelector('[data-boot-shell]');
    const root = document.querySelector('.ranking-root');
    const tray = document.querySelector('.ranking-unranked-tray');
    const workspace = document.querySelector('.ranking-workspace');
    window.__lensletBootFrames.push({
      now: performance.now(),
      shell: Boolean(shell),
      copyVisible: shell?.getAttribute('data-loading-copy-visible') === 'true',
      text: document.body?.innerText || '',
      rankingReady: Boolean(root),
      trayHeight: tray?.getBoundingClientRect().height ?? null,
      workspaceHeight: workspace?.getBoundingClientRect().height ?? null,
      shellRect: shell ? {
        width: shell.getBoundingClientRect().width,
        height: shell.getBoundingClientRect().height,
      } : null,
    });
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
})();
"""

RANKING_DECODE_DELAY_INIT_SCRIPT = r"""
(() => {
  const originalDecode = HTMLImageElement.prototype.decode;
  HTMLImageElement.prototype.decode = function() {
    const decode = () => originalDecode.call(this);
    if (!this.src.includes('probe_id=1')) return decode();
    return new Promise((resolve, reject) => {
      window.setTimeout(() => decode().then(resolve, reject), 1200);
    });
  };
})();
"""


def _rgb_matches(pixel: Any, expected: tuple[int, int, int]) -> bool:
    if not isinstance(pixel, list) or len(pixel) < 3:
        return False
    return max(abs(int(pixel[index]) - expected[index]) for index in range(3)) <= PIXEL_TOLERANCE


def _compare_pixel_mismatch(frame: dict[str, Any], source_column: str) -> bool:
    paths = [frame.get("presentedA"), frame.get("presentedB")]
    pixels = frame.get("pixels")
    if not isinstance(pixels, list) or len(pixels) != 2:
        return any(paths)
    for path, pixel in zip(paths, pixels, strict=True):
        if path is None:
            continue
        # The grid probe has already switched the workspace's image column.
        expected = COMPARE_EXPECTED_RGB.get(str(path))
        if path == "/quick_01_meta.png" and source_column == "source_alt":
            expected = (188, 42, 116)
        if expected is None or not _rgb_matches(pixel, expected):
            return True
    return False


def _ranking_pixel_mismatch(frame: dict[str, Any]) -> bool:
    presented = frame.get("presented")
    if presented is None:
        return False
    expected = RANKING_EXPECTED_RGB.get(str(presented))
    return expected is None or not _rgb_matches(frame.get("pixel"), expected)


def _exercise_cold_thumbnail(
    browser: Any,
    base_url: str,
    browser_timeout_ms: float,
) -> dict[str, Any]:
    context = browser.new_context(viewport={"width": 1280, "height": 900})
    context.add_init_script(
        MEDIA_DELAY_INIT_SCRIPT
        + "\nwindow.__lensletMediaDelays['/thumb\\u0000/sample_000.jpg'] = 700;"
    )
    try:
        page = context.new_page()
        page.set_default_timeout(browser_timeout_ms)
        page.goto(base_url, wait_until="domcontentloaded")
        wait_for_grid(page, browser_timeout_ms)
        scroll_root = page.locator('[role="grid"][aria-label="Gallery"]').first
        scroll_root.evaluate("element => { element.scrollTop = element.scrollHeight; }")
        cold_cell = page.locator(f'[id="cell-{quote("/sample_000.jpg", safe="")}"]').first
        cold_cell.wait_for(state="visible", timeout=browser_timeout_ms)
        page.wait_for_timeout(60)

        def snapshot() -> dict[str, Any]:
            return cold_cell.evaluate(
                """cell => {
                  const image = cell.querySelector('img[data-thumbnail-reveal]');
                  const rect = cell.getBoundingClientRect();
                  return {
                    reveal: image?.getAttribute('data-thumbnail-reveal') || null,
                    opacity: image ? Number(getComputedStyle(image).opacity) : 0,
                    width: rect.width,
                    height: rect.height,
                  };
                }"""
            )

        pending = snapshot()
        cold_cell.locator('img[data-thumbnail-reveal="decoded"]').wait_for(
            state="visible",
            timeout=browser_timeout_ms,
        )
        page.wait_for_timeout(200)
        return {"pending": pending, "decoded": snapshot()}
    finally:
        context.close()


def _exercise_compare_media(
    browser: Any,
    base_url: str,
    browser_timeout_ms: float,
    source_column: str,
) -> dict[str, Any]:
    context = browser.new_context(viewport={"width": 1280, "height": 900})
    context.add_init_script(
        MEDIA_DELAY_INIT_SCRIPT
        + "\nlocalStorage.setItem('compareOrderMode', 'selection');"
        + "\nwindow.__lensletMediaDelays['/file\\u0000/quick_01_meta.png'] = 600;"
        + "\nwindow.__lensletMediaFailures['/file\\u0000/quick_01_meta.png'] = true;"
        # The gallery can cache the thumbnail before Compare opens. Hold
        # both Compare resources at decode, independent of their fetch time.
        + """
        const compareReady = new Promise(resolve => { window.releaseCompare = resolve });
        const decode = HTMLImageElement.prototype.decode;
        HTMLImageElement.prototype.decode = async function() {
          await decode.call(this);
          if (this.dataset.currentPath === '/sample_001.jpg') await compareReady;
        };
        """
    )
    try:
        page = context.new_page()
        page.set_default_timeout(browser_timeout_ms)
        # The three fixtures sort next to one another regardless of their
        # creation time or how many offscreen rows the grid keeps mounted.
        page.goto(f"{base_url}?sort=builtin:name:asc", wait_until="domcontentloaded")
        wait_for_grid(page, browser_timeout_ms)
        for path in ("/quick_01_meta.png", "/quick_00_meta.png", "/sample_001.jpg"):
            cell = page.locator(f'[id="cell-{quote(path, safe="")}"]')
            wait_for_selectable_cell(cell)
            cell.click(modifiers=["Control"])
        page.wait_for_function(
            """() => JSON.parse(document.querySelector('[data-browse-shell]')?.getAttribute('data-selected-paths') || '[]').length === 3""",
            timeout=browser_timeout_ms,
        )
        selected_paths = page.evaluate(
            """() => JSON.parse(document.querySelector('[data-browse-shell]')?.getAttribute('data-selected-paths') || '[]')"""
        )
        failure_identity = "/file\u0000/quick_01_meta.png"
        page.get_by_role("button", name="Compare selection", exact=True).click()
        dialog = page.locator('[role="dialog"][aria-label="Compare images"]').first
        dialog.wait_for(state="visible", timeout=browser_timeout_ms)
        page.wait_for_function(
            """() => Boolean(document.querySelector('[aria-label="Compare images"]')?.getAttribute('data-compare-presented-pair'))""",
            timeout=browser_timeout_ms,
        )
        initial_pair = dialog.evaluate(
            """node => ({
              a: node.getAttribute('data-compare-a-path'),
              b: node.getAttribute('data-compare-b-path'),
            })"""
        )
        page.evaluate(
            """() => {
              const samplePixel = image => {
                if (!image?.complete || image.naturalWidth <= 0) return null;
                try {
                  const canvas = document.createElement('canvas');
                  canvas.width = 1;
                  canvas.height = 1;
                  const context = canvas.getContext('2d', { willReadFrequently: true });
                  context.drawImage(
                    image,
                    Math.floor(image.naturalWidth / 2),
                    Math.floor(image.naturalHeight / 2),
                    1,
                    1,
                    0,
                    0,
                    1,
                    1,
                  );
                  return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
                } catch {
                  return null;
                }
              };
              window.__lensletCompareMediaFrames = [];
              window.__lensletCompareMediaTraceRunning = true;
              const sample = () => {
                if (!window.__lensletCompareMediaTraceRunning) return;
                const dialog = document.querySelector('[aria-label="Compare images"]');
                if (dialog) {
                  const imageNodes = Array.from(dialog.querySelectorAll('img[data-compare-image]'));
                  window.__lensletCompareMediaFrames.push({
                    now: performance.now(),
                    targetA: dialog.getAttribute('data-compare-target-a-path'),
                    targetB: dialog.getAttribute('data-compare-target-b-path'),
                    presentedA: dialog.getAttribute('data-compare-a-path'),
                    presentedB: dialog.getAttribute('data-compare-b-path'),
                    labels: Array.from(dialog.querySelectorAll('.compare-label [title]'))
                      .map(node => node.getAttribute('title')),
                    images: imageNodes.map(node => node.getAttribute('data-current-path')),
                    pixels: imageNodes.map(samplePixel),
                    errorCount: dialog.querySelectorAll('.media-error-overlay').length,
                    failureDeliveryCount: window.__lensletMediaFailureDeliveries.length,
                  });
                }
                requestAnimationFrame(sample);
              };
              requestAnimationFrame(sample);
            }"""
        )
        dialog.get_by_role("button", name="Next pair", exact=True).click()
        page.wait_for_function(
            """identity => window.__lensletMediaFailureDeliveries.includes(identity)
              && window.__lensletCompareMediaFrames.filter(frame => frame.targetB === '/sample_001.jpg').length >= 12""",
            arg=failure_identity,
            timeout=browser_timeout_ms,
        )
        page.evaluate("() => window.releaseCompare()")
        page.wait_for_function(
            """() => {
              const dialog = document.querySelector('[aria-label="Compare images"]');
              return dialog
                && dialog.getAttribute('data-compare-target-a-path') === dialog.getAttribute('data-compare-a-path')
                && dialog.getAttribute('data-compare-target-b-path') === dialog.getAttribute('data-compare-b-path');
            }""",
            timeout=browser_timeout_ms,
        )
        page.wait_for_timeout(80)
        frames = page.evaluate(
            """() => {
              window.__lensletCompareMediaTraceRunning = false;
              return window.__lensletCompareMediaFrames || [];
            }"""
        )
        final_pair = dialog.evaluate(
            """node => ({
              targetA: node.getAttribute('data-compare-target-a-path'),
              targetB: node.getAttribute('data-compare-target-b-path'),
              presentedA: node.getAttribute('data-compare-a-path'),
              presentedB: node.getAttribute('data-compare-b-path'),
            })"""
        )
        identity_mixed = [
            frame
            for frame in frames
            if frame.get("labels") != [frame.get("presentedA"), frame.get("presentedB")]
            or frame.get("images") != [frame.get("presentedA"), frame.get("presentedB")]
            or int(frame.get("errorCount", 0)) > 0
        ]
        pixel_mixed = [frame for frame in frames if _compare_pixel_mismatch(frame, source_column)]
        retained = [
            frame
            for frame in frames
            if (frame.get("targetA"), frame.get("targetB"))
            != (frame.get("presentedA"), frame.get("presentedB"))
        ]
        failure_delivery_frames = [
            frame for frame in frames if int(frame.get("failureDeliveryCount", 0)) > 0
        ]
        return {
            "source_column": source_column,
            "initial_pair": initial_pair,
            "selected_paths": selected_paths,
            "final_pair": final_pair,
            "frame_count": len(frames),
            "retained_frame_count": len(retained),
            "mixed_identity_frame_count": len(identity_mixed),
            "mixed_pixel_frame_count": len(pixel_mixed),
            "mixed_identity_samples": identity_mixed[:3],
            "mixed_pixel_samples": pixel_mixed[:3],
            "superseded_failure_frame_count": len(failure_delivery_frames),
        }
    finally:
        context.close()


def _check_compare_hold(page: Any, original: bytes) -> None:
    """Keep a held side visible as both original images replace the previews."""
    pending: list[Any] = []

    def delay_original(route: Any) -> None:
        pending.append(route)

    # Start with cold originals. Viewer can already have prefetched both.
    page.route("**/file?*", delay_original)
    page.reload(wait_until="domcontentloaded")
    cells = page.get_by_role("gridcell")
    for index in range(3):
        cells.nth(index).locator('img[data-thumbnail-reveal="decoded"]').wait_for()
        cells.nth(index).click(modifiers=["Control"] if index else [])
    page.get_by_role("button", name="Compare selection").click()
    page.wait_for_function("""() =>
      document.querySelectorAll('[data-compare-image][data-resource-kind=thumbnail]').length === 2""")
    page.mouse.move(490, 350)
    page.mouse.down()
    page.locator('[data-compare-preview=B]').wait_for()
    page.evaluate("""() => {
      const dialog = document.querySelector('.compare-dialog');
      const frames = window.holdFrames = [];
      function sample() {
        const img = document.elementFromPoint(150, 350)?.querySelector('[data-compare-image]');
        const originals = dialog.querySelectorAll('[data-compare-image][data-resource-kind=full]');
        frames.push([dialog.dataset.comparePreview, img?.dataset.compareImage,
          Boolean(img?.complete && img.naturalWidth), originals.length]);
        if (!frames.slice(-3).every(frame => frame[3] === 2)) requestAnimationFrame(sample);
      }
      sample();
    }""")
    page.unroute("**/file?*", delay_original)
    for route in pending:
        route.fulfill(body=original, content_type="image/png")
    page.wait_for_function("holdFrames.slice(-3).every(frame => frame[3] === 2)")
    frames = page.evaluate("holdFrames")
    if any(frame[:3] != ["B", "b", True] for frame in frames):
        raise SmokeFailure(f"Compare lost the held image during decode: {frames[:5]} ... {frames[-3:]}")
    page.keyboard.press("Shift+Tab")
    page.locator('[data-image-slider]:focus').wait_for()
    if page.locator('[data-compare-preview]').count():
        raise SmokeFailure("The comparison divider received focus while hidden by a preview")
    page.mouse.up()


def _check_compare_preview(page: Any) -> None:
    """At 1:1 the entire image should switch without moving either original."""
    page.wait_for_function("""() =>
      document.querySelectorAll('[data-compare-image][data-resource-kind="full"]').length === 2""")
    page.evaluate("""() => {
      const slider = document.activeElement;
      const split = slider.value;
      const dialog = slider.closest('.compare-dialog');
      const images = [...dialog.querySelectorAll('[data-compare-image]')];
      const snapshot = () => images.map(img => [img.currentSrc, img.style.transform,
        img.isConnected && img.complete && img.naturalWidth && img.dataset.currentPath]);
      const before = JSON.stringify(snapshot());
      window.watchPreview = type => {
        const check = window.previewCheck = { frames: [] };
        const paint = () => {
          const layers = [0.25, 0.75].map(fraction => {
            const layer = document.elementFromPoint(innerWidth * fraction, innerHeight / 2);
            return layer?.querySelector('[data-compare-image]')?.dataset.compareImage;
          });
          if (document.activeElement !== slider || slider.value !== split ||
              JSON.stringify(snapshot()) !== before) check.changed = true;
          check.frames.push([dialog.dataset.comparePreview, ...layers]);
          if (check.frames.length < 3) requestAnimationFrame(paint);
        };
        window.addEventListener(type, () => requestAnimationFrame(paint), {capture: true, once: true});
      };
    }""")
    for action, key, expected in (
        ("down", "1", ["A", "a", "a"]), ("down", "2", ["B", "b", "b"]),
        ("up", "2", ["A", "a", "a"]), ("up", "1", [None, "a", "b"]),
    ):
        page.evaluate("action => watchPreview('key' + action)", action)
        (page.keyboard.down if action == "down" else page.keyboard.up)(key)
        page.wait_for_function("previewCheck.frames.length === 3")
        result = page.evaluate("previewCheck")
        if result.get("changed") or result["frames"] != [expected] * 3:
            raise SmokeFailure(f"Compare preview lost the image, zoom or divider on {key} {action}: {result}")


def _check_image_pan(page: Any, image: Any, control: Any) -> None:
    """Check the next paint with the slider focused, then reverse a drag at the image edge."""
    source = image.evaluate("img => img.currentSrc")

    def pan(kind: str, move: Callable[[], None]) -> list[float]:
        # Register after the stage handler, before Playwright sends the input.
        image.evaluate("""(img, [kind, src]) => {
          window.panFrame = null;
          function read(event) {
            if (kind === 'keydown' && event.key !== 'ArrowRight') return;
            window.removeEventListener(kind, read);
            requestAnimationFrame(() => {
              const rect = img.getBoundingClientRect();
              const actual = document.querySelector('.media-actual').ariaPressed === 'true';
              window.panFrame = img.isConnected && img.complete && img.currentSrc === src && img.naturalWidth === 6144
                && actual && rect.width === 6144 && getComputedStyle(img).opacity === '1' ? [rect.x, rect.y] : [];
            });
          }
          window.addEventListener(kind, read);
        }""", [kind, source])
        move()
        point = page.wait_for_function("window.panFrame").json_value()
        if not point:
            raise SmokeFailure("Expected the same decoded image at 1:1 after zoom and pan")
        return point

    before = image.bounding_box()
    if not before:
        raise SmokeFailure("Expected a visible image before panning")
    value = control.input_value()
    shifted = pan("keydown", lambda: control.press("Shift+ArrowRight"))
    if control.input_value() != value or abs(before["x"] - shifted[0] - 64) > 1:
        raise SmokeFailure("Shift + arrow did not pan while the image slider had focus")
    page.mouse.move(210, 350)
    page.mouse.down()
    edge = pan("pointermove", lambda: page.mouse.move(210, 550))
    reverse = pan("pointermove", lambda: page.mouse.move(210, 530))
    page.mouse.up()
    if edge[1] <= before["y"] or abs(edge[1] - reverse[1] - 20) > 1:
        raise SmokeFailure(f"Image did not follow the pointer back from the edge: {edge!r} → {reverse!r}")
    control.focus()


def _check_compressed_viewer(page: Any, base_url: str, original: bytes) -> None:
    """The default covers cold viewer links, neighboring photos and 1:1."""
    preview = BytesIO()
    Image.new("RGB", (1536, 48), (24, 80, 160)).save(preview, format="JPEG")
    files: list[str] = []
    previews: list[Any] = []
    waiting: dict[str, Any] = {}
    held: set[str] = set()

    def serve_preview(route: Any) -> None:
        previews.append(route)
        target = parse_qs(urlparse(route.request.url).query)["path"][0]
        if target in held:
            waiting[target] = route
        elif len(previews) > 1:
            route.fulfill(body=preview.getvalue(), content_type="image/jpeg")

    def serve_original(route: Any) -> None:
        files.append(route.request.url)
        route.fulfill(body=original, content_type="image/png")

    page.route("**/preview?*", serve_preview)
    page.route("**/file?*", serve_original)
    page.set_viewport_size({"width": 1366, "height": 768})
    page.goto(base_url, wait_until="domcontentloaded")
    settings = page.locator(".theme-settings-menu-trigger-sidebar")
    switch = page.get_by_role("switch", name="Use compressed previews")
    settings.click()
    if not switch.is_checked() or page.evaluate("localStorage.getItem('viewerQuality')") is not None:
        raise SmokeFailure("A fresh gallery must use previews without storing a preference")
    page.get_by_role("button", name="Close settings").click()
    cells = page.get_by_role("gridcell")
    trigger = cells.first.locator(".grid-item-preview-hotspot")
    first, second, third = [
        unquote(cells.nth(i).get_attribute("id").removeprefix("cell-")) for i in range(3)
    ]
    total = page.locator(".toolbar-count").text_content().removesuffix(" items")
    held.update((second, third))
    with page.expect_request("**/preview?*"):
        trigger.hover()
    with page.expect_request(lambda r: "/preview?" in r.url and r.headers.get("x-lenslet-prefetch") == "viewer"):
        trigger.click()
        page.get_by_role("dialog", name="Image viewer").wait_for()
        previews[0].fulfill(body=preview.getvalue(), content_type="image/jpeg")
    if any(route.request.url == previews[0].request.url for route in previews[1:]):
        raise SmokeFailure("Opening the magnifier restarted its pending preview")

    # Both transfers are in flight at the first step. Only a new neighbor
    # can start after that step. The third photo must keep its original read.
    page.wait_for_function("""() => window.__lensletBrowseHotpath.requestBudget.inflight.file === 2""")
    page.evaluate("""([paths, total]) => {
        const trace = window.orderFrames = [];
        const zoom = document.querySelector('.media-zoom').getBoundingClientRect().left;
        function read() {
            const layer = document.querySelector('[data-viewer-loading-state]');
            const img = layer?.querySelector('img[data-viewer-image]:not([aria-hidden])');
            const label = document.querySelector('.viewer-progress');
            const position = paths.indexOf(layer?.dataset.presentedPath) + 1;
            if (!position || !img?.complete || !img.naturalWidth || img.dataset.currentPath !== paths[position - 1]
                || !label?.offsetWidth || label.textContent !== 'Image ' + position + ' of ' + total
                || document.querySelector('.media-zoom')?.getBoundingClientRect().left !== zoom) {
                trace.push([position, label?.textContent, img?.dataset.currentPath]);
                return;
            }
            if (trace.at(-1) !== position) trace.push(position);
            if (position !== paths.length) requestAnimationFrame(read);
        }
        read();
    }""", [[first, second, third], total])
    for old, target in ((first, second), (second, third)):
        page.keyboard.press("ArrowRight")
        page.wait_for_function("""([old, target]) => {
            const layer = document.querySelector('[data-viewer-loading-state]');
            const photo = layer?.querySelector('img[data-viewer-image]:not([aria-hidden])');
            return layer?.dataset.currentPath === target && layer.dataset.presentedPath === old
                && photo?.dataset.currentPath === old && photo.complete && photo.naturalWidth > 0;
        }""", arg=[old, target])
        if page.get_by_role("button", name="Image actions", exact=True).is_enabled():
            raise SmokeFailure("Image actions were available between two different viewer photos")
        held.remove(target)
        waiting.pop(target).fulfill(body=preview.getvalue(), content_type="image/jpeg")
        page.wait_for_function("""path => {
            const layer = document.querySelector('[data-viewer-loading-state=ready]');
            const photo = layer?.querySelector('img[data-viewer-image=preview]:not([aria-hidden])');
            return layer?.dataset.presentedPath === path && photo?.dataset.currentPath === path
                && photo.complete && photo.naturalWidth === 1536;
        }""", arg=target)
    page.wait_for_function("orderFrames.at(-1) === 3 || Array.isArray(orderFrames.at(-1))")
    frames = page.evaluate("orderFrames")
    if frames != [1, 2, 3]:
        raise SmokeFailure(f"Viewer progress or zoom drifted away from the displayed photo: {frames!r}")
    paths = [parse_qs(urlparse(route.request.url).query)["path"][0] for route in previews]
    if files or paths.count(second) != 1 or paths.count(third) != 1:
        raise SmokeFailure(f"Viewer navigation restarted an adjacent preview or requested an original: {paths!r}")

    actions = page.get_by_role("button", name="Image actions", exact=True)
    actions.press("Enter")
    with page.expect_download() as transfer:
        page.get_by_role("menuitem", name="Download original", exact=True).press("Enter")
    if [parse_qs(urlparse(url).query)["path"][0] for url in files] != [third] or (
        transfer.value.path().read_bytes() != original
    ):
        raise SmokeFailure("The viewer downloaded the wrong photo or resolution")
    if not actions.evaluate("button => button === document.activeElement"):
        raise SmokeFailure("The viewer download lost keyboard focus")
    files.clear()
    page.reload(wait_until="domcontentloaded")
    photo = page.locator('img[data-viewer-image="preview"]')
    photo.wait_for()
    page.keyboard.press("z")
    page.get_by_role("button", name="1:1 actual size of preview", exact=True, pressed=True).wait_for()
    page.locator(".media-preview-label").wait_for()
    if files or photo.evaluate("img => img.getBoundingClientRect().width") != 1536:
        raise SmokeFailure(f"1:1 did not use the compressed preview exclusively: {files!r}")

    settings.click()
    # The switch can change immediately. The zoom label belongs to the visible pixels.
    switch.evaluate("""button => {
      const pixel = document.createElement('canvas').getContext('2d', {willReadFrequently: true});
      const frames = window.qualityFrames = [];
      button.addEventListener('click', () => requestAnimationFrame(function read() {
        const img = document.querySelector('img[data-viewer-image]:not([aria-hidden])');
        const preview = !!document.querySelector('.media-preview-label');
        if (!img?.complete || !img.currentSrc || getComputedStyle(img).opacity !== '1' ||
            img.getBoundingClientRect().width !== (preview ? 1536 : 6144)) return frames.push('mixed');
        pixel.drawImage(img, 0, 0);
        const blue = pixel.getImageData(0, 0, 1, 1).data[2];
        if (preview !== (blue > 100)) return frames.push('mixed');
        frames.push(preview ? 'preview' : 'original');
        if (preview) requestAnimationFrame(read);
      }), {once: true});
    }""")
    switch.click()
    page.wait_for_function("qualityFrames.some(frame => frame !== 'preview')")
    if page.evaluate("qualityFrames.includes('mixed')"):
        raise SmokeFailure("Viewer quality changed out of sync with the displayed pixels")
    preview_count = len(previews)
    page.reload(wait_until="domcontentloaded")
    page.locator('img[data-viewer-image="full"]').wait_for()
    if len(previews) != preview_count or page.evaluate("localStorage.getItem('viewerQuality')") != "original":
        raise SmokeFailure("Reload lost the explicit choice to use originals")


def _exercise_image_detail(browser: Any, base_url: str, browser_timeout_ms: float) -> dict[str, int]:
    """At 100% a half-pixel translation blends alternating columns into gray."""
    context = browser.new_context(viewport={"width": 641, "height": 700})
    try:
        context.set_default_timeout(browser_timeout_ms)
        page = context.new_page()
        payload = BytesIO()
        Image.frombytes("L", (6144, 192), b"\x00\xff" * (3072 * 192)).save(payload, format="PNG")
        page.add_init_script("localStorage.setItem('viewerQuality', 'original')")
        page.route("**/file?*", lambda route: route.fulfill(body=payload.getvalue(), content_type="image/png"))
        page.goto(base_url, wait_until="domcontentloaded")
        cells = page.get_by_role("gridcell")

        def inspect(selector: str, slider: str) -> int:
            def wait_for_width(width: int) -> None:
                page.wait_for_function(
                    "([selector, width]) => document.querySelector(selector)?.getBoundingClientRect().width === width",
                    arg=[selector, width],
                )

            image = page.locator(selector)
            image.wait_for()
            path = image.get_attribute("data-current-path")
            # This original needs more than 8× fit. Verify both ways to reach it.
            actual = page.get_by_role("button", name="1:1 actual size", exact=True)
            actual.click()
            wait_for_width(6144)
            # The selected zoom is an absolute scale, even when the fitted
            # width changes. Include the first frame at the new stage size.
            page.evaluate(
                """selector => {
                  window.detailFrames = [];
                  const img = document.querySelector(selector);
                  const toggle = document.querySelector('.media-actual');
                  function read() {
                    window.detailFrames.push([innerWidth, img.getBoundingClientRect().width,
                      img.complete && img.naturalWidth, toggle.ariaPressed]);
                  }
                  addEventListener('resize', () => requestAnimationFrame(() => {
                    read();
                    requestAnimationFrame(read);
                  }), {once: true});
                }""",
                selector,
            )
            page.set_viewport_size({"width": 711, "height": 700})
            page.wait_for_function("window.detailFrames.length === 2")
            frames = page.evaluate("window.detailFrames")
            if frames != [[711, 6144, 6144, "true"]] * 2:
                raise SmokeFailure(f"{slider} lost original resolution while resizing: {frames!r}")
            page.keyboard.press("z")
            wait_for_width(711)
            page.set_viewport_size({"width": 641, "height": 700})
            wait_for_width(641)

            control = page.get_by_role("slider", name=slider, exact=True)
            previous = int(control.input_value())
            control.press("ArrowRight")
            if int(control.input_value()) != previous + 1:
                raise SmokeFailure(f"{slider} lost its native arrow key")
            for key, width in (("z", 6144), ("-", 5120), ("=", 6144)):
                page.keyboard.press(key)
                wait_for_width(width)
            _check_image_pan(page, image, control)
            page.keyboard.press("z")
            wait_for_width(641)
            page.keyboard.press("z")
            wait_for_width(6144)
            # Sample the composited image to the left of the divider.
            shot = page.screenshot(clip={"x": 210, "y": 350, "width": 40, "height": 1})
            dark, light = Image.open(BytesIO(shot)).convert("L").getextrema()
            if slider == "Comparison divider":
                _check_compare_preview(page)
            page.keyboard.press("d")
            page.wait_for_function(
                """([selector, path]) => {
                  const next = document.querySelector(selector);
                  return next && next.dataset.currentPath !== path && next.complete && next.naturalWidth;
                }""",
                arg=[selector, path],
            )
            return light - dark

        cells.first.locator('img[data-thumbnail-reveal="decoded"]').wait_for()
        missing, following = [
            unquote(cells.nth(i).get_attribute("id").removeprefix("cell-")) for i in (2, 3)
        ]

        def missing_original(route: Any) -> None:
            if parse_qs(urlparse(route.request.url).query).get("path") == [missing]:
                route.fulfill(status=404, json={"detail": "Image unavailable."})
            else:
                route.fallback()

        page.route("**/file?*", missing_original)
        cells.first.press("Enter")
        viewer = inspect('img[data-viewer-image="full"]', "Zoom level")
        # The range keeps native arrow keys. A missing original must not
        # trap letter navigation when the range still has focus.
        page.get_by_role("slider", name="Zoom level", exact=True).press("d")
        page.locator(f'[data-viewer-loading-state="error"][data-presented-path="{missing}"]').wait_for()
        page.keyboard.press("d")
        page.locator(f'img[data-viewer-image="full"][data-current-path="{following}"]').wait_for()
        page.unroute("**/file?*", missing_original)
        page.keyboard.press("Escape")
        # Firefox can still have the image link while history.back() settles.
        page.wait_for_function("!location.hash.startsWith('#!')")
        _check_compare_hold(page, payload.getvalue())
        compare = inspect('img[data-compare-image="a"][data-resource-kind="full"]', "Comparison divider")
        page.close()
        with browser.new_page(viewport={"width": 1366, "height": 768}) as fresh:
            fresh.set_default_timeout(browser_timeout_ms)
            _check_compressed_viewer(fresh, base_url, payload.getvalue())
        return {"viewer": viewer, "compare": compare}
    finally:
        context.close()


def exercise_sprint6_browse_media(
    browser: Any,
    base_url: str,
    browser_timeout_ms: float,
    source_column: str,
) -> dict[str, Any]:
    cold = _exercise_cold_thumbnail(browser, base_url, browser_timeout_ms)
    compare = _exercise_compare_media(browser, base_url, browser_timeout_ms, source_column)
    detail = _exercise_image_detail(browser, base_url, browser_timeout_ms)
    pending = cold["pending"]
    decoded = cold["decoded"]
    final_pair = compare["final_pair"]
    violations: list[str] = []
    for surface, contrast in detail.items():
        if contrast < 255 - PIXEL_TOLERANCE:
            violations.append(f"{surface} lost one-pixel detail at 100% zoom")
    if pending["opacity"] > 0 or pending["reveal"] == "decoded":
        violations.append("cold thumbnail became visible before its delayed decode completed")
    if decoded["reveal"] != "decoded" or decoded["opacity"] < 0.99:
        violations.append("cold thumbnail did not reveal after decode")
    if abs(float(pending["width"]) - float(decoded["width"])) > 1.0 or abs(
        float(pending["height"]) - float(decoded["height"])
    ) > 1.0:
        violations.append("cold thumbnail shell changed geometry across decode")
    if compare["mixed_identity_frame_count"]:
        violations.append("Compare mixed presentation identity")
    if compare["mixed_pixel_frame_count"]:
        violations.append("Compare painted wrong or blank pixels")
    if compare["retained_frame_count"] < 10:
        violations.append("Compare slow success did not retain a prior decoded pair long enough")
    if compare["superseded_failure_frame_count"] == 0:
        violations.append("Compare trace did not observe the superseded corrupt resource delivery")
    if (final_pair["targetA"], final_pair["targetB"]) != (
        final_pair["presentedA"],
        final_pair["presentedB"],
    ):
        violations.append("Compare did not atomically settle the delayed target pair")
    return {"cold_thumbnail": cold, "compare": compare, "one_pixel_contrast": detail, "violations": violations}


def install_ranking_probe_routes(context: Any) -> None:
    dataset = {
        "dataset_path": "/probe/ranking.json",
        "instance_count": 1,
        "instances": [
            {
                "instance_id": "probe-instance",
                "instance_index": 0,
                "max_ranks": 2,
                "images": [
                    {
                        "image_id": str(index),
                        "source_path": f"probe_{index}.jpg",
                        "url": f"/rank/image?probe_id={index}",
                    }
                    for index in range(3)
                ],
            }
        ],
    }
    image_payloads = {
        "0": jpeg_payload((48, 92, 156)),
        "1": jpeg_payload((168, 62, 52)),
        "2": b"not-an-image",
    }

    def handle(route: Any) -> None:
        url = urlparse(route.request.url)
        if url.path == "/health":
            route.fulfill(
                json={
                    "ok": True,
                    "mode": "ranking",
                    "workspace_id": "ranking-probe",
                    "can_write": True,
                    "dataset_path": "/probe/ranking.json",
                    "results_path": "/probe/results.jsonl",
                    "instance_count": 1,
                }
            )
        elif url.path == "/rank/dataset":
            route.fulfill(json=dataset)
        elif url.path == "/rank/progress":
            route.fulfill(
                json={
                    "completed_instance_ids": [],
                    "last_completed_instance_index": None,
                    "resume_instance_index": 0,
                    "total_instances": 1,
                }
            )
        elif url.path == "/rank/export":
            route.fulfill(
                json={
                    "dataset_path": "/probe/ranking.json",
                    "results_path": "/probe/results.jsonl",
                    "count": 0,
                    "results": [],
                }
            )
        elif url.path == "/rank/save":
            route.fulfill(status=500, json={"detail": "forced ranking save failure"})
        elif url.path == "/rank/image":
            probe_id = parse_qs(url.query)["probe_id"][0]
            route.fulfill(body=image_payloads[probe_id], content_type="image/jpeg")
        else:
            route.continue_()

    context.route("**/*", handle)


def _stop_boot_trace(page: Any) -> list[dict[str, Any]]:
    return page.evaluate(
        """() => {
          window.__lensletBootTraceRunning = false;
          return window.__lensletBootFrames || [];
        }"""
    )


def _ranking_layout(page: Any) -> dict[str, Any]:
    return page.evaluate(
        """() => {
          const rect = element => element?.getBoundingClientRect() || null;
          return {
            tray: rect(document.querySelector('.ranking-unranked-tray')),
            workspace: rect(document.querySelector('.ranking-workspace')),
            header: rect(document.querySelector('.ranking-header')),
            exportButton: rect(document.querySelector('.ranking-export-button')),
            nextButton: rect(document.querySelector('.ranking-button-primary')),
          };
        }"""
    )


def exercise_sprint6_ranking(
    browser: Any,
    base_url: str,
    browser_timeout_ms: float,
) -> dict[str, Any]:
    fast_context = browser.new_context(viewport={"width": 1280, "height": 840})
    fast_context.add_init_script(BOOT_FRAME_INIT_SCRIPT)
    install_ranking_probe_routes(fast_context)
    try:
        fast_page = fast_context.new_page()
        fast_page.set_default_timeout(browser_timeout_ms)
        fast_page.goto(base_url, wait_until="domcontentloaded")
        fast_page.locator(".ranking-root").wait_for(state="visible", timeout=browser_timeout_ms)
        fast_page.wait_for_timeout(80)
        fast_frames = _stop_boot_trace(fast_page)
    finally:
        fast_context.close()

    context = browser.new_context(viewport={"width": 1280, "height": 840})
    context.add_init_script(
        MEDIA_DELAY_INIT_SCRIPT
        + "\nwindow.__lensletMediaDelays['/rank/dataset\\u0000'] = 1200;"
        + "\nlocalStorage.setItem('lenslet.ranking.unranked_height_px.v1', '5000');"
    )
    context.add_init_script(BOOT_FRAME_INIT_SCRIPT)
    context.add_init_script(RANKING_DECODE_DELAY_INIT_SCRIPT)
    install_ranking_probe_routes(context)
    try:
        page = context.new_page()
        page.set_default_timeout(browser_timeout_ms)
        page.goto(base_url, wait_until="domcontentloaded")
        page.locator(".ranking-root").first.wait_for(state="visible", timeout=browser_timeout_ms)
        page.wait_for_timeout(80)
        slow_frames = _stop_boot_trace(page)
        layout = _ranking_layout(page)

        page.get_by_label("Open probe_0.jpg fullscreen").click()
        fullscreen = page.locator(".ranking-fullscreen").first
        fullscreen.wait_for(state="visible", timeout=browser_timeout_ms)
        page.wait_for_function(
            """() => document.querySelector('.ranking-fullscreen')?.getAttribute('data-fullscreen-presented-id') === '0'""",
            timeout=browser_timeout_ms,
        )
        page.evaluate(
            """() => {
              const samplePixel = image => {
                if (!image?.complete || image.naturalWidth <= 0) return null;
                try {
                  const canvas = document.createElement('canvas');
                  canvas.width = 1;
                  canvas.height = 1;
                  const context = canvas.getContext('2d', { willReadFrequently: true });
                  context.drawImage(
                    image,
                    Math.floor(image.naturalWidth / 2),
                    Math.floor(image.naturalHeight / 2),
                    1,
                    1,
                    0,
                    0,
                    1,
                    1,
                  );
                  return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
                } catch {
                  return null;
                }
              };
              window.__lensletRankingMediaFrames = [];
              window.__lensletRankingMediaTraceRunning = true;
              const sample = () => {
                if (!window.__lensletRankingMediaTraceRunning) return;
                const dialog = document.querySelector('.ranking-fullscreen');
                if (dialog) {
                  const image = dialog.querySelector('[data-fullscreen-image-id]');
                  window.__lensletRankingMediaFrames.push({
                    now: performance.now(),
                    target: dialog.getAttribute('data-fullscreen-target-id'),
                    presented: dialog.getAttribute('data-fullscreen-presented-id') || null,
                    error: dialog.getAttribute('data-fullscreen-error-id') || null,
                    image: image?.getAttribute('data-fullscreen-image-id') || null,
                    label: dialog.querySelector('.ranking-fullscreen-meta span')?.textContent || null,
                    pixel: samplePixel(image),
                  });
                }
                requestAnimationFrame(sample);
              };
              requestAnimationFrame(sample);
            }"""
        )
        page.keyboard.press("d")
        page.wait_for_function(
            """() => document.querySelector('.ranking-fullscreen')?.getAttribute('data-fullscreen-presented-id') === '1'""",
            timeout=browser_timeout_ms,
        )
        page.keyboard.press("d")
        page.wait_for_function(
            """() => document.querySelector('.ranking-fullscreen')?.getAttribute('data-fullscreen-error-id') === '2'""",
            timeout=browser_timeout_ms,
        )
        page.wait_for_timeout(80)
        media_frames = page.evaluate(
            """() => {
              window.__lensletRankingMediaTraceRunning = false;
              return window.__lensletRankingMediaFrames || [];
            }"""
        )
        failed_target = fullscreen.evaluate(
            """dialog => ({
              target: dialog.getAttribute('data-fullscreen-target-id'),
              presented: dialog.getAttribute('data-fullscreen-presented-id'),
              error: dialog.getAttribute('data-fullscreen-error-id'),
            })"""
        )
        page.keyboard.press("Escape")
        page.locator(".ranking-fullscreen").wait_for(state="detached", timeout=browser_timeout_ms)
        rank_disabled = page.get_by_role("button", name="Assign rank 1", exact=True).is_disabled()
        page.keyboard.press("1")
        failed_still_unranked = page.locator(
            '.ranking-column-unranked .ranking-card.is-selected[data-image-id="2"]'
        ).is_visible()
        page.keyboard.press("ArrowLeft")
        page.keyboard.press("1")
        page.locator(".ranking-save-error").wait_for(state="visible", timeout=browser_timeout_ms)
        failed_layout = _ranking_layout(page)

        fast_loading = [frame for frame in fast_frames if frame.get("copyVisible")]
        slow_shell = [frame for frame in slow_frames if frame.get("shell")]
        slow_loading = [frame for frame in slow_shell if frame.get("copyVisible")]
        first_shell_ms = min((float(frame["now"]) for frame in slow_shell), default=0.0)
        first_loading_ms = min((float(frame["now"]) for frame in slow_loading), default=0.0)
        first_layout_frame = next(
            (frame for frame in slow_frames if frame.get("rankingReady")),
            None,
        )
        retained = [
            frame for frame in media_frames if frame.get("target") != frame.get("presented")
        ]
        identity_mixed = [
            frame
            for frame in media_frames
            if frame.get("image") != frame.get("presented")
            or (
                frame.get("presented") is not None
                and frame.get("label") != f"probe_{frame.get('presented')}.jpg"
            )
        ]
        pixel_mixed = [frame for frame in media_frames if _ranking_pixel_mismatch(frame)]
        violations: list[str] = []
        if fast_loading:
            violations.append("fast ranking boot painted loading copy")
        if not slow_loading:
            violations.append("slow ranking boot never painted delayed loading copy")
        elif first_loading_ms - first_shell_ms < 780.0:
            violations.append("slow ranking boot painted loading copy before 800ms")
        if any("Loading ranking session" in str(frame.get("text", "")) for frame in slow_frames):
            violations.append("ranking boot replaced the shared shell with a second loader")
        if (
            not first_layout_frame
            or first_layout_frame.get("trayHeight") is None
            or first_layout_frame.get("workspaceHeight") is None
            or float(first_layout_frame["trayHeight"])
            > float(first_layout_frame["workspaceHeight"]) - 179.0
        ):
            violations.append("restored ranking tray height was not clamped on its first frame")
        tray = layout["tray"]
        workspace = layout["workspace"]
        if not tray or not workspace or float(tray["height"]) > float(workspace["height"]) - 179.0:
            violations.append("restored ranking tray height did not remain clamped")
        if not retained:
            violations.append("delayed fullscreen decode did not retain the prior ranking identity")
        if identity_mixed:
            violations.append(f"ranking fullscreen mixed identity in {len(identity_mixed)} frames")
        if pixel_mixed:
            violations.append(f"ranking fullscreen painted wrong/blank pixels in {len(pixel_mixed)} frames")
        if failed_target != {"target": "2", "presented": "1", "error": "2"}:
            violations.append("ranking decode failure did not retain decoded identity under target error")
        if not rank_disabled or not failed_still_unranked:
            violations.append("ranking board allowed assignment of a failed image")
        for key in ("header", "exportButton", "nextButton"):
            before = layout[key]
            after = failed_layout[key]
            if not before or not after:
                violations.append(f"ranking save-status evidence missed {key}")
                continue
            delta = max(
                abs(float(before[name]) - float(after[name]))
                for name in ("x", "y", "width", "height")
            )
            if delta > 1.0:
                violations.append(f"ranking save failure moved {key}")
        return {
            "boot": {
                "fast_frame_count": len(fast_frames),
                "fast_loading_copy_frames": len(fast_loading),
                "slow_frame_count": len(slow_frames),
                "slow_loading_copy_frames": len(slow_loading),
                "first_loading_copy_offset_ms": first_loading_ms - first_shell_ms,
            },
            "layout": {
                "first_frame": first_layout_frame,
                "settled": layout,
                "save_failed": failed_layout,
            },
            "fullscreen": {
                "frame_count": len(media_frames),
                "retained_frame_count": len(retained),
                "mixed_identity_frame_count": len(identity_mixed),
                "mixed_pixel_frame_count": len(pixel_mixed),
                "failed_target": failed_target,
            },
            "violations": violations,
        }
    finally:
        context.close()
