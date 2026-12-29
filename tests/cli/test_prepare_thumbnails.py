from __future__ import annotations

import asyncio
from contextlib import ExitStack
from io import BytesIO
import os
from pathlib import Path
import subprocess
import sys
from threading import Event
import time

import httpx
from PIL import Image
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from lenslet.cli import browse
from lenslet.cli.main import main
from lenslet.storage.source.media import MediaReadService, RemoteImage
from lenslet.storage.table.launch import TableLaunchRequest, prepare_table_launch
from lenslet.storage.table.storage import TableStorage
from lenslet.storage.thumbnail_cache import ReadThumbnail, ReducedImage, ThumbnailResult
from lenslet.web.cache.thumbs import ThumbCache
from lenslet.workspace import Workspace


def _photo(path: Path, color: str = "blue") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (240, 320), color).save(path)


def _table(path: Path, sources: list[str], column: str = "photo") -> None:
    pq.write_table(pa.table({
        column: sources,
        "review": [f"Run 3/{i + 1}.jpg" for i in range(len(sources))],
        "mtime": [1_700_000_000 - i for i in range(len(sources))],
    }), path)


_COLUMNS = ["--source-column", "photo", "--path-column", "review"]


@pytest.mark.parametrize("kind", ["directory", "parquet", "items"])
@pytest.mark.parametrize("no_write", [False, True])
def test_offline_window_matches_the_reopened_gallery(
    kind: str, no_write: bool, tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    root = tmp_path / "gallery"
    photos = root / "Run 3" if kind == "directory" else tmp_path / "originals"
    root.mkdir()
    sources = ["third.jpg", "first.jpg", "last.jpg", "second.jpg"]
    for i, source in enumerate(sources):
        _photo(photos / source)
        os.utime(photos / source, (1_700_000_000 + i,) * 2)
    target = root
    options = ["--thumb-size", "96", "--thumb-quality", "81"]
    if kind != "directory":
        table = root / ("items.parquet" if kind == "items" else "photos.parquet")
        _table(table, sources)
        if kind == "parquet":
            target = table
        options += [*_COLUMNS, "--base-dir", str(photos)]
    if no_write:
        options.append("--no-write")
    monkeypatch.setattr(Workspace, "temp_root", staticmethod(lambda: tmp_path / "temp"))
    originals = {p: p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()}
    argv = [str(target), *options]
    with monkeypatch.context() as patch:
        patch.setattr(browse, "_plan_browse_launch_or_exit", lambda _: pytest.fail("started server"))
        main([*argv, "--prepare-thumbnails", "2", "--offset", "1", "--folder", "/Run 3"])
    assert "Continue with --offset 3" in capsys.readouterr().out
    assert all(path.read_bytes() == data for path, data in originals.items())
    assert not list(tmp_path.rglob("*labels*"))
    assert not list(tmp_path.rglob("*.lenslet.json"))
    if no_write:
        assert not list(root.rglob("*.thumb"))
        assert not (root / ".lenslet").exists()
    assert len(list(tmp_path.rglob("*.thumb"))) == 2

    # Use the normal app and its actual query order. An untrusted origin sees
    # a read-only gallery and the same thumbnails as a local writer.
    args = browse._parse_browse_args_or_exit([*argv, "--port", "7070"])
    app = browse._create_browse_app_or_exit(browse._plan_browse_launch_or_exit(args))

    async def check() -> None:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:7070",
            headers={"X-Lenslet-Client-Session": "prepared", "X-Lenslet-Query-Revision": "1"},
        ) as client:
            for origin, writable in [("https://viewer.test", False), ("http://127.0.0.1:7070", True)]:
                client.headers["Origin"] = origin
                health = (await client.get("/health")).raise_for_status().json()
                assert health["can_write"] is writable
                response = await client.post("/folders/query", json={
                    "path": "/Run 3", "recursive": True, "offset": 1, "limit": 2,
                })
                items = response.raise_for_status().json()["items"]
                assert len(items) == 2
                for item in items:
                    thumb = (await client.get("/thumb", params={"path": item["path"]})).raise_for_status()
                    with Image.open(BytesIO(thumb.content)) as image:
                        assert image.size == (96, 128)
            counters = (await client.get("/health")).json()["hotpath"]["counters"]
            assert counters["thumbnail_disk_total"] == 2
            assert counters.get("thumbnail_generated_total", 0) == 0

    asyncio.run(check())


def test_aliases_repair_and_profile_changes(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    _photo(tmp_path / "a.jpg")
    (tmp_path / "b.jpg").write_bytes(b"broken")
    table = tmp_path / "photos.parquet"
    _table(table, ["a.jpg", "a.jpg", "b.jpg", "a.jpg"])
    argv = [str(table), *_COLUMNS, "--prepare-thumbnails", "4"]
    with pytest.raises(SystemExit) as exc:
        main(argv)
    assert exc.value.code == 1
    report = capsys.readouterr().out
    assert "wrote 1, reused 2" in report
    assert "--offset 2 " in report
    _photo(tmp_path / "b.jpg")
    main(argv)
    assert "wrote 1, reused 3" in capsys.readouterr().out
    assert len(list(tmp_path.rglob("*.thumb"))) == 2
    main([*argv, "--thumb-quality", "90"])
    assert len(list(tmp_path.rglob("*.thumb"))) == 4
    _photo(tmp_path / "a.jpg", color="red")
    main(argv)
    assert len(list(tmp_path.rglob("*.thumb"))) == 5


def test_later_alias_rechecks_a_replaced_original(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    sources = ["a.jpg", "b.jpg", "c.jpg", "d.jpg", "a.jpg"]
    for name in set(sources):
        _photo(tmp_path / name)
    table = tmp_path / "photos.parquet"
    _table(table, sources)
    replacement = tmp_path / "new.jpg"
    _photo(replacement, "red")
    write = ThumbCache.set

    def replace_after_first(cache: ThumbCache, key: str, image: ReducedImage, *, evict: bool = True) -> bool:
        ok = write(cache, key, image, evict=evict)
        if replacement.exists():
            replacement.replace(tmp_path / "a.jpg")
        return ok

    monkeypatch.setattr(ThumbCache, "set", replace_after_first)
    main([str(table), *_COLUMNS, "--prepare-thumbnails", "5"])
    assert "wrote 5, reused 0" in capsys.readouterr().out


def test_interrupt_and_full_cache_keep_an_ordered_prefix(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    for i in range(3):
        _photo(tmp_path / f"{i}.jpg")
    argv = [str(tmp_path), "--prepare-thumbnails", "3"]
    write = ThumbCache.set
    calls = 0

    def interrupt(cache: ThumbCache, key: str, image: ReducedImage, *, evict: bool = True) -> bool:
        nonlocal calls
        calls += 1
        if calls == 2:
            raise KeyboardInterrupt
        return write(cache, key, image, evict=evict)

    with monkeypatch.context() as patch:
        patch.setattr(ThumbCache, "set", interrupt)
        with pytest.raises(SystemExit) as exc:
            main(argv)
    assert exc.value.code == 130
    report = capsys.readouterr().out
    assert "Stopping." in report and "--offset 1 " in report
    first, = tmp_path.rglob("*.thumb")
    modified = first.stat().st_mtime_ns
    # Fill the remaining budget with a previous render.
    old = first.with_name("older.webp")
    old.write_bytes(bytes(2**20 - first.stat().st_size))
    with pytest.raises(SystemExit) as exc:
        main([*argv, "--thumb-cache-mib", "1"])
    assert exc.value.code == 1
    report = capsys.readouterr()
    assert "--offset 1 " in report.out and "--thumb-cache-mib" in report.err
    assert old.exists() and first.stat().st_mtime_ns == modified
    main([*argv, "--thumb-cache-mib", "2", "--offset", "1"])
    assert "wrote 2, reused 0" in capsys.readouterr().out
    assert len(list(tmp_path.rglob("*.thumb"))) == 3
    assert old.exists() and first.stat().st_mtime_ns == modified


def test_only_one_preparation_can_spend_a_cache_budget(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    for name in ("a.jpg", "b.jpg"):
        _photo(tmp_path / name)
    table = tmp_path / "photos.parquet"
    _table(table, ["a.jpg", "b.jpg"])
    argv = [str(table), *_COLUMNS, "--prepare-thumbnails", "1", "--thumb-cache-mib", "1"]
    next_window = [*argv, "--offset", "1"]
    monkeypatch.setattr(Workspace, "temp_root", staticmethod(lambda: tmp_path / "temp"))
    write = ThumbCache.set

    def concurrent_write(cache: ThumbCache, key: str, image: ReducedImage, *, evict: bool) -> bool:
        # Hold the first CLI just before its first disk write. The two
        # commands cannot rely on a shared thread lock or Python state.
        other = subprocess.run(
            [sys.executable, "-m", "lenslet.cli", *next_window],
            cwd=Path(browse.__file__).resolve().parents[2],
            capture_output=True, text=True, timeout=15,
        )
        assert other.returncode == 1 and "Wait for it to finish" in other.stderr
        assert not list(cache.root.rglob("*.thumb"))
        monkeypatch.setattr(ThumbCache, "set", write)
        main([*next_window, "--no-write"])
        return write(cache, key, image, evict=evict)

    monkeypatch.setattr(ThumbCache, "set", concurrent_write)
    main(argv)
    main(next_window)
    assert len(list((tmp_path / "temp").rglob("*.thumb"))) == 1
    assert len(list(Path(f"{table}.cache").rglob("*.thumb"))) == 2


def test_later_alias_winning_the_decode_still_commits_the_first_row_first(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    _photo(tmp_path / "a.jpg")
    table = tmp_path / "photos.parquet"
    _table(table, ["a.jpg", "./a.jpg"])
    cache = Path(f"{table}.cache") / "thumbs"
    cache.mkdir(parents=True)
    (cache / "full.webp").write_bytes(bytes(2**20))
    resolved = Event()
    resolve = TableStorage.resolve_thumbnail

    def later_first(storage: TableStorage, path: str, read: ReadThumbnail) -> ThumbnailResult:
        if path.endswith("1.jpg"):
            assert resolved.wait(3)
        result = resolve(storage, path, read)
        resolved.set()
        return result

    monkeypatch.setattr("lenslet.cli.prepare.thumb_worker_count", lambda: 2)
    monkeypatch.setattr(TableStorage, "resolve_thumbnail", later_first)
    argv = [str(table), *_COLUMNS, "--prepare-thumbnails", "2"]
    with pytest.raises(SystemExit):
        main([*argv, "--thumb-cache-mib", "1"])
    assert "--offset 0 " in capsys.readouterr().out
    assert not list(cache.rglob("*.thumb"))
    resolved.clear()
    main([*argv, "--thumb-cache-mib", "2"])
    assert "wrote 1, reused 1" in capsys.readouterr().out
    assert len(list(cache.rglob("*.thumb"))) == 1


@pytest.mark.parametrize("column", ["photo", "s3key"])
def test_remote_downloads_require_a_limit_and_obey_cache_policy(
    column: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    table = tmp_path / "photos.parquet"
    suffix = "" if column == "s3key" else ".jpg"
    sources = [
        f"https://example.test/one{suffix}?signature=private",
        f"s3://photos/two{suffix}",
        f"https://example.test/three{suffix}",
    ]
    _table(table, sources, column)
    data = BytesIO()
    Image.new("RGB", (40, 80)).save(data, format="JPEG")
    requests: list[str] = []

    def remote(
        _self: MediaReadService, _path: str, source: str, *, lifetime: ExitStack | None = None,
    ) -> RemoteImage:
        requests.append(source)
        return RemoteImage(data.getvalue(), cacheable=source == sources[1])

    monkeypatch.setattr(MediaReadService, "read_remote_image", remote)
    monkeypatch.setattr(
        MediaReadService, "remote_header_info", lambda *a, **kw: pytest.fail("unexpected remote probe"),
    )
    monkeypatch.setattr(
        TableStorage, "_source_header_is_image", lambda *a: pytest.fail("unexpected sample"),
    )
    argv = [str(table), "--source-column", column, "--path-column", "review", "--prepare-thumbnails", "3"]
    main(argv)
    assert not requests
    assert "remote rows skipped 3" in capsys.readouterr().out
    with pytest.raises(SystemExit) as exc:
        main([*argv, "--remote-limit", "2"])
    assert exc.value.code == 1
    assert sorted(requests) == sorted(sources[:2])
    assert len(list(tmp_path.rglob("*.thumb"))) == 1
    report = capsys.readouterr()
    assert "rows excluded by cache policy 1" in report.out and "remote rows skipped 1" in report.out
    assert "signature" not in report.out + report.err


def test_expiring_remote_aliases_are_never_reported_as_prepared(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    table = tmp_path / "photos.parquet"
    _table(table, ["https://example.test/photo.jpg"] * 5)
    data = BytesIO()
    Image.new("RGB", (40, 80)).save(data, format="JPEG")

    def remote(*args: object, **kwargs: object) -> RemoteImage:
        return RemoteImage(data.getvalue(), cacheable=True, expires_at=time.monotonic() + 60)

    monkeypatch.setattr(MediaReadService, "read_remote_image", remote)
    with pytest.raises(SystemExit) as exc:
        main([str(table), *_COLUMNS, "--prepare-thumbnails", "5", "--remote-limit", "5"])
    assert exc.value.code == 1
    report = capsys.readouterr()
    assert "wrote 0, reused 0, rows excluded by cache policy 5" in report.out
    assert "permissions" not in report.err
    assert not list(tmp_path.rglob("*.thumb"))


def test_ambiguous_remote_sample_cannot_shift_an_offline_window(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    table = tmp_path / "photos.parquet"
    _table(table, ["https://example.test/one?signature=private", "local.jpg"])
    _photo(tmp_path / "local.jpg")
    samples: list[str] = []

    def probe(_self: TableStorage, source: str) -> bool:
        samples.append(source)
        return True

    monkeypatch.setattr(TableStorage, "_source_header_is_image", probe)
    argv = [str(table), *_COLUMNS, "--prepare-thumbnails", "1", "--offset", "1"]
    for limit in ("0", "1"):
        with pytest.raises(SystemExit) as exc:
            main([*argv, "--remote-limit", limit])
        assert exc.value.code == 1
        report = capsys.readouterr()
        assert "header check" in report.err and "signature" not in report.err
    assert not samples and not list(tmp_path.rglob("*.thumb"))
    # A normal gallery launch retains its existing source detection.
    launch = prepare_table_launch(TableLaunchRequest(
        parquet_path=table, base_dir=str(tmp_path), source_column="photo", path_column="review",
        cache_dimensions=False, skip_dimension_probe=True,
    ))
    assert launch.storage.total_items() == 2
    assert len(samples) == 1


def test_invalid_preparation_options_are_rejected_before_launch() -> None:
    invalid = [["--folder", "/"], ["--offset", "0"], ["--remote-limit", "0"], ["--prepare-thumbnails", "0"]]
    invalid.extend(
        ["--prepare-thumbnails", "5", *bad] for bad in (
            ["--share"], ["--embed"], ["--reload"], ["--allow-remote-writes"], ["--no-thumb-cache"],
            ["--write-source-dimensions"], ["--probe-dimensions"], ["--remote-limit", "6"],
            ["--offset", "-1"], ["--thumb-size", "0"], ["--thumb-quality", "101"],
        )
    )
    for options in invalid:
        with pytest.raises(SystemExit) as exc:
            browse._parse_browse_args_or_exit([".", *options])
        assert exc.value.code == 2


def test_preparation_rejects_remote_tables_and_distinguishes_missing_folders(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    _photo(tmp_path / "photo.jpg")
    prepare = ["--prepare-thumbnails", "10"]
    with pytest.raises(SystemExit):
        main(["https://example.test/table.parquet", *prepare, "--remote-limit", "1"])
    assert "local directory or Parquet" in capsys.readouterr().err
    with pytest.raises(SystemExit):
        main([str(tmp_path), *prepare, "--folder", "/missing"])
    assert "folder not found" in capsys.readouterr().err
    main([str(tmp_path), *prepare, "--offset", "1"])
    assert "No rows remain" in capsys.readouterr().out
    assert not list(tmp_path.rglob("*.thumb"))
