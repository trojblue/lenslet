from __future__ import annotations

import sys
from pathlib import Path

import pytest

from scripts.browser.large_tree import smoke


def test_load_baseline_profile_primary_defaults() -> None:
    profile = smoke.load_baseline_profile(
        Path("scripts/browser/large_tree/baselines.json"),
        "primary_large_no_write",
    )

    assert profile.gate_tier == "primary"
    assert profile.total_images == 40_000
    assert profile.total_folders == 10_000
    assert profile.first_grid_hotpath_threshold_ms == 5_000.0
    assert profile.write_mode is False


def test_default_baseline_file_is_script_relative() -> None:
    assert smoke.DEFAULT_BASELINE_FILE.is_absolute()
    assert smoke.DEFAULT_BASELINE_FILE.name == "baselines.json"
    assert smoke.DEFAULT_BASELINE_FILE.exists()


def test_resolve_args_with_baseline_allows_overrides(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "argv", [
        "smoke", "--baseline-file", "scripts/browser/large_tree/baselines.json",
        "--baseline-profile", "secondary_tiny_fast",
        "--first-grid-threshold-seconds", "7.5", "--write-mode",
    ])
    resolved = smoke.parse_args()

    assert resolved.baseline_gate_tier == "secondary"
    assert resolved.total_images == 400
    assert resolved.total_folders == 100
    assert resolved.first_grid_threshold_seconds == 7.5
    assert resolved.first_grid_hotpath_threshold_ms == 10_000.0
    assert resolved.write_mode is True


def test_thresholds_require_first_grid_hotpath_metric() -> None:
    with pytest.raises(smoke.SmokeFailure, match="first-grid telemetry"):
        smoke.assert_responsiveness_thresholds(
            thresholds=smoke.SmokeThresholds(
                first_grid_seconds=5.0,
                first_grid_hotpath_ms=5_000.0,
                first_thumbnail_ms=5_000.0,
                max_frame_gap_ms=700.0,
            ),
            first_grid_visible_seconds=1.0,
            first_grid_hotpath_latency_ms=None,
            max_frame_gap_ms=100.0,
            first_thumbnail_latency_ms=700,
        )


def test_scope_url_normalizes_and_quotes_hash_paths() -> None:
    assert smoke.scope_url("http://127.0.0.1:7070", None) == "http://127.0.0.1:7070"
    assert smoke.scope_url(
        "http://127.0.0.1:7070",
        "gallery child",
    ) == "http://127.0.0.1:7070#/gallery%20child"


def test_parse_toolbar_count_label_handles_scoped_and_filtered_labels() -> None:
    assert smoke.parse_toolbar_count_label("19,456 items") == (19_456, None)
    assert smoke.parse_toolbar_count_label("7,881 / 19,456 items") == (7_881, 19_456)
