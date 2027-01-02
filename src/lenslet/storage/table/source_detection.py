from __future__ import annotations

import os
import re
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from urllib.parse import urlparse

from ..source.paths import (
    extract_name, is_http_url, is_s3_uri, is_supported_image, resolve_local_source, resolve_local_source_lexical,
)

EXTENSIONLESS_IMAGE_SOURCE_COLUMNS = frozenset({"s3key"})
TABLE_IMAGE_EXTS = (".jpg", ".jpeg", ".png", ".webp")


@dataclass(frozen=True, slots=True)
class SourceColumnScore:
    name: str
    score: float
    total: int
    matches: int = 0
    usable: int = 0
    loadable_ratio: float = 0.0
    image_name_ratio: float = 0.0

    @property
    def rank(self) -> tuple[float, float, float, int]:
        return self.score, self.image_name_ratio, self.loadable_ratio, self.total


_EXACT_SOURCE_NAME_PRIORITIES = {
    "s3key": 115,
    "image_url": 110,
    "image_uri": 110,
    "image_path": 110,
    "image_file": 110,
    "img_url": 108,
    "img_uri": 108,
    "img_path": 108,
    "image": 105,
    "img": 105,
    "media_url": 96,
    "media_uri": 96,
    "media_path": 96,
    "asset_url": 94,
    "asset_uri": 94,
    "asset_path": 94,
    "source": 85,
    "src": 85,
    "local_path": 84,
    "file_path": 84,
    "filepath": 84,
    "path": 80,
    "url": 75,
    "uri": 75,
    "source_url": 65,
    "source_uri": 65,
    "source_path": 65,
}


def table_path_text(value: object) -> str:
    """Preserve literal file and gallery names, trimming only empty cells and remote URIs."""
    if value is None:
        return ""
    if not isinstance(value, str):
        value = os.fspath(value) if isinstance(value, os.PathLike) else str(value)
    trimmed = value.strip()
    if not trimmed or trimmed == value or is_remote_source(trimmed):
        return trimmed
    return value


def normalized_source_text(value: object) -> str | None:
    if not isinstance(value, str):
        if hasattr(value, "as_py"):
            try:
                value = value.as_py()
            except Exception:
                return None
        if isinstance(value, os.PathLike):
            value = os.fspath(value)
        if not isinstance(value, str):
            return None
    return table_path_text(value) or None


def is_remote_source(value: str) -> bool:
    return value.startswith(("s3://", "http://", "https://"))


def source_column_name_priority(name: str) -> int:
    normalized = _normalized_column_name(name)
    exact = _EXACT_SOURCE_NAME_PRIORITIES.get(normalized)
    if exact is not None:
        return exact

    tokens = set(filter(None, normalized.split("_")))
    locator_tokens = {"file", "path", "source", "src", "uri", "url"}
    media_tokens = {"asset", "image", "img", "media", "photo", "picture"}
    if tokens & media_tokens:
        return 90 if tokens & locator_tokens else 70
    if tokens & locator_tokens:
        return 55
    return 0


def score_source_column_values(
    name: str,
    values: Iterable[object],
    *,
    is_loadable_value: Callable[[str], bool],
    loadable_threshold: float,
    sample_size: int | None = None,
    allow_extensionless: Callable[[int, str], bool] | None = None,
) -> SourceColumnScore | None:
    total = 0
    matches = 0
    usable = 0
    image_name_matches = 0
    non_image_name_matches = 0
    for row, raw_value in enumerate(values):
        value = normalized_source_text(raw_value)
        if value is None:
            continue
        total += 1
        filename = extract_name(value)
        supported = is_supported_image(filename, TABLE_IMAGE_EXTS)
        if is_loadable_value(value):
            matches += 1
            if supported or (allow_extensionless is not None and allow_extensionless(row, value)):
                usable += 1
        if supported:
            image_name_matches += 1
        elif os.path.splitext(filename)[1]:
            non_image_name_matches += 1
        if sample_size is not None and total >= sample_size:
            break

    if total == 0:
        return None

    loadable_ratio = matches / total
    if loadable_ratio < loadable_threshold:
        return None

    image_name_ratio = image_name_matches / total
    non_image_name_ratio = non_image_name_matches / total
    name_priority = source_column_name_priority(name)
    score = name_priority + (image_name_ratio * 100.0) - (non_image_name_ratio * 80.0)
    score += loadable_ratio * 10.0
    return SourceColumnScore(
        name=name,
        score=score,
        total=total,
        matches=matches,
        usable=usable,
        loadable_ratio=loadable_ratio,
        image_name_ratio=image_name_ratio,
    )


def best_source_column_name(
    columns: list[str],
    values_for_column: Callable[[str], Iterable[object]],
    *,
    is_loadable_value: Callable[[str], bool],
    loadable_threshold: float,
    sample_size: int | None = None,
) -> str | None:
    best: SourceColumnScore | None = None
    for name in columns:
        score = score_source_column_values(
            name,
            values_for_column(name),
            is_loadable_value=is_loadable_value,
            loadable_threshold=loadable_threshold,
            sample_size=sample_size,
        )
        if score is not None and (best is None or score.rank > best.rank):
            best = score
    return best.name if best is not None else None


def _normalized_column_name(name: str) -> str:
    split_camel = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", str(name))
    return re.sub(r"[^a-z0-9]+", "_", split_camel.lower()).strip("_")


def allows_extensionless_source_image(source: str, scope: str | None) -> bool:
    return scope == "*" or (scope is not None and scope == extensionless_source_scope(source))


def extensionless_source_scope(source: str) -> str | None:
    if is_s3_uri(source):
        parsed = urlparse(source)
        return f"s3://{parsed.netloc.lower()}" if parsed.netloc else None
    if is_http_url(source):
        parsed = urlparse(source)
        if parsed.username or parsed.password or not parsed.hostname:
            return None
        if parsed.port not in {None, 80, 443}:
            return None
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        return f"{parsed.scheme}://{parsed.hostname.lower()}:{port}"
    return "local"


@dataclass(frozen=True, slots=True)
class TableSourcePaths:
    root: str | None
    root_real: str | None
    allow_local: bool
    skip_realpath_validation: bool

    def resolve(self, source: str) -> str:
        return resolve_local_source(
            source,
            root=self.root,
            root_real=self.root_real,
            allow_local=self.allow_local,
        )

    def resolve_lexical(self, source: str) -> str:
        return resolve_local_source_lexical(
            source,
            root=self.root,
            allow_local=self.allow_local,
        )

    def sample(self, value: str) -> str | None:
        if not self.allow_local:
            return None
        try:
            if self.skip_realpath_validation:
                return self.resolve_lexical(value)
            return self.resolve(value)
        except ValueError:
            return None

    def is_loadable(self, value: str) -> bool:
        if is_remote_source(value):
            return True
        if os.path.isabs(value):
            return self.allow_local and os.path.exists(value)
        resolved = self.sample(value) if self.root else None
        return resolved is not None and os.path.exists(resolved)
