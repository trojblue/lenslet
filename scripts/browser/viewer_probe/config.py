from __future__ import annotations

from dataclasses import dataclass

from scripts.smoke_harness import SmokeFailure


class ViewerProbeFailure(SmokeFailure):
    """Raised when a viewer browser probe cannot collect evidence."""


@dataclass(frozen=True)
class Viewport:
    width: int
    height: int = 760

    @property
    def name(self) -> str:
        return f"{self.width}x{self.height}"


BACK_SWEEP_VIEWPORTS = [
    *(Viewport(width) for width in (
        899, 900, 901, 960, 1024, 1100, 1179, 1180, 1181, 1240, 1280, 1360, 1440, 1600, 1650,
    )),
    Viewport(1650, 1194),
    Viewport(1700),
]

BACK_SAMPLE_X_FRACS = (0.08, 0.27, 0.5, 0.73, 0.92)
BACK_SAMPLE_Y_FRACS = (0.18, 0.5, 0.82)
BACK_CLICK_POINTS = (
    ("top-center", 0.5, 0.18),
    ("center", 0.5, 0.5),
    ("bottom-center", 0.5, 0.82),
)
VIEWER_LOADER_DELAY_MS = 150
DEFAULT_DRAGS = (
    ("default-left", -160, 0),
    ("default-right", 160, 0),
    ("default-up", 0, -160),
    ("default-down", 0, 160),
)
EDGE_DRAGS = (
    ("zoom-left-edge", -260, 0),
    ("zoom-right-edge", 260, 0),
    ("zoom-up-edge", 0, -260),
    ("zoom-down-edge", 0, 260),
)
