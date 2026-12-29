"""Browse command implementation for the Lenslet CLI."""
from __future__ import annotations

import os
import re
import sys
from collections.abc import Iterator
from contextlib import ExitStack, closing, contextmanager
from dataclasses import dataclass
from pathlib import Path
from socket import socket
from tempfile import TemporaryFile
from urllib.parse import urlparse

from .browse_args import BrowseCliArgs, _normalize_browse_args, _parse_browse_args_or_exit
from .common import CliError, _find_available_port, _listen, _run_with_reload
from .hf_table import RemoteTableLoadResult, is_hf_table_uri, load_hf_parquet_table
from .share import ShareTunnelOptions, _start_share_tunnel
from .. import server as server_api
from ..degraded import report_degraded_feature
from ..embeddings.config import EmbeddingConfig, parse_embedding_columns, parse_embedding_metrics
from ..indexing_status import CliIndexingReporter
from ..storage.s3 import create_s3_client
from ..storage.table.launch import TableLaunchRequest, TableLaunchResult, detect_source_column, prepare_table_launch
from ..storage.table.pyarrow_runtime import require_pyarrow_parquet
from ..terminal_banner import banner_row, server_banner
from ..web.auth import trusted_write_origins_for_host
from ..web.app.launch_session import (
    LaunchSessionFlag,
    build_launch_session_payload,
    redacted_launch_target,
    workspace_detail_label,
)
from ..web.models import LaunchSessionPayload
from ..workspace import Workspace, acquire_workspace_lock


class BrowseCliError(CliError):
    """Raised for browse command failures that should become CLI exit code 1."""


def _looks_like_hf_dataset(value: str) -> bool:
    if "://" in value:
        return False
    if value.startswith(("/", ".", "~")):
        return False
    parts = value.split("/")
    if len(parts) != 2:
        return False
    org, repo = parts
    repo_base = repo.split("@", 1)[0]
    name_pattern = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
    return bool(name_pattern.match(org)) and bool(name_pattern.match(repo_base))


def _load_remote_table(
    uri: str,
    *,
    source_column: str | None = None,
) -> RemoteTableLoadResult:
    if is_hf_table_uri(uri):
        return load_hf_parquet_table(uri, preferred_source_column=source_column)

    # Parquet needs a seekable footer. Stream to disk so large downloads don't
    # coexist in memory with a second copy of the decoded Arrow columns.
    parsed = urlparse(uri)
    with TemporaryFile() as file:
        if parsed.scheme == "s3":
            if not parsed.netloc or not parsed.path.lstrip("/"):
                raise ValueError("expected s3://bucket/path/to/table.parquet")
            try:
                _, client = create_s3_client()
                with closing(client):
                    client.download_fileobj(parsed.netloc, parsed.path.lstrip("/"), file)
            except ImportError:
                raise
            except Exception as exc:
                raise RuntimeError(f"S3 download failed ({type(exc).__name__})") from exc
        else:
            import httpx

            try:
                with httpx.stream("GET", uri, follow_redirects=True, timeout=30) as response:
                    response.raise_for_status()
                    for chunk in response.iter_bytes():
                        file.write(chunk)
            except httpx.HTTPStatusError as exc:
                raise RuntimeError(f"HTTP {exc.response.status_code}") from exc
            except (httpx.InvalidURL, httpx.HTTPError) as exc:
                raise RuntimeError(f"HTTP download failed ({type(exc).__name__})") from exc
        file.seek(0)
        with require_pyarrow_parquet().ParquetFile(file) as parquet:
            return RemoteTableLoadResult(table=parquet.read())


@dataclass(frozen=True)
class BrowseTarget:
    raw_target: str
    target: Path | None
    is_table_file: bool
    is_remote_table: bool
    remote_uri: str | None = None

    @property
    def remote_kind(self) -> str:
        return "hf_dataset" if is_hf_table_uri(self.remote_uri or "") else "remote_parquet"

    @property
    def is_dataset_dir(self) -> bool:
        return not self.is_remote_table and not self.is_table_file

    def with_table_target(self, target: Path) -> "BrowseTarget":
        return BrowseTarget(self.raw_target, target, is_table_file=True, is_remote_table=False)


@dataclass(frozen=True, slots=True)
class BrowseLaunchPlan:
    args: BrowseCliArgs
    target_info: BrowseTarget
    port: int
    embedding_config: EmbeddingConfig
    dataset_workspace: Workspace | None
    preindex_signature: str | None
    browse_options: server_api.BrowseAppOptions
    embedding_options: server_api.EmbeddingAppOptions
    trusted_write_origins: tuple[str, ...]


def _resolve_embedding_config_or_exit(args: BrowseCliArgs) -> EmbeddingConfig:
    try:
        return EmbeddingConfig(
            explicit_columns=parse_embedding_columns(args.embedding_column),
            metric_overrides=parse_embedding_metrics(args.embedding_metric),
        )
    except ValueError as exc:
        raise BrowseCliError(str(exc)) from exc


def _resolve_browse_target_or_exit(raw_target: str) -> BrowseTarget:
    scheme, separator, rest = raw_target.partition("://")
    if separator and scheme.lower() in {"http", "https", "s3", "hf"}:
        uri = f"{scheme.lower()}://{rest}"
        try:
            parsed = urlparse(uri)
            if not parsed.hostname or parsed.port == 0:
                raise ValueError
        except ValueError as exc:
            raise BrowseCliError("invalid remote table host or port") from exc
        return BrowseTarget(raw_target, None, is_table_file=False, is_remote_table=True, remote_uri=uri)

    candidate = Path(raw_target).expanduser()
    if candidate.exists():
        target = candidate.resolve()
        is_file = target.is_file()
        if is_file and target.suffix.lower() != ".parquet":
            raise BrowseCliError(f"'{raw_target}' is not a .parquet file")
        if not is_file and not target.is_dir():
            raise BrowseCliError(f"'{raw_target}' is not a valid directory or .parquet file")
        return BrowseTarget(raw_target, target, is_table_file=is_file, is_remote_table=False)

    if _looks_like_hf_dataset(raw_target):
        return BrowseTarget(raw_target, None, is_table_file=False, is_remote_table=True, remote_uri=f"hf://{raw_target}")
    raise BrowseCliError(f"'{raw_target}' does not exist")


def _emit_table_launch_notices(result: TableLaunchResult, *, quiet: bool = False) -> None:
    if quiet:
        return
    for notice in result.notices:
        if notice.kind == "embedding_detection_degraded":
            report_degraded_feature(
                "embedding cache preparation",
                detail=notice.message,
            )
            continue
        print(notice.message)


def _workspace_mode_label(workspace: Workspace | None) -> str | None:
    if workspace is None:
        return None
    if not workspace.can_write:
        return "read-only"
    if workspace.is_temp_workspace():
        return "temp"
    if workspace.views_override is not None:
        return "parquet-sidecar"
    if workspace.root is not None:
        return "workspace"
    return "memory"


def _launch_session_flags(
    args: BrowseCliArgs,
    *,
    source_column: str | None = None,
) -> tuple[LaunchSessionFlag, ...]:
    return tuple(
        flag
        for flag in (
            LaunchSessionFlag("--source-column", source_column or args.source_column),
            LaunchSessionFlag("--path-column", args.path_column),
            LaunchSessionFlag("--base-dir", args.base_dir),
            LaunchSessionFlag("--trust-remote-paths", args.trust_remote_paths),
        )
        if flag.value not in (None, False)
    )


def _remote_launch_session(
    args: BrowseCliArgs,
    target_info: BrowseTarget,
    *,
    source_column: str | None,
) -> LaunchSessionPayload:
    kind = target_info.remote_kind
    loaded_from_label = "Hugging Face dataset" if kind == "hf_dataset" else "Remote Parquet"
    return build_launch_session_payload(
        kind=kind,
        raw_target=target_info.raw_target,
        loaded_from_label=loaded_from_label,
        detail_label=workspace_detail_label("read-only"),
        command_flags=_launch_session_flags(args, source_column=source_column),
    )


def _local_launch_session(kind: str, target: Path, workspace: Workspace | None) -> LaunchSessionPayload:
    return build_launch_session_payload(
        kind=kind,
        raw_target=str(target),
        loaded_from_label="Local folder" if kind == "local_folder" else "Local Parquet",
        detail_label=workspace_detail_label(_workspace_mode_label(workspace)),
    )


def _emit_table_launch_summary(
    result: TableLaunchResult,
    *,
    workspace: Workspace | None,
    quiet: bool = False,
) -> None:
    if quiet:
        return
    status_fn = getattr(result.storage, "table_launch_status", None)
    if not callable(status_fn):
        return
    status = status_fn(workspace_mode=_workspace_mode_label(workspace))
    policy = status.original_media_policy
    skipped = status.skipped_rows
    dimensions = status.dimension_coverage
    print(
        "[lenslet] Table source: "
        f"source={status.source_column or '(none)'}, "
        f"path={status.path_column or status.path_mode}, "
        f"rows={status.gallery_rows}/{status.source_table_rows}, "
        f"skipped={skipped.total}."
    )
    print(
        "[lenslet] Media policy: "
        f"{policy.mode}, source={status.media_source_kind}, "
        f"proxy={'yes' if policy.proxy_available else 'no'}, "
        f"origin={policy.redacted_origin or '(none)'}."
    )
    print(
        "[lenslet] Dimensions: "
        f"{dimensions.known}/{dimensions.total} known, "
        f"cache={status.dimension_cache_policy}, write={status.dimension_write_policy}, "
        f"workspace={status.workspace_mode or '(none)'}."
    )


def _local_browse_target_or_exit(target_info: BrowseTarget) -> Path:
    if target_info.target is None:
        raise BrowseCliError("browse target must resolve to a local path")
    return target_info.target


def _maybe_embed_browse_target_or_exit(args: BrowseCliArgs, target_info: BrowseTarget) -> BrowseTarget:
    if args.embed and target_info.is_remote_table:
        raise BrowseCliError("--embed requires a local parquet file")
    if not (args.embed and target_info.is_table_file):
        return target_info

    candidate = _local_browse_target_or_exit(target_info)
    try:
        # Embedding generation pulls optional model/image dependencies; import it only for --embed.
        from ..embeddings.embedder import EmbedConfig, embed_parquet
        from ..storage.table import load_parquet_schema
    except ImportError as exc:
        raise BrowseCliError(str(exc)) from exc

    base_dir = args.base_dir or str(candidate.parent)
    image_column = args.source_column
    if image_column is None:
        try:
            image_column = detect_source_column(str(candidate), base_dir)
        except (OSError, RuntimeError, ValueError) as exc:
            raise BrowseCliError(f"failed to detect image column: {exc}") from exc
    if image_column is None:
        raise BrowseCliError("--embed requires --source-column (or a detectable image column)")

    embed_output_path: Path | None = None
    embed_columns = parse_embedding_columns(args.embedding_column)
    embed_column = embed_columns[0] if embed_columns else "embedding_mobilenet_v3_small"
    if embed_columns and len(embed_columns) > 1:
        print("[lenslet] Warning: --embed uses the first --embedding-column value only.")

    try:
        schema = load_parquet_schema(str(candidate))
        if embed_column in schema.names:
            print(f"[lenslet] Embedding column '{embed_column}' already exists; skipping --embed.")
        else:
            config = EmbedConfig(
                embedding_column=embed_column,
                batch_size=args.batch_size,
                parquet_batch_size=args.parquet_batch_size,
                num_workers=args.num_workers,
                base_dir=base_dir,
            )
            embed_output_path = embed_parquet(
                parquet_path=candidate,
                image_column=image_column,
                config=config,
            )
            print(f"[lenslet] Wrote embeddings to {embed_output_path}")
    except (ImportError, OSError, RuntimeError, ValueError) as exc:
        raise BrowseCliError(f"embedding failed: {exc}") from exc

    if embed_output_path is None:
        return target_info
    return target_info.with_table_target(embed_output_path.resolve())


def _resolve_browse_port_or_exit(host: str, requested_port: int | None) -> int:
    if requested_port is not None:
        return requested_port
    try:
        port = _find_available_port(host, 7070)
    except RuntimeError as exc:
        raise BrowseCliError(str(exc)) from exc
    if port != 7070:
        print(f"[lenslet] Port 7070 is in use; using {port} instead.")
    return port


def _display_target_for_banner(target_info: BrowseTarget) -> str:
    if target_info.is_remote_table:
        return redacted_launch_target(target_info.raw_target, kind=target_info.remote_kind)
    return str(_local_browse_target_or_exit(target_info))


def _storage_label_for_banner(target_info: BrowseTarget) -> str:
    if target_info.is_remote_table:
        return "Table index (hf dataset)" if target_info.remote_kind == "hf_dataset" else "Table index (remote)"
    target = _local_browse_target_or_exit(target_info)
    if target_info.is_table_file:
        return "Table index (parquet file)"
    has_parquet = (target / "items.parquet").is_file()
    return "Table index (items.parquet)" if has_parquet else "Filesystem dataset (auto index)"


def _workspace_label_for_banner(args: BrowseCliArgs, target_info: BrowseTarget) -> str:
    if target_info.is_remote_table:
        return "read-only (remote table)"
    if args.allow_remote_writes:
        return "publicly writable"
    if args.share:
        return "shared read-only"
    if args.no_write:
        return "temp cache (--no-write)"
    if target_info.is_table_file:
        return "writable (parquet sidecar)"
    return "writable (.lenslet workspace)"


def _print_browse_banner(args: BrowseCliArgs, target_info: BrowseTarget, port: int) -> None:
    display_target = _display_target_for_banner(target_info)
    storage_label = _storage_label_for_banner(target_info)
    workspace_label = _workspace_label_for_banner(args, target_info)
    remote_writes = workspace_label == "publicly writable"
    server_row, footer = server_banner(args.host, port, remote_writes=remote_writes)
    banner_lines = [
        "┌─────────────────────────────────────────────────┐",
        "│                   🔍 Lenslet                    │",
        "│         Lightweight Image Gallery Server        │",
        "├─────────────────────────────────────────────────┤",
        banner_row("Target:", display_target),
        server_row,
    ]
    if args.share:
        banner_lines.append(banner_row("Share:", "starting..."))
    banner_lines.extend(
        [
            banner_row("Storage:", storage_label),
            banner_row("Workspace:", workspace_label),
            "└─────────────────────────────────────────────────┘",
            footer,
        ]
    )
    print("\n".join(banner_lines), flush=True)
    if remote_writes:
        print(
            "WARNING: Remote writes enabled. "
            "Anyone with the server URL can modify workspace data.\n",
            flush=True,
        )


def _warn_multi_worker_mode() -> None:
    for env_name in ("UVICORN_WORKERS", "WEB_CONCURRENCY"):
        raw = os.getenv(env_name)
        if not raw:
            continue
        try:
            workers = int(raw)
        except ValueError:
            continue
        if workers > 1:
            print(
                f"[lenslet] Warning: {env_name}={workers} detected. "
                "Collaboration sync requires a single worker to avoid divergence."
            )
            return


def _local_workspace(args: BrowseCliArgs, target: Path, *, table_file: bool) -> Workspace:
    if args.no_write:
        return Workspace.for_temp_dataset(target)
    if table_file:
        return Workspace.for_parquet(target, can_write=True)
    return Workspace.for_dataset(str(target), can_write=True)


def _prepare_dataset_workspace_or_exit(
    args: BrowseCliArgs,
    target_info: BrowseTarget,
) -> tuple[Workspace | None, str | None]:
    if not target_info.is_dataset_dir:
        return None, None

    target = _local_browse_target_or_exit(target_info)
    dataset_workspace = _local_workspace(args, target, table_file=False)
    preindex_signature = None
    if args.share:
        # Share mode needs a stable preindex; keep its image-scan stack out of normal CLI startup.
        from ..storage.local.preindex import ensure_local_preindex

        try:
            preindex_result = ensure_local_preindex(target, dataset_workspace)
        except (OSError, RuntimeError, ValueError) as exc:
            raise BrowseCliError(f"preindex failed: {exc}") from exc

        if preindex_result is None:
            print("[lenslet] Preindex skipped: no readable images found.")
        else:
            if preindex_result.workspace.root != dataset_workspace.root:
                print(f"[lenslet] Preindex workspace: {preindex_result.workspace.root}")
            status = "cache hit" if preindex_result.reused else "ready"
            print(f"[lenslet] Preindex {status}: {preindex_result.image_count} images.")
            preindex_signature = preindex_result.signature
            dataset_workspace = preindex_result.workspace
    if args.no_write:
        cache = f"{args.thumb_cache_mib} MiB" if args.thumb_cache_mib else "off"
        print(f"[lenslet] No-write: using temp workspace {dataset_workspace.root} (thumbnail disk cache {cache}).")
    return dataset_workspace, preindex_signature


def _build_browse_runtime_options(
    args: BrowseCliArgs,
    embedding_config: EmbeddingConfig,
) -> tuple[server_api.BrowseAppOptions, server_api.EmbeddingAppOptions]:
    indexing_reporter = CliIndexingReporter()
    browse_options = server_api.BrowseAppOptions(
        thumb_size=args.thumb_size,
        thumb_quality=args.thumb_quality,
        thumb_cache_mib=args.thumb_cache_mib,
        indexing_listener=indexing_reporter.handle_update,
    )
    embedding_options = server_api.EmbeddingAppOptions(
        config=embedding_config,
        cache=args.embedding_cache,
        cache_dir=args.embedding_cache_dir,
        preload=args.embedding_preload,
    )
    return browse_options, embedding_options


def _trusted_write_origins_for_browse_launch(args: BrowseCliArgs, port: int) -> tuple[str, ...]:
    if args.share:
        return ()
    return trusted_write_origins_for_host(args.host, port)


def _create_remote_table_app_or_exit(plan: BrowseLaunchPlan) -> object:
    args = plan.args
    target_info = plan.target_info
    uri = target_info.remote_uri or target_info.raw_target
    try:
        loaded_table = _load_remote_table(uri, source_column=args.source_column)
    except (ImportError, OSError, RuntimeError, ValueError) as exc:
        label = _display_target_for_banner(target_info)
        raise BrowseCliError(f"failed to load remote table '{label}': {exc}") from exc
    source_column = args.source_column or loaded_table.source_column
    workspace = Workspace.for_dataset(None, can_write=False)
    if args.trust_remote_paths:
        print(
            "[lenslet] Trusting local filesystem paths from remote table rows "
            "(--trust-remote-paths). Only use this with datasets you trust."
        )
    return server_api.create_app_from_table(
        table=loaded_table.table,
        options=server_api.TableAppOptions(
            browse=plan.browse_options,
            embedding=plan.embedding_options,
            base_dir=args.base_dir,
            source_column=source_column,
            path_column=args.path_column,
            skip_dimension_probe=args.skip_dimension_probe,
            allow_local=args.trust_remote_paths,
            og_preview=args.og_preview,
            workspace=workspace,
            launch_session=_remote_launch_session(
                args,
                target_info,
                source_column=source_column,
            ),
            source_refresh="restart-required",
            trusted_write_origins=plan.trusted_write_origins,
            allow_remote_writes=args.allow_remote_writes,
        ),
    )


def _launch_local_table(
    args: BrowseCliArgs,
    path: Path,
    workspace: Workspace | None,
    embedding_config: EmbeddingConfig,
    *,
    standalone: bool,
) -> TableLaunchResult:
    return prepare_table_launch(
        TableLaunchRequest(
            parquet_path=path,
            base_dir=args.base_dir if standalone else args.base_dir or str(path.parent),
            source_column=args.source_column,
            path_column=args.path_column,
            cache_dimensions=args.cache_dimensions,
            dimension_cache_dir=None if args.preparation else _dimension_cache_dir_for_launch(args, workspace),
            skip_dimension_probe=args.skip_dimension_probe,
            allow_remote_source_probe=args.preparation is None,
            embedding_config=embedding_config,
            auto_detect_root=standalone,
            thumb_size=args.thumb_size,
            thumb_quality=args.thumb_quality,
        )
    )


def _create_table_file_app_or_exit(plan: BrowseLaunchPlan, target: Path) -> object:
    args = plan.args
    workspace = _local_workspace(args, target, table_file=True)
    launch_result = _launch_local_table(args, target, workspace, plan.embedding_config, standalone=True)
    _emit_table_launch_notices(launch_result)
    _emit_table_launch_summary(launch_result, workspace=workspace)
    return server_api.create_app_from_storage(
        launch_result.storage,
        options=server_api.StorageAppOptions(
            browse=plan.browse_options,
            embedding=plan.embedding_options,
            show_source=True,
            workspace=workspace,
            og_preview=args.og_preview,
            embedding_table_path=str(target),
            launch_session=_local_launch_session("local_parquet", target, workspace),
            storage_mode="table",
            storage_origin="parquet",
            refresh="static",
            trusted_write_origins=plan.trusted_write_origins,
            allow_remote_writes=args.allow_remote_writes,
        ),
    )


def _create_directory_app_or_exit(plan: BrowseLaunchPlan, target: Path) -> object:
    args = plan.args
    items_path = target / "items.parquet"
    workspace = plan.dataset_workspace
    table_launch = None
    if items_path.is_file():
        table_launch = _launch_local_table(args, items_path, workspace, plan.embedding_config, standalone=False)
        _emit_table_launch_notices(table_launch)
        _emit_table_launch_summary(table_launch, workspace=workspace)
        session = _local_launch_session("local_items_parquet", items_path, workspace)
    else:
        session = _local_launch_session("local_folder", target, workspace)

    options = server_api.LocalAppOptions(
        browse=plan.browse_options,
        embedding=plan.embedding_options,
        no_write=args.no_write,
        source_column=args.source_column,
        path_column=args.path_column,
        skip_dimension_probe=args.skip_dimension_probe,
        og_preview=args.og_preview,
        workspace=workspace,
        preindex_signature=plan.preindex_signature,
        launch_session=session,
        trusted_write_origins=plan.trusted_write_origins,
        allow_remote_writes=args.allow_remote_writes,
    )
    if table_launch is None:
        return server_api.create_app(root_path=str(target), options=options)

    # The hybrid directory+items.parquet path needs the local app assembler's extra hook.
    from ..web.app.local import create_local_app

    return create_local_app(
        root_path=str(target),
        options=options,
        table_launch=table_launch,
    )


def _dimension_cache_dir_for_launch(args: BrowseCliArgs, workspace: Workspace | None) -> Path | None:
    if args.dimension_cache != "workspace" or workspace is None:
        return None
    return workspace.dimension_cache_dir()


def _create_browse_app_or_exit(plan: BrowseLaunchPlan) -> object:
    try:
        if plan.target_info.is_remote_table:
            return _create_remote_table_app_or_exit(plan)
        target = _local_browse_target_or_exit(plan.target_info)
        if plan.target_info.is_table_file:
            return _create_table_file_app_or_exit(plan, target)
        return _create_directory_app_or_exit(plan, target)
    except BrowseCliError:
        raise
    except (ImportError, OSError, RuntimeError, ValueError) as exc:
        raise BrowseCliError(f"failed to initialize browse mode: {exc}") from exc


def _warm_shared_gallery(app: object) -> None:
    try:
        # Cache warmup imports metadata/media helpers, so keep it out of CLI help/import startup.
        from ..web.browse import warm_recursive_cache
        from ..web.context import get_app_context

        context = get_app_context(app)
        if context.storage is not None:
            print("[lenslet] Warming recursive browse cache...")
            warmed = warm_recursive_cache(
                context.storage,
                "/",
                context.recursive_browse_cache,
                hotpath_metrics=context.runtime.hotpath_metrics,
            )
            if warmed:
                print(f"[lenslet] Recursive browse cache ready: {warmed} items.")
    except (AttributeError, OSError, RuntimeError, ValueError) as exc:
        report_degraded_feature(
            "recursive browse cache warmup",
            exc,
            detail=f"failed to warm cache: {exc}",
        )


@contextmanager
def _browse_listener(plan: BrowseLaunchPlan) -> Iterator[socket]:
    args = plan.args
    with _listen(args.host, plan.port) as listener:
        share_tunnel = None
        if args.share:
            try:
                bound_host, bound_port = listener.getsockname()[:2]
                share_tunnel = _start_share_tunnel(
                    ShareTunnelOptions(port=bound_port, bind_host=bound_host, verbose=args.verbose)
                )
            except (OSError, RuntimeError, ValueError) as exc:
                report_degraded_feature(
                    "share tunnel",
                    exc,
                    detail=f"failed to start: {exc}",
                    stream=sys.stderr,
                )
        try:
            yield listener
        finally:
            if share_tunnel is not None:
                share_tunnel.stop()


def _launch_browse_server(plan: BrowseLaunchPlan, listener: socket | None = None) -> None:
    from ..web.serve import run_browse_server

    args = plan.args
    app = _create_browse_app_or_exit(plan)
    with ExitStack() as stack:
        if args.share:
            _warm_shared_gallery(app)
            if listener is None:
                # Uvicorn closes its socket during shutdown. Retain the original
                # until the tunnel has stopped, just as the reloader does.
                shared = stack.enter_context(_browse_listener(plan))
                listener = stack.enter_context(shared.dup())
        run_browse_server(
            app,
            host=args.host,
            port=plan.port,
            log_level="info" if args.verbose else "warning",
            sockets=[listener] if listener is not None else None,
        )


def _plan_browse_launch_or_exit(args: BrowseCliArgs) -> BrowseLaunchPlan:
    embedding_config = _resolve_embedding_config_or_exit(args)
    target_info = _resolve_browse_target_or_exit(args.directory)
    target_info = _maybe_embed_browse_target_or_exit(args, target_info)
    port = _resolve_browse_port_or_exit(args.host, args.port)
    normalized_args = _normalize_browse_args(args)
    trusted_write_origins = _trusted_write_origins_for_browse_launch(normalized_args, port)
    dataset_workspace, preindex_signature = _prepare_dataset_workspace_or_exit(normalized_args, target_info)
    browse_options, embedding_options = _build_browse_runtime_options(normalized_args, embedding_config)
    return BrowseLaunchPlan(
        args=normalized_args,
        target_info=target_info,
        port=port,
        embedding_config=embedding_config,
        dataset_workspace=dataset_workspace,
        preindex_signature=preindex_signature,
        browse_options=browse_options,
        embedding_options=embedding_options,
        trusted_write_origins=trusted_write_origins,
    )


def _prepare_thumbnails_or_exit(args: BrowseCliArgs) -> None:
    assert args.preparation is not None
    info = _resolve_browse_target_or_exit(args.directory)
    if info.target is None:
        raise BrowseCliError("--prepare-thumbnails requires a local directory or Parquet file")
    target = info.target
    workspace = _local_workspace(args, target, table_file=info.is_table_file)
    table = target if info.is_table_file else target / "items.parquet"
    try:
        from ..web.app.local import ensure_preindex_storage
        from ..web.app.shared import thumb_cache_from_workspace
        from .prepare import prepare_thumbnails

        cache = thumb_cache_from_workspace(workspace, args.thumb_cache_mib)
        if cache is None:
            raise BrowseCliError("Thumbnail preparation requires a writable cache")
        if args.no_write:
            print(f"[lenslet] No-write: using temp workspace {workspace.root}.")
        # Each pass accounts for existing files once. Two writers would
        # allocate the same free space, even when preparing different folders.
        cache.root.mkdir(parents=True, exist_ok=True)
        with acquire_workspace_lock(
            cache.root / "prepare.lock",
            busy_message=(
                "Another process is preparing thumbnails in this workspace. "
                "Wait for it to finish and retry."
            ),
        ):
            if table.is_file():
                launch = _launch_local_table(
                    args, table, workspace, _resolve_embedding_config_or_exit(args),
                    standalone=info.is_table_file,
                )
                storage = launch.storage
            else:
                storage, _, _ = ensure_preindex_storage(
                    str(target), workspace, thumb_size=args.thumb_size,
                    thumb_quality=args.thumb_quality, skip_dimension_probe=True,
                )
                if storage is None:
                    raise BrowseCliError("No readable images to prepare")
            prepare_thumbnails(storage, cache, args.preparation)
    except KeyboardInterrupt:
        raise SystemExit(130) from None
    except CliError:
        raise
    except (ImportError, OSError, RuntimeError, ValueError) as exc:
        raise BrowseCliError(f"Could not prepare thumbnails: {exc}") from exc


def _run_browse(args: BrowseCliArgs) -> None:
    if args.preparation is not None:
        _prepare_thumbnails_or_exit(args)
        return
    plan = _plan_browse_launch_or_exit(args)
    _print_browse_banner(plan.args, plan.target_info, plan.port)
    _warn_multi_worker_mode()

    if plan.args.reload:
        with _browse_listener(plan) as listener:
            _run_with_reload(_launch_browse_server, plan, listener)
    else:
        _launch_browse_server(plan)


def _main_browse(argv: list[str] | None = None) -> None:
    try:
        _run_browse(_parse_browse_args_or_exit(argv))
    except CliError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc
