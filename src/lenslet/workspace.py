from __future__ import annotations
from collections.abc import Callable, Iterator
from contextlib import contextmanager
import json
import os
import tempfile
from dataclasses import dataclass
import hashlib
from itertools import islice
from pathlib import Path
from threading import Lock
from typing import Any, BinaryIO, Generic, TypeVar

from .atomic_write import atomic_write_json, atomic_write_path, fsync_directory


T = TypeVar("T")
_VIEWS_FALLBACK_LOCK = Lock()


def acquire_workspace_lock(path: Path, *, busy_message: str) -> BinaryIO:
    """Lock a stable workspace file without waiting. Closing the handle releases it."""
    handle = path.open("a+b")
    try:
        if os.name == "nt":  # pragma: no cover - Windows
            import msvcrt

            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except (BlockingIOError, PermissionError) as exc:
        handle.close()
        raise RuntimeError(busy_message) from exc
    except BaseException:
        handle.close()
        raise
    return handle


@dataclass(frozen=True, slots=True)
class WorkspaceReadResult(Generic[T]):
    status: str
    value: T
    detail: str | None = None
    invalid_entries: int = 0

    @property
    def has_issue(self) -> bool:
        return self.status in {"invalid", "error", "partial", "recoverable_tail"}


def _read_workspace_json(
    path: Path | None, default: T, validate: Callable[[Any], T],
) -> WorkspaceReadResult[T]:
    if path is None:
        return WorkspaceReadResult(status="missing", value=default)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return WorkspaceReadResult(status="ok", value=validate(data))
    except FileNotFoundError:
        return WorkspaceReadResult(status="missing", value=default)
    except ValueError as exc:  # Invalid UTF-8, JSON or workspace data.
        return WorkspaceReadResult(status="invalid", value=default, detail=str(exc))
    except OSError as exc:
        return WorkspaceReadResult(status="error", value=default, detail=str(exc))


def _validate_views(data: Any) -> dict[str, Any]:
    if not isinstance(data, dict):
        raise ValueError("views payload must be a JSON object")
    if not isinstance(data.get("views"), list):
        raise ValueError("views payload must contain a list under 'views'")
    if not isinstance(data.get("version", 1), int):
        raise ValueError("views payload must contain an integer 'version'")
    # Preserve unknown keys for validation before an append can overwrite them.
    return {"version": 1, **data}


def _validate_snapshot(data: Any) -> dict[str, Any]:
    if not isinstance(data, dict):
        raise ValueError("labels snapshot must be a JSON object")
    items = data.get("items", {})
    last_event_id = data.get("last_event_id", 0)
    mutations = data.get("mutations", {})
    version = data.get("version", 1)
    if not isinstance(items, dict):
        raise ValueError("labels snapshot 'items' must be a JSON object")
    if not isinstance(last_event_id, int):
        raise ValueError("labels snapshot 'last_event_id' must be an integer")
    if not isinstance(mutations, dict):
        raise ValueError("labels snapshot 'mutations' must be a JSON object")
    if not isinstance(version, int):
        raise ValueError("labels snapshot 'version' must be an integer")
    return {"version": version, "last_event_id": last_event_id, "items": items, "mutations": mutations}


@dataclass
class Workspace:
    root: Path | None
    can_write: bool
    memory_views: dict[str, Any] | None = None
    views_override: Path | None = None
    is_temp: bool = False

    @staticmethod
    def temp_root() -> Path:
        return Path(tempfile.gettempdir()) / "lenslet"

    @staticmethod
    def dataset_cache_key(dataset_root: str | Path) -> str:
        root = Path(dataset_root).resolve()
        return hashlib.sha256(str(root).encode()).hexdigest()

    @classmethod
    def for_temp_dataset(cls, dataset_root: str | Path) -> "Workspace":
        key = cls.dataset_cache_key(dataset_root)
        root = cls.temp_root() / key
        return cls(root=root, can_write=True, is_temp=True)

    def is_temp_workspace(self) -> bool:
        return self.is_temp

    @classmethod
    def for_dataset(cls, dataset_root: str | None, can_write: bool) -> "Workspace":
        if not dataset_root:
            return cls(root=None, can_write=False)
        return cls(root=Path(dataset_root) / ".lenslet", can_write=can_write)

    @classmethod
    def for_parquet(cls, parquet_path: str | Path | None, can_write: bool) -> "Workspace":
        if not parquet_path:
            return cls(root=None, can_write=False)
        path = Path(parquet_path)
        sidecar = Path(f"{path}.lenslet.json")
        return cls(root=None, can_write=can_write, views_override=sidecar)

    def ensure(self) -> None:
        if not self.can_write or self.root is None:
            if self.can_write and self.views_override is not None:
                self.views_override.parent.mkdir(parents=True, exist_ok=True)
            return
        self.root.mkdir(parents=True, exist_ok=True)

    def preindex_dir(self) -> Path | None:
        if self.root is None:
            return None
        return self.root / "preindex"

    def _cache_path(self, name: str) -> Path | None:
        if not self.can_write:
            return None
        if self.views_override is not None:
            table = self.views_override.name.removesuffix(".lenslet.json")
            return self.views_override.with_name(f"{table}.cache") / name
        return self.root / name if self.root else None

    @property
    def views_path(self) -> Path | None:
        if self.views_override is not None:
            return self.views_override
        return self.root / "views.json" if self.root else None

    def load_views(self) -> dict[str, Any]:
        result = self.load_views_result()
        if result.has_issue:
            self._warn_read_issue("views", self.views_path, result)
        if not self.can_write:
            self.memory_views = result.value
        return result.value

    def load_views_result(self) -> WorkspaceReadResult[dict[str, Any]]:
        if not self.can_write and self.memory_views is not None:
            return WorkspaceReadResult(status="ok", value=self.memory_views)
        return _read_workspace_json(self.views_path, {"version": 1, "views": []}, _validate_views)

    def ensure_writable(self) -> None:
        if not self.can_write:
            raise PermissionError("workspace is read-only")

    @contextmanager
    def views_write_lock(self) -> Iterator[None]:
        """Serialize the entire read/modify/write across workspace instances."""
        self.ensure_writable()
        try:
            import fcntl
        except ImportError:  # pragma: no cover - Windows
            with _VIEWS_FALLBACK_LOCK:
                yield
            return

        # Atomic replacement changes the views file's inode. Lock a stable file
        # in the workspace (or the table cache) for the whole transaction.
        lock = self._cache_path("views.lock")
        if lock is None:
            raise PermissionError("workspace is read-only")
        lock.parent.mkdir(parents=True, exist_ok=True)
        with lock.open("ab") as handle:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
            yield

    def write_views(self, payload: dict[str, Any]) -> None:
        path = self.views_path
        self.ensure_writable()
        if path is None:
            raise PermissionError("workspace is read-only")
        self.ensure()
        atomic_write_json(path, payload, indent=2, sort_keys=True)

    def thumb_cache_dir(self) -> Path | None:
        return self._cache_path("thumbs")

    def browse_cache_dir(self) -> Path | None:
        return self._cache_path("browse-cache")

    def embedding_cache_dir(self) -> Path | None:
        return self._cache_path("embeddings_cache")

    def dimension_cache_dir(self) -> Path | None:
        return self._cache_path("dimensions")

    def og_cache_dir(self) -> Path | None:
        return self._cache_path("og-cache")

    def _labels_path(self, suffix: str) -> Path | None:
        if self.views_override is not None:
            base = self.views_override.stem
            return self.views_override.with_name(f"{base}.labels.{suffix}")
        if self.root is None:
            return None
        return self.root / f"labels.{suffix}"

    def labels_log_path(self) -> Path | None:
        return self._labels_path("log.jsonl")

    def labels_snapshot_path(self) -> Path | None:
        return self._labels_path("snapshot.json")

    def acquire_labels_lock(self) -> BinaryIO:
        """Hold one annotation writer from initial replay until final flush."""
        self.ensure_writable()
        path = self._labels_path("lock")
        if path is None:
            raise PermissionError("workspace has no annotation storage")
        self.ensure()
        return acquire_workspace_lock(
            path,
            busy_message=(
                "Another Lenslet server is editing this workspace. "
                "Use that server to collaborate or stop it before starting a new one."
            ),
        )

    def read_labels_snapshot(self) -> dict[str, Any] | None:
        result = self.read_labels_snapshot_result()
        if result.has_issue:
            self._warn_read_issue("labels snapshot", self.labels_snapshot_path(), result)
        return result.value

    def read_labels_snapshot_result(self) -> WorkspaceReadResult[dict[str, Any] | None]:
        return _read_workspace_json(self.labels_snapshot_path(), None, _validate_snapshot)

    def write_labels_snapshot(self, payload: dict[str, Any]) -> None:
        path = self.labels_snapshot_path()
        self.ensure_writable()
        if path is None:
            raise PermissionError("workspace is read-only")
        self.ensure()

        def write(tmp: Path) -> None:
            with tmp.open("w", encoding="utf-8") as stream:
                stream.writelines(_labels_snapshot_chunks(payload))

        # Never trim the journal until the replacement snapshot's name is durable.
        atomic_write_path(path, write, require_directory_sync=True)

    def append_labels_log(self, payload: dict[str, Any]) -> None:
        self.append_labels_log_batch([payload])

    def append_labels_log_batch(self, payloads: list[dict[str, Any]]) -> None:
        self.ensure_writable()
        if not payloads:
            return
        log = LabelLog(self)
        try:
            log.append([(event, encode_label_event(event)) for event in payloads])
            log.sync()
        finally:
            log.close()

    def compact_labels_log(self, last_event_id: int, max_bytes: int = 5_000_000) -> bool:
        path = self.labels_log_path()
        if not self.can_write or path is None or not path.exists():
            return False
        try:
            if max_bytes > 0 and path.stat().st_size < max_bytes:
                return False
        except Exception:
            return False

        keep: list[bytes] = []
        try:
            with path.open("r", encoding="utf-8") as handle:
                for line in handle:
                    raw = line.strip()
                    if not raw:
                        continue
                    data = _decode_json_object(raw)
                    if data is None:
                        continue
                    event_id = data.get("id")
                    if isinstance(event_id, int) and event_id <= last_event_id:
                        continue
                    keep.append(encode_label_event(data))
        except Exception as exc:
            print(f"[lenslet] Warning: failed to compact labels log: {exc}")
            return False

        try:
            _replace_label_log(path, keep)
        except Exception as exc:
            print(f"[lenslet] Warning: failed to write compacted labels log: {exc}")
            return False
        return True

    def read_labels_log(self) -> list[dict[str, Any]]:
        result = self.read_labels_log_result()
        if result.has_issue:
            self._warn_read_issue("labels log", self.labels_log_path(), result)
        return result.value

    def read_labels_log_result(self) -> WorkspaceReadResult[list[dict[str, Any]]]:
        path = self.labels_log_path()
        if path is None or not path.exists():
            return WorkspaceReadResult(status="missing", value=[])
        entries: list[dict[str, Any]] = []
        invalid_entries = 0
        recoverable_tail = False
        try:
            with path.open("r", encoding="utf-8") as handle:
                for line in handle:
                    if not line.endswith("\n"):
                        recoverable_tail = True
                        break
                    raw = line.strip()
                    if not raw:
                        continue
                    try:
                        data = json.loads(raw)
                    except json.JSONDecodeError:
                        invalid_entries += 1
                        continue
                    if isinstance(data, dict):
                        entries.append(data)
                        continue
                    invalid_entries += 1
        except OSError as exc:
            return WorkspaceReadResult(status="error", value=[], detail=str(exc))
        if invalid_entries:
            return WorkspaceReadResult(
                status="partial",
                value=entries,
                detail=f"ignored {invalid_entries} malformed log entr{'y' if invalid_entries == 1 else 'ies'}",
                invalid_entries=invalid_entries,
            )
        if recoverable_tail:
            return WorkspaceReadResult(
                status="recoverable_tail",
                value=entries,
                detail="ignored an unterminated final labels log entry",
                invalid_entries=1,
            )
        return WorkspaceReadResult(status="ok", value=entries)

    def _warn_read_issue(
        self,
        label: str,
        path: Path | None,
        result: WorkspaceReadResult[Any],
    ) -> None:
        if not result.has_issue:
            return
        location = str(path) if path is not None else "<memory>"
        detail = result.detail or result.status
        print(f"[lenslet] Warning: failed to read {label} at {location}: {detail}")


def _labels_snapshot_chunks(payload: dict[str, Any]) -> Iterator[str]:
    # A single json.dumps of a large gallery holds the GIL for hundreds of
    # milliseconds. Bound each encode and keep mutations in eviction order.
    encode = json.JSONEncoder(separators=(",", ":")).encode
    yield "{"
    for index, (name, value) in enumerate(payload.items()):
        if index:
            yield ","
        yield encode(name) + ":"
        if not isinstance(value, dict):
            yield encode(value)
            continue
        yield "{"
        records = iter(value.items())
        separator = ""
        while batch := dict(islice(records, 1024)):
            # Join object members inside the single enclosing JSON object.
            yield separator + encode(batch)[1:-1]
            separator = ","
        yield "}"
    yield "}"


def encode_label_event(event: dict[str, Any]) -> bytes:
    return (json.dumps(event, separators=(",", ":")) + "\n").encode("utf-8")


def _replace_label_log(path: Path, lines: list[bytes]) -> None:
    def write(tmp: Path) -> None:
        with tmp.open("wb") as stream:
            stream.writelines(lines)

    atomic_write_path(path, write, require_directory_sync=True)


class LabelLog:
    """One append handle for the lifetime of a workspace writer.

    The writer holds append_lock from choosing the next prefix through
    recording it as appended. Its single flush worker owns sync and
    compaction, so later appends can continue during a slow fsync.
    """

    def __init__(self, workspace: Workspace) -> None:
        self.append_lock = Lock()
        self._workspace = workspace
        self._handle: BinaryIO | None = None
        self._directory_to_sync: Path | None = None
        self._check_tail = True

    def _open(self) -> BinaryIO:
        if self._handle is None:
            self._workspace.ensure_writable()
            path = self._workspace.labels_log_path()
            if path is None:
                raise PermissionError("workspace has no annotation storage")
            self._workspace.ensure()
            # Return from write only after the OS has received the bytes.
            self._handle = path.open("a+b", buffering=0)
            self._directory_to_sync = path.parent
            self._check_tail = True
        return self._handle

    def append(self, entries: list[tuple[dict[str, Any], bytes]]) -> None:
        handle = self._open()
        lines = [line for _, line in entries]
        start = 0
        if self._check_tail:
            boundary = _truncate_partial_labels_log_tail(handle)
            start = _matching_labels_log_batch_prefix(
                handle, boundary, [event for event, _ in entries], lines,
            )
        # A failed write can leave some complete lines and a partial last
        # one. Only recheck the tail on open and after such a failure.
        self._check_tail = True
        _append_label_bytes(handle, b"".join(lines[start:]))
        self._check_tail = False

    def sync(self) -> None:
        with self.append_lock:
            handle = self._open()
        os.fsync(handle.fileno())
        # File sync alone need not persist a new name. Pay this once per
        # opened log, including when adopting one after a process restart.
        if self._directory_to_sync is not None:
            fsync_directory(self._directory_to_sync)
            self._directory_to_sync = None

    def sync_recovered(self) -> None:
        # A previous server may have stopped after append but before fsync.
        path = self._workspace.labels_log_path()
        if path is not None and path.exists():
            self.sync()

    def needs_compaction(self, max_bytes: int) -> bool:
        # Only the flush worker closes or rotates the handle. A concurrent
        # append can grow the log past the threshold for the next sync.
        handle = self._handle
        return max_bytes > 0 and handle is not None and os.fstat(handle.fileno()).st_size >= max_bytes

    def compact(self, pending_lines: Callable[[], list[bytes] | None]) -> None:
        with self.append_lock:
            if self._handle is None:
                return
            # The exclusive writer already holds the exact bytes after the
            # snapshot. Keep the old file if an append is in doubt.
            lines = pending_lines()
            if lines is None:
                return
            path = Path(self._handle.name)
            self._close_handle()
            _replace_label_log(path, lines)

    def _close_handle(self) -> None:
        handle, self._handle = self._handle, None
        if handle is not None:
            handle.close()

    def close(self) -> None:
        with self.append_lock:
            self._close_handle()


def _append_label_bytes(handle: BinaryIO, payload: bytes) -> None:
    if payload and handle.write(payload) != len(payload):
        raise OSError("incomplete annotation log write")


def _truncate_partial_labels_log_tail(handle: BinaryIO) -> int:
    handle.seek(0, os.SEEK_END)
    end = handle.tell()
    if end == 0:
        return 0
    handle.seek(end - 1)
    if handle.read(1) == b"\n":
        return end

    cursor = end
    while cursor > 0:
        chunk_start = max(0, cursor - 64 * 1024)
        handle.seek(chunk_start)
        chunk = handle.read(cursor - chunk_start)
        newline = chunk.rfind(b"\n")
        if newline >= 0:
            boundary = chunk_start + newline + 1
            handle.truncate(boundary)
            return boundary
        cursor = chunk_start
    handle.truncate(0)
    return 0


def _matching_labels_log_batch_prefix(
    handle: BinaryIO,
    boundary: int,
    payloads: list[dict[str, Any]],
    encoded_lines: list[bytes],
) -> int:
    if boundary == 0:
        return 0
    tail_size = min(boundary, sum(len(line) for line in encoded_lines))
    tail_start = boundary - tail_size
    handle.seek(tail_start)
    tail = handle.read(tail_size)
    if tail_start > 0:
        handle.seek(tail_start - 1)
        if handle.read(1) != b"\n":
            newline = tail.find(b"\n")
            tail = tail[newline + 1 :] if newline >= 0 else b""
    tail_lines = [line for line in tail.splitlines() if line]
    expected_lines = [line.removesuffix(b"\n") for line in encoded_lines]
    max_prefix = min(len(payloads), len(tail_lines))
    for prefix_length in range(max_prefix, 0, -1):
        # Each event has a unique ID. Skip non-matches before copying
        # thousands of lines for every possible overlap on a fresh batch.
        if tail_lines[-prefix_length] != expected_lines[0]:
            continue
        if tail_lines[-prefix_length:] == expected_lines[:prefix_length]:
            _validate_labels_log_retry_identities(
                tail_lines,
                payloads,
                prefix_length,
            )
            return prefix_length
    _validate_labels_log_retry_identities(tail_lines, payloads, 0)
    return 0


def _validate_labels_log_retry_identities(
    tail_lines: list[bytes],
    payloads: list[dict[str, Any]],
    matching_prefix: int,
) -> None:
    expected = {
        identity: payload
        for payload in payloads
        if (identity := _label_event_identity(payload)) is not None
    }
    matched = {
        identity
        for payload in payloads[:matching_prefix]
        if (identity := _label_event_identity(payload)) is not None
    }
    for raw in tail_lines:
        try:
            existing = json.loads(raw)
        except (json.JSONDecodeError, UnicodeDecodeError):
            continue
        if not isinstance(existing, dict):
            continue
        identity = _label_event_identity(existing)
        if identity not in expected:
            continue
        if identity not in matched or existing != expected[identity]:
            raise RuntimeError("labels log retry identity conflicts with the durable tail")


def _label_event_identity(payload: dict[str, Any]) -> tuple[str, int] | None:
    accepted = payload.get("accepted_event")
    if not isinstance(accepted, dict):
        return None
    boot_epoch = accepted.get("boot_epoch")
    event_id = accepted.get("event_id")
    if not isinstance(boot_epoch, str) or not isinstance(event_id, int):
        return None
    return boot_epoch, event_id


def _decode_json_object(raw: str) -> dict[str, Any] | None:
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return None
    return data if isinstance(data, dict) else None
