#!/usr/bin/env python3
"""Incremental browser evidence for the overall cleanup plan.

The script intentionally starts with the Sprint 1 comparison-export path and a
small layout snapshot. Later cleanup sprints should extend this file with their
new browser-facing assertions instead of creating parallel one-off harnesses.
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess  # nosec B404 - Lenslet is launched with a fixed argv and shell=False.
import sys
import tempfile
from io import BytesIO
from pathlib import Path
from typing import Any

from PIL import Image

if __name__ == "__main__" and not __package__:
    raise SystemExit("Run from the repository root with: python -m scripts.browser.overall_cleanup.browser")

from lenslet.processes import long_running_process, start_process
from scripts.smoke_harness import choose_port, import_playwright, server_base_url, stop_process, wait_for_health

from scripts.browser.overall_cleanup.fixtures import build_fixture_dataset, write_text_atomic
from scripts.browser.overall_cleanup.focus import (
    assert_focus_inside,
    assert_focus_restored,
    assert_focused_element_has_visible_outline,
    assert_useful_image_alt,
    collect_active_element_snapshot,
)
from scripts.browser.overall_cleanup.grid import (
    assert_adaptive_geometry,
    collect_adaptive_geometry_evidence,
    collect_layout_evidence,
    path_from_grid_cell_id,
    select_two_visible_images,
    wait_for_visible_grid_cell_ids,
)
from scripts.browser.overall_cleanup.hover import verify_hover_preview
from scripts.browser.overall_cleanup.media_requests import (
    HeldOriginal,
    is_media_request,
)
from scripts.browser.overall_cleanup.menus import verify_menu_bounds_and_roles
from scripts.browser.overall_cleanup.mobile import (
    exercise_touch_menus,
    verify_browse_ctrl_wheel_and_slider,
    verify_browse_presentation_grace,
    verify_mobile_viewer_navigation,
    verify_reduced_motion,
)
from scripts.browser.overall_cleanup.panels import set_right_panel_open
from scripts.browser.overall_cleanup.screenshots import capture_context_screenshots, screenshot_suffix
from scripts.browser.overall_cleanup.transforms import (
    assert_center_preserved,
    assert_compare_split_changed,
    assert_compare_split_in_range,
    assert_compare_split_stable,
    assert_meaningfully_off_center,
    assert_surface_wheel_zoomed,
    assert_transform_stable,
    collect_compare_divider_split,
    collect_transformed_image_center,
    set_range_value,
    wait_for_image_ready,
    zoom_and_pan_surface,
)
from scripts.browser.overall_cleanup.support import (
    OverallCleanupBrowserFailure,
    _BROWSER_SCENARIO_ERRORS,
    _SCREENSHOT_CAPTURE_ERRORS,
    _SCRIPT_RUN_ERRORS,
)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run Lenslet overall-cleanup browser evidence.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=7070)
    parser.add_argument("--dataset-dir", type=Path, default=None)
    parser.add_argument("--keep-dataset", action="store_true")
    parser.add_argument("--server-timeout-seconds", type=float, default=60.0)
    parser.add_argument("--browser-timeout-ms", type=float, default=30_000)
    parser.add_argument(
        "--output-json",
        type=Path,
        default=Path(tempfile.gettempdir()) / "lenslet-overall-cleanup-browser.json",
        help="Path for machine-readable cleanup evidence.",
    )
    parser.add_argument(
        "--screenshot-dir",
        type=Path,
        default=Path(tempfile.gettempdir()) / "lenslet-overall-cleanup-browser-screenshots",
        help="Directory for screenshots captured on scenario failure.",
    )
    parser.add_argument(
        "--only-sprint1",
        action="store_true",
        help="Run only interaction-polish preflight and Sprint 1 browser evidence.",
    )
    parser.add_argument(
        "--only-continuity-sprint1",
        action="store_true",
        help="Run only browser-interaction continuity Sprint 1 controls/layout evidence.",
    )
    return parser.parse_args()


def run_preflight_checks(
    browser: Any,
    base_url: str,
    timeout_ms: float,
    screenshot_dir: Path,
) -> dict[str, Any]:
    mobile_context = browser.new_context(
        accept_downloads=True,
        viewport={"width": 390, "height": 844},
        has_touch=True,
        is_mobile=True,
    )
    coarse_context = browser.new_context(
        accept_downloads=True,
        viewport={"width": 900, "height": 700},
        has_touch=True,
    )
    reduced_context = browser.new_context(
        accept_downloads=True,
        viewport={"width": 1024, "height": 700},
    )
    try:
        mobile_page = mobile_context.new_page()
        mobile_page.set_default_timeout(timeout_ms)
        mobile_page.goto(base_url, wait_until="domcontentloaded")
        mobile_nav = verify_mobile_viewer_navigation(mobile_page, timeout_ms)

        coarse_page = coarse_context.new_page()
        coarse_page.set_default_timeout(timeout_ms)
        coarse_page.goto(base_url, wait_until="domcontentloaded")
        coarse_actions = exercise_touch_menus(coarse_page, timeout_ms)

        reduced_page = reduced_context.new_page()
        reduced_page.set_default_timeout(timeout_ms)
        reduced_page.goto(base_url, wait_until="domcontentloaded")
        reduced_motion = verify_reduced_motion(reduced_page, timeout_ms)
        return {
            "mobile_viewer_navigation": mobile_nav,
            "coarse_pointer_actions": coarse_actions,
            "reduced_motion": reduced_motion,
        }
    except Exception as exc:
        paths = capture_context_screenshots(
            [mobile_context, coarse_context, reduced_context],
            screenshot_dir,
            "interaction_polish_preflight_failure",
        )
        raise OverallCleanupBrowserFailure(f"{exc}{screenshot_suffix(paths)}") from exc
    finally:
        mobile_context.close()
        coarse_context.close()
        reduced_context.close()


def verify_viewer_zoom_load_race(
    browser: Any,
    base_url: str,
    timeout_ms: float,
    screenshot_dir: Path,
) -> dict[str, Any]:
    context = browser.new_context(accept_downloads=True, viewport={"width": 1440, "height": 920})
    page = context.new_page()
    page.add_init_script("localStorage.setItem('viewerQuality', 'original')")
    page.set_default_timeout(timeout_ms)
    try:
        page.goto(base_url, wait_until="domcontentloaded")
        page.get_by_role("grid", name="Gallery").wait_for(state="visible", timeout=timeout_ms)
        first_cell_id = wait_for_visible_grid_cell_ids(page, minimum_count=1, timeout_ms=timeout_ms)[0]
        original = HeldOriginal(page, path_from_grid_cell_id(first_cell_id))
        page.locator(f"[id='{first_cell_id}']").first.evaluate("(element) => element.focus()")
        page.keyboard.press("Enter")
        dialog_selector = '[role="dialog"][aria-label="Image viewer"]'
        image_selector = f"{dialog_selector} img[data-viewer-image='full']"
        page.locator(dialog_selector).first.wait_for(state="visible", timeout=timeout_ms)
        set_range_value(page, 'input[aria-label="Zoom level"]', 200)
        page.get_by_role("slider", name="Zoom level").focus()
        before_path = page.locator(dialog_selector).first.get_attribute("data-current-path")
        page.keyboard.press("d")
        page.keyboard.press("Control+A")
        after_control_keys_path = page.locator(dialog_selector).first.get_attribute("data-current-path")
        if after_control_keys_path != before_path:
            raise OverallCleanupBrowserFailure(
                f"Viewer navigation fired from a focused control: {before_path!r} -> {after_control_keys_path!r}."
            )
        route_state = original.release()
        wait_for_image_ready(page, image_selector, timeout_ms, expected_path=path_from_grid_cell_id(first_cell_id))
        page.wait_for_function(
            """() => {
              const input = document.querySelector('input[aria-label="Zoom level"]')
              return input instanceof HTMLInputElement && Number(input.value) >= 195 && Number(input.value) <= 205
            }""",
            timeout=timeout_ms,
        )
        zoom_value = page.locator('input[aria-label="Zoom level"]').first.input_value()
        rendered = collect_transformed_image_center(
            page, container_selector=dialog_selector, image_selector=image_selector, name="zoom-after-load",
        )
        if abs(float(rendered["transform"]["scaleX"]) - 2) > 0.05:
            raise OverallCleanupBrowserFailure(f"Image pixels did not reflect the 200% zoom request: {rendered!r}")
        image_alt = assert_useful_image_alt(page, image_selector, "viewer zoom race", {"viewer"})
        success_screenshots = capture_context_screenshots(
            [context],
            screenshot_dir,
            "viewer_zoom_load_race_success",
        )
        page.keyboard.press("Escape")
        page.locator(dialog_selector).first.wait_for(state="hidden", timeout=timeout_ms)
        return {
            "delayed_file_requests": route_state,
            "invoking_cell_id": first_cell_id,
            "zoom_value": zoom_value,
            "image_alt": image_alt,
            "control_keys_path_stable": before_path == after_control_keys_path,
            "screenshots": success_screenshots,
        }
    except Exception as exc:
        paths = capture_context_screenshots([context], screenshot_dir, "viewer_zoom_load_race_failure")
        raise OverallCleanupBrowserFailure(f"{exc}{screenshot_suffix(paths)}") from exc
    finally:
        context.close()


def verify_compare_late_load_freeze(
    browser: Any,
    base_url: str,
    timeout_ms: float,
    screenshot_dir: Path,
) -> dict[str, Any]:
    context = browser.new_context(accept_downloads=True, viewport={"width": 1440, "height": 920})
    page = context.new_page()
    page.set_default_timeout(timeout_ms)
    try:
        page.goto(base_url, wait_until="domcontentloaded")
        page.get_by_role("grid", name="Gallery").wait_for(state="visible", timeout=timeout_ms)
        visible = wait_for_visible_grid_cell_ids(page, minimum_count=2, timeout_ms=timeout_ms)
        delayed_path = path_from_grid_cell_id(visible[1])
        original = HeldOriginal(page, delayed_path)
        selected_cell_ids = select_two_visible_images(page, timeout_ms)
        set_right_panel_open(page, open_state=True, timeout_ms=10_000)
        page.get_by_role("button", name="Compare selection", exact=True).click()
        dialog_selector = '[role="dialog"][aria-label="Compare images"]'
        stage_selector = ".compare-stage"
        image_a_selector = "img[data-compare-image='a'][data-resource-kind='full']"
        image_b_selector = "img[data-compare-image='b'][data-resource-kind='full']"
        page.locator(dialog_selector).first.wait_for(state="visible", timeout=timeout_ms)
        wait_for_image_ready(page, image_a_selector, timeout_ms, expected_path=path_from_grid_cell_id(visible[0]))
        preview = "img[data-compare-image='b'][data-resource-kind='thumbnail']"
        wait_for_image_ready(page, preview, timeout_ms)
        if page.locator(preview).get_attribute("data-current-path") != delayed_path:
            raise OverallCleanupBrowserFailure("The comparison preview belongs to the wrong image.")
        divider = page.locator(".compare-divider-hit").first
        box = divider.bounding_box()
        if not box:
            raise OverallCleanupBrowserFailure("Missing compare divider for late-load freeze check.")
        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        page.mouse.down()
        page.mouse.move(box["x"] + 180, box["y"] + box["height"] / 2, steps=6)
        page.mouse.up()
        before_late_load = collect_transformed_image_center(
            page,
            container_selector=stage_selector,
            image_selector=image_a_selector,
            name="compare-a-before-late-load",
        )
        slider = page.get_by_role("slider", name="Comparison divider")
        split = slider.input_value()
        if float(split) < 55:
            raise OverallCleanupBrowserFailure("Divider did not move while the original image was pending.")
        route_state = original.release()
        wait_for_image_ready(page, image_b_selector, timeout_ms)
        after_late_load = collect_transformed_image_center(
            page,
            container_selector=stage_selector,
            image_selector=image_a_selector,
            name="compare-a-after-late-load",
        )
        assert_transform_stable(before_late_load, after_late_load, "compare A")
        if slider.input_value() != split or page.locator(image_b_selector).get_attribute("data-current-path") != delayed_path:
            raise OverallCleanupBrowserFailure("Image or divider changed when the original loaded.")
        close_button = page.locator(dialog_selector).get_by_role("button", name="Back to grid", exact=True)
        close_button.focus()
        before_path = page.locator(dialog_selector).first.get_attribute("data-compare-a-path")
        page.keyboard.press("a")
        page.keyboard.press("Alt+ArrowLeft")
        after_control_keys_path = page.locator(dialog_selector).first.get_attribute("data-compare-a-path")
        if before_path != after_control_keys_path:
            raise OverallCleanupBrowserFailure(
                f"Compare navigation fired from a focused control/modifier combo: {before_path!r} -> {after_control_keys_path!r}."
            )
        image_alt_a = assert_useful_image_alt(page, image_a_selector, "compare late-load A", {"compare A", "thumb A"})
        image_alt_b = assert_useful_image_alt(page, image_b_selector, "compare late-load B", {"compare B", "thumb B"})
        success_screenshots = capture_context_screenshots(
            [context],
            screenshot_dir,
            "compare_late_load_success",
        )
        page.keyboard.press("Escape")
        page.locator(dialog_selector).first.wait_for(state="hidden", timeout=timeout_ms)
        return {
            "selected_cell_ids": selected_cell_ids,
            "delayed_path": delayed_path,
            "delayed_file_requests": route_state,
            "before_late_load": before_late_load,
            "after_late_load": after_late_load,
            "control_keys_path_stable": before_path == after_control_keys_path,
            "image_alt": {"a": image_alt_a, "b": image_alt_b},
            "screenshots": success_screenshots,
        }
    except Exception as exc:
        paths = capture_context_screenshots([context], screenshot_dir, "compare_late_load_failure")
        raise OverallCleanupBrowserFailure(f"{exc}{screenshot_suffix(paths)}") from exc
    finally:
        context.close()


def run_interaction_polish_sprint1_checks(
    browser: Any,
    base_url: str,
    timeout_ms: float,
    screenshot_dir: Path,
) -> dict[str, Any]:
    return {
        "viewer_zoom_load_race": verify_viewer_zoom_load_race(browser, base_url, timeout_ms, screenshot_dir),
        "compare_late_load_freeze": verify_compare_late_load_freeze(browser, base_url, timeout_ms, screenshot_dir),
    }


def verify_stable_controls_layout(page: Any, timeout_ms: float) -> dict[str, Any]:
    page.set_viewport_size({"width": 1440, "height": 920})
    page.get_by_role("grid", name="Gallery").wait_for(state="visible", timeout=timeout_ms)

    def activate_tool(name: str) -> None:
        button = page.get_by_role("button", name=name, exact=True).first
        if button.get_attribute("aria-pressed") != "true":
            button.click()
        page.wait_for_function(
            """name => document.querySelector(`button[aria-label="${name}"]`)?.getAttribute('aria-pressed') === 'true'""",
            arg=name,
            timeout=timeout_ms,
        )

    def snapshot(name: str) -> dict[str, Any]:
        geometry = page.evaluate(
            """name => {
              const left = document.querySelector('.app-left-panel')?.getBoundingClientRect()
              const center = document.querySelector('.grid-shell')?.getBoundingClientRect()
              return {
                name,
                leftWidth: left?.width ?? 0,
                centerWidth: center?.width ?? 0,
              }
            }""",
            name,
        )
        geometry["topVisiblePath"] = wait_for_visible_grid_cell_ids(
            page,
            minimum_count=1,
            timeout_ms=timeout_ms,
        )[0]
        return geometry

    def assert_same_geometry(reference: dict[str, Any], candidate: dict[str, Any]) -> None:
        for key in ("leftWidth", "centerWidth"):
            if abs(float(reference[key]) - float(candidate[key])) > 1.0:
                raise OverallCleanupBrowserFailure(
                    f"Shared sidebar geometry changed for {key}: {reference!r} -> {candidate!r}."
                )
        if reference["topVisiblePath"] != candidate["topVisiblePath"]:
            raise OverallCleanupBrowserFailure(
                f"Shared sidebar transition moved the top-visible path: {reference!r} -> {candidate!r}."
            )

    before_resize: list[dict[str, Any]] = []
    for button_name in ("Folders", "Metrics and Filters", "Derived Score"):
        activate_tool(button_name)
        before_resize.append(snapshot(f"before-resize-{button_name}"))
    for candidate in before_resize[1:]:
        assert_same_geometry(before_resize[0], candidate)

    resize_handle = page.get_by_role("separator", name="Resize folders and tools")
    handle_box = resize_handle.bounding_box()
    if handle_box is None:
        raise OverallCleanupBrowserFailure("Left sidebar resize handle has no visible bounding box.")
    current_width = float(before_resize[-1]["leftWidth"])
    page.mouse.move(
        float(handle_box["x"]) + float(handle_box["width"]) / 2,
        float(handle_box["y"]) + float(handle_box["height"]) / 2,
    )
    page.mouse.down()
    page.mouse.move(
        float(handle_box["x"]) + float(handle_box["width"]) / 2 + 40,
        float(handle_box["y"]) + float(handle_box["height"]) / 2,
        steps=8,
    )
    page.mouse.up()
    page.wait_for_function(
        """before => {
          const width = document.querySelector('.app-left-panel')?.getBoundingClientRect().width ?? 0
          return Math.abs(width - before) > 10
        }""",
        arg=current_width,
        timeout=timeout_ms,
    )
    resized = snapshot("after-resize-Derived Score")

    after_resize: list[dict[str, Any]] = [resized]
    for button_name in ("Metrics and Filters", "Folders"):
        activate_tool(button_name)
        after_resize.append(snapshot(f"after-resize-{button_name}"))
    for candidate in after_resize[1:]:
        assert_same_geometry(resized, candidate)

    page.reload(wait_until="domcontentloaded")
    page.get_by_role("grid", name="Gallery").wait_for(state="visible", timeout=timeout_ms)
    reloaded = snapshot("after-reload-Folders")
    assert_same_geometry(resized, reloaded)
    storage = page.evaluate(
        """() => ({
          shared: localStorage.getItem('leftW.shared'),
          legacy: [
            localStorage.getItem('leftW.folders'),
            localStorage.getItem('leftW.metrics'),
            localStorage.getItem('leftW.derived'),
            localStorage.getItem('leftW'),
          ],
        })"""
    )
    if storage["shared"] is None or any(value is not None for value in storage["legacy"]):
        raise OverallCleanupBrowserFailure(f"Shared sidebar storage hard cut failed: {storage!r}.")

    return {
        "before_resize": before_resize,
        "after_resize": after_resize,
        "after_reload": reloaded,
        "storage": storage,
        "browse_presentation": verify_browse_presentation_grace(page, timeout_ms),
        "wheel": verify_browse_ctrl_wheel_and_slider(page, timeout_ms),
    }


def run_stable_controls_browser_checks(base_url: str, timeout_ms: float) -> dict[str, Any]:
    playwright_import = import_playwright()
    sync_playwright = playwright_import[2]
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        context = browser.new_context(accept_downloads=True, viewport={"width": 1440, "height": 920})
        try:
            page = context.new_page()
            page.set_default_timeout(timeout_ms)
            page.goto(base_url, wait_until="domcontentloaded")
            return verify_stable_controls_layout(page, timeout_ms)
        finally:
            context.close()
            browser.close()


def run_sprint1_browser_checks(base_url: str, timeout_ms: float, screenshot_dir: Path) -> dict[str, Any]:
    playwright_import = import_playwright()
    sync_playwright = playwright_import[2]
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            context = browser.new_context(accept_downloads=True, viewport={"width": 1440, "height": 920})
            page = context.new_page()
            page.set_default_timeout(timeout_ms)
            page.goto(base_url, wait_until="domcontentloaded")
            stable_controls_layout = verify_stable_controls_layout(page, timeout_ms)
            context.close()
            return {
                "preflight": run_preflight_checks(browser, base_url, timeout_ms, screenshot_dir),
                "interaction_polish_sprint1": run_interaction_polish_sprint1_checks(
                    browser,
                    base_url,
                    timeout_ms,
                    screenshot_dir,
                ),
                "stable_controls_layout": stable_controls_layout,
            }
        finally:
            browser.close()


def _cancel_viewer_position(page: Any, total: int, timeout_ms: float) -> str:
    trigger = "button.viewer-progress"
    assert_focus_inside(page, trigger, "viewer position button")
    assert_focused_element_has_visible_outline(page, "viewer position button")
    page.keyboard.press("Enter")
    dialog = page.get_by_role("dialog", name="Go to position")
    field = dialog.get_by_role("textbox", name="Go to position")
    field.wait_for(state="visible", timeout=timeout_ms)
    if not field.evaluate("el => el === document.activeElement"):
        active = collect_active_element_snapshot(page)
        raise OverallCleanupBrowserFailure(f"Expected focus on the position field, got {active!r}.")
    position = int(field.input_value())
    if not 1 <= position <= total:
        raise OverallCleanupBrowserFailure(f"Expected a position from 1 to {total}, got {position}.")
    page.keyboard.press("Escape")
    dialog.wait_for(state="hidden", timeout=timeout_ms)
    assert_focus_restored(page, trigger, "viewer position button")
    return f"Go to position, image {position:,} of {total:,}"


def verify_viewer_resize_focus(page: Any, timeout_ms: float) -> dict[str, Any]:
    page.set_viewport_size({"width": 1440, "height": 920})
    page.get_by_role("grid", name="Gallery").wait_for(state="visible", timeout=timeout_ms)
    first_cell_id = wait_for_visible_grid_cell_ids(page, minimum_count=1, timeout_ms=timeout_ms)[0]
    first_cell_selector = f"[id='{first_cell_id}']"
    total = int(page.locator(".toolbar-count").text_content().partition(" ")[0].replace(",", ""))
    page.locator(first_cell_selector).first.evaluate("(element) => element.focus()")
    page.keyboard.press("Enter")
    dialog_selector = '[role="dialog"][aria-label="Image viewer"]'
    image_selector = f"{dialog_selector} img[data-viewer-image='preview']"
    page.locator(dialog_selector).first.wait_for(state="visible", timeout=timeout_ms)
    viewer_path = path_from_grid_cell_id(first_cell_id)
    wait_for_image_ready(page, image_selector, timeout_ms, expected_path=viewer_path)
    image_alt = assert_useful_image_alt(page, image_selector, "viewer", {"viewer"})
    toolbar = ".toolbar-shell"
    assert_focus_inside(page, toolbar, "viewer toolbar after open")
    focus_sequence = [collect_active_element_snapshot(page)]

    def follow_focus(*keys: str) -> None:
        for key in keys:
            page.keyboard.press(key)
            assert_focus_inside(page, toolbar, "viewer toolbar controls")
            focus_sequence.append(collect_active_element_snapshot(page))

    follow_focus("Tab", "Tab", "Tab")
    position_label = _cancel_viewer_position(page, total, timeout_ms)
    wait_for_image_ready(page, image_selector, timeout_ms, expected_path=viewer_path)
    follow_focus("Tab", "Tab", "Shift+Tab")
    expected = [
        "Back to grid", "Previous image", "Next image", position_label,
        "Zoom level", "Fit image to window", "Zoom level",
    ]
    if [(entry or {}).get("label") for entry in focus_sequence] != expected:
        raise OverallCleanupBrowserFailure(f"Unexpected viewer focus order: {focus_sequence!r}.")
    if not page.locator(first_cell_selector).first.evaluate("cell => Boolean(cell.closest('[inert]'))"):
        raise OverallCleanupBrowserFailure("A hidden gallery cell remained interactive under the viewer.")
    focus_outline = assert_focused_element_has_visible_outline(page, "viewer toolbar controls")

    before_zoom = collect_transformed_image_center(
        page,
        container_selector=dialog_selector,
        image_selector=image_selector,
        name="viewer-before-wheel",
    )
    zoom_and_pan_surface(page, dialog_selector)
    before_resize = collect_transformed_image_center(
        page,
        container_selector=dialog_selector,
        image_selector=image_selector,
        name="viewer-after-pan-before-resize",
    )
    assert_surface_wheel_zoomed(before_zoom, before_resize, "viewer")
    assert_meaningfully_off_center(before_resize, "viewer")

    resize_evidence: list[dict[str, Any]] = []
    previous = before_resize
    for name, width, height in (
        ("viewer-half-width", 720, 900),
        ("viewer-short-height", 1024, 480),
    ):
        page.set_viewport_size({"width": width, "height": height})
        wait_for_image_ready(page, image_selector, timeout_ms, expected_path=viewer_path)
        page.wait_for_timeout(260)
        after = collect_transformed_image_center(
            page,
            container_selector=dialog_selector,
            image_selector=image_selector,
            name=name,
        )
        assert_center_preserved(previous, after)
        resize_evidence.append(after)
        previous = after

    page.keyboard.press("Escape")
    page.locator(dialog_selector).first.wait_for(state="hidden", timeout=timeout_ms)
    page.wait_for_timeout(160)
    assert_focus_restored(page, first_cell_selector, "viewer invoking grid cell")
    return {
        "invoking_cell_id": first_cell_id,
        "before_zoom": before_zoom,
        "before_resize": before_resize,
        "after_resizes": resize_evidence,
        "focus_sequence": focus_sequence,
        "focus_outline": focus_outline,
        "image_alt": image_alt,
        "focus_restored": True,
    }


def verify_desktop_layout_label(page: Any, timeout_ms: float) -> dict[str, Any]:
    controls = page.get_by_role("group", name="Gallery layout")
    controls.wait_for(state="visible", timeout=timeout_ms)
    labels = controls.get_by_role("button").evaluate_all("buttons => buttons.map(b => b.ariaLabel)")
    if labels != ["Grid", "Justified rows"]:
        raise OverallCleanupBrowserFailure(f"Unexpected gallery layouts {labels!r}")
    for name in labels:
        controls.get_by_role("button", name=name, exact=True).click()
        controls.get_by_role("button", name=name, pressed=True).wait_for(timeout=timeout_ms)
    page.get_by_role("grid", name="Gallery").wait_for(state="visible", timeout=timeout_ms)
    return {"labels": labels, "switchToGridAndBack": True}


def run_adaptive_geometry_checks(page: Any, timeout_ms: float) -> list[dict[str, Any]]:
    viewport_sizes = (
        ("adaptive-320x700", 320, 700),
        ("adaptive-390x700", 390, 700),
        ("adaptive-760x430", 760, 430),
        ("adaptive-1024x480", 1024, 480),
        ("adaptive-half-desktop", 720, 900),
    )
    evidence: list[dict[str, Any]] = []
    for name, width, height in viewport_sizes:
        page.set_viewport_size({"width": width, "height": height})
        page.get_by_role("grid", name="Gallery").wait_for(state="visible", timeout=timeout_ms)
        wait_for_visible_grid_cell_ids(page, minimum_count=2, timeout_ms=timeout_ms)
        page.evaluate(
            """() => {
              const grid = document.querySelector('[role="grid"][aria-label="Gallery"]')
              if (grid) grid.scrollTop = 0
            }"""
        )
        page.wait_for_timeout(220)
        snapshot = collect_adaptive_geometry_evidence(page, name)
        # The panorama and the tall photo can be in opposite windows.
        # Inspect both ends without counting overlapping rows twice.
        if snapshot["rowCount"] > len(snapshot["rows"]):
            grid = page.get_by_role("grid", name="Gallery")
            grid.evaluate("grid => { grid.scrollTop = grid.scrollHeight }")
            grid.locator(f'[role=row][aria-rowindex="{snapshot["rowCount"]}"]').wait_for(timeout=timeout_ms)
            last = collect_adaptive_geometry_evidence(page, name)
            seen = {row["rowIndex"] for row in snapshot["rows"]}
            snapshot["rows"].extend(row for row in last["rows"] if row["rowIndex"] not in seen)
            grid.evaluate("grid => { grid.scrollTop = 0 }")
            grid.locator('[role=row][aria-rowindex="1"]').wait_for(timeout=timeout_ms)
        assert_adaptive_geometry(snapshot)
        evidence.append(snapshot)
    page.set_viewport_size({"width": 1440, "height": 920})
    page.get_by_role("grid", name="Gallery").wait_for(state="visible", timeout=timeout_ms)
    page.wait_for_timeout(180)
    return evidence


def verify_compare_resize_focus(page: Any, timeout_ms: float, selected_cell_ids: list[str]) -> dict[str, Any]:
    compare_selection = page.get_by_role("button", name="Compare selection", exact=True)
    if compare_selection.is_disabled():
        raise OverallCleanupBrowserFailure("Compare selection is disabled for compare behavior checks.")
    compare_selection.focus()
    compare_selection.click()
    dialog_selector = '[role="dialog"][aria-label="Compare images"]'
    stage_selector = ".compare-stage"
    image_a_selector = "img[data-compare-image='a'][data-resource-kind='full']"
    image_b_selector = "img[data-compare-image='b'][data-resource-kind='full']"

    def wait_for_pair() -> None:
        for selector, cell_id in zip((image_a_selector, image_b_selector), selected_cell_ids, strict=True):
            wait_for_image_ready(page, selector, timeout_ms, expected_path=path_from_grid_cell_id(cell_id))

    dialog = page.locator(dialog_selector).first
    dialog.wait_for(state="visible", timeout=timeout_ms)
    wait_for_pair()
    image_alt_a = assert_useful_image_alt(page, image_a_selector, "compare A", {"compare A", "thumb A"})
    image_alt_b = assert_useful_image_alt(page, image_b_selector, "compare B", {"compare B", "thumb B"})
    assert_focus_inside(page, dialog_selector, "compare dialog after open")
    for _ in range(7):
        page.keyboard.press("Tab")
        assert_focus_inside(page, dialog_selector, "compare dialog Tab cycle")
    page.keyboard.press("Shift+Tab")
    assert_focus_inside(page, dialog_selector, "compare dialog Shift+Tab cycle")
    focus_outline = assert_focused_element_has_visible_outline(page, "compare dialog controls")

    layout = collect_layout_evidence(page, "compare-dialog-open")
    divider_lifecycle = verify_compare_divider_lifecycle(page, timeout_ms)
    wait_for_pair()
    before_zoom_a = collect_transformed_image_center(
        page,
        container_selector=stage_selector,
        image_selector=image_a_selector,
        name="compare-a-before-wheel",
    )
    before_zoom_b = collect_transformed_image_center(
        page,
        container_selector=stage_selector,
        image_selector=image_b_selector,
        name="compare-b-before-wheel",
    )
    zoom_and_pan_surface(page, stage_selector)
    before_resize_a = collect_transformed_image_center(
        page,
        container_selector=stage_selector,
        image_selector=image_a_selector,
        name="compare-a-after-pan-before-resize",
    )
    before_resize_b = collect_transformed_image_center(
        page,
        container_selector=stage_selector,
        image_selector=image_b_selector,
        name="compare-b-after-pan-before-resize",
    )
    assert_surface_wheel_zoomed(before_zoom_a, before_resize_a, "compare A")
    assert_surface_wheel_zoomed(before_zoom_b, before_resize_b, "compare B")
    assert_meaningfully_off_center(before_resize_a, "compare A")

    resize_evidence: list[dict[str, Any]] = []
    previous_a = before_resize_a
    previous_b = before_resize_b
    for name, width, height in (
        ("compare-half-width", 720, 900),
        ("compare-short-height", 1024, 480),
    ):
        page.set_viewport_size({"width": width, "height": height})
        wait_for_pair()
        page.wait_for_timeout(260)
        after_a = collect_transformed_image_center(
            page,
            container_selector=stage_selector,
            image_selector=image_a_selector,
            name=f"{name}-a",
        )
        after_b = collect_transformed_image_center(
            page,
            container_selector=stage_selector,
            image_selector=image_b_selector,
            name=f"{name}-b",
        )
        assert_center_preserved(previous_a, after_a)
        assert_center_preserved(previous_b, after_b)
        resize_evidence.append({"name": name, "a": after_a, "b": after_b})
        previous_a = after_a
        previous_b = after_b

    page.keyboard.press("Escape")
    dialog.wait_for(state="hidden", timeout=timeout_ms)
    page.wait_for_timeout(160)
    restored = page.evaluate(
        """ids => (
          document.activeElement instanceof HTMLElement
          && document.activeElement.getAttribute('role') === 'gridcell'
          && document.activeElement.getAttribute('aria-selected') === 'true'
          && ids.includes(document.activeElement.id)
        )""",
        selected_cell_ids,
    )
    if not restored:
        raise OverallCleanupBrowserFailure("Focus did not restore to a selected compare grid cell.")
    return {
        "layout": layout,
        "before_zoom": {"a": before_zoom_a, "b": before_zoom_b},
        "before_resize": {"a": before_resize_a, "b": before_resize_b},
        "after_resizes": resize_evidence,
        "divider_lifecycle": divider_lifecycle,
        "focus_outline": focus_outline,
        "image_alt": {"a": image_alt_a, "b": image_alt_b},
        "focus_restored": True,
    }


def verify_compare_divider_lifecycle(page: Any, timeout_ms: float) -> dict[str, Any]:
    stage = page.locator(".compare-stage").first
    divider = page.locator(".compare-divider-hit").first
    stage.wait_for(state="visible", timeout=timeout_ms)
    divider.wait_for(state="visible", timeout=timeout_ms)

    initial = collect_compare_divider_split(page, "compare-divider-initial")
    assert_compare_split_in_range(initial, "initial")
    stage_box = stage.bounding_box()
    divider_box = divider.bounding_box()
    if not stage_box or not divider_box:
        raise OverallCleanupBrowserFailure("Missing compare divider bounds for drag lifecycle check.")
    drag_y = divider_box["y"] + (divider_box["height"] / 2)
    page.mouse.move(divider_box["x"] + (divider_box["width"] / 2), drag_y)
    page.mouse.down()
    page.mouse.move(stage_box["x"] + (stage_box["width"] * 0.82), drag_y, steps=8)
    page.mouse.up()
    page.wait_for_timeout(120)
    after_drag = collect_compare_divider_split(page, "compare-divider-after-drag")
    assert_compare_split_in_range(after_drag, "after drag")
    assert_compare_split_changed(initial, after_drag, "after drag")

    page.set_viewport_size({"width": 1024, "height": 480})
    page.wait_for_timeout(220)
    after_resize = collect_compare_divider_split(page, "compare-divider-after-resize")
    assert_compare_split_in_range(after_resize, "after resize")

    page.evaluate(
        """() => {
          const stage = document.querySelector('.compare-stage')
          const divider = document.querySelector('.compare-divider-hit')
          if (!(stage instanceof HTMLElement) || !(divider instanceof HTMLElement)) {
            throw new Error('Missing compare divider for lost capture check')
          }
          const stageRect = stage.getBoundingClientRect()
          const dividerRect = divider.getBoundingClientRect()
          const pointerId = 901
          const clientY = dividerRect.top + dividerRect.height / 2
          divider.dispatchEvent(new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            pointerId,
            pointerType: 'mouse',
            button: 0,
            buttons: 1,
            clientX: dividerRect.left + dividerRect.width / 2,
            clientY,
          }))
          divider.dispatchEvent(new PointerEvent('lostpointercapture', {
            bubbles: false,
            cancelable: false,
            pointerId,
            pointerType: 'mouse',
            clientX: dividerRect.left + dividerRect.width / 2,
            clientY,
          }))
          window.dispatchEvent(new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            pointerId,
            pointerType: 'mouse',
            buttons: 1,
            clientX: stageRect.left + stageRect.width * 0.1,
            clientY,
          }))
        }"""
    )
    page.wait_for_timeout(120)
    after_lost_capture = collect_compare_divider_split(page, "compare-divider-after-lost-capture")
    assert_compare_split_in_range(after_lost_capture, "after lost capture")
    assert_compare_split_stable(after_resize, after_lost_capture, "after lost capture")

    page.set_viewport_size({"width": 1440, "height": 920})
    page.wait_for_timeout(220)
    after_restore = collect_compare_divider_split(page, "compare-divider-after-viewport-restore")
    assert_compare_split_in_range(after_restore, "after viewport restore")
    return {
        "initial": initial,
        "after_drag": after_drag,
        "after_resize": after_resize,
        "after_lost_capture": after_lost_capture,
        "after_viewport_restore": after_restore,
    }


def trigger_comparison_export(page: Any) -> dict[str, Any]:
    export_entries = page.get_by_role("button", name="Export PNG", exact=True)
    enabled_export_idx: int | None = None
    for idx in range(export_entries.count()):
        if export_entries.nth(idx).is_enabled():
            enabled_export_idx = idx
            break
    if enabled_export_idx is None:
        raise OverallCleanupBrowserFailure("No enabled Export PNG button found.")

    button = export_entries.nth(enabled_export_idx)
    button.scroll_into_view_if_needed()
    with page.expect_response(
        lambda response: response.request.method == "POST" and response.url.endswith("/export-comparison")
    ) as export_response_info, page.expect_download() as export_download_info:
        button.click()

    response = export_response_info.value
    download = export_download_info.value
    if response.status != 200:
        raise OverallCleanupBrowserFailure(f"Comparison export returned status {response.status}.")
    content_type = response.headers.get("content-type", "")
    if not content_type.startswith("image/png"):
        raise OverallCleanupBrowserFailure(f"Unexpected comparison export content type: {content_type!r}.")
    content_length_header = response.headers.get("content-length")
    declared_length = int(content_length_header) if content_length_header and content_length_header.isdigit() else None
    if declared_length is not None and declared_length <= 0:
        raise OverallCleanupBrowserFailure("Comparison export returned an empty content-length header.")
    download_path = download.path()
    if download_path is None:
        raise OverallCleanupBrowserFailure("Comparison export did not produce an inspectable browser download.")
    # Chromium can re-fetch an attachment with GET for response.body().
    # Measure the original POST on the wire and decode the saved PNG below.
    observed_length = response.request.sizes()["responseBodySize"]
    if observed_length <= 0 or (declared_length is not None and observed_length != declared_length):
        raise OverallCleanupBrowserFailure(
            f"Unexpected comparison transfer size {observed_length} for Content-Length {declared_length}."
        )
    downloaded = Path(download_path).read_bytes()
    if not downloaded:
        raise OverallCleanupBrowserFailure("Comparison export produced an empty browser download.")
    with Image.open(BytesIO(downloaded)) as exported:
        exported.load()
        if exported.format != "PNG":
            raise OverallCleanupBrowserFailure(f"Downloaded export is not a PNG: {exported.format!r}.")
        export_width, export_height = exported.size
    if export_width <= 0 or export_height <= 0:
        raise OverallCleanupBrowserFailure(f"Downloaded export has invalid dimensions: {export_width}x{export_height}.")
    return {
        "status": response.status,
        "content_type": content_type,
        "content_disposition": response.headers.get("content-disposition", ""),
        "suggested_filename": download.suggested_filename,
        "content_length": declared_length if declared_length is not None else observed_length,
        "observed_body_length": observed_length,
        "downloaded_content_length": len(downloaded),
        "downloaded_png_width": export_width,
        "downloaded_png_height": export_height,
    }


def run_browser_checks(base_url: str, timeout_ms: float, screenshot_dir: Path) -> dict[str, Any]:
    playwright_import = import_playwright()
    sync_playwright = playwright_import[2]
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            preflight = run_preflight_checks(browser, base_url, timeout_ms, screenshot_dir)
            interaction_polish_sprint1 = run_interaction_polish_sprint1_checks(
                browser,
                base_url,
                timeout_ms,
                screenshot_dir,
            )
            context = browser.new_context(accept_downloads=True, viewport={"width": 1440, "height": 920})
            page = context.new_page()
            page.set_default_timeout(timeout_ms)
            media_requests: list[str] = []
            page.on(
                "request",
                lambda request: media_requests.append(request.url) if is_media_request(request.url) else None,
            )
            try:
                page.goto(base_url, wait_until="domcontentloaded")
                page.get_by_role("grid", name="Gallery").wait_for(state="visible")
                layout_label = verify_desktop_layout_label(page, timeout_ms)
                adaptive_geometry = run_adaptive_geometry_checks(page, timeout_ms)
                menu_bounds = verify_menu_bounds_and_roles(page, timeout_ms)
                hover_preview = verify_hover_preview(page, timeout_ms, media_requests)
                stable_controls_layout = verify_stable_controls_layout(page, timeout_ms)
                ctrl_wheel = stable_controls_layout["wheel"]
                viewer_resize_focus = verify_viewer_resize_focus(page, timeout_ms)
                page.set_viewport_size({"width": 1440, "height": 920})
                page.get_by_role("grid", name="Gallery").wait_for(state="visible", timeout=timeout_ms)
                before_selection = collect_layout_evidence(page, "browse-ready")
                selected_cell_ids = select_two_visible_images(page, timeout_ms)
                set_right_panel_open(page, open_state=True, timeout_ms=10_000)
                after_selection = collect_layout_evidence(page, "two-selected")
                compare_resize_focus = verify_compare_resize_focus(page, timeout_ms, selected_cell_ids)
                compare_dialog = compare_resize_focus["layout"]
                page.set_viewport_size({"width": 1440, "height": 920})
                page.get_by_role("grid", name="Gallery").wait_for(state="visible", timeout=timeout_ms)
                selected = page.locator('[role="gridcell"][aria-selected="true"]')
                restored = selected.evaluate_all("cells => cells.map(cell => cell.id)")
                if restored != selected_cell_ids:
                    raise OverallCleanupBrowserFailure(
                        f"Compare changed the selected photos: {selected_cell_ids!r} → {restored!r}."
                    )
                set_right_panel_open(page, open_state=True, timeout_ms=10_000)
                export_result = trigger_comparison_export(page)
                after_export = collect_layout_evidence(page, "export-complete")
                return {
                    "selected_cell_ids": selected_cell_ids,
                    "layout": [before_selection, after_selection, compare_dialog, after_export],
                    "layout_label": layout_label,
                    "adaptive_geometry": adaptive_geometry,
                    "menu_bounds": menu_bounds,
                    "hover_preview": hover_preview,
                    "ctrl_wheel": ctrl_wheel,
                    "stable_controls_layout": stable_controls_layout,
                    "preflight": preflight,
                    "interaction_polish_sprint1": interaction_polish_sprint1,
                    "viewer_resize_focus": viewer_resize_focus,
                    "compare_resize_focus": compare_resize_focus,
                    "comparison_export": export_result,
                }
            except _BROWSER_SCENARIO_ERRORS as exc:
                screenshot_dir.mkdir(parents=True, exist_ok=True)
                screenshot_path = screenshot_dir / "overall_cleanup_failure.png"
                try:
                    page.screenshot(path=str(screenshot_path), full_page=True)
                except _SCREENSHOT_CAPTURE_ERRORS:
                    screenshot_path = Path("")
                suffix = f" Screenshot: {screenshot_path}" if str(screenshot_path) else ""
                raise OverallCleanupBrowserFailure(f"{exc}{suffix}") from exc
            finally:
                context.close()
        finally:
            browser.close()


def server_command(dataset_dir: Path, host: str, port: int) -> list[str]:
    return [
        sys.executable,
        "-m",
        "lenslet.cli",
        str(dataset_dir),
        "--host",
        host,
        "--port",
        str(port),
        "--verbose",
    ]


def write_summary(path: Path, summary: dict[str, Any]) -> None:
    write_text_atomic(path, json.dumps(summary, indent=2) + "\n")


def main() -> int:
    args = parse_args()
    cleanup_dir = False
    if args.dataset_dir is not None:
        dataset_dir = args.dataset_dir.resolve()
        if not dataset_dir.exists():
            raise SystemExit(f"Dataset directory does not exist: {dataset_dir}")
    else:
        dataset_dir = Path(tempfile.mkdtemp(prefix="lenslet-overall-cleanup-")).resolve()
        cleanup_dir = not args.keep_dataset
        try:
            build_fixture_dataset(dataset_dir)
        except Exception:
            if cleanup_dir:
                shutil.rmtree(dataset_dir, ignore_errors=True)
            raise

    port = choose_port(args.host, args.port)
    base_url = server_base_url(args.host, port)
    log_file = tempfile.NamedTemporaryFile(
        prefix="lenslet-overall-cleanup-server-",
        suffix=".log",
        delete=False,
    )
    log_path = Path(log_file.name)
    log_file.close()

    command = server_command(dataset_dir, args.host, port)
    server_log = log_path.open("w", encoding="utf-8")
    try:
        server_proc = start_process(
            command,
            timeout_policy=long_running_process("Lenslet browser evidence server is stopped in cleanup."),
            cwd=str(Path(__file__).resolve().parents[1]),
            stdout=server_log,
            stderr=subprocess.STDOUT,
            text=True,
        )
    finally:
        server_log.close()

    summary: dict[str, Any]
    try:
        initial_health = wait_for_health(base_url, args.server_timeout_seconds)
        if server_proc.poll() is not None:
            raise OverallCleanupBrowserFailure(
                f"Lenslet exited unexpectedly with code {server_proc.returncode}."
            )
        if args.only_continuity_sprint1:
            checks = run_stable_controls_browser_checks(base_url, args.browser_timeout_ms)
        elif args.only_sprint1:
            checks = run_sprint1_browser_checks(base_url, args.browser_timeout_ms, args.screenshot_dir)
        else:
            checks = run_browser_checks(base_url, args.browser_timeout_ms, args.screenshot_dir)
        final_health = wait_for_health(base_url, args.server_timeout_seconds)
        summary = {
            "base_url": base_url,
            "dataset_dir": str(dataset_dir),
            "server_log": str(log_path),
            "initial_health": initial_health,
            "final_health": final_health,
            "checks": checks,
            "status": "passed",
        }
        print(json.dumps(summary, indent=2))
        write_summary(args.output_json, summary)
        return 0
    except _SCRIPT_RUN_ERRORS as exc:
        tail = ""
        try:
            tail = "\n".join(log_path.read_text(encoding="utf-8").splitlines()[-40:])
        except (OSError, UnicodeDecodeError):
            tail = "<unavailable>"
        summary = {
            "base_url": base_url,
            "dataset_dir": str(dataset_dir),
            "server_log": str(log_path),
            "error": str(exc),
            "server_log_tail": tail,
            "status": "failed",
        }
        write_summary(args.output_json, summary)
        print(f"[overall-cleanup-browser] FAILED: {exc}", file=sys.stderr)
        print(f"[overall-cleanup-browser] Server log tail ({log_path}):\n{tail}", file=sys.stderr)
        return 1
    finally:
        stop_process(server_proc)
        if cleanup_dir:
            shutil.rmtree(dataset_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
