"""Common command-line options and fixture ownership for the live browser probes."""

from __future__ import annotations

import argparse
import shutil
import tempfile
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from scripts.smoke_harness import write_json_evidence


def add_probe_arguments(
    parser: argparse.ArgumentParser, *, browser_timeout_ms: int = 30_000, output_json: Path | None = None,
) -> None:
    parser.add_argument("--host", default="127.0.0.1", help="Lenslet bind address (default %(default)s).")
    parser.add_argument("--port", type=int, default=7070, help="Preferred port (default %(default)s).")
    parser.add_argument("--dataset-dir", type=Path, help="Use an existing dataset instead of a temporary fixture.")
    parser.add_argument("--keep-dataset", action="store_true", help="Keep the generated dataset after the run.")
    parser.add_argument(
        "--server-timeout-seconds", type=float, default=60.0,
        help="Timeout for Lenslet /health in seconds (default %(default)s).",
    )
    parser.add_argument(
        "--browser-timeout-ms", type=float, default=browser_timeout_ms,
        help="Playwright timeout in milliseconds (default %(default)s).",
    )
    parser.add_argument("--output-json", type=Path, default=output_json, help="Path for machine-readable evidence.")


def write_summary(path: Path | None, summary: dict[str, Any]) -> None:
    if path is not None:
        write_json_evidence(path, summary, sort_keys=False)


@contextmanager
def fixture_directory(prefix: str, *, keep: bool = False) -> Iterator[Path]:
    root = Path(tempfile.mkdtemp(prefix=prefix)).resolve()
    try:
        yield root
    finally:
        if not keep:
            shutil.rmtree(root, ignore_errors=True)


@contextmanager
def probe_dataset(
    args: argparse.Namespace, prefix: str, build: Callable[[Path], None],
) -> Iterator[Path]:
    """Use a supplied dataset as-is or own the generated one through teardown."""
    if args.dataset_dir is not None:
        root = args.dataset_dir.resolve()
        if not root.exists():
            raise SystemExit(f"Dataset directory does not exist: {root}")
        yield root
        return

    with fixture_directory(prefix, keep=args.keep_dataset) as root:
        build(root)
        yield root
