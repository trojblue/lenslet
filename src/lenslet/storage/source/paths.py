from __future__ import annotations

from collections.abc import Container, Iterable
import os
from pathlib import Path, PurePosixPath
from urllib.parse import urlsplit

_S3_PREFIX = "s3://"
_HTTP_PREFIXES = ("http://", "https://")
_REMOTE_PREFIXES = (_S3_PREFIX, *_HTTP_PREFIXES)


class LocalSourcePathError(ValueError):
    def __init__(self, message: str, *, reason: str) -> None:
        super().__init__(message)
        self.reason = reason


def is_s3_uri(path: str) -> bool:
    return path.startswith(_S3_PREFIX)


def is_http_url(path: str) -> bool:
    return path.startswith(_HTTP_PREFIXES)


def is_supported_image(name: str, image_exts: tuple[str, ...]) -> bool:
    return name.lower().endswith(image_exts)


def extract_remote_name(value: str) -> str:
    cleaned = value.partition("?")[0].partition("#")[0].rstrip("/")
    # An authority without a path has no image filename.
    path = cleaned.partition("://")[2].partition("/")[2]
    return path.rpartition("/")[2]


def extract_name(value: str) -> str:
    if value.startswith(_REMOTE_PREFIXES):
        return extract_remote_name(value)
    return os.path.basename(str(value).rstrip("/\\"))


def normalize_path(path: str) -> str:
    return path.strip("/") if path else ""


def normalize_item_path(path: str) -> str:
    normalized = (path or "").replace("\\", "/").lstrip("/")
    if normalized.startswith("./"):
        normalized = normalized[2:]
    return normalized.strip("/")


def canonical_sidecar_key(path: str) -> str:
    return "/" + (path or "").replace("\\", "/").strip("/")


def dedupe_path(path: str, seen: Container[str], *, next_suffix: dict[str, int] | None = None) -> str:
    if path not in seen:
        return path
    ext = PurePosixPath(path).suffix
    stem = path[: -len(ext)] if ext else path
    index = next_suffix.get(path, 2) if next_suffix is not None else 2
    while f"{stem}-{index}{ext}" in seen:
        index += 1
    if next_suffix is not None:
        next_suffix[path] = index + 1
    return f"{stem}-{index}{ext}"


def _prefix_path_text(raw: object) -> str:
    if not isinstance(raw, str) and isinstance(raw, os.PathLike):
        raw = os.fspath(raw)
    return raw.strip() if isinstance(raw, str) else ""


def _s3_key_parts(raw: object) -> tuple[str, list[str]] | None:
    uri = _prefix_path_text(raw)
    if not uri.startswith(_S3_PREFIX):
        return None
    parsed = urlsplit(uri)
    bucket = parsed.netloc
    parts = [part for part in parsed.path.lstrip("/").split("/") if part]
    if not bucket or not parts:
        return None
    return bucket, parts


def common_prefix_parts(left: list[str], right: list[str]) -> list[str]:
    for index, (a, b) in enumerate(zip(left, right)):
        if a != b:
            return left[:index]
    return left if len(left) <= len(right) else right


def compute_s3_prefixes(values: Iterable[object]) -> tuple[dict[str, str], bool]:
    # Keep only the current common prefix per bucket, even for large tables.
    buckets: dict[str, list[str]] = {}
    for raw in values:
        parsed = _s3_key_parts(raw)
        if parsed is not None:
            bucket, parts = parsed
            common = buckets.get(bucket)
            buckets[bucket] = parts if common is None else common_prefix_parts(common, parts)
    prefixes = {bucket: "/".join(parts) + "/" if parts else "" for bucket, parts in buckets.items()}
    return prefixes, len(prefixes) > 1


def _absolute_local_source(raw: object) -> str | None:
    value = _prefix_path_text(raw)
    absolute = os.path.isabs(value) if os.name == "posix" else Path(value).is_absolute()
    return os.path.normpath(value) if absolute else None


def compute_local_prefix(values: Iterable[object]) -> str | None:
    # Rows often share a handful of folders. The common prefix only needs
    # each unique parent once, irrespective of the number of photographs.
    parents = {os.path.dirname(path) for value in values if (path := _absolute_local_source(value))}
    if not parents:
        return None
    parts = (list(Path(parent).parts) for parent in parents)
    common = next(parts)
    for path in parts:
        common = common_prefix_parts(common, path)
        if not common:
            return None
    prefix = Path(*common)
    # Show the containing folder if any images sit directly inside it.
    if any(Path(parent) == prefix for parent in parents):
        return str(prefix.parent)
    return str(prefix)


def _derive_s3_logical_path(source: str, *, s3_prefixes: dict[str, str], s3_use_bucket: bool) -> str:
    parsed = urlsplit(source)
    bucket = parsed.netloc
    path = parsed.path.lstrip("/")
    prefix = s3_prefixes.get(bucket, "")
    trimmed = path[len(prefix):] if prefix and path.startswith(prefix) else path
    trimmed = trimmed.lstrip("/")
    if s3_use_bucket and bucket:
        return f"{bucket}/{trimmed}" if trimmed else bucket
    return trimmed or PurePosixPath(path).name


def http_host_label(authority: str) -> str:
    """Keep the host and port in gallery links, excluding URL userinfo."""
    return authority.rpartition("@")[2]


def derive_http_logical_path(source: str) -> str:
    # Avoid copying potentially large signatures or query strings.
    end = source.find("?")
    if end < 0:
        end = len(source)
    fragment = source.find("#", 0, end)
    clean = source[:fragment if fragment >= 0 else end]
    _, scheme, rest = clean.partition("://")
    authority, _, path = (rest if scheme else clean).partition("/")
    host = http_host_label(authority)
    path = path.strip("/")
    return f"{host}/{path}" if host and path else host or path


def _relpath_within_prefix(source: str, local_prefix: str | None) -> str | None:
    if not local_prefix:
        return None
    try:
        rel = Path(source).relative_to(local_prefix)
    except ValueError:
        return None
    return rel.as_posix()


def _derive_absolute_local_logical_path(source: str, *, root: str | None, local_prefix: str | None) -> str:
    rel = _relpath_within_prefix(source, local_prefix)
    if rel is not None:
        return rel
    if root:
        try:
            return os.path.relpath(source, root)
        except ValueError:
            return Path(source).name
    return Path(source).name


def derive_logical_path(
    source: str,
    *,
    root: str | None,
    local_prefix: str | None,
    s3_prefixes: dict[str, str],
    s3_use_bucket: bool,
) -> str:
    if is_s3_uri(source):
        return _derive_s3_logical_path(source, s3_prefixes=s3_prefixes, s3_use_bucket=s3_use_bucket)
    if is_http_url(source):
        return derive_http_logical_path(source)

    if Path(source).is_absolute():
        return _derive_absolute_local_logical_path(source, root=root, local_prefix=local_prefix)

    if root:
        return source
    return Path(source).name


def resolve_local_source(
    source: str,
    *,
    root: str | None,
    root_real: str | None,
    allow_local: bool,
) -> str:
    if not allow_local:
        raise ValueError("local sources are disabled")
    if not root:
        return source

    root_abs = os.path.abspath(root)
    candidate = os.path.abspath(os.path.join(root_abs, source))
    try:
        lexical_common = os.path.commonpath([root_abs, candidate])
    except ValueError as exc:
        raise LocalSourcePathError("invalid path", reason="invalid") from exc
    if lexical_common != root_abs:
        raise LocalSourcePathError("path escapes base_dir", reason="outside_root")

    real = os.path.realpath(candidate)
    resolved_root_real = root_real or os.path.realpath(root_abs)
    try:
        common = os.path.commonpath([resolved_root_real, real])
    except ValueError as exc:
        raise LocalSourcePathError("invalid path", reason="invalid") from exc
    if common != resolved_root_real:
        raise LocalSourcePathError("path resolves outside base_dir", reason="resolved_outside_root")
    return real


def resolve_local_source_lexical(
    source: str,
    *,
    root: str | None,
    allow_local: bool,
) -> str:
    """Resolve local source path without symlink canonicalization.

    This is a fast lexical guard: it blocks ``..`` traversal outside ``root``,
    but does not resolve symlinks.
    """
    if not allow_local:
        raise ValueError("local sources are disabled")
    if not root:
        return source

    source_path = Path(source)
    candidate = str(source_path if source_path.is_absolute() else Path(root) / source)
    candidate = os.path.abspath(candidate)
    try:
        common = os.path.commonpath([root, candidate])
    except ValueError as exc:
        raise LocalSourcePathError("invalid path", reason="invalid") from exc
    if common != root:
        raise LocalSourcePathError("path escapes base_dir", reason="outside_root")
    return candidate
