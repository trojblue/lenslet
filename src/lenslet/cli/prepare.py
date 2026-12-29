"""Prepare one ordered thumbnail window without starting a web or annotation runtime."""

from __future__ import annotations

from collections import deque
from collections.abc import Iterator, Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, replace
import time

from ..browse.query import BrowseQuerySpec
from ..media_errors import MediaError
from ..storage.table.source_detection import is_remote_source
from ..storage.table.storage import TableStorage
from ..storage.thumbnail_cache import ThumbnailResult
from ..web.cache.thumbs import ThumbCache, ThumbCacheFull
from ..web.media import thumb_worker_count
from .browse_args import ThumbnailPreparation
from .common import CliError


def _ordered_rows(
    storage: TableStorage, window: ThumbnailPreparation,
) -> tuple[Sequence[int], int]:
    # Use the grid's default sort and tiebreakers once, without projecting
    # every table row or sorting again for each batch.
    spec = BrowseQuerySpec(path=window.folder, recursive=True, offset=window.offset, limit=window.limit)
    try:
        analysis = storage.analyze_table_filter(spec, None, lambda: False)
    except FileNotFoundError:
        raise CliError("Gallery folder not found. Check --folder.") from None
    key = storage.table_order_key(spec, analysis)
    rows = storage.order_table_analysis(spec, analysis, key, lambda: False).ordered_row_ids
    return rows[window.offset:window.offset + window.limit], len(rows)


@dataclass(frozen=True, slots=True)
class _Job:
    source: str
    future: Future[ThumbnailResult] | None
    alias: bool = False

    def result(self) -> ThumbnailResult | None:
        if self.future is None:
            return None
        try:
            return self.future.result()
        except (OSError, MediaError, ValueError):
            # Media exceptions may contain signed URLs. Report the row offset only.
            return None


def _next_job(pending: deque[_Job | None]) -> _Job | None:
    job = pending.popleft()
    result = job.result() if job and not job.alias else None
    if result is None or result.source != "memory":
        return job
    # Distinct paths can resolve to one file. When a later worker wins the
    # shared decode, its result owns the disk write for this earlier row.
    for index, other in enumerate(pending):
        if other is None or other.alias:
            continue
        owner = other.result()
        if owner and owner.persist_key and owner.image is result.image:
            pending[index] = replace(other, alias=True)
            return other
    return job


def _jobs(
    storage: TableStorage, cache: ThumbCache, rows: Sequence[int], remote_left: int,
    pool: ThreadPoolExecutor, workers: int,
) -> Iterator[_Job | None]:
    # Submit only one worker window ahead. Always publish in review order,
    # including when a cheap JPEG finishes before a large PNG.
    pending: deque[_Job | None] = deque()
    recent_local: set[str] = set()
    for row in rows:
        if len(pending) == workers:
            yield _next_job(pending)
        path = storage.path_for_row_index(row)
        if path is None:
            raise CliError("A gallery row is unavailable. Reopen the dataset and retry.")
        source = storage.get_source_path(path)
        remote = is_remote_source(source)
        if remote:
            if not remote_left:
                pending.append(None)
                continue
            remote_left -= 1
        # An alias must never claim a hit before the first row has been written.
        same = next((job for job in pending if job and not job.alias and job.source == source), None)
        if same:
            pending.append(_Job(source, same.future, alias=True))
        elif source in recent_local and storage.get_cached_thumbnail(path) is not None:
            # Storage rechecks local file identity and render settings. Remote
            # memory hits still need the origin's disk cache policy checked.
            pending.append(_Job(source, None))
        else:
            if not remote:
                if len(recent_local) >= 512:
                    recent_local.clear()
                recent_local.add(source)
            pending.append(_Job(source, pool.submit(storage.resolve_thumbnail, path, cache.get)))
    while pending:
        yield _next_job(pending)


@dataclass(slots=True)
class _Progress:
    written: int = 0
    reused: int = 0
    skipped_remote: int = 0
    excluded: int = 0
    failed: int = 0
    first_failure: int | None = None

    @property
    def checked(self) -> int:
        return self.written + self.reused + self.skipped_remote + self.excluded + self.failed

    def report(self, total: int) -> None:
        parts = [
            f"Rows checked {self.checked} of {total}",
            f"wrote {self.written}",
            f"reused {self.reused}",
        ]
        if self.skipped_remote:
            parts.append(f"remote rows skipped {self.skipped_remote}")
        if self.excluded:
            parts.append(f"rows excluded by cache policy {self.excluded}")
        if self.failed:
            parts.append(f"unreadable images {self.failed}")
        print("[lenslet] " + ", ".join(parts) + ".", flush=True)

    def finish(self, job: _Job | None, cache: ThumbCache) -> None:
        if job is None:
            self.skipped_remote += 1
            return
        if job.future is None:
            self.reused += 1
            return
        result = job.result()
        if result is None:
            self.failed += 1
            return
        if not result.image.persistable:
            self.excluded += 1
        elif job.alias or result.source != "generated":
            self.reused += 1
        elif result.persist_key is None or not cache.set(result.persist_key, result.image, evict=False):
            raise CliError("Could not write the thumbnail cache. Check disk space and permissions.")
        else:
            self.written += 1


def prepare_thumbnails(storage: TableStorage, cache: ThumbCache, window: ThumbnailPreparation) -> None:
    rows, total = _ordered_rows(storage, window)
    if not rows:
        print(f"[lenslet] No rows remain at offset {window.offset}. Folder total {total}.")
        return
    workers = min(3, thumb_worker_count())
    progress = _Progress()
    print(
        f"[lenslet] Preparing thumbnails from offset {window.offset} "
        f"with a {cache.max_disk_bytes // 2**20} MiB disk budget.",
        flush=True,
    )
    last_report = time.monotonic()
    with ThreadPoolExecutor(max_workers=workers) as pool:
        try:
            for job in _jobs(storage, cache, rows, window.remote_limit, pool, workers):
                progress.finish(job, cache)
                if progress.first_failure is None and (progress.failed or progress.excluded):
                    progress.first_failure = window.offset + progress.checked - 1
                if time.monotonic() - last_report >= 3 and progress.checked < len(rows):
                    progress.report(len(rows))
                    storage.ensure_source_current()
                    last_report = time.monotonic()
            storage.ensure_source_current()
            if progress.first_failure is not None:
                raise CliError("Some thumbnails could not be cached.")
        except KeyboardInterrupt:
            print("[lenslet] Stopping. Waiting for active image reads to finish.", flush=True)
            raise
        except ThumbCacheFull:
            raise CliError("Thumbnail budget reached. Increase --thumb-cache-mib to continue.") from None
        finally:
            # Only the main thread writes to disk. The retry offset is
            # already known before the worker pool waits for slow reads.
            progress.report(len(rows))
            if progress.first_failure is not None or progress.checked < len(rows):
                resume = progress.first_failure
                if resume is None:
                    resume = window.offset + progress.checked
                print(f"[lenslet] Retry from --offset {resume} if the gallery order is unchanged.", flush=True)
    if window.offset + progress.checked < total:
        print(f"[lenslet] Continue with --offset {window.offset + progress.checked}.")
