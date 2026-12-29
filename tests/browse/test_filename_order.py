from __future__ import annotations

from unittest.mock import patch

import pytest

from lenslet.browse.names import natural_name_key, sort_by_filename


@pytest.mark.parametrize("names", [
    ("photo_0000.jpg", "photo_0002.jpg", "photo_0010.jpg"),
    ("run02_img010.jpg", "run02_img020.jpg", "run10_img001.jpg"),
    ("frame0", "frame00", "frame2", "frame02", "frame10", "frame" + "9" * 5000),
])
def test_number_series_keep_parent_order_without_parsing_every_basename(names: tuple[str, ...]) -> None:
    folders = ("Run 2", "run 2", "run 02", "run ３", "run 10")
    expected = [f"{folder}/{name}" for name in names for folder in folders]
    priority = {path: i for i, path in enumerate(expected)}
    # Repeat whole paths to check stable ties in both directions too.
    paths = list(reversed(expected)) * (2048 // len(expected) + 1)
    rows = range(len(paths))
    for descending in (False, True):
        with patch("lenslet.browse.names.natural_name_key", wraps=natural_name_key) as parsed:
            actual = sort_by_filename(rows, paths.__getitem__, descending=descending)
        assert parsed.call_count == len(folders)
        assert actual == sorted(rows, key=lambda i: priority[paths[i]], reverse=descending)


@pytest.mark.parametrize("last", ["frame０００２.jpg", "Frame0002.jpg", "frame0002.png", "other.jpg"])
def test_last_name_can_require_full_natural_order(last: str) -> None:
    paths = [f"run 10/frame{i:04}.jpg" for i in range(2047)] + [f"run 2/{last}"]
    # Every basename is distinct. The folder must never outrank a case or
    # Unicode tie that only the original spelling resolves.
    for descending in (False, True):
        expected = sorted(paths, key=lambda path: natural_name_key(path.rpartition("/")[2]), reverse=descending)
        assert sort_by_filename(paths, str, descending=descending) == expected
        assert sort_by_filename(iter(paths), str, descending=descending) == expected
