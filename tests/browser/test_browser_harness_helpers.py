from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Callable
from dataclasses import asdict
from pathlib import Path
from unittest.mock import Mock

import pytest

from scripts.browser.large_tree import smoke as large_tree
from scripts.browser.responsive_geometry import evidence as responsive_evidence
from scripts.browser.responsive_geometry import harness as responsive
from tests.browser.responsive_fixtures import toolbar_control, viewer_samples, visible_image


def _write_baseline(root: Path, **overrides: object) -> Path:
    profile = {
        "gate_tier": "unit",
        "dataset_dir": "data/large",
        "total_images": "40",
        "total_folders": 8,
        "image_width": 20,
        "image_height": "30",
        "jpeg_quality": 75,
        "first_grid_threshold_seconds": "2.5",
        "first_grid_hotpath_threshold_ms": 120,
        "first_thumbnail_threshold_ms": 90,
        "interaction_seconds": 1.25,
        "max_frame_gap_ms": "32",
        "write_mode": True,
        "expectations": "unit baseline",
        **overrides,
    }
    path = root / "baselines.json"
    path.write_text(json.dumps({"profiles": {"test": profile}}), encoding="utf-8")
    return path


def _parse_args(monkeypatch: pytest.MonkeyPatch, baseline_file: Path) -> argparse.Namespace:
    monkeypatch.setattr(sys, "argv", [
        "smoke", "--baseline-file", str(baseline_file), "--baseline-profile", "test",
        "--total-folders", "99", "--first-grid-hotpath-threshold-ms", "150",
        "--metric-key", "score", "--forbid-metric-key", "internal",
    ])
    return large_tree.parse_args()


def test_responsive_collect_snapshot_merges_focused_collectors() -> None:
    shell_snapshot = {
        "name": "phone",
        "state": {"width": 390},
        "viewport": {"width": 390, "height": 520},
        "browser": {"url": "http://localhost"},
        "media": {"coarsePointer": True},
        "layout": {"mode": "phone"},
        "cssVars": {"toolbarHeight": "96px"},
        "scroll": {"scrollWidth": 390, "clientWidth": 390},
        "rects": {"shell": {"width": 390}},
    }
    focus_selection_storage = {
        "focus": {"activeElement": None},
        "selection": {"ariaSelectedCount": 0},
        "themeMenu": {"labels": []},
        "storage": {"leftOpen": "1"},
    }
    page = Mock(spec=["evaluate"])
    page.evaluate.side_effect = [
        shell_snapshot,
        {"viewer": None},
        focus_selection_storage,
        {"leftPanel": None, "inspector": None},
        [{"name": "drawer-theme", "visible": True}],
    ]

    snapshot = responsive.collect_snapshot(page, "phone", {"width": 390})

    assert snapshot["name"] == "phone"
    assert snapshot["images"] == {"viewer": None}
    assert snapshot["focus"] == {"activeElement": None}
    assert snapshot["leftPanel"] is None
    assert snapshot["toolbarControls"] == [{"name": "drawer-theme", "visible": True}]
    assert page.evaluate.call_count == 5
    assert page.evaluate.call_args_list[0].args[1] == {"name": "phone", "state": {"width": 390}}


def test_responsive_collect_snapshot_stops_when_shell_missing() -> None:
    page = Mock(spec=["evaluate"])
    page.evaluate.side_effect = [{"name": "missing", "missingShell": True}]

    with pytest.raises(responsive.ResponsiveGeometryFailure, match="App shell"):
        responsive.collect_snapshot(page, "missing")

    assert page.evaluate.call_count == 1


def test_responsive_scenario_runner_uses_run_context(tmp_path: Path) -> None:
    browser = Mock(spec=["new_context"])
    context = browser.new_context.return_value
    page = context.new_page.return_value
    runner = Mock(return_value={"name": "phone"})
    evidence: dict[str, object] = {"scenarios": [], "failures": []}
    scenario = responsive.BrowserScenario(
        name="phone", width=390, height=720, has_touch=True, runner=runner,
    )
    run = responsive.BrowserScenarioRun(
        browser=browser,
        scenarios=[scenario],
        evidence=evidence,
        base_url="http://127.0.0.1:7070",
        timeout_ms=1234.0,
        screenshot_dir=tmp_path,
    )

    responsive.run_browser_scenarios(run)

    browser.new_context.assert_called_once_with(
        viewport={"width": 390, "height": 720}, has_touch=True, is_mobile=True,
    )
    context.new_page.assert_called_once_with()
    page.set_default_timeout.assert_called_once_with(1234.0)
    runner.assert_called_once_with(page, "http://127.0.0.1:7070", 1234.0)
    context.close.assert_called_once_with()
    assert evidence["scenarios"] == [{"name": "phone"}]


def test_responsive_geometry_basic_predicates_accept_clean_snapshots() -> None:
    snapshot = {
        "name": "desktop",
        "scroll": {"scrollWidth": 900, "clientWidth": 900},
        "toolbarControls": [
            toolbar_control("layout", left=0),
            toolbar_control("sort", left=56),
            toolbar_control(
                "hidden", visible=False, aria_hidden="true",
                hit_target_ok=False, keyboard_focusable=False,
            ),
        ],
    }

    responsive_evidence.assert_no_document_overflow(snapshot)
    responsive_evidence.assert_no_visible_control_overlap(snapshot)
    responsive_evidence.assert_hidden_toolbar_controls_not_interactable(snapshot)


@pytest.mark.parametrize(
    ("check", "snapshot", "message"),
    [
        (
            responsive_evidence.assert_no_document_overflow,
            {"name": "wide", "scroll": {"scrollWidth": 902, "clientWidth": 900}},
            "Document overflow",
        ),
        (
            responsive_evidence.assert_no_visible_control_overlap,
            {
                "name": "overlap",
                "toolbarControls": [
                    toolbar_control("layout", left=0),
                    toolbar_control("sort", left=20),
                ],
            },
            "overlap",
        ),
        (
            responsive_evidence.assert_hidden_toolbar_controls_not_interactable,
            {
                "name": "hidden",
                "toolbarControls": [toolbar_control("drawer", visible=False)],
            },
            "still reachable",
        ),
    ],
)
def test_responsive_geometry_basic_predicates_reject_bad_snapshots(
    check: Callable[[dict], None], snapshot: dict, message: str,
) -> None:
    with pytest.raises(responsive_evidence.ResponsiveGeometryFailure, match=message):
        check(snapshot)


def _mobile_drawer_snapshot(
    *,
    missing: str | None = None,
    blocked: str | None = None,
) -> dict:
    required = set(responsive_evidence.REQUIRED_DRAWER_CONTROLS)
    required.update(("drawer-sort", "drawer-sort-dir", "drawer-filters"))
    if missing is not None:
        required.remove(missing)
    controls = [
        toolbar_control(
            name,
            hit_target_ok=name != blocked,
            keyboard_focusable=name != blocked,
        )
        for name in sorted(required)
    ]
    return {
        "name": "phone",
        "layout": {"mobileDrawerOpen": "true"},
        "refreshEnabled": False,
        "viewport": {"width": 390},
        "toolbarControls": controls,
    }


def test_responsive_mobile_search_drawer_and_theme_assertions() -> None:
    search_snapshot = {
        "name": "phone-search",
        "viewport": {"width": 390},
        "cssVars": {"toolbarHeight": "96px"},
        "rects": {
            "toolbar": {"bottom": 90},
            "gridShell": {"top": 92},
            "topRail": {"top": 92, "height": 45},
        },
        "toolbarControls": [toolbar_control("search-mobile")],
    }
    theme_snapshot = {
        "name": "theme",
        "rects": {"themeMenu": {"left": 0, "right": 200}},
        "themeMenu": {"labels": ["Load metadata automatically", "Compare in selection order"]},
    }

    responsive_evidence.assert_mobile_search_reserved(search_snapshot)
    narrow = {
        **search_snapshot,
        "name": "narrow-search",
        "viewport": {"width": 640},
        "cssVars": {"toolbarHeight": "48px"},
        "toolbarControls": [toolbar_control("search-desktop")],
    }
    responsive_evidence.assert_mobile_search_reserved(narrow)
    with pytest.raises(responsive_evidence.ResponsiveGeometryFailure):
        responsive_evidence.assert_mobile_search_reserved({**narrow, "cssVars": {"toolbarHeight": "96px"}})
    responsive_evidence.assert_mobile_drawer_reachable(_mobile_drawer_snapshot())
    refresh = {**_mobile_drawer_snapshot(), "refreshEnabled": True}
    with pytest.raises(responsive_evidence.ResponsiveGeometryFailure, match="drawer-refresh"):
        responsive_evidence.assert_mobile_drawer_reachable(refresh)
    refresh["toolbarControls"].append(toolbar_control("drawer-refresh"))
    responsive_evidence.assert_mobile_drawer_reachable(refresh)
    with pytest.raises(responsive_evidence.ResponsiveGeometryFailure, match="Refresh unavailable"):
        responsive_evidence.assert_mobile_drawer_reachable({**refresh, "refreshEnabled": False})
    responsive_evidence.assert_theme_settings_reachable(theme_snapshot)

    with pytest.raises(responsive_evidence.ResponsiveGeometryFailure, match="missing"):
        responsive_evidence.assert_mobile_drawer_reachable(_mobile_drawer_snapshot(missing="drawer-sort"))
    for blocked in ("drawer-sort", "drawer-theme"):
        snapshot = _mobile_drawer_snapshot(blocked=blocked)
        with pytest.raises(
            responsive_evidence.ResponsiveGeometryFailure, match="not pointer/keyboard reachable",
        ):
            responsive_evidence.assert_mobile_drawer_reachable(snapshot)


def _overlay_snapshot(*, active_in_browse_shell: bool = False) -> dict:
    return {
        "name": "viewer",
        "layout": {"overlayMode": "viewer"},
        "rects": {"overlay": {"left": 0, "right": 390}},
        "focus": {
            "browseShellInert": True,
            "browseShellAriaHidden": "true",
            "toolbarInert": False,
            "toolbarAriaHidden": None,
            "activeElement": {"inBrowseShell": active_in_browse_shell},
        },
        "viewport": {"width": 390},
        "cssVars": {"overlayLeft": "0px", "overlayRight": "0px"},
    }


def test_responsive_overlay_and_image_stability_assertions() -> None:
    responsive_evidence.assert_overlay_isolated(_overlay_snapshot(), "viewer")
    samples = viewer_samples(visible_image(height=200), visible_image(height=200))
    expected = {"viewer": "/gallery/a.jpg"}
    responsive_evidence.assert_overlay_image_stable(samples, ("viewer",), expected)

    with pytest.raises(responsive_evidence.ResponsiveGeometryFailure, match="Focus reached browse shell"):
        responsive_evidence.assert_overlay_isolated(_overlay_snapshot(active_in_browse_shell=True), "viewer")
    samples["samples"][1]["images"]["viewer"]["opacity"] = 0.0
    with pytest.raises(responsive_evidence.ResponsiveGeometryFailure, match="became invisible"):
        responsive_evidence.assert_overlay_image_stable(samples, ("viewer",), expected)


def test_responsive_inspector_and_metrics_panel_assertions() -> None:
    inspector_snapshot = {
        "name": "inspector",
        "layout": {"effectiveRightWidth": "320"},
        "inspector": {"scrollWidth": 300, "clientWidth": 300, "checks": [{"overflowsPanel": False}]},
    }
    metrics_snapshot = {
        "name": "metrics",
        "selection": {"ariaSelectedCount": 2},
        "leftPanel": {
            "activeTool": "metrics",
            "contentOverflowCount": 0,
            "selectedMetricsCard": {
                "scrollWidth": 240,
                "clientWidth": 240,
                "overflowsPanel": False,
                "childOverflowCount": 0,
            },
        },
    }

    responsive_evidence.assert_inspector_contained(inspector_snapshot)
    responsive_evidence.assert_visible_metrics_left_contained(metrics_snapshot)

    with pytest.raises(responsive_evidence.ResponsiveGeometryFailure, match="horizontal overflow"):
        responsive_evidence.assert_inspector_contained(
            {**inspector_snapshot, "inspector": {"scrollWidth": 330, "clientWidth": 300, "checks": []}}
        )


def test_large_tree_baseline_loading_and_argument_defaults(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    baseline_file = _write_baseline(tmp_path, dataset_dir="fixtures/tree")

    profile = large_tree.load_baseline_profile(baseline_file, "test")

    assert profile.dataset_dir == Path("fixtures/tree")
    assert profile.total_images == 40
    assert profile.first_grid_threshold_seconds == 2.5
    assert profile.write_mode is True

    args = _parse_args(monkeypatch, baseline_file)

    assert args.dataset_dir == Path("fixtures/tree")
    assert args.total_images == 40
    assert args.total_folders == 99
    assert args.first_grid_hotpath_threshold_ms == 150.0
    assert args.write_mode is True
    assert args.baseline_gate_tier == "unit"
    assert args.baseline_expectations == "unit baseline"


def test_large_tree_baseline_validation_rejects_bool_numbers(tmp_path: Path) -> None:
    baseline_file = _write_baseline(tmp_path, total_images=True)

    with pytest.raises(large_tree.SmokeFailure, match="total_images"):
        large_tree.load_baseline_profile(baseline_file, "test")


def test_large_tree_fixture_tail_path_uses_ceiling_folder_size(tmp_path: Path) -> None:
    tail = large_tree._expected_fixture_tail_path(
        tmp_path,
        total_images=10,
        total_folders=3,
    )

    assert tail == tmp_path / "folder_00002" / "image_00009.jpg"


def test_large_tree_scope_url_and_toolbar_count_parsing() -> None:
    assert large_tree.normalize_scope_path(None) == "/"
    assert large_tree.normalize_scope_path(" nested/path/ ") == "/nested/path"
    assert large_tree.scope_url("http://127.0.0.1:7070", "/") == "http://127.0.0.1:7070"
    assert (
        large_tree.scope_url("http://127.0.0.1:7070", "group A/@set")
        == "http://127.0.0.1:7070#/group%20A/@set"
    )
    assert large_tree.parse_toolbar_count_label("1,234 / 40,000 items") == (1234, 40000)
    assert large_tree.parse_toolbar_count_label("25 items") == (25, None)

    with pytest.raises(large_tree.SmokeFailure):
        large_tree.parse_toolbar_count_label("25 images")


def test_large_tree_request_budget_compliance() -> None:
    budget = {
        "limits": {"folders": "2", "thumb": 8, "file": 1},
        "peakInflight": {"folders": 2, "thumb": "7", "file": 0},
    }
    limits, peaks = large_tree.assert_request_budget_compliance({"requestBudget": budget})
    assert limits == {"folders": 2, "thumb": 8, "file": 1}
    assert peaks == {"folders": 2, "thumb": 7, "file": 0}

    budget["limits"]["folders"] = 1
    budget["peakInflight"]["thumb"] = 1
    with pytest.raises(large_tree.SmokeFailure, match="overflow"):
        large_tree.assert_request_budget_compliance({"requestBudget": budget})


def test_large_tree_responsiveness_thresholds() -> None:
    thresholds = large_tree.SmokeThresholds(
        first_grid_seconds=1.0,
        first_grid_hotpath_ms=100,
        first_thumbnail_ms=100,
        max_frame_gap_ms=16,
    )

    def check(*, latency: int | None = 80, gap: int = 12) -> None:
        large_tree.assert_responsiveness_thresholds(
            thresholds=thresholds,
            first_grid_visible_seconds=0.2,
            first_grid_hotpath_latency_ms=latency,
            max_frame_gap_ms=gap,
            first_thumbnail_latency_ms=70,
        )

    check()
    with pytest.raises(large_tree.SmokeFailure, match="first-grid telemetry"):
        check(latency=None)
    with pytest.raises(large_tree.SmokeFailure, match="UI freeze"):
        check(gap=20)


def test_large_tree_smoke_result_assembly(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    args = _parse_args(monkeypatch, _write_baseline(tmp_path))
    outcome = large_tree.PlaywrightProbeOutcome(
        first_grid_visible_seconds=0.42,
        probe_result={"maxGapMs": 12.5, "avgGapMs": 4.25, "frames": 120},
        hotpath_snapshot=None,
        page_errors=["page"],
        console_errors=["console", "console-2"],
        metric_probe={
            "metric_sort_desc_top_path": "/b.jpg",
            "metric_sort_asc_top_path": "/a.jpg",
            "metric_filter_count_before": "40",
            "metric_filter_count_after": 12,
            "metric_filter_max": "0.97",
        },
    )
    metadata = large_tree.smoke_run_metadata_from_args(
        args, dataset_dir=tmp_path / "dataset", source_path=tmp_path / "dataset", scope_path="/",
    )
    thresholds = large_tree.smoke_thresholds_from_args(args)

    result = large_tree._build_smoke_result(
        metadata=metadata,
        thresholds=thresholds,
        probe_outcome=outcome,
        request_budget_limits={"folders": 2, "thumb": 8, "file": 1},
        request_budget_peaks={"folders": 1, "thumb": 4, "file": 0},
        indexing={"state": "ready", "done": 40, "total": 40},
        first_grid_hotpath_latency_ms=80,
        first_thumbnail_latency_ms=70,
    )

    payload = asdict(result)
    assert payload["scope_path"] is None
    assert payload["page_errors"] == 1
    assert payload["console_errors"] == 2
    assert payload["metric_filter_count_before"] == 40
    assert payload["metric_filter_max"] == 0.97
