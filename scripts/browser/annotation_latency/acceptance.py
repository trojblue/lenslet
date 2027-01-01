#!/usr/bin/env python3
"""Validate immediate annotation projection and two-session reconciliation."""

from __future__ import annotations

import argparse
import json
import shutil
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

if __name__ == "__main__" and not __package__:
    raise SystemExit(
        "Run from the repository root with: python -m scripts.browser.annotation_latency.acceptance"
    )

from scripts.browser.annotation_latency.probe import (
    BrowserRequestEvidence,
    arm_projection_probe,
    filtered_gallery_url,
    install_projection_probe,
    open_wide_metrics,
    projection_snapshot,
    run_superseded_filter_sequence,
    visible_paths,
)
from scripts.perf.table_query_fixture import (
    DEFAULT_RATED_COUNT,
    DEFAULT_ROW_COUNT,
    SyntheticTableFixture,
    build_synthetic_table_fixture,
)
from scripts.smoke_harness import (
    SmokeFailure,
    choose_port,
    import_playwright,
    read_log_tail,
    running_lenslet_server,
    wait_for_health,
    write_json_evidence,
)


WIDE_METRIC_COUNT = 300


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=7070)
    parser.add_argument("--rows", type=int, default=DEFAULT_ROW_COUNT)
    parser.add_argument("--metrics", type=int, default=WIDE_METRIC_COUNT)
    parser.add_argument("--rated", type=int, default=DEFAULT_RATED_COUNT)
    parser.add_argument("--server-timeout-seconds", type=float, default=60.0)
    parser.add_argument("--browser-timeout-ms", type=float, default=45_000)
    parser.add_argument("--output-json", type=Path, default=None)
    parser.add_argument("--keep-fixture", action="store_true")
    return parser.parse_args()


def wait_for_quiescence(
    page: Any,
    evidence: BrowserRequestEvidence,
    phase: str,
    *,
    timeout_ms: float,
) -> dict[str, Any]:
    started = time.monotonic()
    deadline = started + timeout_ms / 1_000.0
    stable_since: float | None = None
    state: dict[str, Any] = {}
    while time.monotonic() < deadline:
        state = page.evaluate(
            """() => {
              const gallery = document.querySelector('[role="grid"][aria-label="Gallery"]');
              return {
                gallery_present: gallery != null,
                aria_busy: gallery?.getAttribute('aria-busy') === 'true',
                visible_cell_count: gallery?.querySelectorAll(
                  '[role="gridcell"][id^="cell-"]'
                ).length ?? 0,
              };
            }"""
        )
        settled = (
            evidence.inflight_count(phase) == 0
            and bool(state["gallery_present"])
            and not bool(state["aria_busy"])
            and int(state["visible_cell_count"]) > 0
        )
        now = time.monotonic()
        if settled:
            stable_since = stable_since or now
            if now - stable_since >= 0.25:
                return {
                    "completed": True,
                    "elapsed_ms": round((now - started) * 1_000.0, 3),
                    "inflight_requests": 0,
                    **state,
                }
        else:
            stable_since = None
        page.wait_for_timeout(50)
    return {
        "completed": False,
        "elapsed_ms": round((time.monotonic() - started) * 1_000.0, 3),
        "inflight_requests": evidence.inflight_count(phase),
        **state,
    }


def _attach_evidence(page: Any, evidence: BrowserRequestEvidence, timeout_ms: float) -> None:
    page.set_default_timeout(timeout_ms)
    page.on("request", evidence.on_request)
    page.on("response", evidence.on_response)
    page.on("requestfailed", evidence.on_request_failed)
    page.on("requestfinished", evidence.on_request_finished)


def _wait_for_ready_gallery(page: Any) -> None:
    page.get_by_role("grid", name="Gallery").wait_for(state="visible")
    page.wait_for_function(
        """() => document.querySelectorAll('[role="gridcell"][id^="cell-"]').length > 0
          && document.querySelector('[role="grid"][aria-label="Gallery"]')?.getAttribute('aria-busy') !== 'true'"""
    )


def _open_metrics_panel(page: Any) -> None:
    page.locator('button[title="Filters"][aria-haspopup="dialog"]').click()
    page.get_by_role("button", name="Open Metrics Panel").click()


def _metric_dropdown_scrollbar_evidence(page: Any) -> dict[str, Any]:
    trigger = page.locator('[data-metric-selector] button[aria-haspopup="listbox"]').first
    trigger.click()
    panel = page.locator('.dropdown-panel[aria-label="Metric"]').first
    panel.wait_for(state="visible")
    evidence = panel.evaluate(
        """element => {
          const style = getComputedStyle(element)
          const thumb = getComputedStyle(element, '::-webkit-scrollbar-thumb')
          const track = getComputedStyle(element, '::-webkit-scrollbar-track')
          return {
            className: element.className,
            overflowY: style.overflowY,
            scrollbarWidth: style.scrollbarWidth,
            scrollbarColor: style.scrollbarColor,
            clientHeight: element.clientHeight,
            scrollHeight: element.scrollHeight,
            thumbBackgroundColor: thumb.backgroundColor,
            thumbBorderRadius: thumb.borderRadius,
            thumbBorderStyle: thumb.borderStyle,
            trackBackgroundColor: track.backgroundColor,
          }
        }"""
    )
    required_classes = {"dropdown-panel", "scrollbar-thin"}
    if not required_classes.issubset(set(str(evidence["className"]).split())):
        raise SmokeFailure(f"Metric dropdown missed shared scrollbar classes: {evidence}")
    if evidence["overflowY"] != "auto" or int(evidence["scrollHeight"]) <= int(evidence["clientHeight"]):
        raise SmokeFailure(f"Metric dropdown did not expose visible vertical overflow: {evidence}")
    if evidence["scrollbarWidth"] != "thin" or evidence["scrollbarColor"] == "auto":
        raise SmokeFailure(f"Metric dropdown did not compute Lenslet scrollbar properties: {evidence}")
    if evidence["thumbBackgroundColor"] in {"rgba(0, 0, 0, 0)", "transparent"}:
        raise SmokeFailure(f"Metric dropdown thumb styling was not computed: {evidence}")
    if evidence["thumbBorderRadius"] == "0px" or evidence["thumbBorderStyle"] == "none":
        raise SmokeFailure(f"Metric dropdown thumb shape/border styling was not computed: {evidence}")
    panel.press("Escape")
    panel.wait_for(state="hidden")
    return evidence


def _run_filter_and_wide_panel_acceptance(
    page: Any,
    evidence: BrowserRequestEvidence,
    *,
    timeout_ms: float,
) -> dict[str, Any]:
    input_box = page.get_by_role("textbox", name="Filename contains")
    evidence.phase = "committed_filter"
    # Every row uses the same source JPEG. The filter matches gallery filenames.
    filename = Path(visible_paths(page)[0]).stem
    input_box.click()
    input_box.press_sequentially(filename, delay=10)
    commit_started = time.monotonic()
    page.wait_for_timeout(300)
    filter_quiescence = wait_for_quiescence(
        page, evidence, "committed_filter", timeout_ms=timeout_ms,
    )
    filter_wall_ms = round((time.monotonic() - commit_started) * 1_000.0, 3)
    filter_requests = evidence.phase_summary("committed_filter")
    if not filter_quiescence["completed"]:
        raise SmokeFailure(f"committed text filter did not quiesce: {filter_quiescence}")
    if any(filename not in Path(path).name for path in visible_paths(page)):
        raise SmokeFailure("filename filter kept an unrelated gallery item")
    if filter_requests["query_requests"] != 1 or filter_requests["facet_requests"] != 0:
        raise SmokeFailure(
            "ten characters did not commit one query while retaining population facets: "
            f"{filter_requests}"
        )
    if filter_wall_ms >= 1_000:
        raise SmokeFailure(f"committed query wall time missed one second: {filter_wall_ms}")

    evidence.phase = "filter_reset"
    input_box.fill("")
    input_box.press("Enter")
    reset_quiescence = wait_for_quiescence(
        page, evidence, "filter_reset", timeout_ms=timeout_ms,
    )
    reset_requests = evidence.phase_summary("filter_reset")
    if not reset_quiescence["completed"]:
        raise SmokeFailure(f"filter reset did not quiesce: {reset_quiescence}")
    if reset_requests["query_requests"] != 1 or reset_requests["facet_requests"] != 0:
        raise SmokeFailure(f"Enter did not commit exactly once: {reset_requests}")

    evidence.phase = "filter_blur"
    input_box.fill(filename[:-1])
    input_box.press("Tab")
    blur_quiescence = wait_for_quiescence(
        page, evidence, "filter_blur", timeout_ms=timeout_ms,
    )
    blur_requests = evidence.phase_summary("filter_blur")
    if not blur_quiescence["completed"]:
        raise SmokeFailure(f"blur commit did not quiesce: {blur_quiescence}")
    if blur_requests["query_requests"] != 1 or blur_requests["facet_requests"] != 0:
        raise SmokeFailure(f"blur did not commit exactly once: {blur_requests}")

    next_input = page.get_by_role("textbox", name="Filename does not contain")
    if not next_input.evaluate("input => input === document.activeElement"):
        raise SmokeFailure("Tab did not move to the next filename condition")

    evidence.phase = "filter_clear"
    input_box.fill("")
    input_box.press("Escape")
    if input_box.input_value() != filename[:-1]:
        raise SmokeFailure("Escape did not restore the last committed condition")
    input_box.fill("")
    next_input.click()
    clear_quiescence = wait_for_quiescence(
        page, evidence, "filter_clear", timeout_ms=timeout_ms,
    )
    clear_requests = evidence.phase_summary("filter_clear")
    if not clear_quiescence["completed"] or input_box.input_value() != "":
        raise SmokeFailure(f"Clearing a condition did not settle: {clear_quiescence}")
    if clear_requests["query_requests"] != 1 or clear_requests["facet_requests"] != 0:
        raise SmokeFailure(f"Clicking away did not commit exactly once: {clear_requests}")

    metric_dropdown_scrollbar = _metric_dropdown_scrollbar_evidence(page)
    evidence.phase = "wide_panel"
    page_errors: list[str] = []
    page.on(
        "pageerror",
        lambda error: page_errors.append(getattr(error, "stack", None) or str(error)),
    )
    first_render_ms, initial_mounted = open_wide_metrics(page, timeout_ms)
    virtual_list = page.locator('[data-virtual-field-list="metric"]')
    virtual_list.focus()
    virtual_list.press("End")
    page.wait_for_function(
        """() => document.querySelector(
          '[data-virtual-field-card="metric"][data-field-key="metric_299"]'
        ) != null"""
    )
    wide_quiescence = wait_for_quiescence(
        page, evidence, "wide_panel", timeout_ms=timeout_ms,
    )
    final_mounted = page.locator('[data-virtual-field-card="metric"]').count()
    wide_requests = evidence.phase_summary("wide_panel")
    if page_errors:
        raise SmokeFailure(f"wide Metrics page errors: {page_errors}")
    if first_render_ms >= 500:
        raise SmokeFailure(f"wide Metrics first render missed 500 ms: {first_render_ms}")
    if max(initial_mounted, final_mounted) > 40:
        raise SmokeFailure(
            f"wide Metrics mounted more than 40 cards: {initial_mounted}, {final_mounted}"
        )
    if not wide_quiescence["completed"] or wide_requests["facet_requests"] < 2:
        raise SmokeFailure(f"wide Metrics did not load viewport facet batches: {wide_requests}")
    if any(count > 24 for count in wide_requests["facet_field_counts"]):
        raise SmokeFailure(f"wide Metrics exceeded the 24-field facet cap: {wide_requests}")
    return {
        "committed_filter": {
            "characters": 10,
            "combined_wall_ms": filter_wall_ms,
            "requests": filter_requests,
            "quiescence": filter_quiescence,
            "enter_requests": reset_requests,
            "blur_requests": blur_requests,
            "clear_requests": clear_requests,
        },
        "wide_panel": {
            "field_count": WIDE_METRIC_COUNT,
            "metric_dropdown_scrollbar": metric_dropdown_scrollbar,
            "first_render_ms": first_render_ms,
            "mounted_cards_initial": initial_mounted,
            "mounted_cards_after_scroll": final_mounted,
            "keyboard_end_reached_last_field": True,
            "requests": wide_requests,
            "quiescence": wide_quiescence,
        },
    }


def _run_annotation_round(
    *,
    owner_page: Any,
    owner_evidence: BrowserRequestEvidence,
    remote_page: Any,
    remote_evidence: BrowserRequestEvidence,
    target_path: str,
    phase: str,
    timeout_ms: float,
) -> dict[str, Any]:
    owner_evidence.phase = phase
    remote_evidence.phase = phase
    owner_page.locator(f'[id="cell-{_encode_path(target_path)}"]').click()
    star_button = owner_page.get_by_role("button", name="1 star", exact=True)
    star_button.wait_for(state="visible")
    install_projection_probe(owner_page, target_path)
    install_projection_probe(remote_page, target_path)
    arm_projection_probe(remote_page)
    star_button.click()
    for page in (owner_page, remote_page):
        page.wait_for_function(
            """() => window.__lensletAnnotationLatencyProbe?.projectionTimestamp != null"""
        )
    owner_quiescence = wait_for_quiescence(
        owner_page, owner_evidence, phase, timeout_ms=timeout_ms
    )
    remote_quiescence = wait_for_quiescence(
        remote_page, remote_evidence, phase, timeout_ms=timeout_ms
    )
    owner_projection = projection_snapshot(owner_page)
    remote_projection = projection_snapshot(remote_page)
    owner_input_epoch = owner_projection.get("input_epoch_ms")
    remote_projection_epoch = remote_projection.get("projection_epoch_ms")
    if owner_input_epoch is not None and remote_projection_epoch is not None:
        remote_projection["projection_latency_ms"] = (
            float(remote_projection_epoch) - float(owner_input_epoch)
        )
    return {
        "target_path": target_path,
        "owner": {
            "projection": owner_projection,
            "quiescence": owner_quiescence,
            "requests": owner_evidence.phase_summary(phase),
        },
        "remote": {
            "projection": remote_projection,
            "quiescence": remote_quiescence,
            "requests": remote_evidence.phase_summary(phase),
        },
    }


def _page_cleared(snapshot: dict[str, Any]) -> bool:
    return any(
        state.get("grid_state") == "loading" and int(state.get("visible_cell_count", 0)) == 0
        for state in snapshot["loading_states"]
    )


def _validate_round(round_result: dict[str, Any]) -> None:
    for role in ("owner", "remote"):
        result = round_result[role]
        snapshot = result["projection"]
        latency = snapshot.get("projection_latency_ms")
        if latency is None or float(latency) > 100.0:
            raise SmokeFailure(f"{role} projection missed 100 ms target: {latency}")
        if snapshot["gallery_root_replaced"] or _page_cleared(snapshot):
            raise SmokeFailure(f"{role} gallery cleared or replaced during projection")
        if abs(float(snapshot["scroll_top_after"]) - float(snapshot["scroll_top_before"])) > 1.0:
            raise SmokeFailure(f"{role} scroll anchor moved during projection: {snapshot}")
        if snapshot["target_still_visible"]:
            raise SmokeFailure(f"{role} retained a conclusively filtered item")
        if not result["quiescence"]["completed"]:
            raise SmokeFailure(f"{role} reconciliation did not quiesce: {result['quiescence']}")
        requests = result["requests"]
        if not 1 <= requests["query_requests"] <= 2:
            raise SmokeFailure(f"{role} missed the query reconciliation bound: {requests}")
        if requests["facet_requests"] != 0:
            raise SmokeFailure(f"{role} unexpectedly refreshed stable population facets: {requests}")


def _gallery_count_label(page: Any, *, session: str, filtered: int, total: int) -> str:
    # Each editor may have loaded a different window of the same filtered gallery.
    actual, expected = page.locator(".toolbar-count").evaluate(
        """(button, [filtered, total]) => {
          const scope = filtered === total ? '' : ' / ' + total.toLocaleString()
          const unit = total === 1 ? ' item' : ' items'
          return [button.textContent.trim(), filtered.toLocaleString() + scope + unit]
        }""",
        [filtered, total],
    )
    if actual != expected:
        raise SmokeFailure(f"{session} gallery count was {actual!r}, expected {expected!r}")
    return actual


def _projection_p95(values: list[float]) -> float:
    ordered = sorted(values)
    if not ordered:
        raise SmokeFailure("no projection latency samples were recorded")
    position = 0.95 * (len(ordered) - 1)
    lower = int(position)
    upper = min(lower + 1, len(ordered) - 1)
    weight = position - lower
    return ordered[lower] * (1 - weight) + ordered[upper] * weight


def run_browser_scenario(
    base_url: str, browser_timeout_ms: float, fixture: SyntheticTableFixture,
) -> dict[str, Any]:
    playwright_error, playwright_timeout_error, sync_playwright = import_playwright()
    evidence_a = BrowserRequestEvidence()
    evidence_b = BrowserRequestEvidence()
    evidence_churn = BrowserRequestEvidence()
    timeout_ms = min(browser_timeout_ms, 15_000)
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            context_a = browser.new_context(viewport={"width": 1440, "height": 960})
            context_b = browser.new_context(viewport={"width": 1440, "height": 960})
            page_a = context_a.new_page()
            page_b = context_b.new_page()
            _attach_evidence(page_a, evidence_a, browser_timeout_ms)
            _attach_evidence(page_b, evidence_b, browser_timeout_ms)
            for page in (page_a, page_b):
                page.goto(filtered_gallery_url(base_url), wait_until="domcontentloaded")
                _wait_for_ready_gallery(page)
                _open_metrics_panel(page)
            initial_quiescence = {
                "session_a": wait_for_quiescence(page_a, evidence_a, "initial", timeout_ms=timeout_ms),
                "session_b": wait_for_quiescence(page_b, evidence_b, "initial", timeout_ms=timeout_ms),
            }
            if not all(result["completed"] for result in initial_quiescence.values()):
                raise SmokeFailure(f"initial requests did not quiesce: {initial_quiescence}")

            def counts_after(mutations: int) -> dict[str, str]:
                # All fixture rows pass the metric ranges. Each rating removes one unrated photo.
                filtered = fixture.row_count - fixture.rated_count - mutations
                return {
                    session: _gallery_count_label(
                        page, session=session, filtered=filtered, total=fixture.row_count,
                    )
                    for session, page in (("session_a", page_a), ("session_b", page_b))
                }

            initial_count_labels = counts_after(0)
            wide_table = _run_filter_and_wide_panel_acceptance(
                page_a,
                evidence_a,
                timeout_ms=timeout_ms,
            )

            initial_paths = sorted(set(visible_paths(page_a)) & set(visible_paths(page_b)))
            if len(initial_paths) < 2:
                raise SmokeFailure("two sessions did not expose two common unrated items")

            round_one = _run_annotation_round(
                owner_page=page_a,
                owner_evidence=evidence_a,
                remote_page=page_b,
                remote_evidence=evidence_b,
                target_path=initial_paths[0],
                phase="mutation_1",
                timeout_ms=timeout_ms,
            )
            _validate_round(round_one)
            round_one["count_labels"] = counts_after(1)
            remaining = sorted(set(visible_paths(page_a)) & set(visible_paths(page_b)))
            if not remaining:
                raise SmokeFailure("sessions did not converge on a second visible unrated item")
            round_two = _run_annotation_round(
                owner_page=page_b,
                owner_evidence=evidence_b,
                remote_page=page_a,
                remote_evidence=evidence_a,
                target_path=remaining[0],
                phase="mutation_2",
                timeout_ms=timeout_ms,
            )
            _validate_round(round_two)
            round_two["count_labels"] = counts_after(2)

            context_churn = browser.new_context(viewport={"width": 1440, "height": 960})
            page_churn = context_churn.new_page()
            _attach_evidence(page_churn, evidence_churn, browser_timeout_ms)
            page_churn.goto(filtered_gallery_url(base_url), wait_until="domcontentloaded")
            _wait_for_ready_gallery(page_churn)
            wait_for_quiescence(
                page_churn, evidence_churn, "initial", timeout_ms=timeout_ms,
            )
            # Check the owners actually sent on each document's gallery requests.
            sessions = (evidence_a.query_owners, evidence_b.query_owners, evidence_churn.query_owners)
            if any(len(ids) != 1 or "" in ids for ids in sessions) or len(set.union(*sessions)) != 3:
                raise SmokeFailure(f"expected one distinct query owner per document: {sessions}")
            owner_a, owner_b, churn_owner = (next(iter(ids)) for ids in sessions)
            evidence_churn.phase = "superseded_filter"
            superseded_filter_sequence = run_superseded_filter_sequence(page_churn, churn_owner)
            superseded_filter_quiescence = wait_for_quiescence(
                page_churn, evidence_churn, "superseded_filter", timeout_ms=timeout_ms
            )

            session_ids = {"session_a": owner_a, "session_b": owner_b}
            count_labels = counts_after(2)
            final_paths = {
                "session_a": visible_paths(page_a),
                "session_b": visible_paths(page_b),
            }
            context_a.close()
            context_b.close()
            context_churn.close()
            browser.close()
    except playwright_timeout_error as exc:
        raise SmokeFailure(f"annotation latency scenario timed out: {exc}") from exc
    except playwright_error as exc:
        raise SmokeFailure(f"annotation latency browser failure: {exc}") from exc

    projections = [
        (session, role, result[role]["projection"])
        for session, result, role in (
            ("session_a", round_one, "owner"),
            ("session_b", round_one, "remote"),
            ("session_b", round_two, "owner"),
            ("session_a", round_two, "remote"),
        )
    ]
    projection_values = [float(snapshot["projection_latency_ms"]) for _, _, snapshot in projections]
    request_summaries = [
        result[role]["requests"]
        for result in (round_one, round_two)
        for role in ("owner", "remote")
    ]
    loading_states = [
        state
        for _, _, snapshot in projections
        for state in snapshot["loading_states"]
    ]
    return {
        "session_id": session_ids["session_a"],
        "session_ids": session_ids,
        "semantic_revisions": {
            "protocol_present": True,
            "deliberate_superseded_filter_sequence": superseded_filter_sequence,
        },
        "target_path": round_one["target_path"],
        "target_paths": [round_one["target_path"], round_two["target_path"]],
        "initial_visible_paths": initial_paths,
        "final_visible_paths": final_paths["session_a"],
        "final_visible_paths_by_session": final_paths,
        "annotation_projection_ms": round(_projection_p95(projection_values), 3),
        "projection_samples": [
            {
                "session": session,
                "role": role,
                "latency_ms": round(float(snapshot["projection_latency_ms"]), 3),
            }
            for session, role, snapshot in projections
        ],
        "gallery_root_replaced": any(snapshot["gallery_root_replaced"] for _, _, snapshot in projections),
        "active_loading_state_observed": any(bool(state.get("aria_busy")) for state in loading_states),
        "page_clearing_loading_observed": any(_page_cleared(snapshot) for _, _, snapshot in projections),
        "loading_states": loading_states,
        "scroll_top_before": projections[0][2]["scroll_top_before"],
        "scroll_top_after": projections[-1][2]["scroll_top_after"],
        "target_still_visible": any(snapshot["target_still_visible"] for _, _, snapshot in projections),
        "initial_quiescence": initial_quiescence,
        "superseded_filter_quiescence": superseded_filter_quiescence,
        "superseded_filter_evidence": evidence_churn.phase_summary("superseded_filter"),
        "mutation_quiescence": {
            "mutation_1": {role: round_one[role]["quiescence"] for role in ("owner", "remote")},
            "mutation_2": {role: round_two[role]["quiescence"] for role in ("owner", "remote")},
        },
        "rounds": {"mutation_1": round_one, "mutation_2": round_two},
        "wide_table": wide_table,
        "initial_count_labels": initial_count_labels,
        "count_labels": count_labels,
        "multi_editor_converged": True,
        "query_requests": max(int(summary["query_requests"]) for summary in request_summaries),
        "facet_requests": max(int(summary["facet_requests"]) for summary in request_summaries),
        "mutation_requests": max(int(summary["mutation_requests"]) for summary in request_summaries),
        "query_response_bytes": sum(int(summary["query_response_bytes"]) for summary in request_summaries),
        "facet_response_bytes": sum(int(summary["facet_response_bytes"]) for summary in request_summaries),
        "failed_requests": [failure for summary in request_summaries for failure in summary["failed_requests"]],
        "responses": [response for summary in request_summaries for response in summary["responses"]],
        "acceptance_passed": True,
    }


def build_summary(
    *,
    fixture_name: str,
    scenario: dict[str, Any],
    initial_health: dict[str, Any],
    final_health: dict[str, Any],
    server_log: Path,
) -> dict[str, Any]:
    projection_ms = float(scenario["annotation_projection_ms"])
    query_requests = int(scenario["query_requests"])
    facet_requests = int(scenario["facet_requests"])
    projection_target_met = (
        projection_ms <= 100.0 and not bool(scenario["page_clearing_loading_observed"])
    )
    multi_editor_target_met = bool(scenario.get("multi_editor_converged", False))
    return {
        "schema_version": 1,
        "status": "accepted" if scenario.get("acceptance_passed") else "baseline_recorded",
        "fixture": fixture_name,
        **scenario,
        "analysis_diagnostics": final_health.get("hotpath", {}),
        "initial_health": initial_health,
        "server_log": str(server_log),
        "observations": {
            "current_duplicate_or_reset_behavior": (
                query_requests > 1
                or facet_requests > 1
                or bool(scenario["page_clearing_loading_observed"])
            ),
            "post_fix_projection_target_met": projection_target_met,
            "post_fix_no_page_clear_target_met": not bool(
                scenario["page_clearing_loading_observed"]
            ),
            "multi_editor_target_met": multi_editor_target_met,
        },
    }


def main() -> int:
    args = parse_args()
    fixture_root = Path(tempfile.mkdtemp(prefix="lenslet-annotation-latency-")).resolve()
    server_log: Path | None = None
    try:
        fixture = build_synthetic_table_fixture(
            fixture_root,
            row_count=args.rows,
            metric_count=args.metrics,
            rated_count=args.rated,
        )
        port = choose_port(args.host, args.port)
        with running_lenslet_server(
            fixture.parquet_path,
            host=args.host,
            port=port,
            extra_args=[
                "--source-column",
                "image_path",
                "--no-cache-dimensions",
                "--verbose",
            ],
            cwd=Path(__file__).resolve().parents[3],
            log_prefix="lenslet-annotation-latency-server-",
        ) as server:
            server_log = server.log_path
            initial_health = wait_for_health(server.base_url, args.server_timeout_seconds)
            scenario = run_browser_scenario(server.base_url, args.browser_timeout_ms, fixture)
            final_health = wait_for_health(server.base_url, args.server_timeout_seconds)
            summary = build_summary(
                fixture_name=fixture.name,
                scenario=scenario,
                initial_health=initial_health,
                final_health=final_health,
                server_log=server.log_path,
            )
        if args.output_json is not None:
            write_json_evidence(args.output_json, summary, sort_keys=False)
        print(json.dumps(summary, indent=2))
        return 0
    except SmokeFailure as exc:
        print(f"[annotation-latency] FAILED: {exc}", file=sys.stderr)
        if server_log is not None:
            print(read_log_tail(server_log), file=sys.stderr)
        return 1
    finally:
        if not args.keep_fixture:
            shutil.rmtree(fixture_root, ignore_errors=True)


def _encode_path(path: str) -> str:
    from urllib.parse import quote

    return quote(path, safe="~()*!.'-")


if __name__ == "__main__":
    raise SystemExit(main())
