from pathlib import Path

import httpx
import pytest
from PIL import Image

from lenslet.media_errors import RemoteMediaNotFoundError, RemoteMediaReadError
from lenslet.storage.dataset import DatasetStorage


@pytest.fixture
def http_image_url() -> str:
    return "https://example.com/path/cat.jpg"


def _make_image(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (12, 8), color=(44, 88, 132)).save(path, format="JPEG")


def test_http_url_index_and_read(http_image_url: str) -> None:
    """HTTP/HTTPS URLs should be indexed and readable like local/S3 entries."""

    # Prepare storage with a single HTTP image
    ds = DatasetStorage({"web": [http_image_url]}, probe_remote_dimensions=False)

    # The logical path should be present in the index
    logical_path = "/web/cat.jpg"
    assert ds.exists(logical_path)
    idx = ds.load_index("/web")
    assert len(idx.items) == 1
    assert idx.items[0].path == logical_path
    assert idx.items[0].url == http_image_url

    # Mock network fetch when reading bytes
    payload = b"fake-image-data"

    def respond(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == http_image_url
        return httpx.Response(200, stream=httpx.ByteStream(payload))

    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        ds._media_reads._clients.http = client
        assert ds.read_bytes(logical_path) == payload


def test_http_read_404_maps_to_remote_not_found(http_image_url: str) -> None:
    ds = DatasetStorage({"web": [http_image_url]}, probe_remote_dimensions=False)

    with httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(404))) as client:
        ds._media_reads._clients.http = client
        with pytest.raises(RemoteMediaNotFoundError):
            ds.read_bytes("/web/cat.jpg")


def test_http_read_403_preserves_permission_category(http_image_url: str) -> None:
    ds = DatasetStorage({"web": [http_image_url]}, probe_remote_dimensions=False)

    with httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(403))) as client:
        ds._media_reads._clients.http = client
        with pytest.raises(RemoteMediaReadError) as exc_info:
            ds.read_bytes("/web/cat.jpg")
    assert exc_info.value.category == "permission"


@pytest.mark.parametrize(
    ("sources", "expected_items", "expected_dirs"),
    [
        pytest.param(
            "local",
            ["/demo/a.jpg", "/demo/sub/c.jpg"],
            ["sub"],
            id="local",
        ),
        pytest.param(
            [
                "https://example.com/gallery/a.jpg",
                "https://example.com/gallery/sub/c.jpg",
            ],
            ["/demo/a.jpg", "/demo/sub/c.jpg"],
            ["sub"],
            id="http",
        ),
        pytest.param(
            [
                "s3://bucket/gallery/a.jpg",
                "s3://bucket/gallery/sub/c.jpg",
            ],
            ["/demo/a.jpg", "/demo/sub/c.jpg"],
            ["sub"],
            id="s3",
        ),
    ],
)
def test_dataset_storage_keeps_nested_folder_indexes(
    tmp_path: Path,
    sources,
    expected_items: list[str],
    expected_dirs: list[str],
) -> None:
    if sources == "local":
        local_a = tmp_path / "gallery" / "a.jpg"
        local_c = tmp_path / "gallery" / "sub" / "c.jpg"
        _make_image(local_a)
        _make_image(local_c)
        source_values = [str(local_a), str(local_c)]
    else:
        source_values = sources

    storage = DatasetStorage({"demo": source_values}, probe_remote_dimensions=False)

    demo_index = storage.load_index("/demo")
    assert [item.path for item in demo_index.items] == [expected_items[0]]
    assert demo_index.dirs == expected_dirs

    sub_index = storage.load_index("/demo/sub")
    assert [item.path for item in sub_index.items] == [expected_items[1]]
    assert sub_index.dirs == []


def test_dataset_storage_dedupes_colliding_paths(tmp_path: Path) -> None:
    local_cat = tmp_path / "local" / "cat.jpg"
    _make_image(local_cat)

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
