from __future__ import annotations

from pathlib import Path
from unittest.mock import ANY, patch

import pytest
from uvicorn import Config
from uvicorn.lifespan.on import LifespanOn

import lenslet
from tests.helpers import app_client, make_image


@pytest.mark.anyio
async def test_public_launch_options_build_browsable_dataset_app(tmp_path: Path) -> None:
    images = []
    for index, color in enumerate(((0, 100, 200), (80, 100, 200), (160, 100, 200))):
        image_path = tmp_path / f"test_image_{index}.jpg"
        make_image(image_path, (80, 60), color)
        images.append(str(image_path))

    datasets = {"test_set_1": images[:2], "test_set_2": [images[2]]}
    with patch("lenslet.web.serve.run_browse_server", autospec=True) as run:
        lenslet.launch(datasets, lenslet.LaunchOptions(blocking=True, port=7072, verbose=True))

    run.assert_called_once_with(ANY, host="127.0.0.1", port=7072, log_level="info")
    app = run.call_args.args[0]
    # Exercise the middleware stack on startup and shutdown as well as HTTP requests.
    lifespan = LifespanOn(Config(app, lifespan="on", log_config=None, ws="none"))
    await lifespan.startup()
    assert not lifespan.should_exit
    try:
        async with app_client(app, base_url="http://testserver", lifespan=False) as client:
            health = await client.get("/health")
            root = await client.get("/folders", params={"path": "/"})
            dataset = await client.get("/folders", params={"path": "/test_set_1"})
            thumb = await client.get("/thumb", params={"path": "/test_set_1/test_image_0.jpg"})
    finally:
        await lifespan.shutdown()
    assert not lifespan.should_exit

    assert health.status_code == 200
    status = health.json()
    assert status["ok"] is True
    assert status["mode"] == "dataset"
    assert set(status["datasets"]) == set(datasets)
    assert root.status_code == 200
    assert dataset.status_code == 200
    assert {item["name"] for item in root.json()["folders"]} == set(datasets)
    assert len(dataset.json()["items"]) == 2
    assert thumb.status_code == 200
    assert thumb.headers["content-type"] == "image/webp"
