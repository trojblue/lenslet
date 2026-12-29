#!/usr/bin/env python3
"""Request local thumbnails in Date added order, newest first. Skip HTTP and S3 by default."""

from __future__ import annotations

import argparse
import asyncio
import sys
import time
from collections import Counter
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, field
from typing import Any
from uuid import uuid4

import httpx


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=7070, help="Port on 127.0.0.1 (default 7070)")
    parser.add_argument("--folder", default="/", help="Folder and its subfolders (default /)")
    parser.add_argument("--offset", type=int, default=0, help="Rows to skip before the window")
    parser.add_argument("--limit", required=True, type=int, help="Maximum gallery rows to inspect")
    parser.add_argument(
        "--remote-limit", type=int, default=0,
        help="Maximum HTTP or S3 rows in the window. Each may download a full original.",
    )
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535:
        parser.error("--port must be between 1 and 65535")
    if args.offset < 0 or args.limit <= 0:
        parser.error("Use a nonnegative --offset and a positive --limit")
    if not 0 <= args.remote_limit <= args.limit:
        parser.error("--remote-limit must be between zero and --limit")
    return args


@dataclass
class Progress:
    total: int
    remote_limit: int
    rows: int = 0
    received: int = 0
    remote: int = 0
    skipped: int = 0
    unknown: int = 0
    no_store: int = 0
    failures: Counter[int] = field(default_factory=Counter)
    last_report: float = field(default_factory=time.monotonic)

    def admit(self, kind: str | None) -> bool:
        if kind == "local":
            return True
        if kind not in ("http", "s3"):
            self.unknown += 1
            return False
        if self.remote >= self.remote_limit:
            self.skipped += 1
            return False
        self.remote += 1
        return True

    def report(self) -> None:
        parts = [
            f"Rows checked {self.rows} of {self.total}",
            f"thumbnails received {self.received}",
        ]
        details = {
            "remote rows requested": self.remote,
            "remote rows skipped": self.skipped,
            "unknown sources skipped": self.unknown,
            "no-store responses": self.no_store,
        }
        parts.extend(f"{label} {count}" for label, count in details.items() if count)
        parts.extend(f"HTTP {code} failures {n}" for code, n in sorted(self.failures.items()))
        print(", ".join(parts), flush=True)
        self.last_report = time.monotonic()


async def _fetch(client: httpx.AsyncClient, path: str, progress: Progress) -> None:
    response = await client.get("/thumb", params={"path": path})
    if response.status_code in (403, 404, 413, 422, 502, 504):
        progress.failures[response.status_code] += 1
        return
    response.raise_for_status()
    if response.status_code != 200 or response.headers.get("content-type") != "image/webp":
        raise RuntimeError("Lenslet did not return a thumbnail.")
    progress.received += 1
    if "no-store" in response.headers.get("cache-control", "").lower():
        progress.no_store += 1


async def _worker(
    client: httpx.AsyncClient, pending: Iterator[dict[str, Any]], progress: Progress,
) -> None:
    for item in pending:
        kind = (item.get("original_media") or {}).get("source_kind")
        if progress.admit(kind):
            await _fetch(client, item["path"], progress)
        progress.rows += 1
        if progress.rows < progress.total and time.monotonic() - progress.last_report >= 3:
            progress.report()


async def _wait_for_writes(client: httpx.AsyncClient) -> None:
    # A 200 can precede the background write. Let each page drain so a slow
    # disk scan doesn't overflow the server's bounded persistence queue.
    deadline = time.monotonic() + 30
    while True:
        health = (await client.get("/health")).raise_for_status().json()
        if not health["hotpath"]["counters"]["thumbnail_inflight_entries"]:
            return
        if time.monotonic() >= deadline:
            raise RuntimeError("Thumbnail work is still pending. Leave Lenslet running.")
        await asyncio.sleep(0.05)


async def _pin_gallery(client: httpx.AsyncClient) -> None:
    health = (await client.get("/health")).raise_for_status().json()
    budget = health["hotpath"]["counters"]["thumbnail_disk_budget_bytes"]
    if not budget:
        raise RuntimeError("This server has no thumbnail disk cache. Enable it before warming.")
    client.headers.update({
        "X-Lenslet-Workspace": health["workspace_id"],
        "X-Lenslet-Client-Session": uuid4().hex,
        "X-Lenslet-Query-Revision": "1",
    })
    if column := (health.get("table_launch_status") or {}).get("source_column_id"):
        client.headers["X-Lenslet-Image-Column"] = column
    print(f"Disk budget {budget // 2**20} MiB. Lenslet may evict older thumbnails.", flush=True)


async def warm(client: httpx.AsyncClient, args: argparse.Namespace) -> Progress:
    await _pin_gallery(client)
    progress = Progress(total=args.limit, remote_limit=args.remote_limit)
    while progress.rows < progress.total:
        size = min(64, progress.total - progress.rows)
        query = {
            "path": args.folder, "recursive": True,
            "offset": args.offset + progress.rows, "limit": size,
        }
        page = (await client.post("/folders/query", json=query)).raise_for_status().json()
        progress.total = min(progress.total, max(0, page["filtered_total"] - args.offset))
        items = page["items"][:size]
        if not items and progress.rows != progress.total:
            raise RuntimeError("The gallery changed. Check the folder and retry.")
        before = progress.received
        # Keep three requests moving even when a single original is slow.
        pending = iter(items)
        await asyncio.gather(*(_worker(client, pending, progress) for _ in range(3)))
        if progress.received > before:
            await _wait_for_writes(client)
    progress.report()
    return progress


async def _run(args: argparse.Namespace) -> int:
    async with httpx.AsyncClient(
        base_url=f"http://127.0.0.1:{args.port}", timeout=90, trust_env=False,
    ) as client:
        progress = await warm(client, args)
    return int(bool(progress.failures))


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        return asyncio.run(_run(args))
    except KeyboardInterrupt:
        return 130
    except httpx.HTTPStatusError as exc:
        # HTTP exceptions can include sensitive gallery paths and signed URLs.
        print(f"Lenslet stopped the request with HTTP {exc.response.status_code}.", file=sys.stderr)
    except httpx.RequestError:
        print(f"Could not reach Lenslet on port {args.port}.", file=sys.stderr)
    except (KeyError, TypeError, ValueError):
        print("Unexpected server response. Check the Lenslet port and version.", file=sys.stderr)
    except RuntimeError as exc:
        print(str(exc), file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
