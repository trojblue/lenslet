"""Run import-contract checks in a fresh interpreter with the local source first."""

import os
import subprocess
import sys
from pathlib import Path
from textwrap import dedent

REPO_ROOT = Path(__file__).resolve().parents[2]


def run_import_probe(script: str, *excluded: str) -> None:
    """Check imports and any transitive submodule loads before other tests can mask them."""
    check = """
for name in sys.argv[1:]:
    loaded = [key for key in sys.modules if key == name or key.startswith(name + ".")]
    assert not loaded, loaded
"""
    env = os.environ.copy()
    paths = [str(REPO_ROOT / "src")]
    if env.get("PYTHONPATH"):
        paths.append(env["PYTHONPATH"])
    env["PYTHONPATH"] = os.pathsep.join(paths)
    result = subprocess.run(
        [sys.executable, "-c", f"import sys\n{dedent(script)}\n{check}", *excluded],
        cwd=REPO_ROOT, env=env, text=True, capture_output=True, timeout=20,
    )
    assert result.returncode == 0, result.stderr + result.stdout
