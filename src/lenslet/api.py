"""Programmatic API for launching lenslet from Python/notebooks."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from functools import partial
import multiprocessing as mp

from fastapi import FastAPI

from . import server as server_api
from .storage.image_media import DEFAULT_THUMB_QUALITY, DEFAULT_THUMB_SIZE
from .storage.table.input import TableInput, is_table_input, table_input_length
from .terminal_banner import banner_row, server_banner
from .web.auth import trusted_write_origins_for_host

AppBuilder = Callable[[], FastAPI]
BannerPrinter = Callable[[int | None], None]


@dataclass(frozen=True, slots=True)
class LaunchOptions:
    """Set probe_remote_dimensions to measure remote images before the gallery opens."""

    blocking: bool = False
    port: int = 7070
    host: str = "127.0.0.1"
    thumb_size: int = DEFAULT_THUMB_SIZE
    thumb_quality: int = DEFAULT_THUMB_QUALITY
    show_source: bool = True
    verbose: bool = False
    probe_remote_dimensions: bool = field(default=False, kw_only=True)


@dataclass(frozen=True, slots=True)
class TableLaunchOptions(LaunchOptions):
    source_column: str | None = None
    path_column: str | None = None
    base_dir: str | None = None


def launch(
    datasets: dict[str, list[str]],
    options: LaunchOptions | None = None,
) -> mp.Process | None:
    """Serve named datasets and return the child process for nonblocking launches.

    For table-backed launches, use `launch_table(...)`.
    """
    if not isinstance(datasets, dict) or not datasets:
        raise ValueError("datasets must be a non-empty dict")
    options = options or LaunchOptions()

    app_options = server_api.BrowseAppOptions(
        thumb_size=options.thumb_size,
        thumb_quality=options.thumb_quality,
    )
    return _launch_programmatic(
        options=options,
        build_app=partial(
            server_api.create_app_from_datasets,
            datasets,
            options=server_api.DatasetAppOptions(
                browse=app_options,
                show_source=options.show_source,
                probe_remote_dimensions=options.probe_remote_dimensions,
            ),
        ),
        announce=lambda pid: _print_dataset_launch_banner(
            datasets=datasets, host=options.host, port=options.port, process_id=pid,
        ),
    )


def launch_table(
    table: TableInput,
    options: TableLaunchOptions | None = None,
) -> mp.Process | None:
    """Serve an Arrow table, DataFrame or list of rows. Nonblocking launches return the child process."""
    if not is_table_input(table):
        raise ValueError("table must be a table-like object")
    options = options or TableLaunchOptions()

    app_options = server_api.BrowseAppOptions(
        thumb_size=options.thumb_size,
        thumb_quality=options.thumb_quality,
    )
    return _launch_programmatic(
        options=options,
        build_app=partial(
            server_api.create_app_from_table,
            table=table,
            options=server_api.TableAppOptions(
                browse=app_options,
                base_dir=options.base_dir,
                source_column=options.source_column,
                path_column=options.path_column,
                show_source=options.show_source,
                probe_remote_dimensions=options.probe_remote_dimensions,
                trusted_write_origins=trusted_write_origins_for_host(options.host, options.port),
            ),
        ),
        announce=lambda pid: _print_table_launch_banner(
            table=table, host=options.host, port=options.port,
            source_column=options.source_column, process_id=pid,
        ),
    )


def _launch_programmatic(
    *,
    options: LaunchOptions,
    build_app: AppBuilder,
    announce: BannerPrinter,
) -> mp.Process | None:
    # spawn and forkserver serialize the worker. Send only importable
    # factories and their data. The caller owns the banner and its console.
    serve = partial(_serve, build_app, options)
    if options.blocking:
        announce(None)
        serve()
        return None
    process = mp.Process(target=serve, daemon=False)
    process.start()
    announce(process.pid)
    return process


def _serve(build_app: AppBuilder, options: LaunchOptions) -> None:
    from .web.serve import run_browse_server

    if not options.blocking:
        from threading import RLock

        from tqdm import tqdm

        # Only threads in this worker share the progress bar. The default
        # multiprocessing lock can leave a named semaphore on terminate().
        tqdm.set_lock(RLock())

    run_browse_server(
        build_app(),
        host=options.host,
        port=options.port,
        log_level="info" if options.verbose else "warning",
    )


def _print_dataset_launch_banner(
    *,
    datasets: dict[str, list[str]],
    host: str,
    port: int,
    process_id: int | None = None,
) -> None:
    dataset_list = ", ".join(datasets.keys())
    total_images = sum(len(paths) for paths in datasets.values())
    mode_label = "In-memory (programmatic API)" if process_id is None else "Subprocess (non-blocking)"
    server_row, footer = server_banner(host, port, repeat_url=process_id is not None)
    pid_row = f"{banner_row('PID:', process_id)}\n" if process_id is not None else ""
    print(
        f"""
┌─────────────────────────────────────────────────┐
│                   🔍 Lenslet                    │
│         Lightweight Image Gallery Server        │
├─────────────────────────────────────────────────┤
{banner_row('Datasets:', dataset_list)}
{banner_row('Images:', total_images)}
{server_row}
{banner_row('Mode:', mode_label)}
{pid_row}└─────────────────────────────────────────────────┘
{footer}"""
    )


def _print_table_launch_banner(
    *,
    table: TableInput,
    host: str,
    port: int,
    source_column: str | None,
    process_id: int | None = None,
) -> None:
    total_images = table_input_length(table)
    source_label = source_column or "auto"
    mode_label = "Table (programmatic API)" if process_id is None else "Table (subprocess)"
    server_row, footer = server_banner(host, port, repeat_url=process_id is not None)
    pid_row = f"{banner_row('PID:', process_id)}\n" if process_id is not None else ""
    print(
        f"""
┌─────────────────────────────────────────────────┐
│                   🔍 Lenslet                    │
│         Lightweight Image Gallery Server        │
├─────────────────────────────────────────────────┤
{banner_row('Rows:', total_images)}
{banner_row('Source:', source_label)}
{server_row}
{banner_row('Mode:', mode_label)}
{pid_row}└─────────────────────────────────────────────────┘
{footer}"""
    )
