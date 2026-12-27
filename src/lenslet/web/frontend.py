"""Static frontend serving helpers for Lenslet web apps."""

from __future__ import annotations

from functools import lru_cache
from html import escape
import json
from pathlib import Path

from fastapi import FastAPI, Response
from fastapi.staticfiles import StaticFiles
from starlette.types import Scope


class NoCacheIndexStaticFiles(StaticFiles):
    """Serve static assets with no-cache for the HTML shell."""

    async def get_response(self, path: str, scope: Scope) -> Response:
        response = await super().get_response(path, scope)
        if response.media_type == "text/html":
            response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
            response.headers["Pragma"] = "no-cache"
            response.headers["Expires"] = "0"
        return response


def frontend_dist_path() -> Path:
    return Path(__file__).resolve().parents[1] / "frontend"


def _gallery_preloads(manifest_path: Path) -> str:
    """Fetch the gallery's static dependencies without executing them before boot."""
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        shell = manifest["index.html"]
        gallery = manifest["src/app/AppShell.tsx"]
        # Vite already includes the entry script and its imports in index.html.
        present = {"index.html", *shell.get("imports", ())}
        scripts = [gallery["file"]]
        scripts.extend(manifest[key]["file"] for key in gallery.get("imports", ()) if key not in present)
        hints = [f'<link rel="modulepreload" crossorigin href="/{escape(path)}">' for path in scripts]
        hints.extend(
            f'<link rel="preload" as="style" crossorigin href="/{escape(path)}">'
            for path in gallery.get("css", ())
        )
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
        app.mount("/", NoCacheIndexStaticFiles(directory=str(frontend_dist), html=True), name="frontend")
