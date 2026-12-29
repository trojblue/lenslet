"""Observe the Viewer and Inspector together, starting before gallery activation."""

from __future__ import annotations

from io import BytesIO
from typing import Any
from urllib.parse import parse_qs, urlparse

from PIL import Image

from scripts.browser.gui_jitter.shared import wait_for_selectable_cell
from scripts.browser.viewer_probe.config import ViewerProbeFailure
from scripts.browser.viewer_probe.fixtures import DEEP_FOLDER
from scripts.browser.viewer_probe.open_checks import FIXTURE_RGB, PIXEL_TOLERANCE
from scripts.browser.viewer_probe.page import (
    path_from_cell_id,
    seed_storage_script,
    wait_for_shell,
    wait_for_viewer_ready,
    wait_for_visible_grid_cell_ids,
)
from scripts.browser.waits import wait_for_animation_frames

REFRESH_RGB = (19, 200, 112)


def _record_frames(page: Any) -> None:
    page.evaluate("""() => {
      const samples = window.viewerInspectorFrames = [];
      const started = performance.now();
      const pixels = document.createElement('canvas').getContext('2d', {willReadFrequently: true});
      function image(node) {
        if (!node) return null;
        const style = getComputedStyle(node);
        const {naturalWidth, naturalHeight} = node;
        let rgb = null;
        if (node.complete && naturalWidth && naturalHeight) {
          pixels.drawImage(node, naturalWidth / 2, naturalHeight / 2, 1, 1, 0, 0, 1, 1);
          rgb = Array.from(pixels.getImageData(0, 0, 1, 1).data).slice(0, 3);
        }
        return {
          path: node.dataset.currentPath || node.dataset.previewPath,
          src: node.currentSrc, complete: node.complete, naturalWidth, rgb,
          opacity: style.opacity, visible: style.visibility === 'visible' && node.offsetWidth > 0,
          transform: style.transform, alt: node.alt,
        };
      }
      function read() {
        const panel = document.querySelector('[data-inspector-panel]:not([hidden])');
        const dialog = document.querySelector('[data-viewer-loading-state]');
        const filename = document.querySelector('.viewer-filename span[aria-live]');
        const label = filename?.parentElement.getBoundingClientRect();
        const basename = filename?.querySelector('.media-basename');
        const title = panel?.querySelector('.inspector-filename-copy')?.getBoundingClientRect();
        const progress = panel?.parentElement.querySelector('.inspector-progress[role=status]');
        const status = progress?.offsetWidth ? progress.innerText : '';
        const box = status && progress.getBoundingClientRect();
        const close = panel?.parentElement.querySelector('.sidebar-close')?.getBoundingClientRect();
        const viewport = panel?.getBoundingClientRect();
        samples.push({
          elapsedMs: performance.now() - started,
          status, viewerLoading: Boolean(dialog?.querySelector('[data-viewer-loader=neutral]')?.offsetWidth),
          coversTitle: Boolean(box && title?.width && box.left < title.right && box.right > title.left &&
            box.top < title.bottom && box.bottom > title.top),
          target: dialog?.dataset.currentPath, shown: dialog?.dataset.presentedPath,
          filename: filename?.textContent,
          overImage: label && label.bottom > dialog?.getBoundingClientRect().top,
          expanded: filename?.parentElement.hasAttribute('data-expanded'),
          basename: basename && [basename, ...basename.querySelectorAll('span')].every(el =>
            el.clientWidth && el.scrollWidth <= el.clientWidth + 1) ? basename.textContent : null,
          viewer: image(dialog?.querySelector('[data-viewer-image=full]')),
          inspected: panel?.dataset.inspectorPresentedPath, inert: panel?.inert,
          requestedRevision: panel?.dataset.inspectorRequestedResetKey,
          revision: panel?.dataset.inspectorPresentedResetKey,
          retiredPreview: window.retiredPreview,
          busy: panel?.getAttribute('aria-busy'), metadata: panel?.dataset.inspectorMetadataState,
          heading: panel?.querySelector('h2')?.textContent,
          titleVisible: Boolean(title?.width && title.top >= viewport.top - 1 && title.bottom <= viewport.bottom + 1),
          drawerTitle: Boolean(close?.width && title?.width && title.right <= close.left &&
            title.top >= close.top - 1 && title.bottom <= close.bottom + 1),
          scroll: panel?.scrollTop,
          headerHeight: panel?.querySelector('.inspector-preview-shell')?.offsetHeight,
          temporary: panel?.closest('.sidebar-pane')?.dataset.temporary,
          dockedViewer: Boolean(panel?.closest('.app-shell[data-overlay-mode="viewer"] [data-temporary="false"]')),
          preview: image(panel?.querySelector('[data-preview-path]')),
          source: panel?.querySelector('[data-inspector-row-id="basic:source"] button')?.title,
          retry: Boolean(panel?.querySelector('[data-inspector-section-id=metadata] [aria-label=Retry]')),
        });
        window.viewerInspectorFrame = requestAnimationFrame(read);
      }
      read();
    }""")


def _finish_frames(page: Any) -> list[dict[str, Any]]:
    frames = page.evaluate("() => {cancelAnimationFrame(window.viewerInspectorFrame); return window.viewerInspectorFrames}")
    for index, frame in enumerate(frames):
        if frame["coversTitle"]:
            raise ViewerProbeFailure(f"Inspector progress obscured the filename at frame {index}")
        if frame["viewerLoading"] and frame["status"]:
            raise ViewerProbeFailure(f"Viewer and Inspector both reported loading at frame {index}")
    return frames


def _open_first_inspector(page: Any, cell: str, path: str, timeout_ms: float) -> dict[str, Any]:
    # Metadata can finish while another dependency still blocks the first
    # panel. Hold item details until the delayed status has actually painted.
    held: list[Any] = []

    def delay_details(route: Any) -> None:
        if parse_qs(urlparse(route.request.url).query).get("path") == [path]:
            held.append(route)
        else:
            route.continue_()

    page.route("**/item/detail?*", delay_details)
    try:
        target = page.locator(f"[id='{cell}']")
        wait_for_selectable_cell(target)
        _record_frames(page)
        target.click()
        page.wait_for_function(
            "() => window.viewerInspectorFrames.some(frame => frame.status === 'Loading details…')",
            timeout=timeout_ms,
        )
        page.keyboard.press("Enter")
        wait_for_viewer_ready(page, path, timeout_ms)
        wait_for_animation_frames(page, timeout_ms, frames=3)
    finally:
        for route in held:
            route.continue_()
        page.unroute("**/item/detail?*", delay_details)
    _wait_for_inspector(page, path, timeout_ms)
    wait_for_animation_frames(page, timeout_ms, frames=2)
    frames = _finish_frames(page)
    shown = [frame for frame in frames if frame.get("viewer")]
    if not shown or not shown[0].get("filename") or not shown[-1]["titleVisible"]:
        raise ViewerProbeFailure("Viewer did not hand the filename to the cold Inspector")
    for index, frame in enumerate(shown):
        names = [frame.get("filename"), frame.get("heading") if frame["titleVisible"] else None]
        if list(filter(None, names)) != [path.lstrip("/")] or not _has_pixels(frame["viewer"], path):
            raise ViewerProbeFailure(f"Viewer lost the path or photo as the Inspector loaded at frame {index}")
    page.keyboard.press("Escape")
    page.locator("[data-viewer-loading-state]").wait_for(state="detached")
    return next(frame for frame in frames if frame.get("status"))


def _refresh_open_image(page: Any, path: str, timeout_ms: float) -> list[dict[str, Any]]:
    # Simulate replacing the fixture at the same path without altering files.
    width, height = page.locator('[data-viewer-image=full]').evaluate("img => [img.naturalWidth, img.naturalHeight]")
    preview = page.locator('[data-preview-path]').evaluate("img => img.currentSrc")
    page.evaluate("""preview => {
      const revoke = URL.revokeObjectURL.bind(URL);
      URL.revokeObjectURL = url => {
        if (url === preview) window.retiredPreview = true;
        revoke(url);
      };
    }""", preview)
    replacement = BytesIO()
    Image.new("RGB", (width, height), REFRESH_RGB).save(replacement, "PNG")
    held: list[Any] = []
    delaying = True

    def intercept(route: Any) -> None:
        url = urlparse(route.request.url)
        if parse_qs(url.query).get("path") != [path]:
            route.continue_()
        elif delaying and url.path == "/file":
            held.append(route)
        else:
            route.fulfill(body=replacement.getvalue(), content_type="image/png")

    page.route("**/refresh?*", lambda route: route.fulfill(json={}))
    page.route("**/file?*", intercept)
    page.route("**/thumb?*", intercept)
    page.keyboard.press("+")
    page.keyboard.press("Shift+ArrowLeft")
    folder = path.strip("/").split("/")[0]
    page.get_by_role("button", name=f"Open actions for {folder}", exact=True).click()
    _record_frames(page)
    page.get_by_text("Refresh", exact=True).first.click()
    page.wait_for_function(
        """old => Array.from(document.querySelectorAll('[data-inspector-panel] img')).some(
          img => img.currentSrc !== old && img.complete && img.naturalWidth > 0
        )""",
        arg=preview, timeout=timeout_ms,
    )
    # Hold the original through the Inspector's one-second loading threshold.
    page.wait_for_function(
        """() => {
          const frames = window.viewerInspectorFrames;
          const loading = frames.find(frame => frame.viewerLoading);
          return loading && frames.at(-1).elapsedMs - loading.elapsedMs >= 1000;
        }""",
        timeout=timeout_ms,
    )
    wait_for_animation_frames(page, timeout_ms, frames=4)
    delaying = False
    for route in held:
        route.fulfill(body=replacement.getvalue(), content_type="image/png")
    _wait_for_inspector(page, path, timeout_ms)
    wait_for_animation_frames(page, timeout_ms)
    return _finish_frames(page)


def _wait_for_inspector(page: Any, path: str, timeout_ms: float) -> None:
    page.wait_for_function(
        """path => {
          const panel = document.querySelector('[data-inspector-panel]');
          return panel?.dataset.inspectorPresentedPath === path && !panel.inert;
        }""",
        arg=path, timeout=timeout_ms,
    )


def _wait_for_original(page: Any, path: str, timeout_ms: float) -> None:
    # The original must actually be available before releasing its slower
    # metadata. A fixed network delay can miss the race on a busy machine.
    page.wait_for_function(
        """path => Array.from(document.querySelectorAll('[data-viewer-image]')).some(
          img => img.dataset.currentPath === path && img.complete && img.naturalWidth > 0
        )""",
        arg=path, timeout=timeout_ms,
    )
    wait_for_animation_frames(page, timeout_ms, frames=4)


def _finish_decode_after_navigation(page: Any, skipped: str, *, reject: bool = False) -> None:
    # Reproduce an earlier decode settling just as the next preview is
    # queued. A fixed delay would race the browser's rendering schedule.
    page.evaluate("""({path, reject}) => {
      const decode = HTMLImageElement.prototype.decode;
      window.pendingPreviewDecode = false;
      HTMLImageElement.prototype.decode = function () {
        const loaded = decode.call(this);
        if (this.dataset.previewCandidatePath !== path) return loaded;
        HTMLImageElement.prototype.decode = decode;
        return loaded.then(() => new Promise((resolve, fail) => {
          window.pendingPreviewDecode = true;
          const observer = new MutationObserver(() => {
            if (this.isConnected) return;
            observer.disconnect();
            if (reject) fail(new DOMException('Preview was replaced', 'EncodingError'));
            else resolve();
          });
          observer.observe(this.parentElement, {childList: true});
        }));
      };
    }""", {"path": skipped, "reject": reject})


def _navigate_with_held_metadata(
    page: Any, paths: tuple[str, str, str], held: dict[str, Any], timeout_ms: float,
) -> None:
    opened, skipped, last = paths
    _finish_decode_after_navigation(page, skipped)
    for path in paths:
        if path != opened:
            page.keyboard.press("ArrowRight")
        _wait_for_original(page, path, timeout_ms)
        if path not in held:
            raise ViewerProbeFailure(f"Expected held metadata for {path!r}.")
        page.keyboard.press("3")
        if path == skipped:
            page.wait_for_function("() => window.pendingPreviewDecode", timeout=timeout_ms)
            continue
        if path == last:
            held.pop(skipped).continue_()
            held.pop(path).fulfill(status=503, json={"detail": "Metadata unavailable."})
        else:
            held.pop(path).continue_()
        wait_for_viewer_ready(page, path, timeout_ms)
        _wait_for_inspector(page, path, timeout_ms)
        wait_for_animation_frames(page, timeout_ms)

    # Cancel a pending navigation back to the same decoded image. Its new
    # metadata must replace the error without waiting for a second image load.
    _finish_decode_after_navigation(page, skipped, reject=True)
    page.keyboard.press("ArrowLeft")
    _wait_for_original(page, skipped, timeout_ms)
    page.wait_for_function("() => window.pendingPreviewDecode", timeout=timeout_ms)
    with page.expect_request("**/metadata?*"):
        page.keyboard.press("ArrowRight")
    wait_for_viewer_ready(page, last, timeout_ms)
    held.pop(skipped).continue_()
    with page.expect_response(held[last].request.url) as response:
        held.pop(last).continue_()
    if response.value.json().get("path") != last:
        raise ViewerProbeFailure("Metadata did not arrive for the retained image.")
    wait_for_animation_frames(page, timeout_ms, frames=5)


def _return_via_warm_photo(page: Any, via: str, opened: str, timeout_ms: float) -> list[dict[str, Any]]:
    # Send the next key on promotion, before another browser round trip
    # gives a late Inspector snapshot time to catch up.
    _record_frames(page)
    page.evaluate("""via => {
      const viewer = document.querySelector('[data-viewer-loading-state]');
      const observer = new MutationObserver(() => {
        if (viewer.dataset.presentedPath !== via) return;
        observer.disconnect();
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
          code: 'ArrowLeft', key: 'ArrowLeft', bubbles: true, cancelable: true,
        }));
      });
      observer.observe(viewer, {attributes: true, attributeFilter: ['data-presented-path']});
    }""", via)
    page.keyboard.press("ArrowLeft")
    wait_for_viewer_ready(page, opened, timeout_ms)
    _wait_for_inspector(page, opened, timeout_ms)
    wait_for_animation_frames(page, timeout_ms)
    return _finish_frames(page)


def _switch_inspector_layouts(page: Any, path: str, timeout_ms: float) -> list[dict[str, Any]]:
    original = page.viewport_size
    _record_frames(page)
    page.set_viewport_size({"width": 790, "height": 575})
    page.locator("[data-inspector-panel]").evaluate("panel => panel.scrollTop = panel.scrollHeight")
    wait_for_animation_frames(page, timeout_ms)
    page.set_viewport_size({"width": 390, "height": 640})
    page.get_by_role("button", name="Open inspector", exact=True).click()
    _wait_for_inspector(page, path, timeout_ms)
    wait_for_animation_frames(page, timeout_ms)
    # The filename is the only way to distinguish records backed by the
    # same photo when the drawer covers it and Tags is at the scroll edge.
    page.set_viewport_size({"width": 640, "height": 380})
    page.locator("[data-inspector-panel]").evaluate("panel => panel.scrollTop = panel.scrollHeight")
    wait_for_animation_frames(page, timeout_ms)
    page.get_by_role("button", name="Close inspector", exact=True).click()
    page.set_viewport_size(original)
    _wait_for_inspector(page, path, timeout_ms)
    wait_for_animation_frames(page, timeout_ms)
    return [frame for frame in _finish_frames(page) if frame.get("temporary") is not None]


def _resume_keyboard_ratings(page: Any, opened: str, target: str, edits: list[str], timeout_ms: float) -> None:
    # Focused stars handle digits locally. They must still hand navigation
    # back to the viewer before the previous photo's controls are disabled.
    page.get_by_role("button", name="2 stars", exact=True).press("ArrowRight")
    wait_for_viewer_ready(page, target, timeout_ms)
    if not page.locator('[data-toolbar-control="next-image"]:focus').count():
        raise ViewerProbeFailure("Arrow navigation from a docked star lost focus.")
    page.keyboard.press("a")
    wait_for_viewer_ready(page, opened, timeout_ms)
    page.set_viewport_size({"width": 540, "height": 365})
    # Enter can arrive before the resize event. Wait for the drawer opener
    # instead of pressing the previous docked layout's Hide inspector button.
    toggle = page.get_by_role("button", name="Open inspector", exact=True)
    toggle.press("Enter")
    page.get_by_role("button", name="Close inspector", exact=True).press("Escape")
    if not toggle.evaluate("button => button === document.activeElement"):
        raise ViewerProbeFailure("Closing Inspector lost focus on its opener.")
    before = len(edits)
    page.keyboard.press("3")
    page.keyboard.press("ArrowRight")
    wait_for_viewer_ready(page, target, timeout_ms)
    forward = page.get_by_role("button", name="Next image", exact=True)
    if not forward.evaluate("button => button === document.activeElement"):
        raise ViewerProbeFailure("Keyboard navigation left focus on a closed tool.")
    with page.expect_response(lambda response: response.request.method == "PATCH") as saved:
        page.keyboard.press("5")
    if edits[before:] != [target] or saved.value.request.post_data_json.get("set_star") != 5:
        raise ViewerProbeFailure("A rating shortcut targeted the wrong image after closing Inspector.")


def _check_narrow_filenames(context: Any, base_url: str, timeout_ms: float) -> None:
    """A shared long prefix must not hide the difference between consecutive photos."""
    page = context.new_page()
    try:
        page.set_default_timeout(timeout_ms)
        page.set_viewport_size({"width": 390, "height": 920})
        page.add_init_script(seed_storage_script() + "\nlocalStorage.setItem('rightOpen', '0')")
        page.goto(f"{base_url}/#/{DEEP_FOLDER}", wait_until="domcontentloaded")
        cells = wait_for_visible_grid_cell_ids(page, 2, timeout_ms)[:2]
        paths = [path_from_cell_id(cell) for cell in cells]
        _record_frames(page)
        page.locator(f"[id='{cells[0]}']").dblclick()
        wait_for_viewer_ready(page, paths[0], timeout_ms)
        wait_for_animation_frames(page, timeout_ms)
        page.keyboard.press("ArrowRight")
        wait_for_viewer_ready(page, paths[1], timeout_ms)
        wait_for_animation_frames(page, timeout_ms)
        shown = [frame for frame in _finish_frames(page) if frame.get("viewer")]
        if not shown or [shown[0]["shown"], shown[-1]["shown"]] != paths:
            raise ViewerProbeFailure("Missing first or last image during narrow viewer navigation.")
        for frame in shown:
            path = frame["shown"]
            if (
                not path or frame["filename"] != path.lstrip("/")
                or frame["basename"] != path.rsplit("/", 1)[-1]
                or not _has_pixels(frame["viewer"], path)
            ):
                raise ViewerProbeFailure(f"Clipped or mismatched viewer filename: {frame}")
        _record_frames(page)
        page.get_by_role("button", name="Show full filename", exact=True).click()
        page.set_viewport_size({"width": 1200, "height": 720})
        wait_for_animation_frames(page, timeout_ms)
        if page.locator(".viewer-filename[data-expanded] [aria-live]").inner_text() != paths[1].lstrip("/"):
            raise ViewerProbeFailure("The disclosure did not restore the full path.")
        page.keyboard.press("Escape")
        page.locator(".viewer-filename button:focus").wait_for()
        wait_for_animation_frames(page, timeout_ms)
        resized = _finish_frames(page)
        for frame in resized:
            if frame.get("filename") != paths[1].lstrip("/") or not _has_pixels(frame["viewer"], paths[1]):
                raise ViewerProbeFailure(f"Resizing lost the viewer name or pixels: {frame}")
        if not any(f["expanded"] for f in resized) or resized[-1]["overImage"]:
            raise ViewerProbeFailure("The collapsed desktop filename must leave the entire image visible.")
    finally:
        page.close()


def run_inspector_probe(context: Any, base_url: str, timeout_ms: float) -> dict[str, Any]:
    page = context.new_page()
    page.set_default_timeout(timeout_ms)
    page.add_init_script(seed_storage_script())
    page.goto(base_url, wait_until="domcontentloaded")
    wait_for_shell(page, timeout_ms)
    cells = wait_for_visible_grid_cell_ids(page, 5, timeout_ms)
    first, opened, skipped, last = [path_from_cell_id(cells[i]) for i in (0, 2, 3, 4)]
    cold = _open_first_inspector(page, cells[0], first, timeout_ms)
    paths = (opened, skipped, last)
    held: dict[str, Any] = {}
    edits: list[str] = []

    def intercept(route: Any) -> None:
        url = urlparse(route.request.url)
        path = parse_qs(url.query).get("path", [""])[0]
        if url.path == "/metadata" and path in paths:
            held[path] = route
        elif route.request.method == "PATCH":
            edits.append(path)
            route.fulfill(status=403, json={"detail": "Viewer probe intercepted edit."})
        else:
            route.continue_()

    page.route("**/metadata?*", intercept)
    page.route("**/item?*", intercept)
    _record_frames(page)
    page.locator(f"[id='{cells[2]}']").dblclick()
    _navigate_with_held_metadata(page, paths, held, timeout_ms)
    frames = _finish_frames(page)
    page.unroute("**/metadata?*", intercept)
    warm = _return_via_warm_photo(page, skipped, opened, timeout_ms)
    layouts = _switch_inspector_layouts(page, opened, timeout_ms)
    # Only the generated fixtures guarantee a replaceable folder and known RGB.
    refresh = _refresh_open_image(page, opened, timeout_ms) if opened.rsplit("/", 1)[-1] in FIXTURE_RGB else None
    pending_edits = edits.copy()
    if refresh:
        _resume_keyboard_ratings(page, opened, skipped, edits, timeout_ms)
    page.close()
    # Finish this page's deferred preferences before the narrow page seeds rightOpen.
    if any(path_from_cell_id(cell).startswith(f"/{DEEP_FOLDER}/") for cell in cells):
        _check_narrow_filenames(context, base_url.rstrip("/"), timeout_ms)
    return {
        "frames": frames, "first": first, "opened": opened, "last": last,
        "pendingEdits": pending_edits, "refresh": refresh, "coldStatus": cold, "warmReturn": warm, "layouts": layouts,
    }


def _has_pixels(
    image: dict[str, Any] | None, path: str, expected: tuple[int, ...] | None = None, *, visible: bool = True,
) -> bool:
    if not image or image["path"] != path or image["visible"] != visible or image["opacity"] != "1":
        return False
    if not image["src"] or not image["complete"] or not image["naturalWidth"] or not image["rgb"]:
        return False
    expected = expected or FIXTURE_RGB.get(path.rsplit("/", 1)[-1])
    return not expected or all(abs(actual - target) <= PIXEL_TOLERANCE for actual, target in zip(image["rgb"], expected))


def _preview_ready(frame: dict[str, Any], path: str, expected: tuple[int, ...] | None = None) -> bool:
    # A docked Inspector shares the photo with the Viewer. Its preview must
    # stay decoded while hidden and remain visible until the original appears.
    docked = frame["dockedViewer"]
    if docked and (not frame["titleVisible"] or not 0 < (frame.get("headerHeight") or 0) <= 54):
        return False
    return _has_pixels(frame["preview"], path, expected, visible=not (docked and frame["viewer"]))


def inspector_probe_failures(scenario: dict[str, Any] | None) -> list[str]:
    if not scenario or not scenario.get("frames"):
        return ["viewer: missing Inspector transition frames"]
    cold = scenario.get("coldStatus")
    if not cold or cold["elapsedMs"] < 1_000 or cold["inert"] or cold["busy"] != "true":
        return ["viewer: the cold Inspector status was missing, premature or inaccessible"]
    if scenario["pendingEdits"]:
        return ["viewer: rating shortcut wrote during an Inspector transition"]
    warm = scenario.get("warmReturn")
    if not warm or warm[-1]["shown"] != scenario["opened"] or warm[-1]["inert"]:
        return ["viewer: returning through a prefetched image did not settle"]
    layouts = scenario.get("layouts", [])
    drawer = [frame for frame in layouts if frame.get("temporary") == "true"]
    if not drawer or not layouts[-1]["dockedViewer"]:
        return ["viewer: Inspector did not switch between docked and temporary layouts"]
    if not any(frame["scroll"] > 0 for frame in drawer) or not all(frame["drawerTitle"] for frame in drawer):
        return ["viewer: the scrolled Inspector drawer did not keep its filename beside Close"]
    preview_url = (warm[-1]["preview"] or {}).get("src")
    if any((frame["preview"] or {}).get("src") != preview_url for frame in layouts):
        return ["viewer: Inspector discarded the decoded preview during a layout change"]
    seen: list[str] = []
    for index, frame in enumerate(scenario["frames"] + warm + layouts):
        path = frame.get("inspected")
        if not path or not _preview_ready(frame, path):
            return [f"viewer: frame {index} had an incorrect Inspector heading or preview"]
        name = path.lstrip("/")
        if (
            frame.get("heading") != name or frame["preview"]["alt"] != name
            or not frame.get("source", "").endswith(path.rsplit("/", 1)[-1])
        ):
            return [f"viewer: frame {index} mixed the Inspector filename, source and preview"]
        if index < len(scenario["frames"]) and (not seen or seen[-1] != path):
            seen.append(path)
        if (frame["viewer"] or frame.get("shown") or len(seen) > 1) and (
            frame.get("shown") != path or not _has_pixels(frame["viewer"], path)
        ):
            return [f"viewer: frame {index} mixed the original and Inspector identities"]
        if frame["viewer"] and frame["viewer"]["alt"] != f"Image viewer: {name}":
            return [f"viewer: frame {index} exposed an unrelated image name"]
        if frame.get("target") and frame.get("target") != path and not (frame["inert"] and frame["busy"] == "true"):
            return [f"viewer: frame {index} exposed stale Inspector controls"]
    if seen != [scenario[key] for key in ("first", "opened", "last")]:
        return ["viewer: Inspector skipped a settled image or presented a superseded one"]
    last = [frame for frame in scenario["frames"] if frame.get("inspected") == scenario["last"]]
    if not any(frame.get("metadata") == "error" and frame.get("retry") for frame in last):
        return ["viewer: the latest image did not expose its metadata recovery action"]
    if last[-1].get("metadata") != "loaded" or last[-1].get("inert"):
        return ["viewer: returning to the retained image left its Inspector stale"]
    if scenario["opened"].rsplit("/", 1)[-1] in FIXTURE_RGB:
        return _refresh_failures(scenario["opened"], scenario.get("refresh"))
    return []


def _refresh_failures(path: str, frames: list[dict[str, Any]] | None) -> list[str]:
    if not frames:
        return ["viewer: missing same-folder refresh frames"]
    original = frames[0]["revision"]
    for index, frame in enumerate(frames):
        expected = None if frame["revision"] == original else REFRESH_RGB
        if not _has_pixels(frame["viewer"], path, expected) or not _preview_ready(frame, path, expected):
            return [f"viewer: refresh frame {index} lost or mixed the original and preview"]
        if frame["viewer"]["transform"] != frames[0]["viewer"]["transform"]:
            return [f"viewer: refresh frame {index} reset zoom or pan"]
        if frame["revision"] == original and frame.get("retiredPreview"):
            return [f"viewer: refresh frame {index} released a visible preview"]
        if frame["revision"] != frame["requestedRevision"] and not (frame["busy"] == "true" and frame["inert"]):
            return [f"viewer: refresh frame {index} exposed stale Inspector actions"]
    if frames[-1]["revision"] == original or frames[-1]["inert"]:
        return ["viewer: same-folder refresh did not present replacement pixels"]
    if not frames[-1].get("retiredPreview"):
        return ["viewer: folder refresh leaked the retired preview"]
    return []
