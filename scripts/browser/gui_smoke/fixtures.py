from __future__ import annotations

from io import BytesIO
from pathlib import Path
from typing import Any

from PIL import ExifTags, Image


def build_fixture_dataset(root: Path) -> None:
    # Equal-size JPEGs with different fields exercise missing cells in a wide comparison.
    payloads = (
        _build_jpeg_payload(ExifTags.Base.ImageDescription),
        _build_jpeg_payload(ExifTags.Base.Artist),
    )
    for folder, count in (("alpha", 1_600), ("beta", 1_200)):
        for idx in range(count):
            _write_image(root / folder / f"{folder}_{idx:04d}.jpg", payloads[idx % 2])
    for idx in range(90):
        _write_image(root / f"tree_{idx:03d}" / f"tree_{idx:03d}_sample.jpg", payloads[idx % 2])


def _write_table_fixture(
    root: Path, filename: str, label: str, columns: dict[str, list[Any]],
) -> Path:
    try:
        import pyarrow as pa
        import pyarrow.parquet as pq
    except ImportError as exc:  # pragma: no cover - runtime dependency guard
        raise RuntimeError(f"pyarrow is required for {label} GUI smoke fixtures") from exc

    _write_image(root / "shared.jpg", _build_jpeg_payload())
    target = root / filename
    pq.write_table(pa.table(columns), target)
    return target


def build_derived_metric_table_fixture(root: Path, row_count: int = 5_006) -> Path:
    indexes = range(row_count)
    columns: dict[str, list[Any]] = {
        "image_path": ["shared.jpg"] * row_count,
        "path": [f"ranked/item_{idx:04d}.jpg" for idx in indexes],
        "q1": [(idx % 7) / 10 for idx in indexes],
        "q2": [(idx % 5) / 10 for idx in indexes],
        "q3": [(idx % 3) / 10 for idx in indexes],
        "q4": [float(idx % 4) for idx in indexes],
        "q5": [float(idx % 5) for idx in indexes],
        "q6": [float(idx % 6) for idx in indexes],
        "dataset_from": ["gt" if idx % 11 == 0 else "train" for idx in indexes],
    }
    # The balanced and outlier rows exercise different ranking formulas.
    if row_count > 1:
        columns["q1"][1] = columns["q2"][1] = columns["q3"][1] = 1.0
        columns["dataset_from"][1] = "gt"
    if row_count > 2:
        columns["q1"][2] = 50.0
        columns["q2"][2] = columns["q3"][2] = 0.0
    return _write_table_fixture(root, "items.parquet", "derived metric", columns)


def build_backend_browse_filter_table_fixture(root: Path, row_count: int = 1_006) -> Path:
    indexes = range(row_count)
    first_target = row_count - 2
    columns: dict[str, list[Any]] = {
        "image_path": ["shared.jpg"] * row_count,
        "path": [
            f"backend-query/{'target' if idx >= first_target else 'other'}_{idx:04d}.jpg"
            for idx in indexes
        ],
        "mtime": [1_700_000_000 + (row_count - idx) for idx in indexes],
        "quality_score": [(idx % 10) / 10 for idx in indexes],
        "source_column": [
            "v0603_ema14k_image_url" if idx >= first_target else "other_source" for idx in indexes
        ],
    }
    return _write_table_fixture(root, "backend_browse_filter.parquet", "backend browse filter", columns)


def _build_jpeg_payload(
    field: ExifTags.Base | None = None,
    color: tuple[int, int, int] = (44, 88, 132),
) -> bytes:
    buf = BytesIO()
    tags = Image.Exif()
    if field is not None:
        tags[field] = "Lenslet"
    Image.new("RGB", (24, 18), color=color).save(
        buf, format="JPEG", quality=80, exif=tags.tobytes() if tags else b""
    )
    return buf.getvalue()


def _write_image(path: Path, payload: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(payload)
