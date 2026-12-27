from __future__ import annotations

import time

from scripts.browser.waits import wait_for_ui_settled
from scripts.smoke_harness import SmokeFailure

try:
    from playwright.sync_api import Page, TimeoutError as PlaywrightTimeoutError
except ImportError as exc:  # pragma: no cover - runtime dependency guard
    raise SystemExit(
        "playwright is required: run python scripts/setup_dev.py from the repo root"
    ) from exc


def assert_metadata_columns(page: Page, selected_paths: set[str]) -> None:
    table = page.locator('[data-inspector-section-id="compareMetadata"] table')
    if not table.is_visible():
        # A user-supplied smoke dataset can have identical metadata.
        return
    advance = table.get_by_role("button", name="Next image column")
    for _ in range(6):
        at_end = table.evaluate(
            """table => {
              const viewport = table.parentElement;
              return viewport.scrollLeft + viewport.clientWidth >= viewport.scrollWidth - 1;
            }"""
        )
        if at_end or not advance.is_visible():
            break
        advance.click()
    result = table.evaluate(
        """table => {
          const panel = table.closest('[data-inspector-panel]');
          const viewport = table.parentElement;
          const [sticky, ...columns] = table.tHead.rows[0].cells;
          const last = columns.at(-1).getBoundingClientRect();
          return {
            paths: columns.map(column => column.title),
            overflow: panel.scrollWidth - panel.clientWidth,
            left: last.left - sticky.getBoundingClientRect().right,
            right: viewport.getBoundingClientRect().left + viewport.clientWidth - last.right,
          };
        }"""
    )
    paths = set(result["paths"])
    if len(result["paths"]) != 6 or len(paths) != 6 or not paths.issubset(selected_paths):
        raise SmokeFailure(f"Unexpected metadata comparison columns: {result!r}.")
    if result["overflow"] > 1 or min(result["left"], result["right"]) < -1:
        raise SmokeFailure(f"Metadata comparison escaped its viewport or clipped its last column: {result!r}.")


def inspector_section_order(page: Page) -> list[str]:
    raw = page.evaluate(
        """() => Array.from(document.querySelectorAll('.app-right-panel [data-inspector-section-id]'))
          .map((el) => el.getAttribute('data-inspector-section-id'))
          .filter((value) => typeof value === 'string' && value.length > 0)"""
    )
    if not isinstance(raw, list):
        raise SmokeFailure("Failed to inspect right-panel section order.")
    result: list[str] = []
    for candidate in raw:
        if isinstance(candidate, str):
            result.append(candidate)
    return result


def assert_section_precedes(order: list[str], first: str, second: str, context: str) -> None:
    try:
        first_idx = order.index(first)
    except ValueError as exc:
        raise SmokeFailure(f"Section '{first}' missing from inspector order during {context}: {order!r}") from exc
    try:
        second_idx = order.index(second)
    except ValueError as exc:
        raise SmokeFailure(f"Section '{second}' missing from inspector order during {context}: {order!r}") from exc
    if first_idx >= second_idx:
        raise SmokeFailure(
            f"Expected section '{first}' to precede '{second}' during {context}, got order: {order!r}"
        )


def wait_for_section_precedence(
    page: Page,
    first: str,
    second: str,
    timeout_ms: float,
    context: str,
) -> list[str]:
    deadline = time.monotonic() + (timeout_ms / 1000.0)
    latest_order: list[str] = []
    while time.monotonic() < deadline:
        latest_order = inspector_section_order(page)
        try:
            assert_section_precedes(latest_order, first, second, context)
            return latest_order
        except SmokeFailure:
            page.wait_for_timeout(120)
    raise SmokeFailure(
        f"Timed out waiting for section precedence '{first}' before '{second}' during {context}. "
        f"Last order: {latest_order!r}"
    )


def set_right_panel_open(page: Page, open_state: bool, timeout_ms: float) -> None:
    def panel_state() -> dict[str, bool]:
        raw = page.evaluate(
            """() => {
              const panel = document.querySelector('.app-right-panel');
              if (!(panel instanceof HTMLElement)) {
                return { present: false, visible: false, hidden: false, inert: false };
              }
              const rect = panel.getBoundingClientRect();
              const style = getComputedStyle(panel);
              return {
                present: true,
                visible: !panel.hidden
                  && rect.width > 0
                  && rect.height > 0
                  && style.display !== 'none'
                  && style.visibility !== 'hidden',
                hidden: panel.hidden,
                inert: panel.hasAttribute('inert'),
              };
            }"""
        )
        return raw if isinstance(raw, dict) else {}

    deadline = time.monotonic() + (timeout_ms / 1000.0)
    current: dict[str, bool] = {}
    while time.monotonic() < deadline:
        current = panel_state()
        if open_state and current.get("visible") is True:
            return
        if not open_state and current.get("visible") is False:
            if current.get("present") is False or (
                current.get("hidden") is True and current.get("inert") is True
            ):
                return
        toggle_button = page.locator("button[aria-controls='sidebar-right']").first
        if toggle_button.count() == 0:
            page.wait_for_timeout(120)
            continue
        toggle_button.click()
        wait_for_ui_settled(page, min(timeout_ms, 5_000))
    raise SmokeFailure(
        f"Timed out setting right panel open state to {open_state}. "
        f"Current state={current!r}."
    )


def ensure_inspector_reorder_handles(page: Page, timeout_ms: float) -> None:
    deadline = time.monotonic() + (timeout_ms / 1000.0)
    last_reorder_labels: list[str] = []
    while time.monotonic() < deadline:
        metadata_handle = page.get_by_role("button", name="Reorder Metadata").first
        basics_handle = page.get_by_role("button", name="Reorder Basics").first
        labels_raw = page.evaluate(
            """() => Array.from(document.querySelectorAll('button[aria-label^="Reorder "]'))
              .map((el) => el.getAttribute('aria-label') || '')"""
        )
        if isinstance(labels_raw, list):
            last_reorder_labels = [value for value in labels_raw if isinstance(value, str)]
        if metadata_handle.count() > 0 and basics_handle.count() > 0:
            try:
                if metadata_handle.is_visible() and basics_handle.is_visible():
                    return
            except PlaywrightTimeoutError:
                pass
        page.wait_for_timeout(120)

    raise SmokeFailure(
        "Timed out waiting for inspector reorder handles. "
        f"Visible reorder labels: {last_reorder_labels!r}."
    )


def exercise_inspector_resize(page: Page) -> None:
    handle = page.get_by_role("separator", name="Resize inspector")
    panel = page.locator(".app-right-panel")
    handle.press("Home")
    minimum = float(handle.get_attribute("aria-valuemin") or 0)
    if panel.evaluate("el => el.getBoundingClientRect().width") != minimum:
        raise SmokeFailure("Home did not reduce the inspector to its advertised minimum.")
    handle.press("ArrowLeft")
    width = panel.evaluate("el => el.getBoundingClientRect().width")
    if width <= minimum or width != float(handle.get_attribute("aria-valuenow") or 0):
        raise SmokeFailure("ArrowLeft did not widen the inspector and update its separator.")

    box = handle.bounding_box()
    if box is None:
        raise SmokeFailure("Right sidebar resize handle has no visible bounding box.")
    drag_start_x = box["x"] + max(2.0, box["width"] * 0.5)
    drag_y = box["y"] + min(box["height"] * 0.6, 220.0)
    page.mouse.move(drag_start_x, drag_y)
    page.mouse.down()
    page.mouse.move(8.0, drag_y, steps=20)
    page.mouse.up()
    wait_for_ui_settled(page, 5_000)


def assert_inspector_separator_position(page: Page, timeout_ms: float) -> None:
    # Give the selected image a genuinely scrollable inspector before dragging sections.
    viewport = page.viewport_size
    if viewport:
        page.set_viewport_size({**viewport, "height": 580})
        try:
            stable = page.get_by_role("separator", name="Resize inspector").evaluate(
                """handle => {
                  const panel = document.querySelector('.app-right-panel')
                  const previous = panel.scrollTop
                  panel.scrollTop = panel.scrollHeight
                  const box = panel.getBoundingClientRect()
                  const grip = handle.getBoundingClientRect()
                  const stable = panel.scrollTop > 0 && box.top === grip.top && box.bottom === grip.bottom
                  panel.scrollTop = previous
                  return stable
                }"""
            )
            if not stable:
                raise SmokeFailure("The inspector separator did not span the scrolled panel.")
        finally:
            page.set_viewport_size(viewport)
        wait_for_ui_settled(page, timeout_ms)
