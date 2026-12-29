from __future__ import annotations

import os
import posixpath
from collections.abc import Iterable
from dataclasses import dataclass
from os import PathLike
from urllib.parse import urlparse

from ..source.paths import (
    common_prefix_parts,
    extract_remote_name,
    http_host_label,
    is_http_url,
    is_s3_uri,
    normalize_item_path,
    normalize_path,
)


@dataclass(frozen=True)
class DatasetSourcePrefixes:
    local_prefix: str | None
    s3_prefixes: dict[str, str]
    s3_use_bucket: bool
    http_prefixes: dict[str, str]
    http_use_host: bool


def clean_dataset_sources(raw_paths: Iterable[object]) -> list[str]:
    sources: list[str] = []
    for raw in raw_paths:
        if isinstance(raw, PathLike):
            raw = os.fspath(raw)
        if not isinstance(raw, str):
            continue
        source = raw.strip()
        if source:
            sources.append(source)
    return sources


def _remote_prefixes(sources: Iterable[str]) -> dict[str, str]:
    groups: dict[str, list[str]] = {}
    for source in sources:
        parsed = urlparse(source)
        host = parsed.netloc
        path = parsed.path.lstrip("/")
        if not host or not path:
            continue
        parts = [part for part in posixpath.dirname(path).split("/") if part and part != "."]
        common = groups.get(host)
        groups[host] = parts if common is None else common_prefix_parts(common, parts)
    return {host: "/".join(parts) + "/" if parts else "" for host, parts in groups.items()}


def dataset_source_prefixes(paths: list[str]) -> DatasetSourcePrefixes:
    s3 = _remote_prefixes(filter(is_s3_uri, paths))
    http = _remote_prefixes(filter(is_http_url, paths))
    local_dirs = [
        os.path.dirname(os.path.abspath(source))
        for source in paths
        if not is_s3_uri(source) and not is_http_url(source)
    ]
    try:
        local_prefix = os.path.commonpath(local_dirs) if local_dirs else None
    except ValueError:
        local_prefix = None

    return DatasetSourcePrefixes(
        local_prefix=local_prefix,
        s3_prefixes=s3,
        s3_use_bucket=len(s3) > 1,
        http_prefixes=http,
        http_use_host=len(http) > 1,
    )


def dataset_relative_path(source: str, prefixes: DatasetSourcePrefixes) -> str:
    s3 = is_s3_uri(source)
    if s3:
        remote_prefixes, include_host = prefixes.s3_prefixes, prefixes.s3_use_bucket
    elif is_http_url(source):
        remote_prefixes, include_host = prefixes.http_prefixes, prefixes.http_use_host
    else:
        return _local_relative_path(source, prefixes.local_prefix)

    parsed = urlparse(source)
    path = parsed.path.lstrip("/")
    prefix = remote_prefixes.get(parsed.netloc, "")
    trimmed = path.removeprefix(prefix).lstrip("/")
    if include_host and parsed.netloc:
        label = parsed.netloc if s3 else http_host_label(parsed.netloc)
        return posixpath.join(label, trimmed) if trimmed else label
    return trimmed or extract_remote_name(source)


def _local_relative_path(source: str, local_prefix: str | None) -> str:
    resolved = os.path.abspath(source)
    if local_prefix:
        try:
            relative = os.path.relpath(resolved, local_prefix)
        except ValueError:
            return os.path.basename(resolved)
        if not _relative_path_escapes(relative):
            return relative
    return os.path.basename(resolved)


def dataset_logical_relative_path(dataset_name: str, relative_path: str) -> str:
    return normalize_item_path(posixpath.join(dataset_name, relative_path))


def dataset_folder_norm(logical_path: str) -> str:
    return normalize_path(posixpath.dirname(logical_path))


def _relative_path_escapes(relative: str) -> bool:
    return relative == os.pardir or relative.startswith(os.pardir + os.sep)
