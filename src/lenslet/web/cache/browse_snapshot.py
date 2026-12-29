"""Snapshot payload types for recursive browse cache windows."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, TypedDict

from ...metrics import normalize_metric_mapping
from ...storage.image_media import ImageMime, normalize_image_mime
from ..paths import canonical_item_path


def _coerce_int(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def _coerce_float(value: Any) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


def _coerce_optional_text(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _normalize_text_map(raw: Any) -> dict[str, str] | None:
    if not isinstance(raw, dict):
        return None
    result: dict[str, str] = {}
    for key, value in raw.items():
        key_text = str(key).strip()
        value_text = str(value).strip()
        if key_text and value_text:
            result[key_text] = value_text
    return result or None


class _RecursiveCachedItemSnapshotPayloadRequired(TypedDict):
    path: str
    name: str
    mime: ImageMime
    width: int
    height: int
    size: int
    mtime: float


class RecursiveCachedItemSnapshotPayload(_RecursiveCachedItemSnapshotPayloadRequired, total=False):
    url: str
    source: str
    metrics: dict[str, float]
    metric_labels: dict[str, str]
    categoricals: dict[str, str]


@dataclass(frozen=True, slots=True)
class RecursiveCachedItemSnapshot:
    path: str
    name: str
    mime: ImageMime
    width: int
    height: int
    size: int
    mtime: float
    url: str | None = None
    source: str | None = None
    metrics: dict[str, float] | None = None
    metric_labels: dict[str, str] | None = None
    categoricals: dict[str, str] | None = None

    @classmethod
    def from_cached_item(cls, cached: Any) -> "RecursiveCachedItemSnapshot":
        name = str(getattr(cached, "name", ""))
        return cls(
            path=canonical_item_path(str(getattr(cached, "path", ""))),
            name=name,
            mime=normalize_image_mime(getattr(cached, "mime", None), name),
            width=_coerce_int(getattr(cached, "width", 0)),
            height=_coerce_int(getattr(cached, "height", 0)),
            size=_coerce_int(getattr(cached, "size", 0)),
            mtime=_coerce_float(getattr(cached, "mtime", 0)),
            url=_coerce_optional_text(getattr(cached, "url", None)),
            source=_coerce_optional_text(getattr(cached, "source", None)),
            metrics=normalize_metric_mapping(getattr(cached, "metrics", None)),
            metric_labels=_normalize_text_map(getattr(cached, "metric_labels", None)),
            categoricals=_normalize_text_map(getattr(cached, "categoricals", None)),
        )

    @classmethod
    def from_payload(cls, payload: Any) -> "RecursiveCachedItemSnapshot":
        if not isinstance(payload, dict):
            raise ValueError("invalid cached item payload")
        name = str(payload.get("name", ""))
        return cls(
            path=canonical_item_path(str(payload.get("path", ""))),
            name=name,
            mime=normalize_image_mime(payload.get("mime"), name),
            width=_coerce_int(payload.get("width", 0)),
            height=_coerce_int(payload.get("height", 0)),
            size=_coerce_int(payload.get("size", 0)),
            mtime=_coerce_float(payload.get("mtime", 0)),
            url=_coerce_optional_text(payload.get("url")),
            source=_coerce_optional_text(payload.get("source")),
            metrics=normalize_metric_mapping(payload.get("metrics")),
            metric_labels=_normalize_text_map(payload.get("metric_labels")),
            categoricals=_normalize_text_map(payload.get("categoricals")),
        )

    def to_payload(self) -> RecursiveCachedItemSnapshotPayload:
        payload: RecursiveCachedItemSnapshotPayload = {
            "path": self.path,
            "name": self.name,
            "mime": self.mime,
            "width": self.width,
            "height": self.height,
            "size": self.size,
            "mtime": self.mtime,
        }
        if self.url:
            payload["url"] = self.url
        if self.source:
            payload["source"] = self.source
        metrics = normalize_metric_mapping(self.metrics)
        if metrics is not None:
            payload["metrics"] = metrics
        if self.metric_labels is not None:
            payload["metric_labels"] = self.metric_labels
        if self.categoricals is not None:
            payload["categoricals"] = self.categoricals
        return payload


@dataclass(frozen=True, slots=True)
class RecursiveSnapshotWindow:
    scope_path: str
    sort_mode: str
    generation: str
    items: tuple[RecursiveCachedItemSnapshot, ...]

    @property
    def total_items(self) -> int:
        return len(self.items)
