from contextlib import AbstractAsyncContextManager, asynccontextmanager, nullcontext
from pathlib import Path
from typing import AsyncIterator

import httpx
from fastapi import FastAPI
from PIL import Image

LOCAL_ORIGIN = "http://localhost:7070"


def make_image(
    path: Path,
    size: tuple[int, int] = (8, 6),
    color: tuple[int, int, int] | str = (20, 40, 60),
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", size, color=color).save(path, format="JPEG")


@asynccontextmanager
async def app_client(
    app: FastAPI,
    *,
    base_url: str = "http://test",
    headers: dict[str, str] | None = None,
    lifespan: bool = True,
) -> AsyncIterator[httpx.AsyncClient]:
    """Set lifespan=False for pre-startup requests or a second client of a running app."""
    context = app.router.lifespan_context(app) if lifespan else nullcontext()
    async with context, httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=base_url, headers=headers,
    ) as client:
        yield client


def local_client(
    app: FastAPI, *, origin: str = LOCAL_ORIGIN, lifespan: bool = True,
) -> AbstractAsyncContextManager[httpx.AsyncClient]:
    return app_client(app, base_url=origin, headers={"Origin": origin}, lifespan=lifespan)


def query_headers(session: str, revision: int = 1) -> dict[str, str]:
    return {"X-Lenslet-Client-Session": session, "X-Lenslet-Query-Revision": str(revision)}
