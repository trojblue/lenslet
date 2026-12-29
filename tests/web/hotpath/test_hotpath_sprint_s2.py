from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi.responses import FileResponse
from fastapi.testclient import TestClient

from lenslet.server import LocalAppOptions, create_app
from lenslet.storage.memory import MemoryStorage
from lenslet.web.media import file_response
from tests.helpers import make_image


def _make_image(path: Path) -> None:
    make_image(path, (8, 8), (64, 128, 192))


def test_index_og_preview_does_not_call_subtree_count(tmp_path: Path, monkeypatch) -> None:
    _make_image(tmp_path / "gallery" / "sample.jpg")
    app = create_app(str(tmp_path), options=LocalAppOptions(og_preview=True))
    client = TestClient(app)

    def _fail_subtree_count(*_args, **_kwargs):
        raise AssertionError("subtree_image_count must not be called by /index.html")

    monkeypatch.setattr("lenslet.server.og.subtree_image_count", _fail_subtree_count)

    resp = client.get("/index.html", params={"path": "/gallery"})
    assert resp.status_code == 200
    assert '<meta property="og:title"' in resp.text
    assert '<meta property="og:image"' in resp.text


def test_file_route_streams_local_file_without_read_bytes(tmp_path: Path, monkeypatch) -> None:
    _make_image(tmp_path / "gallery" / "sample.jpg")

    def _fail_read_bytes(self, _path: str) -> bytes:
        raise AssertionError("MemoryStorage.read_bytes should not be used for local /file responses")

    monkeypatch.setattr(MemoryStorage, "read_bytes", _fail_read_bytes)

    client = TestClient(create_app(str(tmp_path)))
    resp = client.get("/file", params={"path": "/gallery/sample.jpg"})

    assert resp.status_code == 200
    assert resp.headers.get("content-type", "").startswith("image/jpeg")
    assert resp.headers.get("accept-ranges") == "bytes"
    assert resp.content


def test_file_response_uses_streaming_when_local_source_path_exists(tmp_path: Path) -> None:
    local_path = tmp_path / "sample.jpg"
    _make_image(local_path)

    storage = SimpleNamespace(
        guess_mime=lambda _: "image/jpeg",
        resolve_local_file_path=lambda _: str(local_path),
        read_bytes=Mock(return_value=b"unexpected"),
    )
    response = file_response(storage, "/logical/sample.jpg")

    assert isinstance(response, FileResponse)
    assert response.path == str(local_path)
    assert response.stat_result is not None
    assert response.stat_result.st_size == local_path.stat().st_size
    storage.read_bytes.assert_not_called()


@pytest.mark.parametrize(("path", "resolver_error", "content"), [
    ("/logical/remote.jpg", None, b"remote-bytes"),
    ("../secret.jpg", ValueError("invalid path"), b"safe-fallback"),
])
def test_file_response_falls_back_when_local_path_is_unavailable(
    path: str, resolver_error: ValueError | None, content: bytes,
) -> None:
    storage = SimpleNamespace(
        guess_mime=lambda _: "image/jpeg",
        resolve_local_file_path=Mock(return_value=None, side_effect=resolver_error),
        read_bytes=Mock(return_value=content),
    )
    response = file_response(storage, path)

    assert not isinstance(response, FileResponse)
    assert response.media_type == "image/jpeg"
    assert response.body == content
    storage.resolve_local_file_path.assert_called_once_with(path)
    storage.read_bytes.assert_called_once_with(path)
