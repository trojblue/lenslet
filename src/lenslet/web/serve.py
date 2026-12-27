"""Run a single browse app, including its long-lived event streams."""

from __future__ import annotations

from socket import socket

from fastapi import FastAPI
import uvicorn

from .context import get_app_runtime


class _BrowseServer(uvicorn.Server):
    async def shutdown(self, sockets: list[socket] | None = None) -> None:
        # Uvicorn waits for active responses before running lifespan shutdown.
        # End infinite responses first so requests and label writes can finish.
        get_app_runtime(self.config.app).broker.close_streams()
        await super().shutdown(sockets)


def run_browse_server(
    app: FastAPI,
    *,
    host: str,
    port: int,
    log_level: str,
    sockets: list[socket] | None = None,
) -> None:
    config = uvicorn.Config(app, host=host, port=port, log_level=log_level, workers=1)
    server = _BrowseServer(config)
    try:
        server.run(sockets=sockets)
    except KeyboardInterrupt:
        return
    if not server.started:
        raise SystemExit(3)
