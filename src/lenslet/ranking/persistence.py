from __future__ import annotations

import json
import logging
import os
from collections.abc import Iterable, Mapping
from contextlib import contextmanager
from pathlib import Path
from threading import Lock
from typing import Any, Iterator, TextIO

from .dataset import RankingDataset
from .models import MAX_SAVE_SEQUENCE, RankingResultEntry

_LOGGER = logging.getLogger(__name__)

# Platform sentinel: importing fcntl is cheap where available and absent on Windows.
fcntl: Any | None
try:
    import fcntl
except ImportError:  # pragma: no cover - windows fallback
    fcntl = None


class RankingPersistenceError(ValueError):
    """Raised when ranking persistence operations fail validation."""


def resolve_results_path(
    dataset_path: Path,
    image_paths: Iterable[Path],
    override_path: str | Path | None = None,
) -> Path:
    dataset_path = dataset_path.resolve()
    if override_path is None:
        candidate = dataset_path.parent / ".lenslet" / "ranking" / f"{dataset_path.stem}.results.jsonl"
    else:
        raw = Path(override_path).expanduser()
        if not raw.is_absolute():
            raw = dataset_path.parent / raw
        candidate = raw
    resolved = candidate.resolve()
    _validate_results_path(resolved, image_paths)
    return resolved


class RankingSaveConflict(RankingPersistenceError):
    def __init__(self, current: RankingResultEntry | None) -> None:
        super().__init__("ranking changed")
        self.current = current


def _file_version(handle: TextIO) -> tuple[int, ...]:
    stat = os.fstat(handle.fileno())
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns


class RankingResultsStore:
    def __init__(self, results_path: Path, dataset: RankingDataset) -> None:
        self.results_path = results_path
        self._dataset = dataset
        self._latest: dict[str, RankingResultEntry] = {}
        self._version: tuple[int, ...] | None = None

    def _refresh(self, handle: TextIO) -> None:
        # Autosave must not rescan the whole log on each keypress. Another
        # process may have appended or replaced it since we held the lock.
        version = _file_version(handle)
        if self._version == version:
            return
        latest: dict[str, RankingResultEntry] = {}
        handle.seek(0)
        for entry in _read_entries(handle, self._dataset):
            key = entry["instance_id"]
            if key not in latest or entry["save_seq"] >= latest[key]["save_seq"]:
                latest[key] = entry
        self._latest = latest
        self._version = version

    def append(self, entry: RankingResultEntry) -> None:
        key = entry["instance_id"]
        instance = self._dataset.get_instance(key)
        if instance is None or instance.instance_index != entry["instance_index"]:
            raise RankingPersistenceError("ranking does not belong to this dataset")
        serialized = json.dumps({**entry, "image_signature": instance.image_signature}, separators=(",", ":"))
        self.results_path.parent.mkdir(parents=True, exist_ok=True)
        with self.results_path.open("a+", encoding="utf-8") as handle, _exclusive_lock(handle):
            self._refresh(handle)
            current = self._latest.get(key)
            seq = current["save_seq"] if current else 0
            append = entry["save_seq"] == seq + 1
            if append:
                _ensure_line_boundary(handle)
                handle.write(serialized + "\n")
                handle.flush()
            elif current is None or not _same_save(current, entry):
                raise RankingSaveConflict(current)
            # Sync retransmissions too. The previous response may have been
            # lost, or fsync itself may have failed after the write.
            os.fsync(handle.fileno())
            if append:
                self._latest[key] = entry
            self._version = _file_version(handle)
        _fsync_dir(self.results_path.parent)

    def latest_entries_by_instance(self) -> dict[str, RankingResultEntry]:
        try:
            handle = self.results_path.open("r", encoding="utf-8")
        except FileNotFoundError:
            return {}
        with handle, _exclusive_lock(handle):
            self._refresh(handle)
            return self._latest.copy()

    def collapsed_entries(self) -> list[RankingResultEntry]:
        latest = self.latest_entries_by_instance()
        return [
            latest[instance.instance_id]
            for instance in self._dataset.instances if instance.instance_id in latest
        ]


def _same_save(current: RankingResultEntry, entry: RankingResultEntry) -> bool:
    # Timestamps and time spent can differ when retrying after a lost response.
    fields = ("save_seq", "final_ranks", "rank_positions", "completed")
    return all(current.get(field) == entry.get(field) for field in fields)


def _read_entries(handle: TextIO, dataset: RankingDataset) -> Iterator[RankingResultEntry]:
    unscoped = 0
    for line_number, raw_line in enumerate(handle, start=1):
        if not raw_line.strip():
            continue
        try:
            payload = json.loads(raw_line)
        except json.JSONDecodeError as exc:
            _LOGGER.warning(
                "Ignoring malformed ranking results entry in %s at line %d: %s",
                handle.name,
                line_number,
                exc,
            )
            continue
        if not isinstance(payload, dict):
            continue
        if not payload.get("image_signature"):
            unscoped += 1
            continue
        entry = _coerce_result_entry(payload, dataset)
        if entry is not None:
            yield entry
    if unscoped:
        _LOGGER.warning("Skipped %d ranking entries without an image signature in %s", unscoped, handle.name)


def _validate_results_path(results_path: Path, image_paths: Iterable[Path]) -> None:
    parent = results_path.parent
    if results_path.is_dir():
        raise RankingPersistenceError(f"results path must be a file path, got directory: {results_path}")
    for image_path in image_paths:
        resolved_image = image_path.resolve()
        if resolved_image == results_path:
            raise RankingPersistenceError("results path cannot point to a served image file")
        if _is_relative_to(resolved_image, parent):
            raise RankingPersistenceError(
                f"results directory must not contain served image files: {parent}",
            )


_FALLBACK_LOCK = Lock()


@contextmanager
def _exclusive_lock(handle: TextIO) -> Iterator[None]:
    if fcntl is None:
        with _FALLBACK_LOCK:
            yield
        return
    fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
    try:
        yield
    finally:
        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def _coerce_result_entry(payload: Mapping[str, object], dataset: RankingDataset) -> RankingResultEntry | None:
    instance_id = _coerce_nonempty_str(payload.get("instance_id"))
    instance = dataset.get_instance(instance_id) if instance_id is not None else None
    # Filter before comparing revisions. One append-only log can hold several
    # different image assignments for a set, each with its own save sequence.
    if instance is None or payload.get("image_signature") != instance.image_signature:
        return None
    completed = payload.get("completed")
    save_seq = _coerce_non_negative_int(payload.get("save_seq"))
    if not isinstance(completed, bool) or not save_seq or save_seq > MAX_SAVE_SEQUENCE:
        return None

    entry: RankingResultEntry = {
        "instance_id": instance.instance_id,
        "instance_index": instance.instance_index,
        "completed": completed,
        "save_seq": save_seq,
    }
    final_ranks = _coerce_rank_groups(payload.get("final_ranks"))
    if final_ranks is not None:
        entry["final_ranks"] = final_ranks
        positions = payload.get("rank_positions")
        if isinstance(positions, list) and len(positions) == len(final_ranks):
            if all(type(position) is int for position in positions):
                entry["rank_positions"] = positions
    missing_image_ids = _coerce_str_list(payload.get("missing_image_ids"))
    if missing_image_ids is not None:
        entry["missing_image_ids"] = missing_image_ids
    started_at = _coerce_nonempty_str(payload.get("started_at"))
    if started_at is not None:
        entry["started_at"] = started_at
    submitted_at = _coerce_nonempty_str(payload.get("submitted_at"))
    if submitted_at is not None:
        entry["submitted_at"] = submitted_at
    duration_ms = _coerce_non_negative_int(payload.get("duration_ms"))
    if duration_ms is not None:
        entry["duration_ms"] = duration_ms
    return entry


def _coerce_nonempty_str(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    return text or None


def _coerce_non_negative_int(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return None
    return value


def _coerce_str_list(value: object) -> list[str] | None:
    if not isinstance(value, list):
        return None
    if not all(isinstance(item, str) for item in value):
        return None
    return list(value)


def _coerce_rank_groups(value: object) -> list[list[str]] | None:
    if not isinstance(value, list):
        return None
    groups: list[list[str]] = []
    for group in value:
        coerced_group = _coerce_str_list(group)
        if coerced_group is None:
            return None
        groups.append(coerced_group)
    return groups


def _is_relative_to(path: Path, other: Path) -> bool:
    try:
        path.relative_to(other)
        return True
    except ValueError:
        return False


def _ensure_line_boundary(handle: TextIO) -> None:
    handle.seek(0, os.SEEK_END)
    size = handle.tell()
    if size <= 0:
        return
    handle.seek(size - 1, os.SEEK_SET)
    tail = handle.read(1)
    if tail != "\n":
        handle.seek(0, os.SEEK_END)
        handle.write("\n")


def _fsync_dir(path: Path) -> None:
    if not hasattr(os, "O_DIRECTORY"):
        return
    try:
        fd = os.open(os.fspath(path), os.O_RDONLY | os.O_DIRECTORY)
    except OSError as exc:
        _LOGGER.warning("Could not open ranking results directory %s for fsync: %s", path, exc)
        return
    try:
        os.fsync(fd)
    except OSError as exc:
        _LOGGER.warning("Could not fsync ranking results directory %s: %s", path, exc)
    finally:
        os.close(fd)
