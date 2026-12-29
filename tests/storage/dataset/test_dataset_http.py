from pathlib import Path

import httpx
import pytest

from lenslet.media_errors import RemoteMediaNotFoundError, RemoteMediaReadError
from lenslet.storage.dataset import DatasetStorage
from tests.helpers import make_image

IMAGE_URL = "https://example.com/path/cat.jpg"


@pytest.fixture
def dataset() -> DatasetStorage:
    return DatasetStorage({"web": [IMAGE_URL]}, probe_remote_dimensions=False)


def test_http_url_index_and_read(dataset: DatasetStorage) -> None:
    logical_path = "/web/cat.jpg"
    assert dataset.exists(logical_path)
    index = dataset.load_index("/web")
    assert index is not None
    assert len(index.items) == 1
    assert index.items[0].path == logical_path
    assert index.items[0].url == IMAGE_URL
    payload = b"fake-image-data"

    def respond(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == IMAGE_URL
        return httpx.Response(200, stream=httpx.ByteStream(payload))

    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        dataset._media_reads._clients.http = client
        assert dataset.read_bytes(logical_path) == payload


@pytest.mark.parametrize(
    ("status", "error"), [(404, RemoteMediaNotFoundError), (403, RemoteMediaReadError)],
)
def test_http_read_preserves_remote_error(
    dataset: DatasetStorage,
    status: int,
    error: type[RemoteMediaNotFoundError | RemoteMediaReadError],
) -> None:
    with httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(status))) as client:
        dataset._media_reads._clients.http = client
        with pytest.raises(error) as failure:
            dataset.read_bytes("/web/cat.jpg")
    assert failure.value.path == "/web/cat.jpg"
    assert failure.value.source == IMAGE_URL
    if isinstance(failure.value, RemoteMediaReadError):
        assert failure.value.category == "permission"


@pytest.mark.parametrize(
    "prefix",
    [None, "https://example.com/gallery", "s3://bucket/gallery"],
    ids=["local", "http", "s3"],
)
def test_dataset_storage_keeps_nested_folder_indexes(tmp_path: Path, prefix: str | None) -> None:
    names = ("a.jpg", "sub/c.jpg")
    if prefix is None:
        prefix = str(tmp_path / "gallery")
        for name in names:
            make_image(tmp_path / "gallery" / name, (12, 8), (44, 88, 132))
    sources = [f"{prefix}/{name}" for name in names]
    storage = DatasetStorage({"demo": sources}, probe_remote_dimensions=False)

    demo_index = storage.load_index("/demo")
    assert [item.path for item in demo_index.items] == ["/demo/a.jpg"]
    assert demo_index.dirs == ["sub"]

    sub_index = storage.load_index("/demo/sub")
    assert [item.path for item in sub_index.items] == ["/demo/sub/c.jpg"]
    assert sub_index.dirs == []


def test_dataset_storage_dedupes_colliding_paths(tmp_path: Path) -> None:
    local_cat = tmp_path / "local" / "cat.jpg"
    make_image(local_cat, (12, 8), (44, 88, 132))

    storage = DatasetStorage(
        {
            "mixed": [
                str(local_cat),
                "https://example.com/cat.jpg",
            ]
        },
        probe_remote_dimensions=False,
    )

    mixed_index = storage.load_index("/mixed")
    assert [item.path for item in mixed_index.items] == [
        "/mixed/cat.jpg",
        "/mixed/cat-2.jpg",
    ]
