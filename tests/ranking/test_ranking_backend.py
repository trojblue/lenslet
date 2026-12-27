from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from lenslet.ranking.app import create_ranking_app
from lenslet.ranking.dataset import load_ranking_dataset
from lenslet.ranking.persistence import RankingPersistenceError, RankingResultsStore, resolve_results_path
from lenslet.ranking.validation import derive_progress
from lenslet.web.auth import (
    MutationPolicy,
    READ_ONLY_MUTATION_POLICY,
    mutation_denial_payload,
    trusted_local_mutation_policy,
    trusted_write_origins_for_host,
)

LOCAL_ORIGIN = "http://localhost:7070"


def _trusted_policy() -> MutationPolicy:
    return trusted_local_mutation_policy(trusted_write_origins_for_host("127.0.0.1", 7070))


def _trusted_ranking_app(dataset_path: Path):
    return create_ranking_app(dataset_path, trusted_write_origins=(LOCAL_ORIGIN,))


def _trusted_client(app) -> TestClient:
    return TestClient(app, base_url=LOCAL_ORIGIN, headers={"Origin": LOCAL_ORIGIN})


def _async_client(app: FastAPI) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=LOCAL_ORIGIN, headers={"Origin": LOCAL_ORIGIN},
    )


def _make_image(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (16, 12), color=(30, 90, 150)).save(path, format="JPEG")


def _write_dataset(tmp_path: Path) -> Path:
    _make_image(tmp_path / "images" / "a.jpg")
    _make_image(tmp_path / "images" / "b.jpg")
    _make_image(tmp_path / "images" / "c.jpg")
    payload = [
        {
            "instance_id": "one",
            "images": ["images/a.jpg", "images/b.jpg"],
        },
        {
            "instance_id": "two",
            "images": ["images/c.jpg", "images/a.jpg"],
        },
    ]
    dataset_path = tmp_path / "ranking_dataset.json"
    dataset_path.write_text(json.dumps(payload), encoding="utf-8")
    return dataset_path


def test_load_ranking_dataset_resolves_local_paths(tmp_path: Path) -> None:
    dataset_path = _write_dataset(tmp_path)
    dataset = load_ranking_dataset(dataset_path)

    assert dataset.instance_count == 2
    first = dataset.get_instance("one")
    assert first is not None
    assert first.image_ids == ("0", "1")
    assert first.images[0].abs_path.exists()
    assert first.images[1].abs_path.exists()


def test_resume_returns_to_a_reopened_set_before_skipping_ahead(tmp_path: Path) -> None:
    path = _write_dataset(tmp_path)
    sets = json.loads(path.read_text(encoding="utf-8"))
    sets.append({"instance_id": "three", "images": ["images/c.jpg"]})
    path.write_text(json.dumps(sets), encoding="utf-8")
    dataset = load_ranking_dataset(path)

    progress = derive_progress(dataset, {
        "one": {"instance_id": "one", "instance_index": 0, "completed": False, "save_seq": 2},
        "two": {"instance_id": "two", "instance_index": 1, "completed": True, "save_seq": 1},
    })

    assert progress["completed_instance_ids"] == ["two"]
    assert progress["last_completed_instance_index"] == 1
    assert progress["resume_instance_index"] == 0


def test_results_store_collapses_latest_and_ignores_malformed_tail(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    results_path = tmp_path / "results.jsonl"
    store = RankingResultsStore(results_path, load_ranking_dataset(_write_dataset(tmp_path)))

    store.append({"instance_id": "one", "instance_index": 0, "completed": False, "save_seq": 1})
    earlier = results_path.read_text(encoding="utf-8")
    store.append({"instance_id": "one", "instance_index": 0, "completed": True, "save_seq": 2})
    with results_path.open("a", encoding="utf-8") as handle:
        # Imported lines can be out of order or incomplete.
        handle.write(earlier)
        handle.write("{\"broken_json\":")
    store.append({"instance_id": "two", "instance_index": 1, "completed": True, "save_seq": 1})

    with caplog.at_level(logging.WARNING, logger="lenslet.ranking.persistence"):
        latest = store.latest_entries_by_instance()

    assert latest["one"]["completed"] is True
    assert latest["one"]["save_seq"] == 2
    assert latest["two"]["completed"] is True
    assert "Ignoring malformed ranking results entry" in caplog.text


def test_unscoped_results_remain_on_disk_without_advancing_current_ranks(tmp_path: Path) -> None:
    results_path = tmp_path / "results.jsonl"
    dataset = load_ranking_dataset(_write_dataset(tmp_path))
    store = RankingResultsStore(results_path, dataset)
    old = '{"instance_id":"one","instance_index":0,"completed":true,"save_seq":10}\n'
    results_path.write_text(old, encoding="utf-8")

    assert store.latest_entries_by_instance() == {}
    fresh = {"instance_id": "one", "instance_index": 0, "completed": False, "save_seq": 1}
    store.append(fresh)
    log = results_path.read_text(encoding="utf-8")
    assert log.startswith(old)
    assert str(tmp_path) not in log
    saved = json.loads(log.splitlines()[1])
    assert saved["image_signature"] == dataset.instances[0].image_signature
    with results_path.open("a", encoding="utf-8") as handle:
        for invalid in (None, 0, True, 2**53):
            handle.write(json.dumps({**saved, "save_seq": invalid, "completed": True}) + "\n")
    assert RankingResultsStore(results_path, dataset).latest_entries_by_instance() == {"one": fresh}


def test_results_store_append_propagates_file_fsync_failure(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    results_path = tmp_path / "results.jsonl"
    store = RankingResultsStore(results_path, load_ranking_dataset(_write_dataset(tmp_path)))

    def fail_fsync(_fd: int) -> None:
        raise OSError("sync failed")

    monkeypatch.setattr("lenslet.ranking.persistence.os.fsync", fail_fsync)

    with pytest.raises(OSError, match="sync failed"):
        store.append({"instance_id": "one", "instance_index": 0, "completed": False, "save_seq": 1})


def test_results_path_validation_rejects_image_directories(tmp_path: Path) -> None:
    dataset_path = _write_dataset(tmp_path)
    dataset = load_ranking_dataset(dataset_path)
    image_dir = tmp_path / "images"

    with pytest.raises(RankingPersistenceError):
        resolve_results_path(
            dataset.dataset_path,
            dataset.all_image_paths(),
            override_path=image_dir / "results.jsonl",
        )


def test_default_results_path_allows_nested_workspace_under_image_root(tmp_path: Path) -> None:
    _make_image(tmp_path / "a.jpg")
    dataset_path = tmp_path / "ranking_dataset.json"
    dataset_path.write_text(
        json.dumps(
            [
                {
                    "instance_id": "solo",
                    "images": ["a.jpg"],
                }
            ]
        ),
        encoding="utf-8",
    )

    app = _trusted_ranking_app(dataset_path)
    health = _trusted_client(app).get("/health")
    assert health.status_code == 200
    assert health.json()["mode"] == "ranking"


def test_ranking_app_without_trusted_origins_is_read_only(tmp_path: Path) -> None:
    dataset_path = _write_dataset(tmp_path)
    app = create_ranking_app(dataset_path)
    client = _trusted_client(app)

    health = client.get("/health")
    response = client.post(
        "/rank/save",
        json={
            "instance_id": "one",
            "final_ranks": [["0", "1"]],
            "completed": True,
            "save_seq": 1,
        },
    )

    assert health.status_code == 200
    assert health.json()["can_write"] is False
    assert response.status_code == 403
    assert response.json() == mutation_denial_payload(READ_ONLY_MUTATION_POLICY)


def test_sparse_ranks_survive_save_and_reopen(tmp_path: Path) -> None:
    asyncio.run(_round_trip_sparse_ranks(tmp_path))


def test_ranking_image_can_be_retried_after_the_file_returns(tmp_path: Path) -> None:
    app = _trusted_ranking_app(_write_dataset(tmp_path))
    path = tmp_path / "images" / "a.jpg"

    async def request_image() -> None:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url=LOCAL_ORIGIN,
        ) as client:
            image = (await client.get("/rank/dataset")).json()["instances"][0]["images"][0]
            path.unlink()
            missing = await client.get(image["url"])
            assert missing.status_code == 404
            assert missing.json()["error"] == "rank_image_not_found"
            _make_image(path)
            restored = await client.get(image["url"])
            assert restored.status_code == 200
            assert restored.content == path.read_bytes()

    asyncio.run(request_image())


async def _round_trip_sparse_ranks(tmp_path: Path) -> None:
    dataset = _write_dataset(tmp_path)
    async with _async_client(_trusted_ranking_app(dataset)) as client:
        group = {"instance_id": "one", "final_ranks": [["0"]], "rank_positions": [2]}
        response = await client.post("/rank/save", json=group)
        assert response.status_code == 200
        for positions in ([], [0], [3], [True], [1, 1], [2, 1]):
            ranks = [["0"], ["1"]] if len(positions) == 2 else [["0"]]
            request = {**group, "rank_positions": positions, "final_ranks": ranks}
            invalid = await client.post("/rank/save", json=request)
            assert invalid.status_code in (400, 422)

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=_trusted_ranking_app(dataset)),
        base_url=LOCAL_ORIGIN,
    ) as client:
        saved = (await client.get("/rank/export")).json()["results"]
        assert len(saved) == 1
        assert saved[0]["rank_positions"] == [2]
        assert saved[0]["final_ranks"] == [["0"]]
        assert saved[0]["missing_image_ids"] == ["1"]


def test_reordered_dataset_rejects_stale_rankings_at_the_same_address(tmp_path: Path) -> None:
    dataset_path = _write_dataset(tmp_path)
    first = _trusted_ranking_app(dataset_path)
    dataset = json.loads(dataset_path.read_text(encoding="utf-8"))
    dataset[0]["images"].reverse()
    dataset_path.write_text(json.dumps(dataset), encoding="utf-8")
    second = _trusted_ranking_app(dataset_path)

    async def check() -> None:
        ranking = {"instance_id": "one", "final_ranks": [["0"], ["1"]], "save_seq": 1, "completed": True}
        async with _async_client(first) as client:
            original = (await client.get("/health")).json()["workspace_id"]
            assert (await client.post("/rank/save", json=ranking)).status_code == 200
        async with _async_client(second) as client:
            current = (await client.get("/health")).json()["workspace_id"]
            assert current != original
            image = "/rank/image?instance_id=one&image_id=0"
            assert (await client.get(f"{image}&lenslet_workspace={original}")).status_code == 409
            assert (await client.get(f"{image}&lenslet_workspace={current}")).status_code == 200
            client.headers["X-Lenslet-Workspace"] = original
            response = await client.post("/rank/save", json=ranking)
            assert response.status_code == 409
            assert response.json()["error"] == "workspace_changed"
            client.headers["X-Lenslet-Workspace"] = current
            assert (await client.get("/rank/progress")).json()["completed_instance_ids"] == []
            assert (await client.get("/rank/export")).json()["results"] == []
            corrected = {**ranking, "final_ranks": [["1"], ["0"]]}
            assert (await client.post("/rank/save", json=corrected)).status_code == 200
            conflict = await client.post("/rank/save", json=ranking)
            assert conflict.status_code == 409
            assert conflict.json()["current"]["final_ranks"] == corrected["final_ranks"]
            assert "image_signature" not in conflict.text

        # The earlier server still has the first assignment in memory. Its
        # next revision cannot displace the new result, even after restart.
        async with _async_client(first) as client:
            assert (await client.post("/rank/save", json={**ranking, "save_seq": 2})).status_code == 200
        async with _async_client(_trusted_ranking_app(dataset_path)) as client:
            [saved] = (await client.get("/rank/export?completed_only=true")).json()["results"]
            assert saved["final_ranks"] == corrected["final_ranks"]
            assert saved["save_seq"] == 1
            assert "image_signature" not in saved

    asyncio.run(check())


def test_unchanged_sets_keep_ranks_when_paths_are_aliased_and_sets_move(tmp_path: Path) -> None:
    dataset_path = _write_dataset(tmp_path)
    sets = json.loads(dataset_path.read_text(encoding="utf-8"))

    async def check() -> None:
        ranking = {"instance_id": "two", "final_ranks": [["0", "1"]], "save_seq": 1}
        async with _async_client(_trusted_ranking_app(dataset_path)) as first:
            original = (await first.get("/health")).json()["workspace_id"]
            assert (await first.post("/rank/save", json=ranking)).status_code == 200
        sets[1]["images"] = ["./images/c.jpg", str(tmp_path / "images" / "a.jpg")]
        dataset_path.write_text(json.dumps(sets), encoding="utf-8")
        async with _async_client(_trusted_ranking_app(dataset_path)) as alias:
            assert (await alias.get("/health")).json()["workspace_id"] == original
            assert (await alias.get("/rank/progress")).json()["completed_instance_ids"] == ["two"]
        sets[0]["images"].reverse()
        sets.reverse()
        sets.append({"instance_id": "three", "images": ["images/c.jpg"]})
        dataset_path.write_text(json.dumps(sets), encoding="utf-8")
        async with _async_client(_trusted_ranking_app(dataset_path)) as changed:
            progress = (await changed.get("/rank/progress")).json()
            assert progress["completed_instance_ids"] == ["two"]
            assert progress["resume_instance_index"] == 1
            [saved] = (await changed.get("/rank/export")).json()["results"]
            assert (saved["instance_id"], saved["instance_index"], saved["save_seq"]) == ("two", 0, 1)
            updated = {**ranking, "save_seq": 2, "final_ranks": [["1"], ["0"]]}
            assert (await changed.post("/rank/save", json=updated)).status_code == 200

    asyncio.run(check())


def test_ranking_routes_end_to_end(tmp_path: Path) -> None:
    dataset_path = _write_dataset(tmp_path)
    app = _trusted_ranking_app(dataset_path)
    client = _trusted_client(app)

    health = client.get("/health")
    assert health.status_code == 200
    assert health.json()["mode"] == "ranking"

    dataset_resp = client.get("/rank/dataset")
    assert dataset_resp.status_code == 200
    dataset_json = dataset_resp.json()
    assert dataset_json["instance_count"] == 2
    first_instance = dataset_json["instances"][0]
    first_image = first_instance["images"][0]

    image_resp = client.get(first_image["url"])
    assert image_resp.status_code == 200
    assert image_resp.headers["content-type"] == "image/jpeg"
    missing_image = client.get("/rank/image", params={"instance_id": "one", "image_id": "missing"})
    assert missing_image.status_code == 404
    assert missing_image.json()["error"] == "rank_image_not_found"

    save_completed = client.post(
        "/rank/save",
        json={
            "instance_id": "one",
            "final_ranks": [["0", "1"]],
            "completed": True,
            "save_seq": 1,
        },
    )
    assert save_completed.status_code == 200

    save_partial = client.post(
        "/rank/save",
        json={
            "instance_id": "two",
            "final_ranks": [["0"]],
            "completed": False,
            "save_seq": 1,
        },
    )
    assert save_partial.status_code == 200

    progress = client.get("/rank/progress")
    assert progress.status_code == 200
    progress_json = progress.json()
    assert progress_json["completed_instance_ids"] == ["one"]
    assert progress_json["last_completed_instance_index"] == 0
    assert progress_json["resume_instance_index"] == 1

    export_all = client.get("/rank/export")
    assert export_all.status_code == 200
    assert export_all.json()["count"] == 2

    export_completed = client.get("/rank/export", params={"completed_only": True})
    assert export_completed.status_code == 200
    assert export_completed.json()["count"] == 1
    for export in (export_all, export_completed):
        assert export.json()["dataset_path"] == dataset_path.name
        assert export.json()["results_path"] == Path(app.state.ranking_results_path).name
        assert str(tmp_path) not in export.text


def _json_response_schema_ref(operation: dict, status_code: str) -> str:
    return operation["responses"][status_code]["content"]["application/json"]["schema"]["$ref"]


def _json_request_schema_ref(operation: dict) -> str:
    return operation["requestBody"]["content"]["application/json"]["schema"]["$ref"]


def test_ranking_routes_publish_modeled_openapi_contracts(tmp_path: Path) -> None:
    app = _trusted_ranking_app(_write_dataset(tmp_path))
    paths = app.openapi()["paths"]

    assert _json_response_schema_ref(
        paths["/health"]["get"],
        "200",
    ) == "#/components/schemas/RankingHealthResponse"
    assert _json_response_schema_ref(
        paths["/rank/dataset"]["get"],
        "200",
    ) == "#/components/schemas/RankingDatasetResponse"
    assert _json_request_schema_ref(
        paths["/rank/save"]["post"],
    ) == "#/components/schemas/RankingSavePayload"
    assert _json_response_schema_ref(
        paths["/rank/save"]["post"],
        "200",
    ) == "#/components/schemas/RankingSaveResponse"
    assert _json_response_schema_ref(
        paths["/rank/save"]["post"],
        "400",
    ) == "#/components/schemas/ErrorResponse"
    assert _json_response_schema_ref(
        paths["/rank/image"]["get"],
        "404",
    ) == "#/components/schemas/ErrorResponse"
    assert _json_response_schema_ref(
        paths["/rank/progress"]["get"],
        "200",
    ) == "#/components/schemas/RankingProgressResponse"
    assert _json_response_schema_ref(
        paths["/rank/export"]["get"],
        "200",
    ) == "#/components/schemas/RankingExportResponse"


def test_ranking_save_requires_local_origin(tmp_path: Path) -> None:
    dataset_path = _write_dataset(tmp_path)
    app = _trusted_ranking_app(dataset_path)
    client = TestClient(app, base_url="https://public.trycloudflare.com")

    health = client.get("/health")
    assert health.status_code == 200
    assert health.json()["can_write"] is False

    response = client.post(
        "/rank/save",
        headers={"Host": "localhost:7070"},
        json={
            "instance_id": "one",
            "final_ranks": [["0", "1"]],
            "completed": True,
            "save_seq": 1,
        },
    )
    assert response.status_code == 403
    assert response.json() == mutation_denial_payload(_trusted_policy())


def test_save_rejects_incomplete_completed_payload(tmp_path: Path) -> None:
    dataset_path = _write_dataset(tmp_path)
    app = _trusted_ranking_app(dataset_path)
    client = _trusted_client(app)

    response = client.post(
        "/rank/save",
        json={
            "instance_id": "one",
            "final_ranks": [["0"]],
            "completed": True,
        },
    )
    assert response.status_code == 400
    payload = response.json()
    assert payload["error"] == "invalid_ranking_payload"
    assert "include every image" in payload["message"]


def test_save_rejects_unknown_and_duplicate_image_ids(tmp_path: Path) -> None:
    dataset_path = _write_dataset(tmp_path)
    app = _trusted_ranking_app(dataset_path)
    client = _trusted_client(app)

    unknown = client.post(
        "/rank/save",
        json={
            "instance_id": "one",
            "final_ranks": [["0", "99"]],
            "completed": False,
        },
    )
    assert unknown.status_code == 400
    unknown_payload = unknown.json()
    assert unknown_payload["error"] == "invalid_ranking_payload"
    assert "unknown image_id" in unknown_payload["message"]

    duplicate = client.post(
        "/rank/save",
        json={
            "instance_id": "one",
            "final_ranks": [["0", "0"]],
            "completed": False,
        },
    )
    assert duplicate.status_code == 400
    duplicate_payload = duplicate.json()
    assert duplicate_payload["error"] == "invalid_ranking_payload"
    assert "duplicate image_id" in duplicate_payload["message"]


def test_save_rejects_stale_edits_and_retries_only_identical_snapshots(tmp_path: Path) -> None:
    app = _trusted_ranking_app(_write_dataset(tmp_path))
    client = _trusted_client(app)
    first = {"instance_id": "one", "final_ranks": [["0"]], "rank_positions": [2], "save_seq": 1}
    second = {"instance_id": "one", "final_ranks": [["0", "1"]], "save_seq": 2}

    assert client.post("/rank/save", json=first).json()["save_seq"] == 1
    moved = client.post("/rank/save", json={**first, "rank_positions": [1]})
    assert moved.status_code == 409
    assert moved.json()["current"]["rank_positions"] == [2]
    assert client.post("/rank/save", json=second).json()["save_seq"] == 2
    retry = client.post("/rank/save", json={**second, "duration_ms": 20})
    assert retry.status_code == 200
    for seq in (1, 2, 4):
        stale = client.post("/rank/save", json={**first, "save_seq": seq})
        assert stale.status_code == 409
        assert stale.json()["error"] == "ranking_changed"
        assert stale.json()["current"]["save_seq"] == 2

    assert client.get("/rank/progress").json()["completed_instance_ids"] == ["one"]
    results = client.get("/rank/export", params={"completed_only": True}).json()["results"]
    assert results[0]["final_ranks"] == second["final_ranks"]
    lines = Path(app.state.ranking_results_path).read_text(encoding="utf-8").splitlines()
    assert [json.loads(line)["save_seq"] for line in lines] == [1, 2]


def test_concurrent_ranking_clients_cannot_overwrite_each_other(tmp_path: Path) -> None:
    dataset = _write_dataset(tmp_path)
    apps = [_trusted_ranking_app(dataset) for _ in range(2)]

    async def save(index: int) -> httpx.Response:
        async with _async_client(apps[index]) as client:
            return await client.post(
                "/rank/save",
                json={"instance_id": "one", "final_ranks": [[str(index)]], "save_seq": 1},
            )

    async def race() -> None:
        responses = await asyncio.gather(save(0), save(1))
        assert sorted(response.status_code for response in responses) == [200, 409]
        winner = next(i for i, response in enumerate(responses) if response.status_code == 200)
        assert responses[1 - winner].json()["current"]["final_ranks"] == [[str(winner)]]

    asyncio.run(race())
    clients = [_trusted_client(app) for app in apps]
    data = {"instance_id": "one", "final_ranks": [["1", "0"]], "save_seq": 2}
    assert clients[0].post("/rank/save", json=data).status_code == 200
    assert clients[1].get("/rank/export").json()["results"][0]["final_ranks"] == data["final_ranks"]


def test_save_recovers_from_malformed_tail_fragment(tmp_path: Path) -> None:
    dataset_path = _write_dataset(tmp_path)
    app = _trusted_ranking_app(dataset_path)
    results_path = Path(app.state.ranking_results_path)
    client = _trusted_client(app)
    assert client.post("/rank/save", json={"instance_id": "one", "final_ranks": [["0"]]}).status_code == 200
    with results_path.open("a", encoding="utf-8") as handle:
        handle.write('{"broken":')
    response = client.post(
        "/rank/save",
        json={
            "instance_id": "two",
            "final_ranks": [["0", "1"]],
            "completed": True,
            "save_seq": 1,
        },
    )
    assert response.status_code == 200

    store = RankingResultsStore(results_path, load_ranking_dataset(dataset_path))
    latest = store.latest_entries_by_instance()
    assert latest["one"]["save_seq"] == 1
    assert latest["two"]["save_seq"] == 1
