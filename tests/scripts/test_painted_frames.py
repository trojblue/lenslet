from __future__ import annotations

import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts.browser.gui_jitter.painted_frames import (
    assert_painted_frame_summary,
    percentile,
    summarize_painted_frame_trace,
)
from scripts.browser.gui_jitter.inspector import request_attribution_violations
from scripts.browser.gui_jitter.inspector_frames import (
    summarize_inspector_hard_reset_trace,
    summarize_inspector_identity_trace,
)
from scripts.smoke_harness import SmokeFailure


REQUIRED = ("panel", "filename", "basics", "metadata", "notes", "quick_view")
SENTINELS = {
    "/alpha.png": ("alpha.png", "alpha prompt", "alpha notes"),
    "/beta.png": ("beta.png", "beta prompt", "beta notes"),
}


def _surface(name: str, *, token: str | None = None, text: str = "", top: float = 0.0) -> dict:
    return {
        "token": token or f"node-{name}",
        "rect": {"top": top, "left": 0.0, "width": 100.0, "height": 20.0},
        "text": text,
        "value": None,
        "visible": True,
        "attrs": {"ariaPressed": None, "ariaBusy": None},
    }


def _surfaces(path: str = "/alpha.png") -> dict:
    filename = path.rsplit("/", 1)[-1]
    prompt = "alpha prompt" if path == "/alpha.png" else "beta prompt"
    surfaces = {
        "panel": _surface("panel", text=f"{filename} {prompt}"),
        "filename": _surface("filename", text=filename),
        "basics": _surface("basics", text="Basics"),
        "metadata": _surface("metadata", text=prompt),
        "notes": _surface("notes", text="Notes"),
        "quick_view": _surface("quick_view", text=prompt),
    }
    for star in range(1, 6):
        surfaces[f"star_{star}"] = {
            **_surface(f"star_{star}"),
            "attrs": {
                "ariaPressed": "true" if star == 1 else "false",
                "ariaBusy": None,
            },
        }
    return surfaces


def _valid_trace() -> dict:
    marker = {
        "actionId": "rating-1",
        "expectedPath": "/alpha.png",
        "expectedStar": 1,
        "startedAt": 10.0,
    }
    return {
        "page_id": "owner",
        "phase": "local_rating",
        "markers": [marker],
        "frames": [
            {"timestamp": 8.0, "marker": None, "surfaces": _surfaces()},
            {"timestamp": 14.0, "marker": marker, "surfaces": _surfaces()},
        ],
    }


def _summary(trace: object) -> dict:
    return summarize_painted_frame_trace(
        trace,
        required_surfaces=REQUIRED,
        sentinels_by_path=SENTINELS,
        max_delta_px=1.0,
    )


def test_percentile_interpolates_and_handles_empty_values() -> None:
    assert percentile([], 95.0) == 0.0
    assert percentile([5.0], 95.0) == 5.0
    assert percentile([0.0, 10.0], 50.0) == 5.0


@pytest.mark.parametrize("trace", [None, {}, {"frames": [], "markers": []}])
def test_trace_summary_fails_closed_for_malformed_or_empty_input(trace: object) -> None:
    summary = _summary(trace)
    with pytest.raises(SmokeFailure):
        assert_painted_frame_summary(summary)


def test_trace_summary_requires_post_action_frames_and_markers() -> None:
    trace = _valid_trace()
    trace["frames"] = trace["frames"][:1]
    summary = _summary(trace)
    assert any("no post-action painted frame" in value for value in summary["violations"])


def test_trace_summary_rejects_missing_and_replaced_required_nodes() -> None:
    trace = _valid_trace()
    trace["frames"][1]["surfaces"]["notes"] = None
    summary = _summary(trace)
    assert summary["missing_required_surface_frames"] == 1

    trace = _valid_trace()
    trace["frames"][1]["surfaces"]["notes"]["token"] = "replacement"
    summary = _summary(trace)
    assert summary["root_or_required_nodes_replaced"] is True


def test_trace_summary_rejects_geometry_blank_and_stale_frames() -> None:
    trace = _valid_trace()
    trace["frames"][1]["surfaces"]["basics"]["rect"]["top"] = 1.1
    trace["frames"][1]["surfaces"]["panel"]["text"] = "Loading inspector... beta prompt"
    summary = _summary(trace)
    assert summary["max_anchor_delta_px"] == pytest.approx(1.1)
    assert summary["blank_or_fallback_frames"] == 1
    assert summary["stale_text_frames"] == 1
    assert summary["failing_frames"]


def test_trace_summary_rejects_invisible_zero_size_blank_surfaces() -> None:
    trace = _valid_trace()
    for surface in trace["frames"][1]["surfaces"].values():
        surface["visible"] = False
        surface["rect"]["width"] = 0.0
        surface["rect"]["height"] = 0.0
        surface["text"] = ""
    summary = _summary(trace)
    assert summary["missing_required_surface_frames"] == 1
    assert summary["blank_or_fallback_frames"] >= 1
    assert summary["failing_frames"]


def test_trace_summary_enforces_delayed_rating_invariant() -> None:
    trace = _valid_trace()
    marker = trace["markers"][0]
    marker["expectedStar"] = 0
    marker["enforceStarInvariant"] = True
    summary = _summary(trace)
    assert any("rating invariant" in value for value in summary["violations"])
    assert summary["failing_frames"]


def test_trace_summary_requires_marker_content_on_every_painted_frame() -> None:
    trace = _valid_trace()
    trace["markers"][0]["requiredTexts"] = ["alpha prompt", "dirty notes"]
    trace["frames"][1]["marker"]["requiredTexts"] = ["alpha prompt", "dirty notes"]
    summary = _summary(trace)
    assert summary["missing_expected_content_frames"] == 1
    assert any("current-path content" in value for value in summary["violations"])
    assert summary["failing_frames"]


def test_expected_state_failure_retains_a_failing_frame() -> None:
    trace = _valid_trace()
    trace["markers"][0]["expectedStar"] = 5
    trace["frames"][1]["marker"]["expectedStar"] = 5
    summary = _summary(trace)
    assert any("never painted its expected state" in value for value in summary["violations"])
    assert any(
        frame.get("reason") == "expected state was never painted"
        for frame in summary["failing_frames"]
    )


def test_inspector_identity_summary_allows_complete_retained_a_and_rejects_mixed_pixels() -> None:
    marker = {
        "actionId": "select-beta",
        "expectedPath": "/beta.png",
        "previousPresentedPath": "/alpha.png",
    }
    panel = _surface("panel", text="alpha.png alpha prompt alpha notes")
    panel["attrs"]["data"] = {
        "data-inspector-requested-path": "/beta.png",
        "data-inspector-presented-path": "/alpha.png",
    }
    panel["inspectorRows"] = [{"id": "quick:prompt", "placeholder": False}]
    panel["inspectorInputs"] = [
        {"label": "Notes", "value": "alpha notes"},
        {"label": "Tags", "value": "alpha tag"},
    ]
    panel["inspectorActions"] = [
        {"label": f"{star} star{'s' if star > 1 else ''}", "visible": True}
        for star in range(1, 6)
    ]
    preview = _surface("preview_card")
    preview["attrs"]["data"] = {"data-preview-state": "ready"}
    preview["image"] = {
        "path": "/alpha.png",
        "complete": True,
        "naturalWidth": 48,
        "naturalHeight": 32,
        "opacity": "1",
        "rgb": [10, 20, 30],
    }
    frame = {
        "marker": marker,
        "surfaces": {
            "panel": panel,
            "filename": _surface("filename", text="alpha.png"),
            "preview_card": preview,
        },
    }
    summary = summarize_inspector_identity_trace(
        {"frames": [frame]},
        sentinels_by_path={
            "/alpha.png": ("alpha.png", "alpha prompt", "alpha notes"),
            "/beta.png": ("beta.png", "beta prompt", "beta notes"),
        },
        rgb_by_path={"/alpha.png": (10, 20, 30), "/beta.png": (40, 50, 60)},
    )
    assert summary["violations"] == []
    assert summary["coherent_retained_frames"] == 1

    frame["surfaces"]["preview_card"]["image"]["rgb"] = [40, 50, 60]
    summary = summarize_inspector_identity_trace(
        {"frames": [frame]},
        sentinels_by_path={"/alpha.png": ("alpha.png",), "/beta.png": ("beta.png",)},
        rgb_by_path={"/alpha.png": (10, 20, 30), "/beta.png": (40, 50, 60)},
    )
    assert any("pixels" in value for value in summary["violations"])

    frame["surfaces"]["preview_card"]["image"]["rgb"] = [10, 20, 30]
    panel["inspectorInputs"] = [
        {"label": "Notes", "value": "", "disabled": True, "terminalError": True},
        {"label": "Tags", "value": "", "disabled": True, "terminalError": True},
    ]
    panel["attrs"]["data"]["data-inspector-sidecar-state"] = "error"
    summary = summarize_inspector_identity_trace(
        {"frames": [frame]},
        sentinels_by_path={"/alpha.png": ("alpha.png",), "/beta.png": ("beta.png",)},
        rgb_by_path={"/alpha.png": (10, 20, 30), "/beta.png": (40, 50, 60)},
    )
    assert any("load error" in value for value in summary["violations"])
    assert any("retry action" in value for value in summary["violations"])
    panel["text"] = "alpha.png alpha prompt Couldn’t load notes or tags. Retry loading"
    panel["inspectorActions"].append({"label": "Retry loading", "visible": True})
    summary = summarize_inspector_identity_trace(
        {"frames": [frame]},
        sentinels_by_path={"/alpha.png": ("alpha.png",), "/beta.png": ("beta.png",)},
        rgb_by_path={"/alpha.png": (10, 20, 30), "/beta.png": (40, 50, 60)},
    )
    assert summary["violations"] == []

    summary = summarize_inspector_identity_trace(
        {"frames": [frame]},
        sentinels_by_path={"/alpha.png": ("alpha.png",), "/beta.png": ("beta.png",)},
        rgb_by_path={"/alpha.png": (10, 20, 30), "/beta.png": (40, 50, 60)},
        expected_content_by_path={
            "/alpha.png": {
                "rows": {"metric:score": "score0.500"},
                "inputs": {"Notes": "alpha notes", "Tags": "alpha tag"},
                "actions": ("Find similar",),
            }
        },
    )
    assert any("required row" in value for value in summary["violations"])
    assert any("required action" in value for value in summary["violations"])


def test_request_attribution_rejects_wrong_owner_phase_and_identity() -> None:
    allowed = {("GET", "/item", "/alpha.png")}
    records = [
        {
            "page_id": "wrong-page",
            "phase": "wrong-phase",
            "method": "GET",
            "pathname": "/item",
            "path": "/alpha.png",
        },
        {
            "page_id": "owner",
            "phase": "selection",
            "method": "PATCH",
            "pathname": "/metadata",
            "path": "/beta.png",
        },
    ]
    violations = request_attribution_violations(
        records,
        page_id="owner",
        phase="selection",
        allowed=allowed,
    )
    assert any("attribution" in value for value in violations)
    assert any("unexpected identity" in value for value in violations)


def test_inspector_hard_reset_summary_allows_neutral_then_decoded_target_only() -> None:
    marker = {"actionId": "hard-reset", "expectedPath": "/beta.png"}
    neutral_panel = _surface("panel")
    neutral_panel["attrs"]["data"] = {
        "data-inspector-requested-reset-key": "scope-b",
        "data-inspector-presented-reset-key": "",
        "data-inspector-presented-path": "",
    }
    target_panel = _surface("panel")
    target_panel["attrs"]["data"] = {
        "data-inspector-requested-reset-key": "scope-b",
        "data-inspector-presented-reset-key": "scope-b",
        "data-inspector-presented-path": "/beta.png",
    }
    preview = _surface("preview_card")
    preview["image"] = {
        "token": "node-preview",
        "complete": True,
        "naturalWidth": 48,
        "naturalHeight": 32,
        "rgb": [40, 50, 60],
    }
    staged_preview = _surface("preview_card")
    staged_preview["candidateImage"] = {
        "token": "node-preview",
        "path": "/beta.png",
    }
    quick_view = _surface("quick_view", text="beta prompt")
    trace = {"staged_preview_tokens": [{"token": "node-preview", "path": "/beta.png"}], "frames": [
        {
            "marker": marker,
            "surfaces": {"panel": neutral_panel, "preview_card": staged_preview},
        },
        {"marker": marker, "surfaces": {"panel": target_panel, "preview_card": preview, "quick_view": quick_view}},
    ]}
    summary = summarize_inspector_hard_reset_trace(
        trace,
        previous_reset_key="scope-a",
        expected_path="/beta.png",
        expected_rgb=(40, 50, 60),
        expected_prompt="beta prompt",
    )
    assert summary["neutral_frames"] == 1
    assert summary["target_frames"] == 1
    assert summary["violations"] == []

    target_panel["attrs"]["data"]["data-inspector-presented-reset-key"] = "scope-a"
    quick_view["text"] = ""
    summary = summarize_inspector_hard_reset_trace(
        trace,
        previous_reset_key="scope-a",
        expected_path="/beta.png",
        expected_rgb=(40, 50, 60),
        expected_prompt="beta prompt",
    )
    assert any("mixed requested/presented scopes" in value for value in summary["violations"])
    assert any("Quick View lost" in value for value in summary["violations"])


def test_request_attribution_enforces_exact_and_max_counts() -> None:
    identity = ("PATCH", "/item", "/alpha.png")
    records = [
        {
            "page_id": "owner",
            "phase": "rating",
            "method": identity[0],
            "pathname": identity[1],
            "path": identity[2],
        }
        for _ in range(2)
    ]
    violations = request_attribution_violations(
        records,
        page_id="owner",
        phase="rating",
        allowed={identity},
        exact_counts={identity: 1},
        max_counts={identity: 1},
    )
    assert any("instead of 1" in value for value in violations)
    assert any("maximum is 1" in value for value in violations)


def test_trace_summary_accepts_complete_path_consistent_frames() -> None:
    summary = _summary(_valid_trace())
    assert summary["paint_p95_ms"] == 4.0
    assert summary["violations"] == []
    assert_painted_frame_summary(summary)
