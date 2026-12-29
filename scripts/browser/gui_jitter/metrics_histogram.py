"""Painted-frame checks for metric range previews and commits."""

from __future__ import annotations

from typing import Any

from scripts.browser.gui_jitter.metrics_trace import summarize_trace
from scripts.browser.gui_jitter.painted_frames import start_painted_frame_trace, stop_painted_frame_trace
from scripts.smoke_harness import SmokeFailure

HISTOGRAM_SELECTORS = {
    "histogram_card": '[data-metric-histogram-card="quality_score"]',
    "histogram_clear": '[data-metric-histogram-card="quality_score"] [data-card-action="clear"]',
    "histogram_footer": '[data-metric-histogram-card="quality_score"] [data-histogram-footer]',
    "histogram_min": '[data-metric-histogram-card="quality_score"] input[aria-label$=" minimum"]',
    "histogram_max": '[data-metric-histogram-card="quality_score"] input[aria-label$=" maximum"]',
    "next_control": "[data-categorical-selector]",
}


def _footer_structure(page: Any) -> dict[str, Any]:
    result = page.evaluate(
        """() => {
          const footer = document.querySelector('[data-histogram-footer]');
          if (!(footer instanceof HTMLElement)) return null;
          const style = getComputedStyle(footer);
          const cursor = footer.querySelector('[data-histogram-cursor]');
          const inputs = footer.closest('[data-metric-histogram-card]').querySelectorAll('input');
          return {
            cursor: cursor?.querySelector('[aria-hidden=true]')?.textContent,
            clipped: footer.scrollWidth > footer.clientWidth + 1
              || (cursor && cursor.offsetWidth > footer.clientWidth + 1),
            domain: Array.from(inputs, field => Number(field.placeholder)),
            scale: Array.from(footer.querySelectorAll('span[title]'), el => Number(el.title)),
            clientHeight: footer.clientHeight,
            scrollHeight: footer.scrollHeight,
            whiteSpace: style.whiteSpace,
            text: (footer.textContent || '').replace(/\\s+/g, ' ').trim(),
          };
        }"""
    )
    if not isinstance(result, dict):
        raise SmokeFailure("Histogram footer is missing.")
    return result


def _display_bound(value: str) -> str:
    # The quality_score fixture covers [0, 1].
    rounded = f"{float(value):.8f}".rstrip("0").rstrip(".")
    return value if rounded == value else f"≈{rounded}"


def _range_violations(trace: dict[str, Any]) -> list[str]:
    candidate = None
    committed = None
    replaced = False
    for frame in trace["frames"]:
        surfaces = frame["surfaces"]
        active = bool((surfaces["histogram_clear"] or {}).get("visible"))
        controls = [surfaces[f"histogram_{bound}"] for bound in ("min", "max")]
        values = [control["value"] for control in controls]
        if any(bool(value) != active for value in values):
            return ["histogram filter and displayed bounds changed on different frames"]
        previews = [surfaces[f"preview_{bound}"] for bound in ("min", "max")]
        guidance = surfaces["histogram_footer"]["text"].partition("Release to filter from ")[2]
        if not any(previews) and not guidance:
            if active:
                if values != candidate:
                    return ["releasing or cancelling the brush changed the previewed filter"]
                for bound, value in zip(("min", "max"), values, strict=True):
                    overlay = surfaces[f"rest_{bound}"]
                    displayed = overlay["text"] if overlay and overlay["visible"] else value
                    if displayed != _display_bound(value):
                        return ["a committed bound lost its rounded reading"]
                committed = values
            continue
        if not guidance or not all(preview and preview["visible"] for preview in previews):
            return ["the histogram drag did not show both bounds together"]
        for control, preview in zip(controls, previews, strict=True):
            if any(abs(a - preview["rect"][axis]) > 1 for axis, a in control["rect"].items()):
                return ["a histogram preview did not cover its input"]
        bounds = guidance.split(" to ")
        if len(bounds) != 2 or [preview["text"] for preview in previews] != [_display_bound(b) for b in bounds]:
            return ["the displayed range did not match the precise drag bounds"]
        if float(bounds[0]) > float(bounds[1]):
            return ["reverse drag preview showed the bounds in reverse order"]
        if not active:
            candidate = bounds
        elif values != committed:
            return ["the previous range changed before release"]
        elif bounds != committed:
            replaced = True
    return [] if committed and replaced else ["missing first or replacement range preview"]


def exercise_histogram(page: Any, max_delta_px: float, timeout_ms: float) -> dict[str, Any]:
    card = page.locator(HISTOGRAM_SELECTORS["histogram_card"])
    card.scroll_into_view_if_needed()
    chart = card.get_by_role("img", name="quality_score distribution")
    box = chart.bounding_box()
    if not isinstance(box, dict):
        raise SmokeFailure("Metric histogram chart has no bounding box.")
    start_painted_frame_trace(
        page,
        page_id="metrics",
        phase="histogram_drag",
        selectors={
            **HISTOGRAM_SELECTORS,
            "preview_min": '[data-range-preview="min"]',
            "preview_max": '[data-range-preview="max"]',
            "rest_min": HISTOGRAM_SELECTORS["histogram_min"] + " + .histogram-field-value",
            "rest_max": HISTOGRAM_SELECTORS["histogram_max"] + " + .histogram-field-value",
        },
    )
    y = float(box["y"]) + (float(box["height"]) / 2)
    # Move a pixel off the exact quarter to exercise a rounded bound.
    start_x = float(box["x"]) + (float(box["width"]) * 0.25) + 1
    end_x = float(box["x"]) + (float(box["width"]) * 0.75)
    page.mouse.move(start_x, y)
    card.locator('[data-histogram-cursor]').wait_for(state="visible", timeout=timeout_ms)
    start_footer = _footer_structure(page)
    page.mouse.down()
    page.mouse.move(end_x, y, steps=8)
    page.wait_for_function("""() => {
      const preview = document.querySelector('[data-range-preview=max]');
      return preview && window.__lensletPaintedFrameTrace.frames.at(-1)
        ?.surfaces.preview_max?.text === preview.textContent;
    }""", timeout=timeout_ms)
    page.mouse.up()
    page.wait_for_function(
        """() => document.querySelector('[data-metric-histogram-card="quality_score"] [data-card-action="clear"]')?.getAttribute('aria-hidden') === 'false'""",
        timeout=timeout_ms,
    )
    page.wait_for_timeout(80)
    end_footer = _footer_structure(page)
    page.mouse.down()
    page.mouse.move(start_x + 10, y, steps=5)
    page.keyboard.press("Escape")
    page.mouse.up()
    page.mouse.move(1_000, 80)
    page.wait_for_timeout(80)
    applied_footer = _footer_structure(page)
    clear = card.locator('[data-card-action="clear"]')
    clear.click()
    page.wait_for_function(
        """() => document.querySelector('[data-metric-histogram-card="quality_score"] [data-card-action="clear"]')?.getAttribute('aria-hidden') === 'true'""",
        timeout=timeout_ms,
    )
    page.wait_for_timeout(80)
    trace = stop_painted_frame_trace(page)
    summary = summarize_trace(
        trace,
        anchor_names=("histogram_card", "histogram_footer", "histogram_min", "histogram_max", "next_control"),
        required_names=tuple(HISTOGRAM_SELECTORS),
        max_delta_px=max_delta_px,
    )
    footer = _footer_structure(page)
    summary["footer_structure"] = footer
    cursors = [start_footer.get("cursor"), end_footer.get("cursor")]
    summary["cursor_values"] = cursors
    if not all(cursors) or cursors[0] == cursors[1]:
        summary["violations"].append("histogram cursor did not show distinct values across the plot")
    if any(state["clipped"] for state in (start_footer, end_footer, applied_footer, footer)):
        summary["violations"].append("histogram footer clipped its labels")
    if applied_footer["scale"] != start_footer["domain"] or footer["scale"]:
        summary["violations"].append("histogram did not preserve its domain across drag and clear")
    summary["violations"].extend(_range_violations(trace))
    if footer.get("whiteSpace") != "nowrap":
        summary["violations"].append("histogram footer is not no-wrap")
    if float(footer.get("scrollHeight") or 0) > float(footer.get("clientHeight") or 0) + 1:
        summary["violations"].append("histogram footer overflowed onto another line")
    footer_states = summary["visible_text_states"].get("histogram_footer", [])
    summary["footer_states"] = footer_states
    if any(text.count("Cursor:") > 1 for text in footer_states):
        summary["violations"].append("histogram footer painted a second cursor row")
    return summary
