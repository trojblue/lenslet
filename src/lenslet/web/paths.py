from __future__ import annotations


def canonical_path(path: str | None) -> str:
    """Accept a rooted gallery path or a loose path entered by a caller."""
    value = path or ""
    return canonical_item_path(value if value.startswith(("/", "\\")) else value.strip())


def canonical_item_path(path: str) -> str:
    """Storage IDs can be relative, including significant leading whitespace."""
    p = path.replace("\\", "/")
    while "//" in p:
        p = p.replace("//", "/")
    p = "/" + p.lstrip("/")
    if p != "/":
        p = p.rstrip("/")
    return p
