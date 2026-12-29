from __future__ import annotations

from pathlib import Path

import pytest
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from lenslet.web.app.shared import mutation_policy_for_workspace
from lenslet.web.auth import (
    PUBLIC_WRITE_MUTATION_POLICY,
    READ_ONLY_MUTATION_POLICY,
    MutationPolicy,
    mutation_denial_payload,
    set_mutation_policy,
    trusted_local_mutation_policy,
    trusted_write_origins_for_host,
)
from lenslet.web.permissions import deny_if_mutation_forbidden
from lenslet.workspace import Workspace
from tests.helpers import LOCAL_ORIGIN, app_client

PUBLIC_ORIGIN = "https://public.trycloudflare.com"


def _trusted_policy(port: int = 7070) -> MutationPolicy:
    return trusted_local_mutation_policy(trusted_write_origins_for_host("127.0.0.1", port))


def _permission_app(policy: MutationPolicy, *, writable: bool = True) -> FastAPI:
    app = FastAPI()
    set_mutation_policy(app, policy)

    @app.post("/mutate", response_model=None)
    def mutate(request: Request) -> JSONResponse | dict[str, bool]:
        if denied := deny_if_mutation_forbidden(request, writes_enabled=writable):
            return denied
        return {"ok": True}

    return app


@pytest.mark.anyio
@pytest.mark.parametrize(("base_url", "headers", "allowed"), [
    (LOCAL_ORIGIN, {"Origin": LOCAL_ORIGIN}, True),
    ("http://127.0.0.1:7070", {"Referer": "http://127.0.0.1:7070/index.html"}, True),
    (LOCAL_ORIGIN, {}, False),
    (PUBLIC_ORIGIN, {"Host": "localhost:7070"}, False),
    ("http://example.com", {}, False),
    (LOCAL_ORIGIN, {"Origin": "https://example.com"}, False),
])
async def test_local_mutations_require_a_trusted_browser_origin(
    base_url: str, headers: dict[str, str], allowed: bool,
) -> None:
    policy = _trusted_policy()
    async with app_client(_permission_app(policy), base_url=base_url) as client:
        response = await client.post("/mutate", headers=headers)
    assert response.status_code == (200 if allowed else 403)
    assert response.json() == ({"ok": True} if allowed else mutation_denial_payload(policy))


@pytest.mark.anyio
@pytest.mark.parametrize(("policy", "writable", "base_url"), [
    (PUBLIC_WRITE_MUTATION_POLICY, True, PUBLIC_ORIGIN),
    (PUBLIC_WRITE_MUTATION_POLICY, False, PUBLIC_ORIGIN),
    (_trusted_policy(), False, "http://testserver"),
])
async def test_workspace_must_allow_mutation_even_with_public_writes(
    policy: MutationPolicy, writable: bool, base_url: str,
) -> None:
    app = _permission_app(policy, writable=writable)
    async with app_client(app, base_url=base_url) as client:
        response = await client.post("/mutate")
    assert response.status_code == (200 if writable else 403)
    expected = {"ok": True} if writable else mutation_denial_payload(READ_ONLY_MUTATION_POLICY)
    assert response.json() == expected


def test_workspace_policy_selects_public_writes_only_for_writable_workspace(tmp_path: Path) -> None:
    writable = Workspace.for_dataset(tmp_path, can_write=True)
    read_only = Workspace.for_dataset(tmp_path, can_write=False)
    allowed = mutation_policy_for_workspace(writable, allow_remote_writes=True)
    denied = mutation_policy_for_workspace(read_only, allow_remote_writes=True)
    assert allowed == PUBLIC_WRITE_MUTATION_POLICY
    assert denied == READ_ONLY_MUTATION_POLICY


@pytest.mark.anyio
async def test_trusted_local_mutation_policy_uses_runtime_port() -> None:
    origin = "http://localhost:9090"
    policy = _trusted_policy(port=9090)
    async with app_client(_permission_app(policy), base_url=origin) as client:
        allowed = await client.post("/mutate", headers={"Origin": origin})
        denied = await client.post("/mutate", headers={"Origin": LOCAL_ORIGIN})

    assert allowed.status_code == 200
    assert allowed.json() == {"ok": True}
    assert denied.status_code == 403
    assert denied.json() == mutation_denial_payload(policy)


def test_trusted_write_origins_for_wildcard_bind_hosts_stay_loopback_only() -> None:
    expected = (
        "http://127.0.0.1:7070",
        "http://localhost:7070",
        "http://[::1]:7070",
    )
    assert trusted_write_origins_for_host("0.0.0.0", 7070) == expected
    assert trusted_write_origins_for_host("::", 7070) == expected
