"""Conformance vector suite for the ``resource-subscriptions`` 1.0 profile
(``spec/resource-subscriptions.md``, RS1 to RS6).

Loads ``spec/vectors/resource-subscriptions.json`` and executes every section against Python's
MCP server over Streamable HTTP, deprecated SSE, and stdio streams (both modern ``2026-07-28``
and legacy ``2025-11-25`` / ``2024-11-05`` eras).
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from typing import Any

import pytest

pytest.importorskip("mcp")
pytest.importorskip("cryptography")

import anyio  # noqa: E402
import httpx  # noqa: E402
from mcp.shared.message import SessionMessage  # noqa: E402
from mcp_types import JSONRPCNotification, JSONRPCRequest  # noqa: E402
from pydantic import BaseModel, ConfigDict, Field  # noqa: E402

from afd import CONTRACT_META_KEY, fixed_clock  # noqa: E402
from afd.server import (  # noqa: E402
    ContextField,
    Credentials,
    JwtIssuer,
    JwtVerifier,
    McpAuthOptions,
    ResourceCaller,
    ResourceContents,
    ResourceEntry,
    ResourceSubscriptionCaller,
    ResourceSubscriptionConfig,
    Skill,
    SkillCatalog,
    assert_valid_notification_uri,
    create_server,
    create_token_rules,
    effective_stream_lifetime_ms,
    jwks_key_source,
    matches_audience_descriptor,
    normalize_subscription_config,
    validate_audience_descriptor,
    validate_notification_uri,
)
from tests.test_auth_verifier import ISSUER, JWKS, NOW, RESOURCE, _sign_jws  # noqa: E402
from tests.vector_support import (  # noqa: E402
    LEGACY,
    cases,
    http_client,
    legacy_session,
    load,
    modern_meta,
    post_legacy,
    post_modern,
)

VECTORS = load("resource-subscriptions.json")
SHARED = VECTORS["shared"]
LISTEN_SETUP = VECTORS["listenRequests"]["setup"]
LISTEN_DEFAULTS = LISTEN_SETUP["caseDefaults"]


class _ScopeModel(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project_id: str = Field(..., alias="projectId", min_length=1)


def _sample_skill_catalog() -> SkillCatalog:
    return SkillCatalog(
        [
            Skill(
                path="demo",
                files={
                    "SKILL.md": "---\nname: demo\ndescription: Demo skill.\n---\nHello.\n",
                },
            )
        ]
    )


class _VectorProvider:
    def __init__(self, uris: Sequence[str]) -> None:
        self._uris = tuple(uris)

    def list(self, caller: ResourceCaller | None = None) -> Sequence[ResourceEntry]:
        return [
            ResourceEntry(uri=uri, name=f"res-{idx}", mime_type="text/plain", content=f"body:{uri}")
            for idx, uri in enumerate(self._uris)
        ]

    def read(self, uri: str, caller: ResourceCaller | None = None) -> ResourceContents | None:
        return ResourceContents(content=f"body:{uri}", mime_type="text/plain")


def _make_auth() -> tuple[McpAuthOptions, str]:
    verifier = JwtVerifier(
        create_token_rules(RESOURCE),
        [
            JwtIssuer(
                issuer=ISSUER,
                alias="vec-as",
                algorithms=("RS256", "ES256", "EdDSA"),
                keys=jwks_key_source(JWKS),
            )
        ],
        clock=fixed_clock(NOW * 1000),
    )
    auth = McpAuthOptions(
        resource=RESOURCE,
        authorization_servers=[ISSUER],
        verifier=verifier,
        on_refusal=lambda _r: None,
    )
    token = _sign_jws(
        "RS256", claims={"sub": "user-a", "client_id": "client-a", "scope": "doc:read"}
    )
    return auth, token


def _make_can_subscribe(rule: str | None):
    if rule is None:
        return None
    if rule.startswith("prefix:"):
        prefix = rule[len("prefix:") :]
        return lambda uri, _caller: uri.startswith(prefix)
    if rule == "matches-scope-projectId":

        def _check(uri: str, caller: ResourceSubscriptionCaller) -> bool:
            if not caller.context_fields or "scope" not in caller.context_fields:
                return False
            scope = caller.context_fields["scope"]
            project_id = (
                scope.project_id
                if isinstance(scope, _ScopeModel)
                else (scope.get("projectId") if isinstance(scope, dict) else None)
            )
            return (
                isinstance(project_id, str)
                and len(project_id) > 0
                and uri.startswith(f"doc://{project_id}/")
            )

        return _check
    raise AssertionError(f"unknown canSubscribeRule: {rule!r}")


@asynccontextmanager
async def _duplex_stdio(server: Any) -> AsyncIterator[tuple[Any, Any, Any]]:
    """Open an in-process duplex MCP stream pair (stdio wire format, both eras)."""
    mcp_server = server._create_mcp_server()
    lowlevel = mcp_server._lowlevel_server
    c2s_send, c2s_recv = anyio.create_memory_object_stream[SessionMessage | Exception](64)
    s2c_send, s2c_recv = anyio.create_memory_object_stream[SessionMessage](64)

    async def send_request(
        method: str, params: dict[str, Any] | None = None, *, req_id: int | str = 1
    ) -> None:
        payload: dict[str, Any] = {"jsonrpc": "2.0", "id": req_id, "method": method}
        if params is not None:
            payload["params"] = params
        await c2s_send.send(SessionMessage(JSONRPCRequest.model_validate(payload)))

    async def send_notification(method: str, params: dict[str, Any] | None = None) -> None:
        payload: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            payload["params"] = params
        await c2s_send.send(SessionMessage(JSONRPCNotification.model_validate(payload)))

    async def receive_msg(timeout: float = 3.0) -> dict[str, Any]:
        with anyio.fail_after(timeout):
            msg = await s2c_recv.receive()
            return msg.message.model_dump(by_alias=True, exclude_none=True)

    async with anyio.create_task_group() as tg:
        tg.start_soon(
            lowlevel.run,
            c2s_recv,
            s2c_send,
            lowlevel.create_initialization_options(),
        )
        try:
            yield send_request, send_notification, receive_msg
        finally:
            await c2s_send.aclose()
            await s2c_recv.aclose()
            tg.cancel_scope.cancel()


async def _start_uvicorn(app: Any) -> tuple[str, Any, Any]:
    import socket
    import threading
    import time

    import uvicorn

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
        await asyncio.sleep(0.02)
    return f"http://127.0.0.1:{port}", uv_server, thread


async def _stop_uvicorn(uv_server: Any, thread: Any) -> None:
    uv_server.should_exit = True
    await asyncio.to_thread(thread.join, 5.0)


async def _open_http_listen(
    client: httpx.AsyncClient,
    url: str,
    params: dict[str, Any],
    *,
    req_id: int | str = 1,
    token: str | None = None,
) -> tuple[bool, dict[str, Any], Any]:
    """Open a live HTTP ``subscriptions/listen`` POST and read either JSON error or first SSE frame."""
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "subscriptions/listen",
    }
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    full_params = dict(params)
    full_params["_meta"] = {**modern_meta(), **(params.get("_meta") or {})}
    body = {
        "jsonrpc": "2.0",
        "id": req_id,
        "method": "subscriptions/listen",
        "params": full_params,
    }
    ctx = client.stream("POST", url, headers=headers, json=body)
    resp = await ctx.__aenter__()
    content_type = resp.headers.get("content-type", "")
    if "text/event-stream" not in content_type:
        data = json.loads(await resp.aread())
        await ctx.__aexit__(None, None, None)
        return False, data, None

    line_iter = resp.aiter_lines()
    async for line in line_iter:
        if line.startswith("data: "):
            frame = json.loads(line[6:])
            return True, frame, (resp, line_iter, ctx)
    await ctx.__aexit__(None, None, None)
    raise AssertionError("SSE stream closed before emitting acknowledgment")


# ── 1. capabilityAdvertisement (RS1, RS2) ────────────────────────────────────────────────────


@pytest.mark.parametrize("case", cases(VECTORS["capabilityAdvertisement"], name="id"))
async def test_capability_advertisement_vectors(case: dict[str, Any]) -> None:
    setup = case["setup"]
    expect = case["expect"]

    kwargs: dict[str, Any] = {}
    if setup["hasResourceProvider"]:
        kwargs["resources"] = _VectorProvider(["doc://proj-a/1"])
    if setup["hasSkillCatalog"]:
        kwargs["skills"] = _sample_skill_catalog()
    if setup["subscriptionsEnabled"]:
        kwargs["resource_subscriptions"] = ResourceSubscriptionConfig(enabled=True)

    server = create_server(f"cap-{case['id']}", **kwargs)
    era = setup["era"]
    transport = setup["transport"]

    if transport == "http" and era == "2026-07-28":
        async with http_client(server, stateless=True) as http:
            _, reply = await post_modern(http, "server/discover")
        result = reply["result"]
    elif transport == "http" and era == "2025-11-25":
        async with http_client(server, stateless=False) as http:
            _, result = await legacy_session(http)
    elif transport == "stdio" and era == "2026-07-28":
        async with _duplex_stdio(server) as (send_req, _send_notif, recv):
            await send_req("server/discover", {"_meta": modern_meta()}, req_id=1)
            result = (await recv())["result"]
    elif transport == "stdio" and era == "2025-11-25":
        async with _duplex_stdio(server) as (send_req, _send_notif, recv):
            await send_req(
                "initialize",
                {
                    "protocolVersion": LEGACY,
                    "capabilities": {},
                    "clientInfo": {"name": "vec-stdio", "version": "0"},
                },
                req_id=1,
            )
            result = (await recv())["result"]
    elif transport == "sse" and era == "2024-11-05":
        app = server.sse_app()
        base_url, uv_server, thread = await _start_uvicorn(app)
        try:
            async with (
                httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
                client.stream("GET", "/sse") as sse_resp,
            ):
                assert sse_resp.status_code == 200
                lines = sse_resp.aiter_lines()
                post_path: str | None = None
                init_result: dict[str, Any] | None = None
                async for line in lines:
                    if line.startswith("data: ") and post_path is None:
                        post_path = line[6:].strip()
                        post_res = await client.post(
                            post_path,
                            json={
                                "jsonrpc": "2.0",
                                "id": 1,
                                "method": "initialize",
                                "params": {
                                    "protocolVersion": "2024-11-05",
                                    "capabilities": {},
                                    "clientInfo": {"name": "vec-sse", "version": "0"},
                                },
                            },
                        )
                        assert post_res.status_code == 202
                    elif line.startswith("data: ") and post_path is not None:
                        msg = json.loads(line[6:])
                        if msg.get("id") == 1:
                            init_result = msg["result"]
                            break
                assert init_result is not None
                result = init_result
        finally:
            await _stop_uvicorn(uv_server, thread)
    else:
        raise AssertionError(f"Unsupported era/transport: {era}/{transport}")

    caps = result["capabilities"]
    if "resourcesCapabilityDeclared" in expect:
        assert ("resources" in caps) is expect["resourcesCapabilityDeclared"]
    res_caps = caps.get("resources") or {}
    assert bool(res_caps.get("subscribe", False)) is expect["subscribe"]
    assert bool(res_caps.get("listChanged", False)) is expect["listChanged"]

    profiles = result.get("_meta", {}).get(CONTRACT_META_KEY, {}).get("profiles", {})
    if expect["advertisesProfile"]:
        assert profiles.get("resource-subscriptions") == {"version": expect["profileVersion"]}
    else:
        assert "resource-subscriptions" not in profiles


# ── 2. configValidation (RS1, RS5) ───────────────────────────────────────────────────────────


@pytest.mark.parametrize("case", cases(VECTORS["configValidation"], name="id"))
def test_config_validation_vectors(case: dict[str, Any]) -> None:
    cfg = case["config"]
    expect = case["expect"]
    if expect["accepted"]:
        normalized = normalize_subscription_config(cfg, has_provider=True)
        assert normalized is not None
        server = create_server(
            f"cfg-{case['id']}",
            resources=_VectorProvider(["doc://proj-a/1"]),
            resource_subscriptions=cfg,
        )
        assert server._resource_subscriptions is not None
    else:
        with pytest.raises((ValueError, TypeError)):
            normalize_subscription_config(cfg, has_provider=True)
        with pytest.raises((ValueError, TypeError)):
            create_server(
                f"cfg-{case['id']}",
                resources=_VectorProvider(["doc://proj-a/1"]),
                resource_subscriptions=cfg,
            )


def test_config_validation_requires_resource_provider() -> None:
    with pytest.raises(ValueError, match="resource_subscriptions"):
        create_server("no-res", resource_subscriptions=ResourceSubscriptionConfig(enabled=True))
    with pytest.raises(ValueError, match="resource_subscriptions"):
        create_server(
            "skills-only",
            skills=_sample_skill_catalog(),
            resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
        )


# ── 3. notifyUriValidation (RS4) ─────────────────────────────────────────────────────────────


@pytest.mark.parametrize("case", cases(VECTORS["notifyUriValidation"], name="id"))
def test_notify_uri_validation_vectors(case: dict[str, Any]) -> None:
    uri = case["uri"]
    expect = case["expect"]
    check = validate_notification_uri(uri)
    assert check.ok is expect["accepted"]
    if expect["accepted"]:
        assert_valid_notification_uri(uri)
        server = create_server(
            "notify-vec",
            resources=_VectorProvider(["doc://proj-a/1"]),
            resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
        )
        server.notify_resource_updated(uri)
    else:
        assert check.reason == expect["reason"]
        with pytest.raises(ValueError):
            assert_valid_notification_uri(uri)
        server = create_server(
            "notify-vec",
            resources=_VectorProvider(["doc://proj-a/1"]),
            resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
        )
        with pytest.raises(ValueError):
            server.notify_resource_updated(uri)


# ── 4. listenRequests (RS2, RS3, RS5) ────────────────────────────────────────────────────────


@pytest.mark.parametrize("case", cases(VECTORS["listenRequests"]["cases"], name="id"))
async def test_listen_request_vectors(case: dict[str, Any]) -> None:
    merged = {**LISTEN_DEFAULTS, **case}
    transport = merged["transport"]
    transports = ["http", "stdio"] if transport == "any" else [transport]

    for mode in transports:
        auth_opt: McpAuthOptions | None = None
        token: str | None = None
        context_hook = None
        if merged["authConfigured"]:
            auth_opt, token = _make_auth()
        elif merged["hasCredentials"] and mode == "http":
            # Host-admitted credentialed HTTP without authConfigured (Decision S2).
            host_creds = Credentials(
                issuer=ISSUER,
                subject="user-a",
                client_id="client-a",
                scopes=("doc:read",),
                resource=RESOURCE,
                expires_at=NOW + 600,
                issued_at=NOW,
            )

            def _inject_host_creds(_req: Any, ctx: Any, *, creds: Credentials = host_creds) -> Any:
                ctx.extra["credentials"] = creds
                return ctx

            context_hook = _inject_host_creds

        ctx_field = ContextField(
            name=SHARED["contextField"]["name"],
            meta=SHARED["contextField"]["meta"],
            schema=_ScopeModel,
            required=bool(merged["contextFieldRequired"]),
        )
        can_sub = (
            _make_can_subscribe(merged.get("canSubscribeRule"))
            if merged["hasCanSubscribe"]
            else None
        )
        server = create_server(
            f"listen-{case['id']}-{mode}",
            clock=fixed_clock(NOW * 1000),
            auth=auth_opt,
            context_hook=context_hook,
            context_fields=[ctx_field],
            resources=_VectorProvider(LISTEN_SETUP["listedUris"]),
            resource_subscriptions=ResourceSubscriptionConfig(
                enabled=True,
                can_subscribe=can_sub,
                max_subscriptions=LISTEN_SETUP["maxSubscriptions"],
                max_subscriptions_per_principal=LISTEN_SETUP["maxSubscriptionsPerPrincipal"],
                max_uris_per_subscription=LISTEN_SETUP["maxUrisPerSubscription"],
            ),
        )

        expect = merged["expect"]
        pre_open = int(merged["preExistingOpenSubscriptions"])
        pre_principal = int(merged["preExistingPrincipalSubscriptions"])

        if mode == "http":
            app = server.streamable_http_app(stateless_http=True, json_response=True)
            base_url, uv_server, thread = await _start_uvicorn(app)
            open_streams: list[tuple[Any, Any, Any]] = []
            try:
                async with httpx.AsyncClient(base_url=base_url, timeout=5.0) as client:
                    # Open pre-existing streams to occupy capacity slots when required.
                    for idx in range(pre_open):
                        use_tok = (
                            token
                            if idx < pre_principal
                            else (
                                _sign_jws(
                                    "RS256",
                                    claims={
                                        "sub": f"other-{idx}",
                                        "client_id": f"other-client-{idx}",
                                        "scope": "doc:read",
                                    },
                                )
                                if auth_opt is not None
                                else None
                            )
                        )
                        pre_params: dict[str, Any] = {
                            "notifications": {
                                "resourceSubscriptions": [LISTEN_SETUP["listedUris"][0]]
                            }
                        }
                        if merged["contextFieldRequired"]:
                            pre_params["_meta"] = {
                                SHARED["contextField"]["meta"]: {"projectId": "proj-a"}
                            }
                        ok_pre, _ack, pre_handle = await _open_http_listen(
                            client, "/mcp", pre_params, req_id=100 + idx, token=use_tok
                        )
                        assert ok_pre is True and pre_handle is not None
                        open_streams.append(pre_handle)

                    opened, payload, stream_handle = await _open_http_listen(
                        client, "/mcp", merged["params"], req_id=1, token=token
                    )
                    if stream_handle is not None:
                        open_streams.append(stream_handle)

                    assert opened is expect["streamOpened"], f"{case['id']} (http): {payload}"
                    if expect["accepted"]:
                        assert payload["method"] == "notifications/subscriptions/acknowledged"
                        assert (
                            payload["params"]["notifications"]["resourceSubscriptions"]
                            == expect["acknowledgedUris"]
                        )
                        assert (
                            payload["params"]["_meta"]["io.modelcontextprotocol/subscriptionId"]
                            == 1
                        )
                    else:
                        assert payload["error"]["code"] == expect["errorCode"], (
                            f"{case['id']} (http): {payload}"
                        )
                        assert server.active_resource_subscriptions == pre_open
            finally:
                for _r, _it, c in open_streams:
                    await c.__aexit__(None, None, None)
                await _stop_uvicorn(uv_server, thread)
        else:
            with server.trusted_transport():
                async with _duplex_stdio(server) as (send_req, send_notif, recv):
                    for idx in range(pre_open):
                        pre_params = {
                            "notifications": {
                                "resourceSubscriptions": [LISTEN_SETUP["listedUris"][0]]
                            },
                            "_meta": {
                                **modern_meta(),
                                **(
                                    {SHARED["contextField"]["meta"]: {"projectId": "proj-a"}}
                                    if merged["contextFieldRequired"]
                                    else {}
                                ),
                            },
                        }
                        await send_req("subscriptions/listen", pre_params, req_id=100 + idx)
                        pre_ack = await recv()
                        assert pre_ack.get("method") == "notifications/subscriptions/acknowledged"

                    req_params = dict(merged["params"])
                    req_params["_meta"] = {
                        **modern_meta(),
                        **(merged["params"].get("_meta") or {}),
                    }
                    await send_req("subscriptions/listen", req_params, req_id=1)
                    reply = await recv()

                    if expect["accepted"]:
                        assert expect["streamOpened"] is True
                        assert reply.get("method") == "notifications/subscriptions/acknowledged"
                        assert (
                            reply["params"]["notifications"]["resourceSubscriptions"]
                            == expect["acknowledgedUris"]
                        )
                        assert (
                            reply["params"]["_meta"]["io.modelcontextprotocol/subscriptionId"] == 1
                        )
                        await send_notif("notifications/cancelled", {"requestId": 1})
                    else:
                        assert expect["streamOpened"] is False
                        assert reply["error"]["code"] == expect["errorCode"], (
                            f"{case['id']} (stdio): {reply}"
                        )
                        assert server.active_resource_subscriptions == pre_open


# ── 5. legacyStdioSubscribe (RS2, RS3) ───────────────────────────────────────────────────────


@pytest.mark.parametrize("case", cases(VECTORS["legacyStdioSubscribe"], name="id"))
async def test_legacy_stdio_subscribe_vectors(case: dict[str, Any]) -> None:
    ctx_field = ContextField(
        name=SHARED["contextField"]["name"],
        meta=SHARED["contextField"]["meta"],
        schema=_ScopeModel,
        required=False,
    )
    can_sub = (
        _make_can_subscribe(case.get("canSubscribeRule")) if case.get("hasCanSubscribe") else None
    )
    sub_cfg = (
        ResourceSubscriptionConfig(enabled=True, can_subscribe=can_sub)
        if case["subscriptionsEnabled"]
        else None
    )
    server = create_server(
        f"legacy-vec-{case['id']}",
        context_fields=[ctx_field],
        resources=_VectorProvider(LISTEN_SETUP["listedUris"]),
        resource_subscriptions=sub_cfg,
    )

    expect = case["expect"]
    if case["transport"] == "stdio":
        async with _duplex_stdio(server) as (send_req, send_notif, recv):
            await send_req(
                "initialize",
                {
                    "protocolVersion": LEGACY,
                    "capabilities": {},
                    "clientInfo": {"name": "legacy-stdio", "version": "0"},
                },
                req_id=1,
            )
            init = await recv()
            assert "result" in init
            await send_notif("notifications/initialized")

            await send_req(case["method"], case["params"], req_id=2)
            reply = await recv()
    else:
        async with http_client(server, stateless=False) as http:
            session_id, _ = await legacy_session(http)
            reply = await post_legacy(http, session_id, case["method"], case["params"])

    if expect["accepted"]:
        assert reply["result"] == expect["result"]
    else:
        assert reply["error"]["code"] == expect["errorCode"], f"{case['id']}: {reply}"
        if "errorDataUri" in expect:
            assert reply["error"]["data"]["uri"] == expect["errorDataUri"]


# ── 6. audienceDescriptors (RS4) ─────────────────────────────────────────────────────────────


@pytest.mark.parametrize("case", cases(VECTORS["audienceDescriptors"]["validation"], name="id"))
def test_audience_descriptor_validation_vectors(case: dict[str, Any]) -> None:
    if case["expect"]["accepted"]:
        desc = validate_audience_descriptor(case["descriptor"])
        assert desc is not None
    else:
        with pytest.raises((ValueError, TypeError)):
            validate_audience_descriptor(case["descriptor"])


@pytest.mark.parametrize("case", cases(VECTORS["audienceDescriptors"]["matching"], name="id"))
def test_audience_descriptor_matching_vectors(case: dict[str, Any]) -> None:
    desc = validate_audience_descriptor(case["descriptor"])
    raw_creds = case["credentials"]
    creds = (
        None
        if raw_creds is None
        else Credentials(
            issuer=raw_creds["issuer"],
            subject=raw_creds["subject"],
            client_id=raw_creds["clientId"],
            scopes=tuple(raw_creds["scopes"]),
            resource=RESOURCE,
            expires_at=NOW + 600,
            issued_at=NOW,
        )
    )
    assert matches_audience_descriptor(desc, creds) is case["expect"]["deliver"]


# ── 7. streamExpiry (RS5) ────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("case", cases(VECTORS["streamExpiry"], name="id"))
def test_stream_expiry_vectors(case: dict[str, Any]) -> None:
    result = effective_stream_lifetime_ms(
        case["nowMs"], case["maxStreamLifetimeMs"], case["expiresAtSec"]
    )
    assert result.admit is case["expect"]["admit"]
    assert result.effective_lifetime_ms == case["expect"]["effectiveLifetimeMs"]
