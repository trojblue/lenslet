#!/usr/bin/env python3
"""Time fresh interval queries and matching facets on a temporary wide Parquet file.

Run with --rows 250000 --repetitions 20 --expanded for the full size. Each row has 90
metrics, two categories and eight text fields spanning 5 to 500 characters.
Each sample times two sequential in-process requests. Fixture creation,
startup, JSON decoding and a Python reference check run outside that pair.
"""

from __future__ import annotations

import argparse
import asyncio
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor
import json
from multiprocessing import get_context
from pathlib import Path
from random import Random
import sys
import tempfile
from time import perf_counter
from typing import Any, Sequence

if __name__ == "__main__" and not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import httpx
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from PIL import Image

from lenslet.server import LocalAppOptions, create_app
from lenslet.web.models import BROWSE_FACET_MAX_FIELDS, BROWSE_QUERY_DEFAULT_LIMIT, BROWSE_QUERY_MAX_LIMIT
from scripts.perf.table_query_latency import parse_server_timing, sample_summary
from scripts.smoke_harness import write_json_evidence


CASES = ("broad", "source_rows", "category", "four_terms", "expanded")
TIED_METRICS = ("quality", "detail", "confidence")
INTERVAL_METRIC = "metric_089"
ACTIVE = (*TIED_METRICS, INTERVAL_METRIC, "source_row", "alignment")
# Fill one batch alongside the scene counts. The grid needs only the
# primary range and ordering column on each projected item.
EXPANDED = (*ACTIVE, *(f"metric_{i:03d}" for i in range(5, 89)))[:BROWSE_FACET_MAX_FIELDS - 1]
CATEGORIES = ("scene", "split")
GROUP_SIZE = 25_000
ROW_WINDOW = 118
DEFAULT_ROWS = 4_000
DEFAULT_REPETITIONS = 6
Columns = dict[str, list[Any]]
Payload = dict[str, Any]


def _group(start: int, size: int) -> pa.Table:
    rng = Random(start)
    ids = range(start, start + size)
    columns = {
        "source": ["shared.jpg"] * size,
        "path": [f"gallery/photo_{row:06d}.jpg" for row in ids],
        "width": [24] * size,
        "height": [18] * size,
        "mtime": [1_700_000_000 + row for row in ids],
        "source_row": ids,
        "scene": rng.choices(["coast", "field", "ocean", "forest", "indoor"], k=size),
        "split": rng.choices(["train", "valid", "extra"], k=size),
    }
    keys = ["alignment", *TIED_METRICS, *(f"metric_{i:03d}" for i in range(5, 90))]
    for index, key in enumerate(keys):
        values = pc.random(size, initializer=start + index)
        if key in TIED_METRICS:
            # Ties must reach the fourth sort term. Include missing observations.
            values = pc.divide(pc.floor(pc.multiply(values, 16)), 16.0)
            if key == "detail":
                values = pc.if_else(pc.equal(values, 0), None, values)
        columns[key] = values if index % 2 else values.cast(pa.float32())
    for field in range(8):
        # High-cardinality text with lengths spanning 5 through 500 characters.
        pool = rng.randbytes(32_768).hex()
        offsets = rng.choices(range(len(pool) - 500), k=size)
        columns[f"caption_{field}"] = [
            pool[offset:offset + 5 + (row + field) % 496] for row, offset in zip(ids, offsets)
        ]
    return pa.table(columns)


def _fixture(path: Path, rows: int, group_size: int) -> None:
    Image.new("RGB", (24, 18), "navy").save(path.parent / "shared.jpg")
    first = _group(0, min(rows, group_size))
    with pq.ParquetWriter(
        path, first.schema, compression="zstd", use_dictionary=["source", *CATEGORIES],
    ) as writer:
        writer.write_table(first)
        del first
        for start in range(group_size, rows, group_size):
            writer.write_table(_group(start, min(group_size, rows - start)))


def _requests(
    case: str, step: float, rows: int, domains: Payload, page_size: int,
) -> tuple[Payload, Payload]:
    bounds = {INTERVAL_METRIC: (0.05 + step * 0.08, 0.95 - step * 0.08)}
    if case == "expanded":
        # Distinct from the broad case so the page and charts start uncached.
        bounds = {INTERVAL_METRIC: (0.04 + step * 0.08, 0.94 - step * 0.08)}
    sort: Payload = {"kind": "metric", "key": "alignment", "dir": "desc"}
    if case == "source_rows":
        lower = round((rows - ROW_WINDOW) * step)
        bounds = {"source_row": (lower, lower + ROW_WINDOW - 1)}
        sort = {"kind": "builtin", "key": "row", "dir": "asc"}
    if case == "four_terms":
        bounds.update({key: (0.125, 0.875) for key in TIED_METRICS})
        order = (*TIED_METRICS, INTERVAL_METRIC)
        terms = [
            {"kind": "metric", "key": key, "dir": direction}
            for key, direction in zip(order, ("desc", "asc", "desc", "asc"))
        ]
        sort = {**terms[0], "thenBy": terms[1:]}
    clauses = [
        {"metricRange": {"key": key, "min": low, "max": high}}
        for key, (low, high) in bounds.items()
    ]
    if case == "category":
        clauses.append({"categoricalIn": {"key": "scene", "values": ["coast", "field"]}})
    projection = list(bounds)
    if sort["key"] == "alignment":
        projection.append("alignment")
    body = {
        "path": "/", "recursive": True, "limit": page_size,
        "filters": {"and": clauses}, "sort": sort,
    }
    metrics = list(EXPANDED if case == "expanded" else bounds)
    fields = {
        "metric_keys": metrics, "categorical_keys": ["scene"],
        "histogram_domains": {key: domains[key] for key in metrics},
    }
    return {**body, "projection": {"metric_keys": projection}}, {**body, "facet_fields": fields}


def _reference(data: Columns, body: Payload) -> list[int]:
    rows = list(range(len(data["source_row"])))
    for clause in body["filters"]["and"]:
        if "metricRange" in clause:
            bound = clause["metricRange"]
            values = data[bound["key"]]
            low, high = bound["min"], bound["max"]
            rows = [i for i in rows if values[i] is not None and low <= values[i] <= high]
        else:
            category = clause["categoricalIn"]
            values, wanted = data[category["key"]], category["values"]
            rows = [i for i in rows if values[i] in wanted]
    sort = body["sort"]
    for term in reversed([sort, *sort.get("thenBy", [])]):
        if term["kind"] == "metric":
            rows.sort(key=data[term["key"]].__getitem__, reverse=term["dir"] == "desc")
    return rows


def _verify(
    data: Columns, body: Payload, fields: Payload, query: Payload, facets: Payload,
) -> int:
    rows = _reference(data, body)
    if not (
        query["scope_total"] == len(data["source_row"])
        and len(rows) == query["filtered_total"] == facets["total_items"]
        and query["analysis_query_key"] == facets["analysis_query_key"]
    ):
        raise RuntimeError("query and facets must describe the same filtered population")
    for row, item in zip(rows[:body["limit"]], query["items"], strict=True):
        if item["path"] != f"/gallery/photo_{row:06d}.jpg":
            raise RuntimeError("first page differs from the reference order")
        expected_metrics = {key: data[key][row] for key in body["projection"]["metric_keys"]}
        if item["metrics"] != expected_metrics:
            raise RuntimeError(f"wrong projected metrics for row {row}")
    categories = facets["categoricals"]["scene"]["values"]
    expected_counts = Counter(data["scene"][i] for i in rows)
    if {v["value"]: v["population_count"] for v in categories} != expected_counts:
        raise RuntimeError("scene counts differ from the reference")
    for key, domain in fields["histogram_domains"].items():
        bins = [0] * 40
        scale = len(bins) / (domain["max"] - domain["min"])
        values = data[key]
        for index in rows:
            if (value := values[index]) is not None:
                bins[min(len(bins) - 1, int((value - domain["min"]) * scale))] += 1
        expected = {**domain, "count": sum(bins), "bins": bins}
        if facets["metrics"][key]["histogram"] != expected:
            raise RuntimeError(f"{key} distribution differs from the reference")
    return len(rows)


async def _measure(
    client: httpx.AsyncClient, data: Columns, domains: Payload, case: str, repetitions: int, page_size: int,
) -> Payload:
    times: dict[str, list[float]] = defaultdict(list)
    phases: dict[str, list[float]] = defaultdict(list)
    counts = []
    for index in range(repetitions + 1):
        revision = CASES.index(case) * (repetitions + 1) + index + 1
        body, facet_body = _requests(case, index / repetitions, len(data["source_row"]), domains, page_size)
        headers = {"X-Lenslet-Query-Revision": str(revision)}
        start = perf_counter()
        query = await client.post("/folders/query", json=body, headers=headers)
        midpoint = perf_counter()
        facets = await client.post("/folders/facets", json=facet_body, headers=headers)
        end = perf_counter()
        query.raise_for_status()
        facets.raise_for_status()
        count = _verify(data, body, facet_body["facet_fields"], query.json(), facets.json())
        if index == 0:
            initial = (end - start) * 1_000
            continue
        counts.append(count)
        times["query"].append((midpoint - start) * 1_000)
        times["facets"].append((end - midpoint) * 1_000)
        times["combined"].append((end - start) * 1_000)
        for endpoint, response in (("query", query), ("facets", facets)):
            for name, value in parse_server_timing(response.headers["server-timing"]).items():
                phases[f"{endpoint}.{name}"].append(value)
    return {
        "initial_ms": round(initial, 3),
        "latency_ms": {key: sample_summary(samples) for key, samples in times.items()},
        "server_timing_ms": {key: sample_summary(samples) for key, samples in phases.items()},
        "matches": counts,
        "verified_items": sum(min(count, page_size) for count in counts),
    }


async def run_probe(
    *, rows: int = DEFAULT_ROWS, repetitions: int = DEFAULT_REPETITIONS, expanded: bool = False,
    page_size: int = BROWSE_QUERY_DEFAULT_LIMIT,
) -> Payload:
    if not 1 <= page_size <= BROWSE_QUERY_MAX_LIMIT:
        raise ValueError(f"page size must be between 1 and {BROWSE_QUERY_MAX_LIMIT}")
    if rows < 256 or not 1 <= repetitions <= rows - ROW_WINDOW:
        raise ValueError(f"use at least 256 rows and between 1 and rows - {ROW_WINDOW} repetitions")
    with tempfile.TemporaryDirectory(prefix="lenslet-intervals-") as root:
        path = Path(root) / "items.parquet"
        # A wide write primes Arrow's allocator and can hide a slow first read.
        with ProcessPoolExecutor(max_workers=1, mp_context=get_context("spawn")) as pool:
            await asyncio.get_running_loop().run_in_executor(pool, _fixture, path, rows, GROUP_SIZE)
        started = perf_counter()
        app = create_app(root, options=LocalAppOptions(source_column="source", path_column="path"))
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
            headers={"X-Lenslet-Client-Session": "interval-probe"},
        ) as client:
            response = await client.get("/folders/fields")
            response.raise_for_status()
            startup_ms = (perf_counter() - started) * 1_000
            fields = response.json()
            if (
                len(fields["metric_keys"]) != 90
                or set(fields["categorical_keys"]) != set(CATEGORIES)
            ):
                raise RuntimeError("unexpected Parquet field discovery")
            keys = EXPANDED if expanded else ACTIVE
            data = pq.read_table(path, columns=[*keys, "scene"]).to_pydict()
            domains = {}
            for key in keys:
                values = [value for value in data[key] if value is not None]
                domains[key] = {"min": min(values), "max": max(values)}
            cases = {
                case: await _measure(client, data, domains, case, repetitions, page_size)
                for case in CASES if case != "expanded" or expanded
            }
        return {
            "schema_version": 1, "fixture": f"{rows}x90-numeric-10-string",
            "pyarrow": pa.__version__,
            "parquet_bytes": path.stat().st_size, "startup_ms": round(startup_ms, 3),
            "repetitions": repetitions, "page_size": page_size, "cases": cases,
        }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--rows", type=int, default=DEFAULT_ROWS, help="Fixture size (default %(default)s)",
    )
    parser.add_argument(
        "--repetitions", type=int, default=DEFAULT_REPETITIONS,
        help="Fresh ranges per case after one initial request pair (default %(default)s)",
    )
    parser.add_argument("--output-json", type=Path)
    parser.add_argument(
        "--page-size", type=int, default=BROWSE_QUERY_DEFAULT_LIMIT,
        help="Number of projected items per page (default %(default)s). Use 256 for fresh filters.",
    )
    parser.add_argument(
        "--expanded", action="store_true",
        help="Also verify a full batch of charts with the same small page projection",
    )
    args = parser.parse_args(argv)
    result = asyncio.run(run_probe(
        rows=args.rows, repetitions=args.repetitions, expanded=args.expanded, page_size=args.page_size,
    ))
    if args.output_json is not None:
        write_json_evidence(args.output_json, result)
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
