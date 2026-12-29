from __future__ import annotations

from collections.abc import Iterable, Iterator
import hashlib
import json
import os
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from stat import S_ISDIR, S_ISLNK, S_ISREG
from typing import Any, TypeAlias

import pyarrow as pa
import pyarrow.parquet as pq
from PIL import Image

from ...atomic_write import atomic_write_json, atomic_write_path
from ...workspace import Workspace
from ..image_media import image_display_dimensions, local_image_identity, read_dimensions_fast
from ..local_io import map_local_io
from ..progress import ProgressBar
from ..source.backed import guess_mime
from ..source.paths import normalize_item_path
from ..table.pyarrow_runtime import load_parquet_table

PREINDEX_SCHEMA_VERSION = 3  # Bind cached display dimensions to individual files.
_FINGERPRINT = "_fingerprint"
PREINDEX_PATH_COLUMN = "path"
PREINDEX_SOURCE_COLUMN = "source"
PREINDEX_COLUMNS = (
    PREINDEX_PATH_COLUMN,
    PREINDEX_SOURCE_COLUMN,
    "name",
    "mime",
    "width",
    "height",
    "size",
    "mtime",
)

IMAGE_EXTS = (".jpg", ".jpeg", ".png", ".webp")
_PREINDEX_META_READ_ERRORS = (OSError, json.JSONDecodeError, TypeError, ValueError)
_IMAGE_PROBE_ERRORS = (Image.DecompressionBombError, OSError, SyntaxError, TypeError, ValueError)
PREINDEX_SKIP_EXAMPLE_LIMIT = 5
PreindexRow: TypeAlias = dict[str, int | float | str | bytes]
PreindexMeta: TypeAlias = dict[str, Any]
DirectoryIdentity: TypeAlias = tuple[int, int, int, int]


@dataclass(frozen=True, slots=True)
class LocalImageEntry:
    rel_path: str
    abs_path: Path
    name: str
    size: int
    mtime: float
    fingerprint: bytes
    canonical_path: str | None


@dataclass(frozen=True)
class PreindexPaths:
    root: Path
    parquet_path: Path
    json_path: Path
    meta_path: Path


@dataclass(frozen=True)
class PreindexSkippedImage:
    path: str
    reason: str


@dataclass(frozen=True)
class PreindexBuildResult:
    rows: list[PreindexRow]
    skipped: tuple[PreindexSkippedImage, ...]


@dataclass(frozen=True, slots=True)
class ScannedFiles:
    """Physical paths checked by a single scan, never loaded from disk."""

    directories: dict[str, DirectoryIdentity]
    files: dict[bytes, str]

    def unchanged(self) -> bool:
        # A rename or link swap while dimensions were read invalidates the
        # earlier path checks. Fall back to full per-row validation.
        current = map_local_io(_directory_identity, self.directories)
        return all(now == saved for now, saved in zip(current, self.directories.values(), strict=True))


@dataclass(frozen=True)
class PreindexResult:
    workspace: Workspace
    paths: PreindexPaths
    signature: str
    image_count: int
    format: str
    reused: bool
    skipped_image_count: int = 0
    skipped_image_examples: tuple[PreindexSkippedImage, ...] = ()
    scanned_files: ScannedFiles | None = field(default=None, repr=False, compare=False)


def preindex_paths(workspace: Workspace) -> PreindexPaths | None:
    root = workspace.preindex_dir()
    if root is None:
        return None
    return PreindexPaths(
        root=root,
        parquet_path=root / "items.parquet",
        json_path=root / "items.json",
        meta_path=root / "meta.json",
    )


def ensure_local_preindex(
    root: Path,
    workspace: Workspace,
    *,
    progress: ProgressBar | None = None,
) -> PreindexResult | None:
    print("[lenslet] Scanning files...", flush=True)
    entries, scanned_files = scan_local_images(root)
    if not entries:
        return None

    signature = compute_signature(root, entries)
    effective_workspace = _resolve_preindex_workspace(root, workspace, signature)
    paths = preindex_paths(effective_workspace)
    if paths is None:
        return None

    meta = load_preindex_meta(paths.meta_path)
    if meta and _meta_signature_matches(meta, signature):
        if _preindex_payload_exists(paths, meta):
            skipped_image_count, skipped_image_examples = _preindex_skips_from_meta(meta)
            _print_preindex_skip_summary(skipped_image_count, skipped_image_examples)
            return PreindexResult(
                workspace=effective_workspace,
                paths=paths,
                signature=signature,
                image_count=int(meta.get("image_count", len(entries))),
                format=str(meta.get("format", "parquet")),
                reused=True,
                scanned_files=scanned_files,
                skipped_image_count=skipped_image_count,
                skipped_image_examples=skipped_image_examples,
            )

    progress = progress or ProgressBar()
    dimensions: dict[bytes, tuple[int, int]] = {}
    if meta and meta.get("root") == str(root.resolve()) and meta.get("format") == "parquet":
        dimensions = _previous_dimensions(paths)
    build = build_preindex_rows(entries, progress=progress, dimensions=dimensions)
    _print_preindex_skip_summary(len(build.skipped), build.skipped)
    if not build.rows:
        return None

    fmt = write_preindex(build.rows, paths)
    write_preindex_meta(
        paths.meta_path,
        signature=signature,
        image_count=len(build.rows),
        fmt=fmt,
        root=root,
        skipped_images=build.skipped,
    )
    return PreindexResult(
        workspace=effective_workspace,
        paths=paths,
        signature=signature,
        image_count=len(build.rows),
        format=fmt,
        reused=False,
        scanned_files=scanned_files,
        skipped_image_count=len(build.skipped),
        skipped_image_examples=build.skipped[:PREINDEX_SKIP_EXAMPLE_LIMIT],
    )


def _directory_identity(directory: str) -> DirectoryIdentity | None:
    try:
        stat = os.stat(directory, follow_symlinks=False)
    except OSError as exc:
        print(f"[lenslet] Warning: skipped unreadable folder during preindex scan: {directory}: {exc}")
        return None
    if not S_ISDIR(stat.st_mode):
        return None
    return stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_ctime_ns


def _list_directory(directory: str) -> tuple[list[str], list[str], DirectoryIdentity | None]:
    # The root is canonical. Check each directory before listing it and
    # the final component of each image with lstat in describe().
    identity = _directory_identity(directory)
    if identity is None or os.path.realpath(directory) != directory:
        return [], [], None
    children: list[str] = []
    images: list[str] = []
    try:
        with os.scandir(directory) as entries:
            for entry in entries:
                if entry.name.startswith((".", "_")):
                    continue
                try:
                    is_directory = entry.is_dir()
                except OSError:
                    # One unreadable link must not hide the rest of the directory.
                    is_directory = False
                if is_directory:
                    children.append(entry.path)
                elif entry.name.lower().endswith(IMAGE_EXTS):
                    images.append(entry.path)
    except OSError as exc:
        print(f"[lenslet] Warning: skipped unreadable folder during preindex scan: {directory}: {exc}")
    return children, images, identity


def _image_paths(root: Path, directories: dict[str, DirectoryIdentity]) -> Iterator[str]:
    # Read sibling directories together, even when the root itself is sparse.
    level = [str(root)]
    while level:
        following: list[str] = []
        results = map_local_io(_list_directory, level, batch_size=1)
        for directory, (children, images, identity) in zip(level, results, strict=True):
            if identity is not None:
                directories[directory] = identity
            following.extend(children)
            yield from images
        level = following


def scan_local_images(root: Path) -> tuple[list[LocalImageEntry], ScannedFiles]:
    root = root.resolve()
    prefix = str(root).rstrip(os.sep) + os.sep

    def describe(path: str) -> LocalImageEntry | None:
        rel_path = normalize_item_path(path.removeprefix(prefix))
        try:
            stat = os.stat(path, follow_symlinks=False)
            canonical_path = path if S_ISREG(stat.st_mode) else None
            if S_ISLNK(stat.st_mode):
                stat = os.stat(path)
        except OSError as exc:
            print(f"[lenslet] Warning: skipped unreadable image during preindex scan: {path}: {exc}")
            return None
        abs_path = Path(path)

        # A replacement may preserve length and mtime but change the photo's orientation.
        identity = local_image_identity(rel_path, stat)
        return LocalImageEntry(
            rel_path=rel_path,
            abs_path=abs_path,
            name=abs_path.name,
            size=stat.st_size,
            mtime=stat.st_mtime,
            fingerprint=hashlib.sha256(identity.encode("utf-8")).digest(),
            canonical_path=canonical_path,
        )

    directories: dict[str, DirectoryIdentity] = {}
    entries = [item for item in map_local_io(describe, _image_paths(root, directories)) if item is not None]
    entries.sort(key=lambda entry: entry.rel_path)
    files = {e.fingerprint: e.canonical_path for e in entries if e.canonical_path is not None}
    return entries, ScannedFiles(directories, files)


def compute_signature(root: Path, entries: Iterable[LocalImageEntry]) -> str:
    digest = hashlib.sha256()
    digest.update(str(root.resolve()).encode("utf-8"))
    for entry in entries:
        digest.update(entry.fingerprint)
    return digest.hexdigest()


def _previous_dimensions(paths: PreindexPaths) -> dict[bytes, tuple[int, int]]:
    """A changed gallery can still reuse sizes of individually unchanged files."""
    try:
        with pq.ParquetFile(paths.parquet_path) as source:
            data = source.read(columns=[_FINGERPRINT, "width", "height"]).to_pydict()
        return {
            key: (w, h)
            for key, w, h in zip(data[_FINGERPRINT], data["width"], data["height"], strict=True)
            if isinstance(key, bytes) and isinstance(w, int) and isinstance(h, int) and w > 0 and h > 0
        }
    except (pa.ArrowException, OSError, KeyError, TypeError, ValueError):
        # The old index does not match this scan. It is optional for a rebuild.
        return {}


def build_preindex_rows(
    entries: list[LocalImageEntry],
    *,
    progress: ProgressBar,
    dimensions: dict[bytes, tuple[int, int]],
) -> PreindexBuildResult:
    rows: list[PreindexRow | None] = [None] * len(entries)
    missing: list[int] = []
    for i, entry in enumerate(entries):
        previous = dimensions.get(entry.fingerprint)
        if previous is None:
            missing.append(i)
        else:
            rows[i] = _preindex_row(entry, *previous)

    # Sample only actual reads for the adaptive I/O pool. Unchanged rows can
    # otherwise make a long run of new photos look like memory-only work.
    total = len(missing)
    progress.update(0, total, "preindex")
    skipped: list[PreindexSkippedImage] = []
    results = map_local_io(_entry_to_row, (entries[i] for i in missing))
    for done, (i, result) in enumerate(zip(missing, results, strict=True), 1):
        if isinstance(result, PreindexSkippedImage):
            skipped.append(result)
        else:
            rows[i] = result
        progress.update(done, total, "preindex")
    return PreindexBuildResult(rows=[r for r in rows if r is not None], skipped=tuple(skipped))


def write_preindex(rows: list[PreindexRow], paths: PreindexPaths) -> str:
    paths.root.mkdir(parents=True, exist_ok=True)
    table = pa.Table.from_pylist(rows)
    atomic_write_path(
        paths.parquet_path,
        lambda tmp_path: pq.write_table(table, str(tmp_path)),
        suffix=".parquet.tmp",
    )
    return "parquet"


def write_preindex_meta(
    meta_path: Path,
    *,
    signature: str,
    image_count: int,
    fmt: str,
    root: Path,
    skipped_images: tuple[PreindexSkippedImage, ...] = (),
) -> None:
    payload: PreindexMeta = {
        "version": PREINDEX_SCHEMA_VERSION,
        "signature": signature,
        "image_count": int(image_count),
        "format": fmt,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "root": str(root.resolve()),
        "columns": list(PREINDEX_COLUMNS),
        "skipped_image_count": len(skipped_images),
        "skipped_image_examples": [
            {"path": skipped.path, "reason": skipped.reason}
            for skipped in skipped_images[:PREINDEX_SKIP_EXAMPLE_LIMIT]
        ],
    }
    atomic_write_json(meta_path, payload, indent=2, sort_keys=True)


def load_preindex_meta(path: Path) -> PreindexMeta | None:
    if not path.exists():
        return None
    try:
        raw = path.read_text(encoding="utf-8")
        data = json.loads(raw)
        if not isinstance(data, dict):
            return None
        version = int(data.get("version", 0))
    except _PREINDEX_META_READ_ERRORS:
        return None
    if version != PREINDEX_SCHEMA_VERSION:
        return None
    return data


def load_preindex_table(
    paths: PreindexPaths,
    *,
    scanned_files: ScannedFiles | None = None,
) -> tuple[object, tuple[str | None, ...] | None]:
    meta = load_preindex_meta(paths.meta_path)
    fmt = str(meta.get("format")) if meta else ""
    if paths.json_path.is_file() and (fmt == "json" or not paths.parquet_path.is_file()):
        return _load_json_rows(paths.json_path), None
    if not paths.parquet_path.is_file():
        raise FileNotFoundError("preindex table missing")

    table = load_parquet_table(str(paths.parquet_path))
    if not set(PREINDEX_COLUMNS).issubset(table.column_names):
        raise ValueError("preindex is missing required columns")
    # A cache cannot vouch for a source path. Only pair the exact file from
    # this scan with its own row, independent of skips or output ordering.
    current = None
    if scanned_files is not None and _FINGERPRINT in table.column_names and scanned_files.unchanged():
        current = tuple(
            scanned_files.files.get(key) if isinstance(key, bytes) else None
            for key in table[_FINGERPRINT].to_pylist()
        )
    return table.select(PREINDEX_COLUMNS), current


def _load_json_rows(path: Path) -> list[PreindexRow]:
    raw = path.read_text(encoding="utf-8")
    data = json.loads(raw)
    if not isinstance(data, list):
        raise ValueError("preindex json must be a list of row objects")
    if not all(isinstance(row, dict) for row in data):
        raise ValueError("preindex json rows must be objects")
    return [dict(row) for row in data]


def _entry_to_row(entry: LocalImageEntry) -> PreindexRow | PreindexSkippedImage:
    dimensions, reason = _probe_dimensions(entry.abs_path)
    if dimensions is None:
        return PreindexSkippedImage(
            path=entry.rel_path,
            reason=reason or "could not read image dimensions",
        )
    width, height = dimensions
    if width <= 0 or height <= 0:
        return PreindexSkippedImage(
            path=entry.rel_path,
            reason="could not read image dimensions",
        )
    return _preindex_row(entry, width, height)


def _preindex_row(entry: LocalImageEntry, width: int, height: int) -> PreindexRow:
    return {
        _FINGERPRINT: entry.fingerprint,
        PREINDEX_PATH_COLUMN: entry.rel_path,
        PREINDEX_SOURCE_COLUMN: entry.rel_path,
        "name": entry.name,
        "mime": guess_mime(entry.name),
        "width": int(width),
        "height": int(height),
        "size": int(entry.size),
        "mtime": float(entry.mtime),
    }


def _probe_dimensions(path: Path) -> tuple[tuple[int, int] | None, str | None]:
    fast_error: str | None = None
    try:
        dims = read_dimensions_fast(str(path))
    except _IMAGE_PROBE_ERRORS as exc:
        fast_error = _format_probe_error(exc)
    else:
        if dims and dims[0] > 0 and dims[1] > 0:
            return dims, None
    try:
        with Image.open(path) as im:
            w, h = image_display_dimensions(im)
            if w > 0 and h > 0:
                return (int(w), int(h)), None
    except _IMAGE_PROBE_ERRORS as exc:
        return None, _format_probe_error(exc) or fast_error
    return None, fast_error or "could not read image dimensions"


def _format_probe_error(exc: BaseException) -> str:
    detail = str(exc).strip()
    return detail or exc.__class__.__name__


def _meta_signature_matches(meta: PreindexMeta, signature: str) -> bool:
    return str(meta.get("signature", "")) == signature


def _preindex_payload_exists(paths: PreindexPaths, meta: PreindexMeta) -> bool:
    fmt = str(meta.get("format", "parquet"))
    if fmt == "json":
        return paths.json_path.is_file()
    if fmt == "parquet":
        return paths.parquet_path.is_file()
    return paths.parquet_path.is_file() or paths.json_path.is_file()


def _preindex_skips_from_meta(meta: PreindexMeta) -> tuple[int, tuple[PreindexSkippedImage, ...]]:
    try:
        skipped_image_count = int(meta.get("skipped_image_count", 0))
    except (TypeError, ValueError):
        skipped_image_count = 0
    examples: list[PreindexSkippedImage] = []
    raw_examples = meta.get("skipped_image_examples", [])
    if isinstance(raw_examples, list):
        for raw in raw_examples[:PREINDEX_SKIP_EXAMPLE_LIMIT]:
            if not isinstance(raw, dict):
                continue
            path = str(raw.get("path", "")).strip()
            if not path:
                continue
            reason = str(raw.get("reason", "")).strip()
            examples.append(PreindexSkippedImage(path=path, reason=reason))
    return max(0, skipped_image_count), tuple(examples)


def _print_preindex_skip_summary(
    skipped_image_count: int,
    skipped_image_examples: tuple[PreindexSkippedImage, ...],
) -> None:
    if skipped_image_count <= 0:
        return
    examples = skipped_image_examples[:PREINDEX_SKIP_EXAMPLE_LIMIT]
    print(f"[lenslet] Preindex skipped {skipped_image_count} unreadable/corrupt image(s).")
    for skipped in examples:
        detail = f": {skipped.reason}" if skipped.reason else ""
        print(f"[lenslet]   - {skipped.path}{detail}")
    remaining = skipped_image_count - len(examples)
    if remaining > 0:
        print(f"[lenslet]   ... {remaining} more")


def _resolve_preindex_workspace(root: Path, workspace: Workspace, signature: str) -> Workspace:
    if workspace.can_write:
        workspace.ensure()
        return workspace

    temp_root = Workspace.temp_root() / signature
    temp_workspace = Workspace(root=temp_root, can_write=True, is_temp=True)
    temp_workspace.ensure()
    return temp_workspace
