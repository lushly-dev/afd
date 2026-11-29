"""Shared vector suite for ``_meta["dev.afd/contract"]``
(``spec/vectors/contract-advertisement.json``, #1927)."""

from __future__ import annotations

import dataclasses
import json
import threading
import time
from pathlib import Path
from typing import Any

import httpx
import pytest
import uvicorn

from afd import (
    CONTRACT_META_KEY,
    CONTRACT_VERSION,
    PYTHON_SUPPORTED_PROFILES,
    ExposeOptions,
    ServerContract,
    ServerContractProfile,
    build_server_contract,
    parse_server_contract,
    success,
)
from afd.client import McpClient, McpClientConfig
from afd.server import (
    ContextConfig,
    IdempotencyOptions,
    ResourceContents,
    ResourceEntry,
    create_approval_middleware,
    create_server,
    define_command,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
VECTORS = json.loads(
    (REPO_ROOT / "spec/vectors/contract-advertisement.json").read_text(encoding="utf-8")
)
REGISTRY = json.loads((REPO_ROOT / "spec/registry.json").read_text(encoding="utf-8"))
PY_CAPS = json.loads((REPO_ROOT / "spec/capabilities/python.json").read_text(encoding="utf-8"))
SPEC_VERSION = (REPO_ROOT / "spec/VERSION").read_text(encoding="utf-8").strip()

MODERN_VERSION = "2026-07-28"


class _StaticResources:
    def list(self) -> list[ResourceEntry]:
        return [
            ResourceEntry(
                uri="ui://app/home",
                name="home",
                mime_type="text/html;profile=mcp-app",
            )
        ]

    async def read(self, uri: str) -> ResourceContents:
        return ResourceContents(
            uri=uri,
            mime_type="text/html;profile=mcp-app",
            text="<p>hi</p>",
        )


def _build_server(features: dict[str, Any]):
    middleware = []
    if features.get("approvals"):
        middleware.append(create_approval_middleware(secret="a" * 32))

    @define_command(
        name="item-echo",
        description="Echo a value",
        expose=ExposeOptions(mcp=True),
        task="optional" if features.get("tasks") else "never",
    )
    async def item_echo(input_data: Any) -> Any:
        val = input_data.get("value", "ok") if isinstance(input_data, dict) else "ok"
        return success({"value": val})

    kwargs: dict[str, Any] = {
        "instances": "single",
        "tool_strategy": "individual",
        "middleware": middleware,
    }
    if features.get("confirmations"):
        kwargs["confirmations"] = "enforce"
    if features.get("contexts"):
        kwargs["contexts"] = [ContextConfig(name="work", description="Work")]
    if features.get("idempotency"):
        kwargs["idempotency"] = IdempotencyOptions()
    if features.get("resourcesAndSkills"):
        kwargs["resources"] = _StaticResources()
    if features.get("authorization"):
        from afd.server.auth import McpAuthOptions
        from afd.server.auth_jwt import TokenRequest, TokenVerification, TokenVerified
        from afd.server.auth_rules import Credentials

        class _StaticVerifier:
            async def verify(
                self, _token: str, _request: TokenRequest | None = None
            ) -> TokenVerification:
                return TokenVerified(
                    credentials=Credentials(
                        issuer="https://auth.example.test",
                        subject="user-1",
                        client_id="client-1",
                        scopes=("item:read",),
                        resource="https://example.test/mcp",
                        expires_at=4_000_000_000,
                        issued_at=1_700_000_000,
                    )
                )

        kwargs["auth"] = McpAuthOptions(
            resource="https://example.test/mcp",
            authorization_servers=["https://auth.example.test"],
            verifier=_StaticVerifier(),
        )

    server = create_server("contract-vectors", version="1.0.0", **kwargs)
    server.register(item_echo)
    return server


async def _query_stdio_contract(server: Any, era: str) -> dict[str, Any]:
    import anyio
    from mcp.shared.message import SessionMessage
    from mcp.types import JSONRPCRequest

    from afd.server.sdk_internals import lowlevel_server

    mcp = server._create_mcp_server()
    lowlevel = lowlevel_server(mcp)
    assert lowlevel is not None
    c2s_send, c2s_recv = anyio.create_memory_object_stream[SessionMessage | Exception](16)
    s2c_send, s2c_recv = anyio.create_memory_object_stream[SessionMessage](16)

    if era == "modern":
        req = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "server/discover",
            "params": {
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
                    "io.modelcontextprotocol/clientCapabilities": {},
                    "io.modelcontextprotocol/clientInfo": {"name": "test", "version": "0"},
                }
            },
        }
    else:
        req = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": {"name": "test", "version": "0"},
            },
        }

    async with anyio.create_task_group() as tg:
        tg.start_soon(lowlevel.run, c2s_recv, s2c_send, lowlevel.create_initialization_options())
        await c2s_send.send(SessionMessage(JSONRPCRequest.model_validate(req)))
        msg = await s2c_recv.receive()
        await c2s_send.aclose()
        tg.cancel_scope.cancel()

    dumped = msg.message.model_dump(by_alias=True, exclude_none=True)
    return dumped["result"]["_meta"][CONTRACT_META_KEY]


async def _query_http_contract(server: Any, era: str) -> dict[str, Any]:
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    if era == "modern":
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "MCP-Protocol-Version": MODERN_VERSION,
            "Mcp-Method": "server/discover",
        }
        body = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "server/discover",
            "params": {
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
                    "io.modelcontextprotocol/clientCapabilities": {},
                    "io.modelcontextprotocol/clientInfo": {"name": "test", "version": "0"},
                }
            },
        }
    else:
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        body = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": {"name": "test", "version": "0"},
            },
        }
    if server._auth_layer is not None:
        headers["Authorization"] = "Bearer test-token"
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://127.0.0.1:8000",
        ) as client,
    ):
        res = await client.post("/mcp", headers=headers, json=body)
    assert res.status_code == 200, res.text
    payload = res.json()
    return payload["result"]["_meta"][CONTRACT_META_KEY]


def test_contract_version_and_supported_profiles_match_registry() -> None:
    assert CONTRACT_VERSION == SPEC_VERSION
    assert VECTORS["coreVersion"] == SPEC_VERSION

    expected: dict[str, str] = {}
    for profile in REGISTRY["profiles"]:
        statuses = [
            PY_CAPS["capabilities"][cap]["status"]
            for cap in profile["capabilities"]
            if PY_CAPS["capabilities"][cap]["status"] != "na"
        ]
        if statuses and all(status == "yes" for status in statuses):
            expected[profile["id"]] = profile["version"]

    assert dict(PYTHON_SUPPORTED_PROFILES) == expected


@pytest.mark.parametrize("case", VECTORS["builder"], ids=lambda c: c["id"])
def test_builder_vectors(case: dict[str, Any]) -> None:
    built = build_server_contract(case["profiles"], case["version"])
    if "expectKeys" in case:
        assert list(built["profiles"].keys()) == case["expectKeys"]
    assert json.dumps(built, separators=(",", ":")) == case["expectJson"]


@pytest.mark.parametrize("case", VECTORS["server"], ids=lambda c: c["id"])
@pytest.mark.parametrize("era", ["modern", "legacy"])
async def test_server_vectors(case: dict[str, Any], era: str) -> None:
    server = _build_server(case["features"])
    if case["transport"] == "http":
        contract = await _query_http_contract(server, era)
    else:
        contract = await _query_stdio_contract(server, era)

    assert contract["version"] == SPEC_VERSION
    profiles = contract["profiles"]
    keys = list(profiles.keys())
    assert keys == sorted(keys)

    for profile_id in case.get("expectPresent", []):
        assert profiles[profile_id] == {"version": PYTHON_SUPPORTED_PROFILES[profile_id]}
    for profile_id in case.get("expectIfSupported", []):
        if profile_id in PYTHON_SUPPORTED_PROFILES:
            assert profiles[profile_id] == {"version": PYTHON_SUPPORTED_PROFILES[profile_id]}
        else:
            assert profile_id not in profiles
    for profile_id in case.get("expectAbsent", []):
        assert profile_id not in profiles


@pytest.mark.parametrize("case", VECTORS["client"], ids=lambda c: c["id"])
def test_client_parser_vectors(case: dict[str, Any]) -> None:
    parsed = parse_server_contract(case["meta"])
    if case["expect"] is None:
        assert parsed is None
    else:
        assert isinstance(parsed, ServerContract)
        assert parsed.version == case["expect"]["version"]
        assert {k: {"version": v.version} for k, v in parsed.profiles.items()} == case["expect"][
            "profiles"
        ]
        # Frozen dataclass check
        with pytest.raises(dataclasses.FrozenInstanceError):
            parsed.version = "mutated"  # type: ignore[misc]


def test_parse_server_contract_mixed_key_types_does_not_raise() -> None:
    meta = {
        "dev.afd/contract": {
            "version": "1.0-rc",
            "profiles": {
                123: {"version": "1.0"},
                "approvals": {"version": "1.0"},
            },
        }
    }
    parsed = parse_server_contract(meta)
    assert parsed is not None
    assert dict(parsed.profiles) == {"approvals": ServerContractProfile(version="1.0")}


@pytest.mark.asyncio
async def test_same_server_http_profile_does_not_leak_to_stdio_or_sse() -> None:
    server = _build_server({})
    # Run an HTTP discovery exchange on this server instance -> MUST include `http`.
    http_contract = await _query_http_contract(server, "modern")
    assert "http" in http_contract["profiles"]

    # Now run a stdio discovery on the exact same server instance -> MUST NOT include `http`.
    stdio_contract = await _query_stdio_contract(server, "modern")
    assert "http" not in stdio_contract["profiles"]

    # A synthetic legacy SSE request context (non-streamable-http transport) -> MUST NOT include `http`.
    class _FakeSseCtx:
        transport = type("T", (), {"kind": "sse"})()
        request = object()

    sse_contract = server._server_contract(_FakeSseCtx())
    assert "http" not in sse_contract["profiles"]


def _start_uvicorn_server(app: Any) -> tuple[str, uvicorn.Server, threading.Thread]:
    import socket

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()

    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error")
    uv_server = uvicorn.Server(config)
    thread = threading.Thread(target=uv_server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 5.0
    while not uv_server.started and time.monotonic() < deadline:
        time.sleep(0.02)
    return f"http://127.0.0.1:{port}/mcp", uv_server, thread


@pytest.mark.parametrize("case", VECTORS["ignored"], ids=lambda c: c["id"])
async def test_client_live_and_ignored_vectors(case: dict[str, Any]) -> None:
    server = _build_server({})
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    url, uv_server, thread = _start_uvicorn_server(app)
    try:
        client = McpClient(
            McpClientConfig(
                url=url,
                transport="streamable-http",
                protocol_mode="modern" if case["era"] == "modern" else "legacy",
                auto_reconnect=False,
            )
        )
        await client.connect()
        try:
            contract = client.server_contract
            assert isinstance(contract, ServerContract)
            assert contract.version == SPEC_VERSION
            assert contract.profiles["http"] == ServerContractProfile(version="1.0")
            assert contract.profiles["output-budgets"] == ServerContractProfile(version="1.0")
            assert contract.profiles["streaming"] == ServerContractProfile(version="1.0")
            assert contract.profiles["app-calls"] == ServerContractProfile(version="1.0")

            tools = await client.list_tools()
            assert any(t.name == "item-echo" for t in tools)
            res = await client.call("item-echo", {"value": "hello"})
            assert res.success is True
            assert res.data == {"value": "hello"}
        finally:
            await client.disconnect()
        assert client.server_contract is None
    finally:
        uv_server.should_exit = True
        thread.join(timeout=3.0)
