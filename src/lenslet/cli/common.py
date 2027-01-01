from __future__ import annotations

import os
import signal
import socket
import sys
from collections.abc import Callable
from contextlib import suppress
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from multiprocessing.synchronize import Event


class CliError(RuntimeError):
    """A command setup failure suitable for the terminal."""


def _port_is_available(host: str, port: int) -> bool:
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror:
        return False
    for family, socktype, proto, _, sockaddr in infos:
        try:
            with socket.socket(family, socktype, proto) as sock:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                sock.bind(sockaddr)
                return True
        except OSError:
            continue
    return False


def _find_available_port(host: str, start_port: int = 7070, max_tries: int = 50) -> int:
    for offset in range(max_tries):
        port = start_port + offset
        if _port_is_available(host, port):
            return port
    raise RuntimeError(
        f"No available port found from {start_port} to {start_port + max_tries - 1}."
    )


def _listen(host: str, port: int) -> socket.socket:
    """Own the port for the whole lifetime of a reloader or share tunnel."""
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    try:
        listener = socket.create_server((host, port), family=family)
    except OSError as exc:
        raise CliError(f"cannot listen on {host}:{port}: {exc}") from exc
    # create_server leaves proto at zero, so asyncio skips TCP_NODELAY.
    # Set it where accepted sockets inherit it, or a small thumbnail can
    # wait for the browser to acknowledge the response headers.
    with suppress(OSError):
        listener.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    return listener


def _reload_worker(failed: Event, target: Callable[..., None], *args: object) -> None:
    # The parent handles terminal interrupts. A second interrupt would make
    # Uvicorn force-exit before it can flush writes and close event streams.
    if os.name == "posix":
        os.setpgrp()
        # Uvicorn re-raises SIGTERM after shutdown. Allow Python to run
        # multiprocessing finalizers for the gallery's background resources.
        signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        target(*args)
    except KeyboardInterrupt:
        return
    except CliError as exc:
        print(f"Error: {exc}", file=sys.stderr, flush=True)
        failed.set()


def _run_with_reload(target: Callable[..., None], *args: object) -> None:
    from multiprocessing import get_context

    from watchfiles import watch

    # watchfiles.run_process would keep the port after a rejected dataset.
    # A CLI error ends the command. A Python error can recover on the next edit.
    context = get_context("spawn")
    failed = context.Event()
    changes = watch(
        Path(__file__).resolve().parents[1],
        stop_event=failed,
        watch_filter=lambda _change, path: path.endswith(".py"),
    )
    previous = signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        while not failed.is_set():
            worker = context.Process(target=_reload_worker, args=(failed, target, *args))
            worker.start()
            try:
                if next(changes, None) is None:
                    break
            finally:
                if not failed.is_set() and worker.is_alive():
                    worker.terminate()
                worker.join(timeout=5)
                if worker.is_alive():
                    worker.kill()
                    worker.join()
                worker.close()
    except KeyboardInterrupt:
        pass
    finally:
        signal.signal(signal.SIGTERM, previous)
    if failed.is_set():
        raise SystemExit(1)
