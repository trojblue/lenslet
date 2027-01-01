#!/usr/bin/env python3
"""Standalone table source-index benchmark.

This script compares the normal strict table-indexing path with the fast
lexical local-path path used for preindexed startup data. The indexing
implementation lives in ``lenslet.storage``; this file is intentionally just a
CLI/reporting wrapper.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Any

from lenslet.atomic_write import atomic_write_text
from lenslet.storage.table import TableInput, TableStorage, TableStorageOptions, load_parquet_table
from lenslet.storage.table.row_store import TableRowStore
from lenslet.storage.source.paths import is_http_url, is_s3_uri


@dataclass(slots=True)
class IndexBuildResult:
    row_count: int
    item_count: int
    folder_count: int
    row_mapped_count: int
    unresolved_remote_dimensions: int
    elapsed_seconds: float
    signature: str


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path, help="Dataset root for local sources.")
    parser.add_argument("--parquet", type=Path, help="Defaults to ROOT/.lenslet/preindex/items.parquet.")
    parser.add_argument("--source-column", default="source", help="Source column (default: source).")
    parser.add_argument("--path-column", default="path", help="Logical path column (default: path). Empty disables it.")
    parser.add_argument("--allow-local", action=argparse.BooleanOptionalAction, default=True,
                        help="Allow local file sources (default: enabled).")
    parser.add_argument("--skip-dimension-probe", action="store_true", help="Skip probing for missing dimensions.")
    parser.add_argument("--strict-local-validation", action="store_true", help="Check real paths and file existence.")
    parser.add_argument("--compare-baseline", action="store_true", help="Compare with strict validation.")
    parser.add_argument("--output-json", type=Path, help="Write metrics as JSON.")
    return parser.parse_args()


def _optional_column(value: str | None) -> str | None:
    return (value or "").strip() or None


def _encode_scalar(value: Any) -> bytes:
    if value is None:
        return b"<none>"
    return repr(value).encode("utf-8")


def _storage_signature(store: TableRowStore) -> str:
    # Include skipped positions and all metrics, even outside the browse signature sample.
    digest = hashlib.sha256()
    for row in range(store.row_count):
        path = store.path_for_row_index(row)
        digest.update(_encode_scalar((row, path, store.row_dimensions[row])))
        if path is not None:
            digest.update(_encode_scalar(store.item_fields_for_row(row)))
            digest.update(_encode_scalar(sorted(store.columns.metrics_for_row(row).items())))
    for folder in sorted(store.folder_rows.keys() | store.folder_children.keys()):
        digest.update(_encode_scalar((folder, store.direct_rows(folder), store.folder_entries(folder))))
    return digest.hexdigest()


def _build_result(table: TableInput, options: TableStorageOptions) -> IndexBuildResult:
    start = time.perf_counter()
    storage = TableStorage(table, options=options)
    elapsed = time.perf_counter() - start
    store = storage._require_row_store()
    unresolved = 0
    if not options.skip_dimension_probe:
        unresolved = sum(
            1 for row, source in zip(store.path_to_row.values(), store.sources, strict=True)
            if (is_s3_uri(source) or is_http_url(source)) and 0 in store.dimensions_for_row(row)
        )
    return IndexBuildResult(
        row_count=store.row_count,
        item_count=store.total_rows(),
        folder_count=len(store.folder_rows.keys() | store.folder_children.keys()),
        row_mapped_count=len(store.path_to_row),
        unresolved_remote_dimensions=unresolved,
        elapsed_seconds=elapsed,
        signature=_storage_signature(store),
    )


def _result_payload(result: IndexBuildResult) -> dict[str, Any]:
    return {**asdict(result), "img_per_second": result.row_count / max(result.elapsed_seconds, 1e-9)}


def _print_result(label: str, result: IndexBuildResult) -> None:
    speed = result.row_count / max(result.elapsed_seconds, 1e-9)
    print(f"[fast-index] {label}: {result.elapsed_seconds:.3f}s ({speed:.2f} img/s)")
    print(
        "[fast-index] outputs: "
        f"items={result.item_count}, folders={result.folder_count}, "
        f"row_mapped={result.row_mapped_count}, "
        f"unresolved_remote_dims={result.unresolved_remote_dimensions}"
    )
    print(f"[fast-index] {label} signature: {result.signature}")


def _print_summary(
    *,
    fast_result: IndexBuildResult,
    baseline: IndexBuildResult | None,
) -> dict[str, Any]:
    print(f"[fast-index] table rows: {fast_result.row_count}")
    _print_result("fast TableStorage", fast_result)

    payload: dict[str, Any] = {"fast": _result_payload(fast_result)}
    if baseline is None:
        return payload

    speedup = baseline.elapsed_seconds / max(fast_result.elapsed_seconds, 1e-9)
    matches = baseline.signature == fast_result.signature
    _print_result("strict TableStorage", baseline)
    print(f"[fast-index] signature match: {matches}")
    print(f"[fast-index] speedup vs strict: {speedup:.2f}x")
    payload["baseline"] = _result_payload(baseline)
    payload["comparison"] = {
        "signature_match": matches,
        "speedup_factor": speedup,
    }
    return payload


def _write_json_atomic(path: Path, payload: dict[str, Any]) -> None:
    atomic_write_text(path, json.dumps(payload, indent=2, sort_keys=True) + "\n")


def main() -> int:
    args = _parse_args()
    root = args.root.resolve()
    parquet_path = (args.parquet or root / ".lenslet" / "preindex" / "items.parquet").resolve()
    if not parquet_path.is_file():
        print(f"[fast-index] Error: parquet table not found: {parquet_path}", file=sys.stderr)
        return 2

    table = load_parquet_table(str(parquet_path))
    options = TableStorageOptions(
        root=str(root),
        source_column=args.source_column,
        path_column=_optional_column(args.path_column),
        allow_local=args.allow_local,
        skip_dimension_probe=args.skip_dimension_probe,
    )
    fast_result = _build_result(table, replace(options, skip_local_realpath_validation=not args.strict_local_validation))
    baseline = _build_result(table, options) if args.compare_baseline else None
    payload = _print_summary(fast_result=fast_result, baseline=baseline)

    if args.output_json:
        output_path = args.output_json.resolve()
        _write_json_atomic(output_path, payload)
        print(f"[fast-index] Wrote JSON summary: {output_path}")

    if baseline is not None and baseline.signature != fast_result.signature:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
