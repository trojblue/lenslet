#!/usr/bin/env python3
"""Playwright jitter probe for front-end geometry stability checks."""

from __future__ import annotations

import argparse
import json
import sys
from functools import partial
from pathlib import Path
from typing import Any

if __name__ == "__main__" and not __package__:
    raise SystemExit("Run from the repository root with: python -m scripts.browser.gui_jitter.probe")

from scripts.browser.gui_jitter.fixtures import build_fixture_dataset
from scripts.browser.gui_jitter.grid import GridProbeConfig, run_grid_probe
from scripts.browser.gui_jitter.inspector import run_inspector_probe
from scripts.browser.gui_jitter.metrics import run_metrics_probe
from scripts.browser.gui_jitter.toolbar import run_toolbar_probe
from scripts.browser.gui_jitter.shared import ProbeResult
from scripts.browser.harness import add_probe_arguments, probe_dataset, write_summary
from scripts.smoke_harness import (
    SmokeFailure,
    choose_port,
    read_log_tail,
    running_lenslet_server,
    server_base_url,
    wait_for_health,
)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run UI jitter probe scenarios.")
    parser.add_argument(
        "--scenario",
        choices=["toolbar", "grid", "inspector", "metrics"],
        required=True,
        help="Probe scenario to execute.",
    )
    parser.add_argument("--max-delta-px", type=float, default=1.0, help="Maximum allowed CSS-pixel delta.")
    add_probe_arguments(parser)
    parser.add_argument(
        "--fixture-profile",
        choices=["default", "table-1585"],
        default="default",
        help="Named generated fixture profile. table-1585 uses the paginated table backend.",
    )
    parser.add_argument(
        "--expected-metric-key",
        default=None,
        help="Optional metric key that must appear in metric sort/filter controls.",
    )
    parser.add_argument(
        "--forbid-metric-key",
        action="append",
        default=[],
        help="Metric key that must not appear in metric sort/filter controls. May be provided multiple times.",
    )
    parser.add_argument(
        "--metric-filter-min",
        type=float,
        default=None,
        help="Optional minimum bound for metric range-filter validation.",
    )
    parser.add_argument(
        "--metric-filter-max",
        type=float,
        default=None,
        help="Optional maximum bound for metric range-filter validation.",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    build = partial(build_fixture_dataset, nested_scope=args.scenario == "toolbar")
    with probe_dataset(args, "lenslet-jitter-probe-", build) as dataset_dir:
        return _run(args, dataset_dir)


def _run_scenario(args: argparse.Namespace, base_url: str) -> ProbeResult:
    if args.scenario == "toolbar":
        return run_toolbar_probe(base_url, args.max_delta_px, args.browser_timeout_ms)
    if args.scenario == "inspector":
        return run_inspector_probe(base_url, args.max_delta_px, args.browser_timeout_ms)
    if args.scenario == "metrics":
        return run_metrics_probe(
            base_url, args.max_delta_px, args.browser_timeout_ms, generated_fixture=args.dataset_dir is None,
        )
    return run_grid_probe(
        GridProbeConfig(
            base_url=base_url,
            max_delta_px=args.max_delta_px,
            browser_timeout_ms=args.browser_timeout_ms,
            expected_metric_key=args.expected_metric_key,
            forbidden_metric_keys=tuple(args.forbid_metric_key),
            metric_filter_min=args.metric_filter_min,
            metric_filter_max=args.metric_filter_max,
            fixture_profile=args.fixture_profile,
            generated_fixture=args.dataset_dir is None,
        )
    )


def _run(args: argparse.Namespace, dataset_dir: Path) -> int:
    port = choose_port(args.host, args.port)
    extra_args = ["--verbose"]
    source_path = dataset_dir
    if args.scenario == "metrics" or args.fixture_profile == "table-1585":
        source_path = dataset_dir / "metrics_items.parquet"
        extra_args.extend(["--source-column", "source", "--base-dir", str(dataset_dir)])

    summary: dict[str, Any] = {
        "base_url": server_base_url(args.host, port),
        "dataset_dir": str(dataset_dir),
        "scenario": args.scenario,
        "fixture_profile": args.fixture_profile,
        "max_delta_px": args.max_delta_px,
    }
    log_path = None
    try:
        with running_lenslet_server(
            source_path, host=args.host, port=port, extra_args=extra_args,
            cwd=Path(__file__).resolve().parents[1], log_prefix="lenslet-jitter-server-",
        ) as server:
            log_path = server.log_path
            wait_for_health(server.base_url, args.server_timeout_seconds)
            if server.process.poll() is not None:
                raise SmokeFailure(f"Lenslet exited unexpectedly with code {server.process.returncode}.")
            result = _run_scenario(args, server.base_url)
    except Exception as exc:
        summary.update(status="failed", error=str(exc))
        if log_path:
            summary["server_log_tail"] = read_log_tail(log_path)
        evidence = getattr(exc, "evidence", None)
        if isinstance(evidence, dict):
            summary["checks"] = evidence
        print(json.dumps(summary, indent=2), file=sys.stderr)
        write_summary(args.output_json, summary)
        return 1
    finally:
        if log_path:
            log_path.unlink(missing_ok=True)

    summary.update(status="passed", **vars(result))
    print(json.dumps(summary, indent=2))
    write_summary(args.output_json, summary)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
