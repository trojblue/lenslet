import pytest

from lenslet.web.sync import events


def test_durable_upgrade_refreshes_expiry_without_changing_eviction_order(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = 0.0
    monkeypatch.setattr(events, "monotonic", lambda: now)
    cache = events.IdempotencyCache(ttl_seconds=10, max_entries=2)
    event = {"boot_epoch": "a", "event_id": 1}
    pending: events.IdempotencyPayload = {"accepted_event": event, "persistence": "pending"}
    saved: events.IdempotencyPayload = {"accepted_event": event, "persistence": "saved"}

    cache.set("first", 200, pending)
    now = 1
    cache.set("conflict", 409, {})
    now = 6
    cache.set("first", 200, saved)
    now = 11
    assert cache.get("conflict") == (409, {})
    now = 12
    assert cache.get("conflict") is None
    assert cache.get("first") == (200, saved)

    cache.set("second", 200, pending)
    cache.set("first", 200, saved)
    cache.set("first", 200, pending)
    assert cache.get("first") == (200, saved)
    cache.set("third", 200, pending)
    assert cache.get("first") is None
    assert cache.get("second") == (200, pending)
    assert cache.get("third") == (200, pending)


def test_reseeding_replaces_old_expiry_entries_and_respects_capacity(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = 0.0
    monkeypatch.setattr(events, "monotonic", lambda: now)
    cache = events.IdempotencyCache(ttl_seconds=10, max_entries=2)
    cache.set("previous", 409, {})
    now = 5
    cache.seed(
        {key: {"status": 200, "payload": {"mutation_id": key}} for key in ("a", "b", "c")},
        replace=True,
    )
    now = 11
    assert cache.get("previous") is None
    assert cache.get("a") is None
    assert cache.get("b") == (200, {"mutation_id": "b"})
    cache.seed({"b": {"status": 200, "payload": {"persistence": "saved"}}})
    now = 16
    assert cache.get("c") is None
    assert cache.get("b") == (200, {"persistence": "saved"})
    now = 22
    assert cache.get("b") is None
