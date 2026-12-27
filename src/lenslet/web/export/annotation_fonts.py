"""Local font selection for comparison labels. Missing glyphs require an installed font."""

from __future__ import annotations

import os
import sys
from functools import lru_cache
from itertools import islice
from pathlib import Path
from xml.etree import ElementTree

from PIL import ImageFont

# Prefer regular system faces. Never look for font files in the gallery or the working directory.
_FONT_NAMES = (
    "dejavusans.ttf", "notosans-regular.ttf", "liberationsans-regular.ttf",
    "arial.ttf", "segoeui.ttf", "arial unicode.ttf", "arialuni.ttf",
    "notosanscjk-regular.ttc", "notosanscjksc-regular.otf", "notosanscjkjp-regular.otf",
    "notosanscjkkr-regular.otf", "notosanscjktc-regular.otf", "notosanscjkhk-regular.otf",
    "notosansarabic-regular.ttf", "notosansdevanagari-regular.ttf", "notosansthai-regular.ttf",
    "wqy-zenhei.ttc", "wqy-microhei.ttc", "simsun.ttc", "msgothic.ttc",
    "pingfang.ttc", "hiragino sans gb.ttc", "applesdgothicneo.ttc",
    "msyh.ttc", "meiryo.ttc", "malgun.ttf",
)


def _font_directories() -> list[Path]:
    if sys.platform == "win32":
        roots = [Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts"]
        if local := os.environ.get("LOCALAPPDATA"):
            roots.append(Path(local) / "Microsoft/Windows/Fonts")
        return roots
    home = Path(os.path.expanduser("~"))
    if sys.platform == "darwin":
        return [Path("/System/Library/Fonts"), Path("/Library/Fonts"), home / "Library/Fonts"]

    user = Path(os.environ.get("XDG_DATA_HOME") or home / ".local/share")
    shared = os.environ.get("XDG_DATA_DIRS") or "/usr/local/share:/usr/share"
    roots = [user / "fonts", home / ".fonts"]
    roots.extend(Path(base) / "fonts" for base in shared.split(":") if base)
    if config := os.environ.get("FONTCONFIG_FILE"):
        try:
            entries = ElementTree.parse(config).findall("dir")
            roots.extend(Path(entry.text.strip()) for entry in entries if entry.text)
        except (OSError, LookupError, ValueError, ElementTree.ParseError):
            pass
    return roots


@lru_cache(maxsize=1)
def _font_files() -> tuple[Path, ...]:
    files: dict[str, Path] = {}
    for root in _font_directories():
        if not root.is_absolute():
            continue
        for folder, children, names in islice(os.walk(root), 256):
            children.sort()
            for name in sorted(names):
                key = name.casefold()
                if key in _FONT_NAMES:
                    files.setdefault(key, Path(folder) / name)
    return tuple(files[name] for name in _FONT_NAMES if name in files)


def annotation_font(label: str, size: int) -> ImageFont.FreeTypeFont:
    """Prefer one face covering the label so wrapping and drawing use identical metrics."""
    required = {char for char in label if not char.isascii() and not char.isspace()}
    best = None
    coverage = 0
    if required:
        for path in _font_files():
            try:
                font = ImageFont.FreeTypeFont(path, size)
                # Pillow draws a missing-glyph box instead of raising for unsupported text.
                missing = bytes(font.getmask("\U0010ffff"))
                supported = sum(bytes(font.getmask(char)) != missing for char in required)
            except (OSError, ValueError):
                continue
            if supported > coverage:
                best, coverage = font, supported
            if coverage == len(required):
                break
    return best or ImageFont.load_default(size=size)
