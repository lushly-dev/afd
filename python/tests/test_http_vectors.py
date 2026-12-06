"""Specification-authored HTTP profile vectors (spec/http.md, spec/vectors/http.json)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from mcp.server.transport_security import TransportSecuritySettings
from pydantic import BaseModel

from afd import CommandResult, ExposeOptions, success
from afd.server import create_approval_middleware, create_server


class _SharedNonceStore:
    def spend(self, nonce: str, expires_at_ms: int) -> bool:
        return True


ROOT = Path(__file__).resolve().parents[2]
VECTORS = json.loads((ROOT / "spec" / "vectors" / "http.json").read_text(encoding="utf-8"))


class _EchoInput(BaseModel):
    text: str


def _make_server() -> Any:
    server = create_server(
        "http-vectors",
        tool_strategy="individual",
        instances="single",
    )

    @server.command(
        name="item-echo",
        description="Echo text",
        input_schema=_EchoInput,
        expose=ExposeOptions(mcp=True),
    )
    async def echo(inp: _EchoInput) -> CommandResult[Any]:
        return success({"text": inp.text})

    return server


@pytest.mark.asyncio
@pytest.mark.parametrize("case", VECTORS["headers"], ids=lambda c: c["id"])
async def test_http_header_vector(case: dict[str, Any]):
    server = _make_server()
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://127.0.0.1:8000",
        ) as client,
    ):
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            **case["headers"],
        }
        res = await client.post("/mcp", headers=headers, json=case["body"])

    exp = case["expect"]
    if "status" in exp:
        assert res.status_code == exp["status"]
    if "statusIn" in exp:
        assert res.status_code in exp["statusIn"]
    data = res.json()
    if exp.get("hasResult"):
        assert "result" in data
    if "jsonRpcErrorCode" in exp:
        assert data["error"]["code"] == exp["jsonRpcErrorCode"]


@pytest.mark.asyncio
@pytest.mark.parametrize("case", VECTORS["methods"], ids=lambda c: c["id"])
async def test_http_method_vector(case: dict[str, Any]):
    server = _make_server()
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://127.0.0.1:8000",
        ) as client,
    ):
        res = await client.request(case["method"], "/mcp", headers=case["headers"])
    assert res.status_code == case["expect"]["status"]


@pytest.mark.asyncio
@pytest.mark.parametrize("case", VECTORS["security"], ids=lambda c: c["id"])
async def test_http_security_vector(case: dict[str, Any]):
    server = _make_server()
    security = TransportSecuritySettings(
        enable_dns_rebinding_protection=True,
        allowed_hosts=["127.0.0.1:*", "localhost:*", "[::1]:*"],
        allowed_origins=list(case["allowedOrigins"]),
    )
    app = server.streamable_http_app(
        stateless_http=True,
        json_response=True,
        transport_security=security,
    )
    body = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "server/discover",
        "params": {
            "_meta": {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
            }
        },
    }
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "server/discover",
        **case["headers"],
    }
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://127.0.0.1:8000",
        ) as client,
    ):
        res = await client.post("/mcp", headers=headers, json=body)
    assert res.status_code in case["expect"]["statusIn"]


@pytest.mark.asyncio
@pytest.mark.parametrize("case", VECTORS["bodyCap"]["cases"], ids=lambda c: c["id"])
async def test_http_body_cap_vector(case: dict[str, Any]):
    server = _make_server()
    app = server.streamable_http_app(
        stateless_http=True,
        json_response=True,
        max_request_body_size=VECTORS["bodyCap"]["maxBodyBytes"],
    )
    body = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": "item-echo",
            "arguments": {"text": "a" * case["textLength"]},
            "_meta": {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
            },
        },
    }
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "item-echo",
    }
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://127.0.0.1:8000",
        ) as client,
    ):
        res = await client.post("/mcp", headers=headers, json=body)
    assert res.status_code == case["expect"]["status"]


@pytest.mark.parametrize("case", VECTORS["instances"], ids=lambda c: c["id"])
def test_http_instances_vector(case: dict[str, Any]):
    cfg = case["config"]
    middleware = []
    if cfg["approval"] is not None:
        approval_cfg = cfg["approval"]
        middleware.append(
            create_approval_middleware(
                secret="a" * 32,
                replay=approval_cfg["replay"],
                nonce_store=_SharedNonceStore() if approval_cfg["hasNonceStore"] else None,
                relay="mcp-elicitation" if approval_cfg["relay"] == "mcp-elicitation" else "none",
            )
        )
    key_bytes = cfg.get("confirmationKeyBytes")
    confirmation_key = "k" * key_bytes if isinstance(key_bytes, int) else None

    def _build():
        return create_server(
            "http-vectors",
            instances=cfg["instances"],
            confirmations=cfg["confirmations"],
            confirmation_key=confirmation_key,
            middleware=middleware,
        )

    if case["expect"]["accepted"]:
        _build()
    else:
        with pytest.raises((ValueError, TypeError)):
            _build()


@pytest.mark.asyncio
async def test_http_get_guard_scoping_and_security_precedence():
    """GET 405 guard scopes to streamable_http_path, preserves Allow: POST, and runs after H4."""
    from starlette.responses import PlainTextResponse

    server = create_server("http-guard-test")

    @server.command("item-ping", description="Ping", expose=ExposeOptions(mcp=True))
    async def item_ping() -> Any:
        return success({"pong": True})

    app = server.streamable_http_app(
        streamable_http_path="/custom-mcp",
        stateless_http=True,
        json_response=True,
    )
    app.add_route("/health", lambda _req: PlainTextResponse("ok"), methods=["GET"])

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://127.0.0.1:8080",
    ) as client:
        # Unrelated GET route on the same Starlette app keeps working.
        health = await client.get("/health")
        assert health.status_code == 200
        assert health.text == "ok"

        # Unknown GET path returns 404, not 405.
        unknown = await client.get("/not-a-route")
        assert unknown.status_code == 404

        # Foreign Origin on custom MCP path returns 403 (H4 runs before H3 405).
        bad_origin = await client.get(
            "/custom-mcp",
            headers={"Origin": "https://evil.example"},
        )
        assert bad_origin.status_code == 403

        # Valid Origin on custom MCP path returns 405 with Allow: POST (H3).
        valid_get = await client.get(
            "/custom-mcp",
            headers={"Origin": "http://127.0.0.1:8080"},
        )
        assert valid_get.status_code == 405
        assert valid_get.headers.get("allow") == "POST"
