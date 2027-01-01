from __future__ import annotations

from collections.abc import Sequence


def normalize_search_path(path: str) -> str:
    """Normalize a logical path token for search scope/path comparisons."""
    return (path or "").replace("\\", "/").strip("/")


def path_in_scope(*, logical_path: str, scope_norm: str) -> bool:
    """Return True when logical_path is within scope_norm (or equal)."""
    logical_norm = normalize_search_path(logical_path)
    if not scope_norm:
        return True
    return logical_norm == scope_norm or logical_norm.startswith(f"{scope_norm}/")


def build_search_haystack(
    *,
    logical_path: str,
    name: str,
    tags: Sequence[str],
    notes: str,
    source: str | None,
    url: str | None,
    include_source_fields: bool,
) -> str:
    """Build one canonical lowercase search haystack."""
    tag_text = " ".join(str(tag) for tag in tags if tag is not None) if tags else ""
    parts = [name, normalize_search_path(logical_path), tag_text, notes]
    if include_source_fields:
        # HTTP sources usually fill both fields with the same long URL.
        if source:
            parts.append(source)
        if url and url != source:
            parts.append(url)
    return " ".join(filter(None, parts)).lower()


def sidecar_source_fields(sidecar: dict[str, object]) -> tuple[str | None, str | None]:
    """Extract optional source-like search fields from sidecar state."""
    source = sidecar.get("source")
    if source is None:
        source = sidecar.get("source_path")

    url = sidecar.get("url")
    if url is None:
        url = sidecar.get("source_url")

    source_text = str(source).strip() if source is not None else ""
    url_text = str(url).strip() if url is not None else ""
    return (source_text or None, url_text or None)
