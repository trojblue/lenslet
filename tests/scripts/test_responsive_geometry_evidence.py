from __future__ import annotations

from typing import Any
from unittest.mock import Mock

import pytest

from scripts.browser.responsive_geometry import evidence
from scripts.browser.responsive_geometry.types import Scenario
from tests.browser.responsive_fixtures import toolbar_control, viewer_samples, visible_image


def _contained_overlay_snapshot(name: str, *, mode: str = "viewer") -> dict[str, Any]:
    return {
        "name": name,
        "viewport": {"width": 1200, "height": 800},
        "layout": {
            "overlayMode": mode,
            "effectiveLeftWidth": "220",
            "effectiveRightWidth": "220",
            "leftSuppressionReason": None,
            "rightSuppressionReason": None,
        },
        "cssVars": {"overlayLeft": "220px", "overlayRight": "220px"},
        "focus": {
            "browseShellInert": True,
            "browseShellAriaHidden": "true",
            "toolbarInert": mode == "compare",
            "toolbarAriaHidden": "true" if mode == "compare" else None,
            "activeElement": {"inBrowseShell": False, "inOverlayDialog": True},
        },
        "rects": {
            "leftSidebar": {"left": 0, "right": 220, "width": 220},
            "rightSidebar": {"left": 980, "right": 1200, "width": 220},
            "gridShell": {"left": 220, "right": 980, "width": 760},
            "overlay": {"left": 220, "right": 980, "width": 760},
            "compareStage": {"left": 230, "right": 970, "width": 740},
        },
        "toolbarControls": [toolbar_control("back")],
    }


def test_responsive_evidence_scenario_state_copies_storage() -> None:
    scenario = Scenario(
        name="phone",
        width=390,
        height=844,
        storage={"leftOpen": "1"},
        open_mobile_search=True,
        has_touch=True,
        select_first=True,
        assert_inspector=True,
    )

    state = evidence.scenario_state(scenario)
    scenario.storage["leftOpen"] = "0"

    assert state == {
        "width": 390,
        "height": 844,
        "storage": {"leftOpen": "1"},
        "openMobileSearch": True,
        "hasTouch": True,
        "selectFirst": True,
        "assertInspector": True,
    }


def test_responsive_evidence_collect_snapshot_merges_all_collectors() -> None:
    shell_snapshot = {
        "name": "desktop",
        "viewport": {"width": 1200, "height": 800},
        "layout": {"mode": "desktop"},
        "cssVars": {},
        "scroll": {"scrollWidth": 1200, "clientWidth": 1200},
        "rects": {"shell": {"width": 1200}},
    }
    page = Mock(spec=["evaluate"])
    page.evaluate.side_effect = [
        shell_snapshot,
        {"viewer": visible_image()},
        {"focus": {"activeElement": None}, "selection": {"ariaSelectedCount": 0}, "themeMenu": {"labels": []}, "storage": {}},
        {"leftPanel": None, "inspector": None},
        [toolbar_control("sort")],
    ]

    snapshot = evidence.collect_snapshot(page, "desktop", {"width": 1200})

    assert snapshot["name"] == "desktop"
    assert snapshot["images"]["viewer"]["currentPath"] == "/gallery/a.jpg"
    assert snapshot["toolbarControls"][0]["name"] == "sort"
    assert page.evaluate.call_args_list[0].args[1] == {"name": "desktop", "state": {"width": 1200}}


def test_responsive_evidence_collect_snapshot_rejects_missing_shell() -> None:
    page = Mock(spec=["evaluate"])
    page.evaluate.side_effect = [{"name": "missing", "missingShell": True}]
    with pytest.raises(evidence.ResponsiveGeometryFailure, match="App shell"):
        evidence.collect_snapshot(page, "missing")
    page.evaluate.assert_called_once()


def test_responsive_evidence_overlay_contracts_accept_contained_viewer() -> None:
    before = _contained_overlay_snapshot("before")
    after = _contained_overlay_snapshot("after")

    evidence.assert_overlay_layout(before, after, "viewer")
    evidence.assert_viewer_toolbar_chrome(after)
    evidence.assert_overlay_closed(
        {"layout": {"overlayMode": "none"}, "focus": {"activeElement": {"inOverlayDialog": False}}},
        "after-close",
    )


def test_compare_fills_workspace_without_changing_panel_widths() -> None:
    before = _contained_overlay_snapshot("before")
    after = _contained_overlay_snapshot("after", mode="compare")
    with pytest.raises(evidence.ResponsiveGeometryFailure, match="Compare overlay left edge"):
        evidence.assert_overlay_layout(before, after, "compare")
    after["cssVars"] = {"overlayLeft": "0px", "overlayRight": "0px"}
    after["rects"]["overlay"] = after["rects"]["compareStage"] = {"left": 0, "right": 1200, "width": 1200}
    evidence.assert_overlay_layout(before, after, "compare")


def test_responsive_evidence_overlay_contracts_reject_suppression_and_bad_chrome() -> None:
    before = _contained_overlay_snapshot("before")
    after = _contained_overlay_snapshot("after")
    after["layout"] = {**after["layout"], "leftSuppressionReason": "overlay-active"}

    with pytest.raises(evidence.ResponsiveGeometryFailure, match="suppressed the left side"):
        evidence.assert_overlay_layout(before, after, "viewer")
    with pytest.raises(evidence.ResponsiveGeometryFailure, match="back control"):
        blocked = toolbar_control("back", hit_target_ok=False)
        evidence.assert_viewer_toolbar_chrome({**before, "toolbarControls": [blocked]})


def test_responsive_evidence_overlay_image_stability_checks_paths_and_visibility() -> None:
    def check(*frames: dict[str, Any]) -> None:
        evidence.assert_overlay_image_stable(
            viewer_samples(*frames), ("viewer",), {"viewer": "/gallery/a.jpg"},
        )

    check(visible_image(), visible_image())
    with pytest.raises(evidence.ResponsiveGeometryFailure, match="wrong current path"):
        check(visible_image("/gallery/b.jpg"))
    with pytest.raises(evidence.ResponsiveGeometryFailure, match="became invisible"):
        check(visible_image(), visible_image(opacity=0.0))


def test_responsive_evidence_metrics_left_760_accepts_visible_and_suppressed_states() -> None:
    visible = {
        "name": "metrics-left",
        "state": {"activeLeftTool": "metrics", "selectedCount": 2},
        "selection": {"ariaSelectedCount": 2},
        "viewport": {"width": 760},
        "storage": {"leftOpen": "1", "rightOpen": "1"},
        "layout": {"mode": "narrow", "effectiveLeftWidth": "280"},
        "leftPanel": {
            "activeTool": "metrics",
            "horizontalOverflow": False,
            "selectedMetricsCard": {"overflowsPanel": False, "childOverflowCount": 0},
        },
    }
    suppressed = {
        **visible,
        "layout": {
            "mode": "narrow",
            "effectiveLeftWidth": "0",
            "leftSuppressionReason": "insufficient-center-space",
        },
        "leftPanel": None,
    }

    evidence.assert_metrics_left_760_observed(visible)
    evidence.assert_metrics_left_760_observed(suppressed)

    with pytest.raises(evidence.ResponsiveGeometryFailure, match="unexpected reason"):
        evidence.assert_metrics_left_760_observed(
            {**suppressed, "layout": {**suppressed["layout"], "leftSuppressionReason": "overlay-active"}}
        )
