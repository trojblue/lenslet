#!/usr/bin/env python3
"""Default headless browser smoke suite for Lenslet GUI acceptance flows."""

from __future__ import annotations

import argparse
import copy
import json
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any

if __name__ == "__main__" and not __package__:
    raise SystemExit("Run from the repository root with: python -m scripts.browser.gui_smoke.acceptance")

from scripts.browser.harness import add_probe_arguments, fixture_directory, probe_dataset, write_summary
from scripts.browser.gui_smoke.fixtures import (
    build_backend_browse_filter_table_fixture,
    build_derived_metric_table_fixture,
    build_fixture_dataset,
)
from scripts.browser.gui_jitter.fixtures import build_fixture_dataset as build_inspector_fixture_dataset
from scripts.browser.gui_jitter.inspector import run_inspector_probe
from scripts.browser.gui_jitter.shared import ProbeResult
from scripts.browser.gui_smoke.scenarios import (
    BackendBrowseFilterSmokeResult,
    DerivedMetricSmokeResult,
    SmokeResult,
    run_backend_browse_filter_checks,
    run_browser_checks,
    run_derived_metric_checks,
)
from scripts.smoke_harness import (
    SmokeFailure,
    choose_port,
    read_log_tail,
    running_lenslet_server,
    wait_for_health,
)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run Lenslet browser acceptance smoke checks.")
    add_probe_arguments(parser, browser_timeout_ms=45_000)
    parser.add_argument(
        "--strict-reentry-anchor",
        action="store_true",
        help="Fail if re-entry top-anchor is not an exact path match.",
    )
    return parser.parse_args()


def parse_iso8601_timestamp(raw: Any) -> datetime | None:
    if not isinstance(raw, str) or raw.strip() == "":
        return None
    candidate = raw.strip()
    if candidate.endswith("Z"):
        candidate = f"{candidate[:-1]}+00:00"
    try:
        return datetime.fromisoformat(candidate)
    except ValueError:
        return None


def has_indexing_lifecycle_proof(payload: dict[str, Any]) -> bool:
    indexing = payload.get("indexing")
    if not isinstance(indexing, dict):
        return False
    if indexing.get("state") != "ready":
        return False
    started_at = parse_iso8601_timestamp(indexing.get("started_at"))
    finished_at = parse_iso8601_timestamp(indexing.get("finished_at"))
    if started_at is None or finished_at is None:
        return False
    return finished_at >= started_at


def compact_inspector_continuity(result: ProbeResult) -> dict[str, Any]:
    continuity = copy.deepcopy(result.checks["inspector_continuity"])
    for phase in ("local_rating", "remote_echo", "selection", "delayed_rating_switch"):
        phase_summary = continuity.get(phase)
        if not isinstance(phase_summary, dict):
            continue
        for request_key in ("requests", "originating_page_requests"):
            requests = phase_summary.get(request_key)
            if isinstance(requests, dict):
                requests.pop("records", None)
    selection = continuity.get("selection")
    if isinstance(selection, dict):
        windows = selection.pop("request_windows", [])
        if isinstance(windows, list):
            selection["request_window_count"] = len(windows)
            selection["max_requests_per_action"] = {
                endpoint: max(
                    (
                        int(window.get("counts", {}).get(endpoint, 0))
                        for window in windows
                        if isinstance(window, dict) and isinstance(window.get("counts"), dict)
                    ),
                    default=0,
                )
                for endpoint in ("/item", "/item/detail", "/metadata")
            }
    return continuity


def build_summary(
    *,
    base_url: str,
    dataset_dir: Path,
    server_log: Path,
    initial_health: dict[str, Any],
    final_health: dict[str, Any],
    result: SmokeResult,
    backend_filter_result: BackendBrowseFilterSmokeResult | None = None,
    backend_filter_server_log: Path | None = None,
    derived_metric_result: DerivedMetricSmokeResult | None = None,
    derived_metric_server_log: Path | None = None,
    inspector_result: ProbeResult | None = None,
    inspector_server_log: Path | None = None,
) -> dict[str, Any]:
    indexing_lifecycle_proof = has_indexing_lifecycle_proof(initial_health) or has_indexing_lifecycle_proof(final_health)

    warnings: list[str] = []
    if not result["indexing_banner_seen"] and not indexing_lifecycle_proof:
        warnings.append(
            "Indexing banner was not observed and `/health.indexing` did not provide deterministic lifecycle timestamps."
        )
    if not result["anchor_reentry_exact"]:
        warnings.append(
            "Folder re-entry anchor did not restore to the exact pre-switch path in this run."
        )

    return {
        "base_url": base_url,
        "dataset_dir": str(dataset_dir),
        "server_log": str(server_log),
        "initial_health": initial_health,
        "final_health": final_health,
        "checks": {
            **result,
            "indexing_lifecycle_proof": indexing_lifecycle_proof,
            "inspector_reorder_persisted": result["inspector_reordered_order"] == result["inspector_reloaded_order"],
            "inspector_continuity": None if inspector_result is None else {
                **compact_inspector_continuity(inspector_result),
                "server_log": None if inspector_server_log is None else str(inspector_server_log),
            },
            "backend_browse_filter": None if backend_filter_result is None else {
                **backend_filter_result,
                "server_log": None if backend_filter_server_log is None else str(backend_filter_server_log),
            },
            "derived_metric_ranking": None if derived_metric_result is None else {
                **derived_metric_result,
                "server_log": None if derived_metric_server_log is None else str(derived_metric_server_log),
            },
        },
        "warnings": warnings,
        "status": "passed",
    }


@dataclass
class _SmokeServer:
    base_url: str
    log_path: Path
    initial_health: dict[str, Any]
    final_health: dict[str, Any] = field(default_factory=dict)


def main() -> int:
    args = parse_args()
    with (
        probe_dataset(args, "lenslet-gui-smoke-", build_fixture_dataset) as dataset_dir,
        fixture_directory("lenslet-backend-filter-smoke-") as backend_dir,
        fixture_directory("lenslet-derived-metric-smoke-") as derived_dir,
        fixture_directory("lenslet-inspector-smoke-") as inspector_dir,
    ):
        return _run(args, dataset_dir, backend_dir, derived_dir, inspector_dir)


def _run(
    args: argparse.Namespace, dataset_dir: Path, backend_dir: Path, derived_dir: Path, inspector_dir: Path,
) -> int:
    log_path: Path | None = None

    @contextmanager
    def serve(source: Path, name: str, *, table: bool = False) -> Iterator[_SmokeServer]:
        nonlocal log_path
        options = ["--source-column", "image_path", "--no-cache-dimensions"] if table else []
        with running_lenslet_server(
            source,
            host=args.host,
            port=choose_port(args.host, args.port),
            extra_args=[*options, "--verbose"],
            cwd=Path(__file__).resolve().parents[1],
            log_prefix=f"lenslet-{name}-smoke-server-",
        ) as server:
            log_path = server.log_path
            initial = wait_for_health(server.base_url, args.server_timeout_seconds)
            if server.process.poll() is not None:
                raise SmokeFailure(f"Lenslet exited unexpectedly with code {server.process.returncode}.")
            run = _SmokeServer(server.base_url, server.log_path, initial)
            yield run
            run.final_health = wait_for_health(server.base_url, args.server_timeout_seconds)

    try:
        backend_table = build_backend_browse_filter_table_fixture(backend_dir)
        derived_table = build_derived_metric_table_fixture(derived_dir)
        build_inspector_fixture_dataset(inspector_dir)

        with serve(dataset_dir, "gui") as gallery:
            result = run_browser_checks(gallery.base_url, args.browser_timeout_ms, args.strict_reentry_anchor)
        with serve(inspector_dir, "inspector") as inspector:
            inspector_result = run_inspector_probe(
                inspector.base_url, max_delta_px=1.0, browser_timeout_ms=args.browser_timeout_ms,
            )
        with serve(backend_table, "backend-filter", table=True) as backend:
            backend_result = run_backend_browse_filter_checks(
                backend.base_url,
                args.browser_timeout_ms,
                categorical_key="source_column",
                categorical_value="v0603_ema14k_image_url",
                expected_paths=["/backend-query/target_1004.jpg", "/backend-query/target_1005.jpg"],
            )
        with serve(derived_table, "derived-metric", table=True) as derived:
            derived_result = run_derived_metric_checks(derived.base_url, args.browser_timeout_ms)

        summary = build_summary(
            base_url=gallery.base_url,
            dataset_dir=dataset_dir,
            server_log=gallery.log_path,
            initial_health=gallery.initial_health,
            final_health=gallery.final_health,
            result=result,
            backend_filter_result=backend_result,
            backend_filter_server_log=backend.log_path,
            derived_metric_result=derived_result,
            derived_metric_server_log=derived.log_path,
            inspector_result=inspector_result,
            inspector_server_log=inspector.log_path,
        )
        print(json.dumps(summary, indent=2))
        write_summary(args.output_json, summary)
        return 0
    except Exception as exc:
        tail = read_log_tail(log_path) if log_path is not None else "<unavailable>"
        failure_summary = {
            "status": "failed",
            "dataset_dir": str(dataset_dir),
            "error": str(exc),
        }
        evidence = getattr(exc, "evidence", None)
        if isinstance(evidence, dict):
            failure_summary["checks"] = evidence
        print(json.dumps(failure_summary, indent=2), file=sys.stderr)
        write_summary(args.output_json, failure_summary)
        print(f"[gui-smoke] FAILED: {exc}", file=sys.stderr)
        print(f"[gui-smoke] Server log tail ({log_path}):\n{tail}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
