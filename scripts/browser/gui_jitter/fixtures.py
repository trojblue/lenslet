"""Fixture dataset builder for GUI jitter probes."""

from __future__ import annotations

import json
from io import BytesIO
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
from PIL import Image, PngImagePlugin

from scripts.browser.gui_jitter.shared import write_bytes_atomic, write_json_atomic

METRICS_FIXTURE_ROW_COUNT = 1_585
METRICS_LATE_GROUP_COUNT = 100
METRICS_SHARED_CATEGORY = "model_evaluation_partition_for_second_review"


def register_embedding_fixture(target: Any, *, name: str = "probe", dimension: int = 4) -> None:
    """Expose a usable embedding column in a probe page or browser context."""
    target.route(
        "**/embeddings",
        lambda route: route.fulfill(json={
            "embeddings": [{"name": name, "dimension": dimension, "dtype": "float32", "metric": "cosine"}],
            "rejected": [],
        }),
    )


def inspector_storage_payload() -> dict[str, str | None]:
    return {
        "rightOpen": "1",
        "autoloadImageMetadata": "true",
        "sortSpec": json.dumps({"kind": "builtin", "key": "name", "dir": "asc"}),
        "sortKey": "name",
        "sortDir": "asc",
        "selectedMetric": None,
        "filterAst": json.dumps({"and": []}),
        "starFilters": json.dumps([]),
        "lenslet.inspector.sections": json.dumps(
            {
                "quickView": True,
                "overview": True,
                "compare": True,
                "metadata": True,
                "basics": True,
                "notes": True,
            }
        ),
    }


def build_fixture_dataset(root: Path, *, nested_scope: bool = False) -> None:
    for idx in range(12):
        write_image(
            root / f"sample_{idx:03d}.jpg",
            jpeg_payload(color=(32 + idx * 12, 72 + idx * 5, 144 - idx * 4)),
        )
    for idx in range(2):
        folder = root / "scope_a"
        if nested_scope and idx == 1:
            folder /= "variations"
        write_image(
            folder / f"scope_{idx:02d}.jpg",
            jpeg_payload(color=(160 + idx * 30, 64, 48 + idx * 40)),
        )
    build_inspector_fixture_images(root)
    write_fixture_items_parquet(root)
    write_metrics_fixture_parquet(root)
    write_fixture_labels_snapshot(root)


def build_inspector_fixture_images(root: Path) -> None:
    write_png_with_metadata(
        root / "quick_00_meta.png",
        itxt_chunks={
            "qfty_meta": json.dumps(
                {
                    "prompt": "alpha prompt",
                    "model": "alpha-model",
                    "lora": {"alpha-lora.safetensors": 0.8},
                }
            )
        },
        color=(72, 36, 120),
    )
    write_png_with_metadata(
        root / "quick_01_meta.png",
        itxt_chunks={
            "qfty_meta": json.dumps(
                {
                    "prompt": "beta prompt",
                    "model": "beta-model",
                    "lora": {"beta-lora.safetensors": 1.2},
                }
            )
        },
        color=(36, 126, 74),
    )
    write_png_with_metadata(
        root / ".lenslet" / "probe_source_alt" / "quick_01_meta.asset",
        itxt_chunks={
            "qfty_meta": json.dumps(
                {
                    "prompt": "beta prompt",
                    "model": "beta-model",
                    "lora": {"beta-lora.safetensors": 1.2},
                }
            )
        },
        color=(188, 42, 116),
    )
    write_png_with_metadata(
        root / "quick_02_plain.png",
        text_chunks={"comment": "no quick-view defaults"},
        color=(148, 72, 34),
    )
    write_png_with_metadata(
        root / "quick_03_meta.png",
        itxt_chunks={
            "qfty_meta": json.dumps(
                {
                    "prompt": "gamma prompt",
                    "model": "gamma-model",
                    "lora": {"gamma-lora.safetensors": 0.6},
                }
            )
        },
        color=(38, 96, 154),
    )


def fixture_image_paths(root: Path) -> list[Path]:
    allowed = {".jpg", ".jpeg", ".png", ".webp"}
    paths = [path for path in root.rglob("*") if path.is_file() and path.suffix.lower() in allowed]
    return sorted(paths, key=lambda path: path.relative_to(root).as_posix())


def write_fixture_labels_snapshot(root: Path) -> None:
    items: dict[str, Any] = {}
    for idx, image_path in enumerate(fixture_image_paths(root)):
        path = f"/{image_path.relative_to(root).as_posix()}"
        score = round((idx % 7) / 7.0, 6)
        sentinel = image_path.stem.replace("quick_", "")
        inspector_fixture = image_path.name.startswith("quick_")
        item = {
            "tags": [f"tag-{sentinel}"] if inspector_fixture else [],
            "notes": f"notes-{sentinel}" if inspector_fixture else "",
            "star": None,
            "version": 100,
            "updated_at": "",
            "updated_by": "probe",
        }
        item["metrics"] = {
            "probe_score": score,
            "probe_rank": float(idx),
        }
        items[path] = item

    write_json_atomic(
        root / ".lenslet" / "labels.snapshot.json",
        {
            "version": 1,
            "last_event_id": len(items),
            "items": items,
        },
    )


def write_fixture_items_parquet(root: Path) -> None:
    rows: list[dict[str, Any]] = []
    for idx, image_path in enumerate(fixture_image_paths(root)):
        rel_path = image_path.relative_to(root).as_posix()
        score = round((idx % 7) / 7.0, 6)
        source_alt = root / rel_path
        if image_path.name == "quick_01_meta.png":
            source_alt = root / ".lenslet" / "probe_source_alt" / "quick_01_meta.asset"
        rows.append(
            {
                "path": rel_path,
                "source": str((root / rel_path).resolve()),
                "source_alt": str(source_alt.resolve()),
                "metrics": {
                    "probe_score": score,
                    "probe_rank": float(idx),
                },
            }
        )
    table = pa.Table.from_pylist(rows)
    pq.write_table(table, root / "items.parquet")


def write_metrics_fixture_parquet(root: Path) -> None:
    source = str((root / "sample_000.jpg").resolve())
    rows = [
        {
            "path": f"metrics/item_{idx:04d}.jpg",
            "source": source,
            "source_alt": source,
            "quality_score": idx / (METRICS_FIXTURE_ROW_COUNT - 1),
            "contrast_score": 1 - (idx / (METRICS_FIXTURE_ROW_COUNT - 1)),
            **{
                f"zz_probe_metric_{field_index:02d}": (
                    (idx + field_index) % METRICS_FIXTURE_ROW_COUNT
                )
                / (METRICS_FIXTURE_ROW_COUNT - 1)
                for field_index in range(30)
            },
            "dataset_from": "gt" if idx % 2 == 0 else "synthetic",
            "review_group": f"review-{idx % 3}",
            METRICS_SHARED_CATEGORY: f"split-{idx % 3}",
            "empty_group": "placeholder",
            "explicit_empty_group": f"explicit-{idx % 2}",
            "error_group": f"error-{idx % 2}",
            "custom_group": f"known-{idx % 4}",
            "late_group": (
                f"late-{idx % 2}"
                if idx >= METRICS_FIXTURE_ROW_COUNT - METRICS_LATE_GROUP_COUNT
                else None
            ),
            "derived_group": f"derived-{idx % 5}",
        }
        for idx in range(METRICS_FIXTURE_ROW_COUNT)
    ]
    pq.write_table(pa.Table.from_pylist(rows), root / "metrics_items.parquet")


def jpeg_payload(color: tuple[int, int, int] = (44, 88, 132)) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (48, 32), color=color).save(buf, format="JPEG", quality=80)
    return buf.getvalue()


def write_image(path: Path, payload: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    write_bytes_atomic(path, payload)


def write_png_with_metadata(
    path: Path,
    *,
    text_chunks: dict[str, str] | None = None,
    itxt_chunks: dict[str, str] | None = None,
    color: tuple[int, int, int] = (72, 36, 120),
) -> None:
    meta = PngImagePlugin.PngInfo()
    for key, value in (text_chunks or {}).items():
        meta.add_text(key, value)
    for key, value in (itxt_chunks or {}).items():
        meta.add_itxt(key, value)
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (48, 32), color=color).save(path, format="PNG", pnginfo=meta)
