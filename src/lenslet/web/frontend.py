"""Static frontend serving helpers for Lenslet web apps."""

from __future__ import annotations

from collections import deque
from collections.abc import Iterator
from functools import lru_cache
from html import escape
import json
from pathlib import Path
import re
from typing import Any

from fastapi import FastAPI, Response
from fastapi.staticfiles import StaticFiles
from starlette.types import Scope


_VITE_ASSET = re.compile(r"assets/[^/]+-[A-Za-z0-9_-]{8}\.(?:js|css|woff2)")


class FrontendStaticFiles(StaticFiles):
    """Only Vite's content-addressed assets can survive a new build."""

    async def get_response(self, path: str, scope: Scope) -> Response:
        response = await super().get_response(path, scope)
        if response.media_type == "text/html":
            response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
            response.headers["Pragma"] = "no-cache"
            response.headers["Expires"] = "0"
        elif response.status_code in (200, 304) and _VITE_ASSET.fullmatch(Path(path).as_posix()):
            response.headers["Cache-Control"] = "private, max-age=31536000, immutable"
        return response


def frontend_dist_path() -> Path:
    return Path(__file__).resolve().parents[1] / "frontend"


def _static_assets(manifest: dict[str, dict[str, Any]], entry: str) -> Iterator[str]:
    """Vite waits for styles from every static import before running the entry."""
    pending = deque([entry])
    seen: set[str] = set()
    while pending:
        key = pending.popleft()
        if key in seen:
            continue
        seen.add(key)
        chunk = manifest[key]
        yield chunk["file"]
        yield from chunk.get("css", ())
        pending.extend(chunk.get("imports", ()))


def _gallery_preloads(manifest_path: Path) -> str:
    """Fetch the gallery's static dependencies without executing them before boot."""
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        # Vite already includes the main entry and its static imports in the HTML.
        present = set(_static_assets(manifest, "index.html"))
        hints = []
        for path in _static_assets(manifest, "src/app/AppShell.tsx"):
            if path in present or not path.startswith("assets/"):
                continue
            present.add(path)
            if path.endswith((".js", ".mjs")):
                hints.append(f'<link rel="modulepreload" crossorigin href="/{escape(path)}">')
            elif path.endswith(".css"):
                hints.append(f'<link rel="preload" as="style" crossorigin href="/{escape(path)}">')
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        # Hints are optional, including during a build replacing the assets.
        return ""
    return "\n".join(hints) + "\n"


@lru_cache(maxsize=8)
def load_frontend_shell(index_path: str, mtime_ns: int) -> str:
    _ = mtime_ns
    index = Path(index_path)
    shell = index.read_text(encoding="utf-8")
    # Only the gallery route uses this helper. Ranking serves the generic shell.
    hints = _gallery_preloads(index.with_name("manifest.json"))
    return shell.replace("</head>", hints + "</head>", 1)


def mount_frontend(app: FastAPI) -> None:
    frontend_dist = frontend_dist_path()
    if frontend_dist.is_dir():
        app.mount("/", FrontendStaticFiles(directory=str(frontend_dist), html=True), name="frontend")
