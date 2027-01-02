from __future__ import annotations

from collections.abc import Iterable, Iterator, Mapping
from typing import Any

from ..browse.ratings import normalize_rating
from ..metrics import normalize_metric_mapping
from .base import PersistedSidecarRecord, SidecarState


def copy_sidecar_state(sidecar: SidecarState | PersistedSidecarRecord) -> SidecarState:
    copied = dict(sidecar)
    if isinstance(copied.get("tags"), list):
        copied["tags"] = list(copied["tags"])
    if isinstance(copied.get("metrics"), dict):
        copied["metrics"] = dict(copied["metrics"])
    return copied


def default_sidecar_state() -> SidecarState:
    return {
        "tags": [],
        "notes": "",
        "star": None,
        "version": 1,
        "updated_at": "",
        "updated_by": "server",
    }


def sidecar_version(sidecar: SidecarState) -> int:
    version = sidecar.get("version")
    return version if isinstance(version, int) else 1


def ensure_sidecar_fields(sidecar: SidecarState) -> SidecarState:
    if not isinstance(sidecar.get("tags"), list):
        sidecar["tags"] = []
    if not isinstance(sidecar.get("notes"), str):
        sidecar["notes"] = ""
    sidecar["star"] = normalize_rating(sidecar.get("star"))
    sidecar["version"] = sidecar_version(sidecar)
    if not isinstance(sidecar.get("updated_at"), str):
        sidecar["updated_at"] = ""
    if not isinstance(sidecar.get("updated_by"), str):
        sidecar["updated_by"] = "server"
    return sidecar


class SidecarStateMixin:
    # Replace stored records on commit. Readers and editors get detached
    # values, so independent galleries can share unchanged records safely.
    _sidecars: dict[str, SidecarState]

    def _sidecar_snapshot_key(self, path: str) -> str:
        return self._sidecar_replace_key(path)

    def _sidecar_replace_key(self, path: str) -> str:
        raise NotImplementedError

    def get_sidecar_readonly(self, path: str) -> SidecarState:
        sidecar = self._sidecars.get(self._sidecar_snapshot_key(path))
        return default_sidecar_state() if sidecar is None else copy_sidecar_state(sidecar)

    def sidecar_enrichment_for_path(self, path: str) -> dict[str, Any]:
        return {}

    def set_sidecar(self, path: str, sidecar: SidecarState) -> None:
        key = self._sidecar_snapshot_key(path)
        self._sidecars[key] = copy_sidecar_state(sidecar)

    def sidecar_items(self) -> list[tuple[str, SidecarState]]:
        return [(path, copy_sidecar_state(sidecar)) for path, sidecar in self._sidecars.items()]

    def _stored_sidecars(self, paths: Iterable[str]) -> Iterator[tuple[str, SidecarState]]:
        sidecars = self._sidecars
        if not sidecars:
            return
        for path in paths:
            key = self._sidecar_snapshot_key(path)
            sidecar = sidecars.get(key)
            if sidecar is not None:
                yield key, sidecar

    def sidecar_snapshot_for_paths(self, paths: Iterable[str]) -> dict[str, SidecarState]:
        return {key: copy_sidecar_state(state) for key, state in self._stored_sidecars(paths)}

    def sidecar_metric_keys_for_paths(self, paths: Iterable[str]) -> set[str]:
        """Discover measured fields without copying every annotation into a snapshot."""
        keys: set[str] = set()
        for _, state in self._stored_sidecars(paths):
            if metrics := state.get("metrics"):
                keys.update(normalize_metric_mapping(metrics) or ())
        return keys

    def restore_sidecars(self, records: Mapping[str, PersistedSidecarRecord]) -> None:
        """Keep newer edits on a retry and preserve fields outside the journal."""
        merged = self._sidecars
        for path, record in records.items():
            key = self._sidecar_snapshot_key(path)
            previous = merged.get(key)
            # A preloaded review may already have values at revision one.
            if record["version"] <= (sidecar_version(previous) if previous is not None else 0):
                continue
            if merged is self._sidecars:
                merged = self._sidecars.copy()
            state = copy_sidecar_state(record)
            merged[key] = {**previous, **state} if previous else state
        self._sidecars = merged

    def replace_sidecars(self, sidecars: dict[str, SidecarState]) -> None:
        self._sidecars = {
            self._sidecar_replace_key(path): copy_sidecar_state(sidecar)
            for path, sidecar in sidecars.items()
        }
