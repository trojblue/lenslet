"""Check that keyboard changes remain visible in system contrast palettes."""

from io import BytesIO
from typing import Any

from PIL import Image, ImageChops

from scripts.browser.gui_jitter.shared import wait_for_grid
from scripts.smoke_harness import SmokeFailure


def _changed_pixels(target: Any, control: Any, key: str) -> int:
    def capture() -> Image.Image:
        return Image.open(BytesIO(target.screenshot())).convert("RGB")

    before = capture()
    control.press(key)
    after = capture()
    if before.size != after.size:
        raise SmokeFailure(f"Contrast control resized on {key}: {before.size} to {after.size}")
    difference = ImageChops.difference(before, after).convert("L")
    return difference.width * difference.height - difference.histogram()[0]


def exercise_forced_colors(browser: Any, base_url: str, timeout_ms: float) -> dict[str, dict[str, int]]:
    changes = {}
    for scheme in ("light", "dark"):
        page = browser.new_page(
            viewport={"width": 1366, "height": 768},
            forced_colors="active", color_scheme=scheme, reduced_motion="reduce",
        )
        try:
            page.set_default_timeout(timeout_ms)
            page.goto(base_url)
            wait_for_grid(page, timeout_ms)
            # Keep focus fixed or outside the measured region to exclude the focus ring.
            slider = page.get_by_role("slider", name="Thumbnail size")
            slider.press("Home")
            slider_pixels = _changed_pixels(slider, slider, "End")
            grid = page.get_by_role("button", name="Grid", exact=True)
            justified = page.get_by_role("button", name="Justified rows")
            grid.focus()
            layout_pixels = _changed_pixels(justified, grid, "Space")
            page.get_by_role("button", name="Settings", exact=True).press("Enter")
            switch = page.get_by_role("switch", name="Show magnifier")
            switch_pixels = _changed_pixels(switch.locator("span"), switch, "Space")
            changes[scheme] = {"slider": slider_pixels, "layout": layout_pixels, "switch": switch_pixels}
        finally:
            page.close()
    # Allow for antialiasing noise along adjacent button edges.
    if any(min(pixels.values()) < 64 for pixels in changes.values()):
        raise SmokeFailure(f"Keyboard changes invisible in forced colors, changed pixels: {changes}")
    return changes
