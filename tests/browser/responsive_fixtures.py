from __future__ import annotations

from typing import Any


def _rect(width: int, height: int, left: float = 0) -> dict[str, float]:
    return {
        "left": left, "right": left + width, "top": 0, "bottom": height,
        "width": width, "height": height,
    }


def toolbar_control(
    name: str,
    *,
    left: float = 0,
    visible: bool = True,
    aria_hidden: str | None = None,
    hit_target_ok: bool = True,
    keyboard_focusable: bool = True,
) -> dict[str, Any]:
    return {
        "name": name,
        "visible": visible,
        "ariaHidden": aria_hidden,
        "hitTargetOk": hit_target_ok,
        "keyboardFocusable": keyboard_focusable,
        "focusDisabled": False,
        "rect": _rect(40, 32, left),
    }


def visible_image(
    path: str = "/gallery/a.jpg", *, opacity: float = 1.0, height: int = 180,
) -> dict[str, Any]:
    return {
        "complete": True,
        "naturalWidth": 320,
        "naturalHeight": height,
        "opacity": opacity,
        "display": "block",
        "visibility": "visible",
        "currentPath": path,
        "rect": _rect(320, height),
    }


def viewer_samples(*images: dict[str, Any]) -> dict[str, Any]:
    return {
        "name": "viewer",
        "samples": [{"frame": i, "images": {"viewer": image}} for i, image in enumerate(images)],
    }
