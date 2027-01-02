from __future__ import annotations

import ast
import re
import tomllib
from pathlib import Path
from typing import get_type_hints

import lenslet.server as server
import lenslet.storage.table as table
import lenslet.web.media as media
from lenslet.storage.base import BrowseAppStorage
from lenslet.web.app.builder import BrowseAppContextInputs
from lenslet.web.app.options import StorageMode
from lenslet.web.app.storage import StorageAppIdentity
from lenslet.web.context import AppContext
from tests.api.import_probe import REPO_ROOT, run_import_probe


SERVER_SYMBOLS = (
    "create_app",
    "create_app_from_datasets",
    "create_app_from_table",
    "create_app_from_storage",
    "HotpathTelemetry",
    "LocalAppOptions",
    "DatasetAppOptions",
    "TableAppOptions",
    "StorageAppOptions",
    "og",
)

MEDIA_SYMBOLS = (
    "file_response",
    "thumb_response_async",
)

TABLE_SYMBOLS = (
    "TableStorage",
    "TableStorageOptions",
    "TableInput",
    "is_table_input",
    "validate_table_input",
    "load_parquet_table",
    "load_parquet_schema",
)

PACKAGE = REPO_ROOT / "src" / "lenslet"
WEB = PACKAGE / "web"
FRONTEND_SRC_ROOT = REPO_ROOT / "frontend" / "src"
FRONTEND_APP_ROOT = (FRONTEND_SRC_ROOT / "app").resolve()
FRONTEND_DOWNSTREAM_ROOTS = (
    FRONTEND_SRC_ROOT / "features",
    FRONTEND_SRC_ROOT / "shared",
)
RANKING_FEATURE_ROOT = FRONTEND_SRC_ROOT / "features" / "ranking"
FRONTEND_API_CLIENT = FRONTEND_SRC_ROOT / "api" / "client.ts"
FILE_MUTATION_CLIENT_METHODS = {
    "uploadFile": "/file",
    "moveFile": "/move",
    "deleteFiles": "/delete",
    "exportIntent": "/export-intent",
}
ALLOWED_RANKING_SHARED_IMPORTS = {
    "../../api/base",
    "../../lib/cssVars",
    "../../lib/fetcher",
    "../../lib/imageTransform",
    "../../lib/paths",
    "../../shared/hooks/useDelayedVisibility",
    "../../shared/hooks/useImageGestures",
    "../../../shared/hooks/useUnsavedChangesWarning",
    "../../shared/hooks/useModalDialog",
    "../../shared/hooks/useZoomPan",
    "../../shared/ui/BootShell",
    "../../shared/ui/Brand",
    "../../shared/ui/FilenameText",
    "../../shared/ui/FitImageButton",
    "../../shared/ui/MediaControls",
    "../../shared/ui/MediaFilename",
    "../../shared/ui/ThumbnailImage",
    "../../shared/ui/lazySurface",
}
ALLOWED_RANKING_BARE_IMPORTS = {
    "@dnd-kit/core",
    "@dnd-kit/sortable",
    "@dnd-kit/utilities",
    "lucide-react",
    "react",
    "vitest",
}
IMPORT_SPECIFIER_PATTERN = re.compile(
    r"""^\s*[\w{}\s,*]*\sfrom\s+["'](?P<from>[^"']+)["']|^\s*import\s+["'](?P<side>[^"']+)["']""",
    re.MULTILINE,
)
DYNAMIC_IMPORT_PATTERN = re.compile(
    r"""import\(\s*["'](?P<dynamic>[^"']+)["']\s*\)"""
)


def _iter_import_specifiers(file_path: Path) -> list[str]:
    text = file_path.read_text(encoding="utf-8")
    static = [source or side for source, side in IMPORT_SPECIFIER_PATTERN.findall(text)]
    return static + DYNAMIC_IMPORT_PATTERN.findall(text)


def _is_ranking_test_file(file_path: Path) -> bool:
    return "__tests__" in file_path.parts or file_path.name.endswith((".test.ts", ".test.tsx"))


def _iter_frontend_source_files(root: Path) -> list[Path]:
    return sorted(path for path in root.rglob("*") if path.suffix in {".ts", ".tsx"})


def _route_methods(app: object) -> set[tuple[str, str]]:
    route_methods: set[tuple[str, str]] = set()
    for route in getattr(app, "routes", []):
        path = getattr(route, "path", None)
        methods = getattr(route, "methods", None)
        if path and methods:
            route_methods.update((method, path) for method in methods)
    return route_methods


def test_server_import_contract_symbols() -> None:
    for symbol in SERVER_SYMBOLS:
        assert hasattr(server, symbol), f"missing lenslet.server import-contract symbol: {symbol}"
    assert hasattr(server.og, "subtree_image_count"), "missing lenslet.server.og.subtree_image_count"


def test_server_facade_import_does_not_load_optional_rendering_stack() -> None:
    run_import_probe(
        """
        import lenslet.server as server
        assert callable(server.create_app) and server.og
        """,
        "PIL", "lenslet.web.og.rendering", "lenslet.web.app.local",
        "lenslet.storage.local.preindex", "lenslet.storage.table.storage",
    )


def test_workspace_and_cli_information_load_without_a_server() -> None:
    run_import_probe(
        """
        import lenslet
        from lenslet.workspace import Workspace
        from lenslet.cli.main import main

        assert Workspace.for_dataset(None, can_write=False).load_views()["views"] == []
        for args in (["--help"], ["--version"], ["rank", "--help"]):
            try:
                main(args)
            except SystemExit as exc:
                assert exc.code == 0
            else:
                raise AssertionError(args)
        """,
        "lenslet.api", "lenslet.server", "lenslet.web", "lenslet.ranking.app",
        "fastapi", "uvicorn", "pyarrow", "PIL",
    )


def test_programmatic_api_import_promotes_server_dependencies_without_rendering_stack() -> None:
    run_import_probe(
        """
        import lenslet
        assert set(lenslet.__all__) <= set(dir(lenslet))
        from lenslet import LaunchOptions, TableLaunchOptions, launch, launch_table
        import lenslet.api as api
        assert LaunchOptions is api.LaunchOptions and TableLaunchOptions is api.TableLaunchOptions
        assert launch is api.launch and launch_table is api.launch_table
        assert callable(api.launch) and callable(api.launch_table)
        assert "lenslet.server" in sys.modules
        """,
        "PIL", "lenslet.web.og.rendering",
    )


def test_optional_dependency_boundary_modules_import_without_heavy_runtime_imports() -> None:
    run_import_probe(
        """
        from lenslet.embeddings import cache, detect, index, io
        from lenslet.storage.table import launch, launch_sources
        from lenslet.storage.source import media
        from lenslet.ranking import persistence
        """,
        "numpy", "faiss", "pyarrow", "boto3",
    )


def test_create_app_from_storage_advertises_full_browse_app_contract() -> None:
    hints = get_type_hints(server.create_app_from_storage)

    assert hints["storage"] is BrowseAppStorage


def test_table_import_contract_symbols() -> None:
    for symbol in TABLE_SYMBOLS:
        assert hasattr(table, symbol), f"missing lenslet.storage.table import-contract symbol: {symbol}"


def test_public_init_uses_future_annotations() -> None:
    init_text = (PACKAGE / "__init__.py").read_text(encoding="utf-8")
    assert "from __future__ import annotations" in init_text


def test_storage_mode_contexts_use_literal_alias() -> None:
    assert get_type_hints(AppContext)["storage_mode"] == StorageMode
    assert get_type_hints(BrowseAppContextInputs)["storage_mode"] == StorageMode
    assert get_type_hints(StorageAppIdentity)["mode"] == StorageMode


def test_media_import_contract_symbols() -> None:
    for symbol in MEDIA_SYMBOLS:
        assert hasattr(media, symbol), f"missing lenslet.web.media import-contract symbol: {symbol}"


def test_ranking_frontend_import_contract() -> None:
    feature_root = RANKING_FEATURE_ROOT.resolve()
    ranking_files = _iter_frontend_source_files(RANKING_FEATURE_ROOT)
    assert ranking_files, "expected ranking frontend sources to exist for import contract check"

    violations: list[str] = []
    for source_file in ranking_files:
        is_test_file = _is_ranking_test_file(source_file)
        for specifier in _iter_import_specifiers(source_file):
            if specifier in ALLOWED_RANKING_SHARED_IMPORTS:
                continue
            edge = f"{source_file.relative_to(REPO_ROOT)} -> {specifier}"
            if specifier.startswith("."):
                resolved = (source_file.parent / specifier).resolve()
                if not resolved.is_relative_to(feature_root):
                    violations.append(f"{edge} resolves outside ranking feature")
            elif specifier == "vitest":
                if not is_test_file:
                    violations.append(f"{edge} import is only allowed in ranking test files")
            elif specifier not in ALLOWED_RANKING_BARE_IMPORTS:
                violations.append(f"{edge} not in ranking import allowlist")

    assert not violations, "ranking import contract violations:\n" + "\n".join(sorted(violations))


def test_frontend_features_and_shared_do_not_import_app_layer() -> None:
    violations: list[str] = []
    for root in FRONTEND_DOWNSTREAM_ROOTS:
        assert root.exists(), f"expected frontend source root to exist: {root.relative_to(REPO_ROOT)}"
        for source_file in _iter_frontend_source_files(root):
            for specifier in _iter_import_specifiers(source_file):
                edge = f"{source_file.relative_to(REPO_ROOT)} -> {specifier}"
                if specifier.startswith("."):
                    resolved = (source_file.parent / specifier).resolve()
                    if resolved.is_relative_to(FRONTEND_APP_ROOT):
                        violations.append(f"{edge} resolves into app layer")
                elif specifier == "app" or specifier.startswith("app/"):
                    violations.append(f"{edge} imports app layer")

    assert not violations, "frontend downstream import-contract violations:\n" + "\n".join(
        sorted(violations)
    )


def test_frontend_client_does_not_advertise_unregistered_file_mutations(tmp_path: Path) -> None:
    client_text = FRONTEND_API_CLIENT.read_text(encoding="utf-8")
    route_methods = _route_methods(server.create_app(str(tmp_path)))

    assert ("GET", "/file") in route_methods
    assert ("POST", "/export-comparison") in route_methods

    violations: list[str] = []
    for method_name, route_path in FILE_MUTATION_CLIENT_METHODS.items():
        if ("POST", route_path) in route_methods:
            continue
        if method_name in client_text:
            violations.append(f"{method_name} advertises missing POST {route_path}")
        route_literal_tokens = (
            f"`${{BASE}}{route_path}`",
            f"'{route_path}'",
            f'"{route_path}"',
        )
        if any(token in client_text for token in route_literal_tokens):
            violations.append(f"frontend client references missing POST {route_path}")

    assert not violations, "frontend/backend file mutation route drift:\n" + "\n".join(violations)


def test_routes_do_not_import_the_server_facade() -> None:
    routes = sorted((WEB / "routes").glob("*.py"))
    assert routes
    for path in routes:
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Import):
                assert all(alias.name != "lenslet.server" for alias in node.names), path
            elif isinstance(node, ast.ImportFrom):
                assert node.module not in {"lenslet.server", "server"}, path
                if node.module in {"lenslet", None}:
                    assert all(alias.name != "server" for alias in node.names), path


def test_runtime_modules_do_not_shadow_packages_or_duplicate_entrypoints() -> None:
    collisions = [init.parent.with_suffix(".py") for init in PACKAGE.rglob("__init__.py")]
    assert not [module for module in collisions if module.exists()]
    for pattern in ("server_*.py", "cli_*.py", "preindex.py"):
        assert not list(PACKAGE.glob(pattern))


def test_presence_prune_runtime_dependency_is_injected_from_app_assembly() -> None:
    presence_runtime = (WEB / "presence_runtime.py").read_text(encoding="utf-8")
    app_builder = (WEB / "app" / "builder.py").read_text(encoding="utf-8")
    runtime = (WEB / "runtime.py").read_text(encoding="utf-8")

    assert "from .context import" not in presence_runtime
    assert "get_app_context" not in presence_runtime
    assert "install_presence_prune_loop(" in app_builder
    assert "get_app_runtime(app)" in app_builder
    assert "from .presence_runtime import PresenceMetrics" not in runtime


def test_cli_entrypoint_resolves_to_the_public_command() -> None:
    from lenslet.cli.main import main

    with (REPO_ROOT / "pyproject.toml").open("rb") as stream:
        scripts = tomllib.load(stream)["project"]["scripts"]
    assert scripts["lenslet"] == f"{main.__module__}:{main.__name__}"
