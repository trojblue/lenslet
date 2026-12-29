from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path

from fastapi import FastAPI
import httpx

from lenslet.web.frontend import FrontendStaticFiles, load_frontend_shell


def test_only_built_assets_can_be_reused_across_shell_updates(tmp_path: Path) -> None:
    app = FastAPI()
    app.mount("/", FrontendStaticFiles(directory=tmp_path, html=True))
    (tmp_path / "assets").mkdir()
    versioned = ("assets/main-Azy_32Xx.js", "assets/main-PQ7c4xTb.css", "assets/lenslet-sans-T7-SK0_1.woff2")
    unversioned = ("index.html", "manifest.json", "assets/main.js", "main-PQ7c4xTb.js", "assets/main-short.css")
    for name in (*versioned, *unversioned):
        (tmp_path / name).write_text(name, encoding="utf-8")

    async def run() -> None:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            for name in versioned:
                response = await client.get(f"/{name}")
                assert response.status_code == 200
                expected = "private, max-age=31536000, immutable"
                assert response.headers["cache-control"] == expected
                cached = await client.get(f"/{name}", headers={"If-None-Match": response.headers["etag"]})
                assert cached.status_code == 304
                assert cached.headers["cache-control"] == expected
            for name in ("", *unversioned):
                response = await client.get(f"/{name}")
                assert response.status_code == 200
                assert "immutable" not in response.headers.get("cache-control", "")
                if name in ("", "index.html"):
                    assert "no-store" in response.headers["cache-control"]

    asyncio.run(run())


def test_load_frontend_shell_reloads_when_mtime_changes(tmp_path: Path) -> None:
    index_path = tmp_path / "index.html"
    index_path.write_text("<html>first</html>", encoding="utf-8")
    first_mtime = index_path.stat().st_mtime_ns

    first = load_frontend_shell(str(index_path), first_mtime)

    time.sleep(0.01)
    index_path.write_text("<html>second</html>", encoding="utf-8")
    second_mtime = index_path.stat().st_mtime_ns

    second = load_frontend_shell(str(index_path), second_mtime)

    assert first == "<html>first</html>"
    assert second == "<html>second</html>"


def test_gallery_preloads_its_own_code_once_without_requesting_tools(tmp_path: Path) -> None:
    index = tmp_path / "index.html"
    index.write_text(
        '<head><script type="module" src="/assets/main.js"></script>'
        '<link rel="modulepreload" crossorigin href="/assets/base.js">'
        '<link rel="stylesheet" crossorigin href="/assets/base.css"></head>',
        encoding="utf-8",
    )
    manifest = {
        "index.html": {
            "file": "assets/main.js",
            "imports": ["base"],
            "dynamicImports": ["src/app/AppShell.tsx", "ranking"],
        },
        "base": {"file": "assets/base.js", "css": ["assets/base.css"]},
        "src/app/AppShell.tsx": {
            "file": "assets/gallery.js",
            "imports": ["shared", "index.html"],
            "dynamicImports": ["inspector"],
            "css": ["assets/gallery.css"],
        },
        "shared": {
            "file": "assets/shared.js",
            "imports": ["base", "zoom"],
            "css": ["assets/base.css", "assets/gallery.css"],
        },
        "zoom": {
            "file": "assets/zoom.js",
            "imports": ["shared"],
            "css": ["assets/zoom.css", "assets/zoom.svg", "//other.example/zoom.css"],
        },
        "ranking": {"file": "assets/ranking.js"},
        "inspector": {"file": "assets/inspector.js", "css": ["assets/inspector.css"]},
    }
    (tmp_path / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    head = load_frontend_shell(str(index), index.stat().st_mtime_ns).split("</head>")[0]
    assert head.count('rel="modulepreload"') == 4
    assert head.count('rel="preload" as="style" crossorigin') == 2
    for asset in ("main.js", "base.js", "base.css", "gallery.js", "gallery.css", "shared.js", "zoom.js", "zoom.css"):
        assert head.count(f"/assets/{asset}") == 1
    assert "ranking.js" not in head
    assert "inspector" not in head


def test_incomplete_gallery_manifest_leaves_the_entry_intact(tmp_path: Path) -> None:
    index = tmp_path / "index.html"
    entry = '<head><script type="module" src="/assets/main.js"></script></head>'
    index.write_text(entry, encoding="utf-8")
    manifest = {
        "index.html": {"file": "assets/main.js"},
        "src/app/AppShell.tsx": {"file": "assets/gallery.js", "imports": ["missing"]},
    }
    (tmp_path / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    assert load_frontend_shell(str(index), index.stat().st_mtime_ns) == entry
