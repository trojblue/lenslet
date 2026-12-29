from __future__ import annotations

import json
import re
import shlex
import subprocess
import sys
import tomllib
from collections.abc import Iterator
from pathlib import Path

from packaging.requirements import Requirement

from lenslet.web.models import EmbeddingSearchRequest


REPO_ROOT = Path(__file__).resolve().parents[2]
CLI_GUIDE = REPO_ROOT / "docs" / "cli.md"
TREE_ENTRY_RE = re.compile(r"^(?P<prefix>(?:│   |\s{4})*)(?:├──|└──) (?P<name>[^#]+)")
AGENTS_BROWSER_SMOKE_MODULES = (
    "scripts.browser.gui_smoke.acceptance",
    "scripts.browser.large_tree.smoke",
)


def _active_docs() -> list[Path]:
    return [
        REPO_ROOT / "README.md",
        REPO_ROOT / "DEVELOPMENT.md",
        REPO_ROOT / "QUICKSTART_API.md",
        *sorted((REPO_ROOT / "docs").glob("*.md")),
    ]


def _documented_test_files(path: Path) -> Iterator[str]:
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.lstrip().startswith(("pytest ", "npm run test ")):
            continue
        for token in shlex.split(line):
            if token.startswith("tests/") and token.endswith(".py"):
                yield token
            elif token.startswith(("frontend/", "src/")) and token.endswith((".ts", ".tsx")):
                yield token if token.startswith("frontend/") else f"frontend/{token}"


def _development_project_tree_paths() -> list[tuple[str, Path, bool]]:
    text = (REPO_ROOT / "DEVELOPMENT.md").read_text(encoding="utf-8")
    section = text.split("## Project Structure", maxsplit=1)[1]
    tree_block = section.split("```", maxsplit=2)[1]
    stack: list[str] = []
    paths: list[tuple[str, Path, bool]] = []

    for raw_line in tree_block.splitlines():
        match = TREE_ENTRY_RE.match(raw_line)
        if match is None:
            continue
        depth = len(match.group("prefix")) // 4
        raw_name = match.group("name").strip()
        is_dir = raw_name.endswith("/")
        name = raw_name.rstrip("/")
        stack = stack[:depth]
        parts = [*stack, name]
        paths.append(("/".join(parts), REPO_ROOT.joinpath(*parts), is_dir))
        stack = parts

    return paths


def test_active_docs_acceptance_matrix_references_existing_test_files() -> None:
    paths = {path for doc in _active_docs() for path in _documented_test_files(doc)}
    assert paths
    assert not [path for path in sorted(paths) if not (REPO_ROOT / path).is_file()]


def test_agents_browser_smoke_commands_use_module_entrypoints() -> None:
    agents = (REPO_ROOT / "AGENTS.md").read_text(encoding="utf-8")
    for module in AGENTS_BROWSER_SMOKE_MODULES:
        assert f"python {module.replace('.', '/')}.py" not in agents
        assert f"python -m {module}" in agents
        completed = subprocess.run(
            [sys.executable, "-m", module, "--help"],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        assert completed.returncode == 0, completed.stderr or completed.stdout


def test_development_project_tree_references_existing_paths() -> None:
    missing = [
        documented_path
        for documented_path, path, is_dir in _development_project_tree_paths()
        if not (path.is_dir() if is_dir else path.is_file())
    ]
    assert missing == []


def test_root_docs_do_not_reference_removed_backend_modules() -> None:
    docs = "\n".join(path.read_text(encoding="utf-8") for path in _active_docs())

    modules = set(re.findall(r"\bsrc/lenslet/[\w/.-]+\.py\b", docs))
    assert modules
    assert not [name for name in sorted(modules) if not (REPO_ROOT / name).is_file()]
    retired = (
        "legacy_recursive", "legacyRecursive", "page_size", "_file_response", "_thumb_response_async",
        "server_runtime.py", "server_sync.py", "table_facade.py", "table_paths.py",
        "table_media.py", "table_index_assembly.py",
    )
    assert not [name for name in retired if name in docs]


def test_documented_optional_extras_match_runtime_install_messages() -> None:
    with (REPO_ROOT / "pyproject.toml").open("rb") as stream:
        extras = tomllib.load(stream)["project"]["optional-dependencies"]
    guide = CLI_GUIDE.read_text(encoding="utf-8")
    quickstart = (REPO_ROOT / "QUICKSTART_API.md").read_text(encoding="utf-8")
    hf_table = (REPO_ROOT / "src" / "lenslet" / "cli" / "hf_table.py").read_text(encoding="utf-8")
    embedder = (REPO_ROOT / "src" / "lenslet" / "embeddings" / "embedder.py").read_text(
        encoding="utf-8"
    )

    def packages(extra: str) -> set[str]:
        return {Requirement(spec).name for spec in extras[extra]}

    assert packages("s3") == {"boto3"}
    assert packages("remote") == {"boto3", "huggingface-hub"}
    assert set(extras["s3"]) <= set(extras["remote"])
    assert {"torch", "torchvision"} <= packages("embed")

    assert 'pip install "lenslet[remote]"' in guide
    assert 'pip install "lenslet[remote]"' in quickstart
    assert 'pip install "lenslet[remote]"' in hf_table
    assert 'pip install "lenslet[embed]"' in guide
    assert 'pip install "lenslet[embed]"' in embedder


def test_cli_guide_embedding_search_example_matches_request_contract() -> None:
    guide = CLI_GUIDE.read_text(encoding="utf-8")
    section = guide.split("### Search by API", maxsplit=1)[1].split("\n## ", maxsplit=1)[0]
    raw_payload = re.search(r"-d '([^']+)'", section)
    vector_request = re.search(r"request = (\{[^\n]+\})", section)

    assert raw_payload is not None
    assert vector_request is not None
    assert "query_path" not in section
    assert "query_vector_b64" not in section
    assert "query.vector_b64" in section

    payload = json.loads(raw_payload.group(1))
    request = EmbeddingSearchRequest.model_validate(payload)
    assert request.query.kind == "path"

    assert '"kind": "vector"' in vector_request.group(1)
    assert '"vector_b64": payload' in vector_request.group(1)
    vector_request_model = EmbeddingSearchRequest.model_validate(
        {"embedding": "clip", "query": {"kind": "vector", "vector_b64": "AAAA"}}
    )
    assert vector_request_model.query.kind == "vector"


def test_quickstart_uses_current_launch_options_api() -> None:
    quickstart = (REPO_ROOT / "QUICKSTART_API.md").read_text(encoding="utf-8")

    assert "lenslet.LaunchOptions(" in quickstart
    assert "lenslet.launch(datasets, blocking=" not in quickstart
    assert "lenslet.launch(datasets, port=" not in quickstart


def test_development_documents_browser_harness_churn_gate() -> None:
    development = (REPO_ROOT / "DEVELOPMENT.md").read_text(encoding="utf-8")

    assert "Browser Harness Change Gate" in development
    assert "scripts/browser/" in development
    assert "root cause" in development
    assert "expected open-issue reduction" in development
    assert "helper-only churn" in development


def test_development_documents_skip_debt_gate() -> None:
    development = (REPO_ROOT / "DEVELOPMENT.md").read_text(encoding="utf-8")

    assert "Skip Debt Gate" in development
    assert "permanent skip" in development
    assert "wontfix" in development
    assert "desloppify plan queue --include-skipped" in development
    assert "distort prioritization" in development


def test_guide_links_and_pypi_readme_assets_resolve() -> None:
    # PyPI renders the README outside the checkout. Resolve its public links
    # against this tree so the test also works before new guides reach main.
    readme = REPO_ROOT / "README.md"
    guides = [readme, REPO_ROOT / "QUICKSTART_API.md", CLI_GUIDE, REPO_ROOT / "docs/review.md"]
    for doc in guides:
        for target in re.findall(r"\[[^\]]*\]\(([^)]+)\)", doc.read_text(encoding="utf-8")):
            path = target.split("#", 1)[0]
            if not path:
                continue
            if doc == readme:
                assert path.startswith("https://"), target
            local = path.removeprefix("https://github.com/trojblue/lenslet/blob/main/")
            local = local.removeprefix("https://raw.githubusercontent.com/trojblue/lenslet/main/")
            if local.startswith(("http://", "https://")):
                continue
            base = REPO_ROOT if local != path else doc.parent
            assert (base / local).exists(), f"{doc.name}: {target}"
