from pathlib import Path
from typing import Any

import httpx

from tests.helpers import make_image


def make_photo(path: Path, color: tuple[int, int, int] = (32, 64, 128)) -> None:
    make_image(path, (4, 4), color)


async def get_folder(client: httpx.AsyncClient, path: str, **params: str) -> dict[str, Any]:
    response = await client.get("/folders", params={"path": path, **params})
    assert response.status_code == 200, response.text
    return response.json()


async def post_folder(
    client: httpx.AsyncClient, body: dict[str, Any], route: str = "query", **options: Any,
) -> dict[str, Any]:
    response = await client.post(f"/folders/{route}", json={**body, **options})
    assert response.status_code == 200, response.text
    return response.json()
