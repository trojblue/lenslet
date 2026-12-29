from __future__ import annotations

import json
from pathlib import Path
import sys

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts.perf import table_intervals


@pytest.mark.parametrize("page_size", [None, 256])
def test_interval_probe_checks_new_ranges_and_excludes_first_pair(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, page_size: int | None,
) -> None:
    # Leave a one-row group at the end of the final inclusive row range.
    monkeypatch.setattr(table_intervals, "GROUP_SIZE", 511)
    output = tmp_path / "intervals.json"
    args = ["--rows", "512", "--repetitions", "2", "--expanded", "--output-json", str(output)]
    if page_size is not None:
        args.extend(["--page-size", str(page_size)])
    table_intervals.main(args)
    result = json.loads(output.read_text())
    assert result["fixture"] == "512x90-numeric-10-string"
    assert result["page_size"] == (page_size or 1000)
    cases = result["cases"]
    assert cases["source_rows"]["matches"] == [118, 118]
    assert cases["source_rows"]["verified_items"] == 236
    for key in ("broad", "category", "four_terms", "expanded"):
        first, last = cases[key]["matches"]
        assert 0 < last < first < 512
        assert cases[key]["verified_items"] == sum(min(n, result["page_size"]) for n in (first, last))
    for case in cases.values():
        assert case["initial_ms"] >= 0
        assert case["latency_ms"]["combined"]["count"] == 2
        assert case["server_timing_ms"]["query.analysis"]["count"] == 2
        assert case["server_timing_ms"]["facets.facet"]["count"] == 2
