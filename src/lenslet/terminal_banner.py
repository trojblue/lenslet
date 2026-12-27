"""Terminal banner formatting helpers."""

from __future__ import annotations

import ipaddress
import unicodedata
from urllib.parse import urlsplit

BANNER_INNER_WIDTH = 49
BANNER_VALUE_WIDTH = 35

_VERTICAL = "\u2502"
_LABEL_WIDTH = BANNER_INNER_WIDTH - BANNER_VALUE_WIDTH - 1


def terminal_cell_width(text: object) -> int:
    """Return the terminal cell width for banner text."""
    return sum(_cell_width(char) for char in str(text))


def _single_line(text: object) -> str:
    # Filenames can contain newlines, terminal escapes and direction overrides.
    return "".join(c if c.isprintable() or c in "\u200c\u200d" else "\ufffd" for c in str(text))


def _prefix(text: str, width: int) -> str:
    for index, char in enumerate(text):
        width -= _cell_width(char)
        if width < 0:
            return text[:index]
    return text


def _suffix(text: str, width: int) -> str:
    tail = _prefix(text[::-1], width)[::-1]
    # Discard combining marks whose base was clipped.
    for index, char in enumerate(tail):
        if _cell_width(char):
            return tail[index:]
    return ""


def _abbreviate(text: str, width: int) -> str:
    # Keep complete trailing path components, including Windows separators.
    text = text.rstrip("/\\")
    tail = _suffix(text, width - 1)
    for index, char in enumerate(tail):
        if char in "/\\" and tail[index + 1] not in "/\\":
            return "…" + tail[index:]
    # For a single long name, preserve both the start and the extension.
    name = text.rsplit("/", 1)[-1].rsplit("\\", 1)[-1]
    if terminal_cell_width(name) < width:
        return "…" + name
    start = _prefix(name, (width - 1) // 2)
    end = _suffix(name, width - 1 - terminal_cell_width(start))
    return start + "…" + end


def fit_terminal_text(text: object, width: int) -> str:
    """Abbreviate and pad text to exactly ``width`` terminal cells."""
    if width <= 0:
        return ""
    value = _single_line(text)
    if terminal_cell_width(value) > width:
        value = _abbreviate(value, width)
    return value + " " * (width - terminal_cell_width(value))


def _display_target(value: str) -> str:
    # Showing the end of a signed URL must not expose its credentials.
    if "://" not in value:
        return value
    try:
        uri = urlsplit(value)
    except ValueError:
        return "[remote target]"
    if len(uri.scheme) < 2:  # Plain paths, including Windows drive letters.
        return value
    if not uri.netloc:
        return "[remote target]"
    return uri._replace(netloc=uri.netloc.rsplit("@", 1)[-1], query="", fragment="").geturl()


def banner_row(label: str, value: object) -> str:
    """Format a fixed-width key/value banner row."""
    if label == "Target:":
        value = _display_target(str(value))
    label_text = "  " + fit_terminal_text(label, _LABEL_WIDTH - 2)
    return f"{_VERTICAL}{label_text}{fit_terminal_text(value, BANNER_VALUE_WIDTH)} {_VERTICAL}"


def server_banner(
    host: str,
    port: int,
    *,
    repeat_url: bool = False,
    remote_writes: bool = False,
) -> tuple[str, str]:
    """Return a browser-ready server row and any guidance below the banner."""
    literal = _single_line(host.strip().strip("[]")) or "0.0.0.0"
    try:
        address = ipaddress.ip_address(literal)
    except ValueError:
        address = None
    wildcard = address is not None and address.is_unspecified
    if wildcard:
        literal = "::1" if ":" in literal else "127.0.0.1"
    url_host = f"[{literal}]" if ":" in literal else literal
    url = f"http://{url_host}:{port}"

    # Never offer a truncated address as a link.
    fits = terminal_cell_width(url) <= BANNER_VALUE_WIDTH
    row = banner_row("Server:", url if fits else f"Port {port}")
    notes = []
    if repeat_url:
        notes.append(f"Gallery running at: {url}")
    elif not fits:
        notes.append(f"Open {url}")
    if wildcard:
        notes.append(f"On other devices, use this computer's network address and port {port}.")
        if not remote_writes:
            notes.append("Remote browsers have read-only access.")
    footer = "\n".join(notes)
    return row, f"\n{footer}\n" if footer else ""


def _cell_width(char: str) -> int:
    if unicodedata.combining(char):
        return 0
    if unicodedata.category(char) in {"Cf", "Mn", "Me"}:
        return 0
    return 2 if unicodedata.east_asian_width(char) in {"F", "W"} else 1
