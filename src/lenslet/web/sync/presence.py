from __future__ import annotations

import threading
import time
from dataclasses import dataclass
from typing import Any
from uuid import uuid4


@dataclass(frozen=True)
class PresenceCount:
    gallery_id: str
    viewing: int
    editing: int


@dataclass
class _PresenceSession:
    client_id: str
    gallery_id: str
    last_view: float
    last_edit: float = 0.0


class PresenceLeaseError(Exception):
    pass


class PresenceMetrics:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._invalid_lease_total = 0

    def record_invalid_lease(self) -> None:
        with self._lock:
            self._invalid_lease_total += 1

    def snapshot(self) -> dict[str, int]:
        with self._lock:
            return {"invalid_lease_total": self._invalid_lease_total}


class PresenceScopeError(Exception):
    def __init__(self, expected_gallery_id: str, actual_gallery_id: str) -> None:
        super().__init__(f"scope mismatch: expected={expected_gallery_id}, actual={actual_gallery_id}")
        self.expected_gallery_id = expected_gallery_id
        self.actual_gallery_id = actual_gallery_id


class PresenceTracker:
    def __init__(self, view_ttl: float = 75.0, edit_ttl: float = 60.0) -> None:
        self._view_ttl = view_ttl
        self._edit_ttl = edit_ttl
        self._lock = threading.Lock()
        # Pages renew, move and leave independently. A browser's cookie
        # identifies the owner of each lease and counts once in each folder.
        self._leases: dict[str, _PresenceSession] = {}
        self._stale_pruned_total = 0

    @property
    def view_ttl_seconds(self) -> float:
        return self._view_ttl

    @property
    def edit_ttl_seconds(self) -> float:
        return self._edit_ttl

    def _is_viewing(self, session: _PresenceSession, now: float) -> bool:
        return (now - session.last_view) <= self._view_ttl

    def _is_editing(self, session: _PresenceSession, now: float) -> bool:
        if session.last_edit <= 0.0:
            return False
        return (now - session.last_edit) <= self._edit_ttl

    def _prune_stale_locked(self, now: float) -> set[str]:
        stale = [
            lease for lease, session in self._leases.items()
            if not self._is_viewing(session, now) and not self._is_editing(session, now)
        ]
        self._stale_pruned_total += len(stale)
        return {self._leases.pop(lease).gallery_id for lease in stale}

    def _counts_payloads_locked(self, scopes: set[str], now: float) -> list[PresenceCount]:
        viewers: dict[str, set[str]] = {scope: set() for scope in scopes}
        editors: dict[str, set[str]] = {scope: set() for scope in scopes}
        for session in self._leases.values():
            scope = session.gallery_id
            if scope not in scopes:
                continue
            if self._is_viewing(session, now):
                viewers[scope].add(session.client_id)
            if self._is_editing(session, now):
                editors[scope].add(session.client_id)
        return [PresenceCount(scope, len(viewers[scope]), len(editors[scope])) for scope in sorted(scopes)]

    def _session_for_lease_locked(self, client_id: str, lease_id: str) -> _PresenceSession:
        session = self._leases.get(lease_id)
        if session is None or session.client_id != client_id:
            raise PresenceLeaseError("invalid lease")
        return session

    def _touch_locked(
        self,
        gallery_id: str,
        client_id: str,
        now: float,
        lease_id: str | None = None,
        *,
        editing: bool,
    ) -> tuple[str, list[PresenceCount]]:
        affected = self._prune_stale_locked(now)
        affected.add(gallery_id)
        if lease_id is None:
            lease_id = uuid4().hex
            session = _PresenceSession(client_id, gallery_id, last_view=now)
            self._leases[lease_id] = session
        else:
            session = self._session_for_lease_locked(client_id, lease_id)
            if session.gallery_id != gallery_id:
                affected.add(session.gallery_id)
                session.gallery_id = gallery_id
                session.last_edit = 0.0
            session.last_view = now
        if editing:
            session.last_edit = now
        return lease_id, self._counts_payloads_locked(affected, now)

    def join(self, gallery_id: str, client_id: str, lease_id: str | None = None) -> tuple[str, list[PresenceCount]]:
        return self.touch_view(gallery_id, client_id, lease_id)

    def touch_view(
        self,
        gallery_id: str,
        client_id: str,
        lease_id: str | None = None,
    ) -> tuple[str, list[PresenceCount]]:
        now = time.monotonic()
        with self._lock:
            return self._touch_locked(gallery_id, client_id, now, lease_id=lease_id, editing=False)

    def touch_edit(
        self,
        gallery_id: str,
        client_id: str,
        lease_id: str | None = None,
    ) -> tuple[str, list[PresenceCount]]:
        now = time.monotonic()
        with self._lock:
            return self._touch_locked(gallery_id, client_id, now, lease_id=lease_id, editing=True)

    def move(
        self,
        from_gallery_id: str,
        to_gallery_id: str,
        client_id: str,
        lease_id: str,
    ) -> list[PresenceCount]:
        now = time.monotonic()
        with self._lock:
            affected = self._prune_stale_locked(now)
            session = self._session_for_lease_locked(client_id, lease_id)
            current = session.gallery_id
            if current == to_gallery_id:
                session.last_view = now
                affected.add(current)
                return self._counts_payloads_locked(affected, now)
            if current != from_gallery_id:
                raise PresenceScopeError(expected_gallery_id=from_gallery_id, actual_gallery_id=current)
            session.gallery_id = to_gallery_id
            session.last_view = now
            session.last_edit = 0.0
            affected.add(current)
            affected.add(to_gallery_id)
            return self._counts_payloads_locked(affected, now)

    def leave(
        self,
        gallery_id: str,
        client_id: str,
        lease_id: str,
        *,
        pending_gallery_id: str | None = None,
    ) -> tuple[bool, list[PresenceCount]]:
        now = time.monotonic()
        with self._lock:
            affected = self._prune_stale_locked(now)
            affected.add(gallery_id)
            if lease_id not in self._leases and not any(s.client_id == client_id for s in self._leases.values()):
                return False, self._counts_payloads_locked(affected, now)
            session = self._session_for_lease_locked(client_id, lease_id)
            # An unload beacon may arrive on either side of the last move.
            # Check its endpoints and the exact lease in one critical section.
            if session.gallery_id not in (gallery_id, pending_gallery_id):
                raise PresenceScopeError(expected_gallery_id=gallery_id, actual_gallery_id=session.gallery_id)
            affected.add(session.gallery_id)
            del self._leases[lease_id]
            return True, self._counts_payloads_locked(affected, now)

    def snapshot_counts(self) -> dict[str, PresenceCount]:
        now = time.monotonic()
        with self._lock:
            self._prune_stale_locked(now)
            scopes = {session.gallery_id for session in self._leases.values()}
            return {count.gallery_id: count for count in self._counts_payloads_locked(scopes, now)}

    def debug_state(self) -> dict[str, Any]:
        with self._lock:
            leases = {
                lease_id: {
                    "client_id": session.client_id,
                    "gallery_id": session.gallery_id,
                    "last_view": session.last_view,
                    "last_edit": session.last_edit,
                }
                for lease_id, session in self._leases.items()
            }
            return {
                "leases": leases,
                "stale_pruned_total": self._stale_pruned_total,
            }

    def diagnostics(self) -> dict[str, int]:
        with self._lock:
            return {
                "active_clients": len({session.client_id for session in self._leases.values()}),
                "active_scopes": len({session.gallery_id for session in self._leases.values()}),
                "stale_pruned_total": self._stale_pruned_total,
            }
