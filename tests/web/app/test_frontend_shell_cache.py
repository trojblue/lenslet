from __future__ import annotations

import json
import time
from pathlib import Path

from lenslet.web.frontend import load_frontend_shell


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
    index.write_text('<head><script type="module" src="/assets/main.js"></script></head>', encoding="utf-8")
    manifest = {
        "index.html": {"file": "assets/main.js", "dynamicImports": ["src/app/AppShell.tsx", "ranking"]},
        "src/app/AppShell.tsx": {
            "file": "assets/gallery.js",
            "imports": ["shared", "index.html"],
            "dynamicImports": ["inspector"],
            "css": ["assets/gallery.css"],
        },
        "shared": {"file": "assets/shared.js", "imports": ["index.html"]},
        "ranking": {"file": "assets/ranking.js"},
        "inspector": {"file": "assets/inspector.js"},
    }
    (tmp_path / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    head = load_frontend_shell(str(index), index.stat().st_mtime_ns).split("</head>")[0]
    assert head.count('rel="modulepreload"') == 2
    for asset in ("gallery.js", "gallery.css", "shared.js", "main.js"):
        assert head.count(f"/assets/{asset}") == 1
    assert "ranking.js" not in head
    assert "inspector.js" not in head
