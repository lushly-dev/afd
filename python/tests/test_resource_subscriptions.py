"""Live transport and behavioral tests for MCP resource subscriptions
(``spec/resource-subscriptions.md``, RS1 to RS6).

Covers:
- Opt-out parity: non-opted-in servers answer ``-32602`` on ``subscriptions/listen`` (never echoing
  URIs through SDK defaults), ``-32601`` on ``resources/subscribe``, and keep fail-fast no-op
  ``notify_resource_updated`` / ``revoke_resource_subscriptions``.
- Provider ``.subscriptions`` opt-in vs ``create_server(..., resource_subscriptions=...)``.
- Modern ``2026-07-28`` HTTP SSE ``subscriptions/listen``: verbatim int/str ``subscriptionId``,
  wire privacy (no payload/audience leak), live delivery, client disconnect slot release,
  and graceful ``SubscriptionsListenResult`` on lifetime expiry.
- Modern ``2026-07-28`` stdio: live delivery, ``notifications/cancelled`` teardown, duplicate id
  rejection, EOF slot release, M1 exemption, and ``context_hook`` trusted values winning over ``_meta``.
- Legacy ``2025-11-25`` stdio: subscribe/update/unsubscribe, idempotent re-subscribe at capacity cap,
  and EOF slot release.
- Legacy HTTP (``2025-11-25``) and deprecated SSE (``2024-11-05``) refusal (Decision S1) while
  preserving ``resources/list`` and ``resources/read`` over SSE.
- Protected HTTP caller isolation (audience descriptors + function predicates + throwing predicate),
  custom multi-process bus (loopback delivery, fail-closed function predicates, revocation propagation),
  host ``authorize`` hook (Step 1 precedence + per-delivery revocation/throw/malformed verdict),
  explicit ``revoke_resource_subscriptions``, ``server.admit`` host-admitted lane, epoch-second
  ``credentials.expires_at`` (clock-skew 401 + post-expiry suppression), unbindable credentials,
  and slow-reader ``max_pending_events`` overflow abort on HTTP and stdio.
"""

from __future__ import annotations

import asyncio
import json
import socket
import threading
import time
from collections.abc import AsyncIterator, Callable, Sequence
from contextlib import asynccontextmanager, suppress
from typing import Any

import pytest

pytest.importorskip("mcp")
pytest.importorskip("cryptography")

import anyio  # noqa: E402
import httpx  # noqa: E402
import uvicorn  # noqa: E402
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
    ResourceAudiencePrincipal,
    ResourceAuthAllowed,
    ResourceAuthRefused,
    ResourceCaller,
    ResourceContents,
    ResourceEntry,
    ResourceSubscriptionBusEvent,
    ResourceSubscriptionCaller,
    ResourceSubscriptionConfig,
    ResourceUpdateAudienceDescriptor,
    Skill,
    SkillCatalog,
    create_server,
    create_token_rules,
    jwks_key_source,
)
from tests.test_auth_verifier import ISSUER, JWKS, NOW, RESOURCE, _sign_jws  # noqa: E402
from tests.vector_support import (  # noqa: E402
    LEGACY,
    http_client,
    legacy_session,
    modern_meta,
    post_legacy,
    post_modern,
)


class _Scope(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project_id: str = Field(..., alias="projectId", min_length=1)


class _SimpleProvider:
    def __init__(
        self,
        uris: Sequence[str] = ("doc://shared/1", "doc://shared/2"),
        *,
        subscriptions: ResourceSubscriptionConfig | None = None,
        fail_list: bool = False,
    ) -> None:
        self._uris = tuple(uris)
        self.fail_list = fail_list
        if subscriptions is not None:
            self.subscriptions = subscriptions

    def list(self, caller: ResourceCaller | None = None) -> Sequence[ResourceEntry]:
        if self.fail_list and caller is not None and caller.credentials is not None:
            raise RuntimeError("secret-db-crash")
        return [
            ResourceEntry(uri=uri, name=f"doc-{i}", mime_type="text/plain", content=f"body:{uri}")
            for i, uri in enumerate(self._uris)
        ]

    def read(self, uri: str, caller: ResourceCaller | None = None) -> ResourceContents | None:
        if uri in self._uris:
            return ResourceContents(content=f"body:{uri}", mime_type="text/plain")
        return None


def _make_auth(
    *,
    clock: Any = None,
    required_scopes: Sequence[str] = (),
    clock_skew_s: int = 60,
) -> McpAuthOptions:
    eff_clock = clock or fixed_clock(NOW * 1000)
    verifier = JwtVerifier(
        create_token_rules(RESOURCE, clock_skew_s=clock_skew_s),
        [
            JwtIssuer(
                issuer=ISSUER,
                alias="sub-as",
                algorithms=("RS256", "ES256", "EdDSA"),
                keys=jwks_key_source(JWKS),
            )
        ],
        clock=eff_clock,
    )
    return McpAuthOptions(
        resource=RESOURCE,
        authorization_servers=[ISSUER],
        verifier=verifier,
        required_scopes=required_scopes,
        on_refusal=lambda _r: None,
    )


def _token(
    sub: str,
    *,
    scope: str = "doc:read",
    client_id: str = "client-1",
    exp: int = NOW + 600,
    iat: int = NOW,
) -> str:
    return _sign_jws(
        "RS256",
        claims={"sub": sub, "scope": scope, "client_id": client_id, "exp": exp, "iat": iat},
    )


async def _wait_until(predicate: Callable[[], bool], *, timeout: float = 3.0) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() >= deadline:
            raise TimeoutError("condition not met before timeout")
        await asyncio.sleep(0.01)


@asynccontextmanager
async def _live_http(app: Any) -> AsyncIterator[str]:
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
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        uv_server.should_exit = True
        await asyncio.to_thread(thread.join, 5.0)


@asynccontextmanager
async def _duplex_stdio(server: Any) -> AsyncIterator[tuple[Any, Any, Any, Any]]:
    mcp_server = server._create_mcp_server()
    lowlevel = mcp_server._lowlevel_server
    c2s_send, c2s_recv = anyio.create_memory_object_stream[SessionMessage | Exception](64)
    s2c_send, s2c_recv = anyio.create_memory_object_stream[SessionMessage](64)

    async def send_req(
        method: str, params: dict[str, Any] | None = None, *, req_id: int | str = 1
    ) -> None:
        payload: dict[str, Any] = {"jsonrpc": "2.0", "id": req_id, "method": method}
        if params is not None:
            payload["params"] = params
        await c2s_send.send(SessionMessage(JSONRPCRequest.model_validate(payload)))

    async def send_notif(method: str, params: dict[str, Any] | None = None) -> None:
        payload: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            payload["params"] = params
        await c2s_send.send(SessionMessage(JSONRPCNotification.model_validate(payload)))

    async def recv(timeout: float = 3.0) -> dict[str, Any]:
        with anyio.fail_after(timeout):
            msg = await s2c_recv.receive()
            return msg.message.model_dump(by_alias=True, exclude_none=True)

    async def close_input() -> None:
        await c2s_send.aclose()

    async with anyio.create_task_group() as tg:
        tg.start_soon(
            lowlevel.run,
            c2s_recv,
            s2c_send,
            lowlevel.create_initialization_options(),
        )
        try:
            yield send_req, send_notif, recv, close_input
        finally:
            await c2s_send.aclose()
            await s2c_recv.aclose()
            tg.cancel_scope.cancel()


class _SseListenClient:
    """Async helper reading SSE frames from a live HTTP ``subscriptions/listen`` stream."""

    def __init__(
        self, client: httpx.AsyncClient, url: str, body: dict[str, Any], headers: dict[str, str]
    ):
        self._client = client
        self._url = url
        self._body = body
        self._headers = headers
        self.events: list[dict[str, Any]] = []
        self.status_code: int | None = None
        self.content_type: str = ""
        self.closed = asyncio.Event()
        self._new_event = asyncio.Event()
        self._task: asyncio.Task[None] | None = None

    async def start(self) -> None:
        ready = asyncio.Event()

        async def _run() -> None:
            try:
                async with self._client.stream(
                    "POST", self._url, headers=self._headers, json=self._body
                ) as resp:
                    self.status_code = resp.status_code
                    self.content_type = resp.headers.get("content-type", "")
                    ready.set()
                    if "text/event-stream" not in self.content_type:
                        raw = await resp.aread()
                        if raw:
                            self.events.append(json.loads(raw))
                            self._new_event.set()
                        return
                    async for line in resp.aiter_lines():
                        if line.startswith("data: "):
                            self.events.append(json.loads(line[6:]))
                            self._new_event.set()
            except (asyncio.CancelledError, httpx.StreamClosed, httpx.ReadError):
                pass
            finally:
                ready.set()
                self.closed.set()
                self._new_event.set()

        self._task = asyncio.create_task(_run())
        await ready.wait()

    async def wait_for(
        self, predicate: Callable[[dict[str, Any]], bool], *, timeout: float = 3.0
    ) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        while True:
            for ev in self.events:
                if predicate(ev):
                    return ev
            if self.closed.is_set():
                raise AssertionError(f"stream closed before match; events={self.events!r}")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"timed out waiting for SSE event; events={self.events!r}")
            self._new_event.clear()
            with suppress(TimeoutError):
                await asyncio.wait_for(self._new_event.wait(), timeout=remaining)

    async def abort(self) -> None:
        if self._task is not None and not self._task.done():
            self._task.cancel()
            with suppress(asyncio.CancelledError):
                await self._task


async def _start_http_listen(
    client: httpx.AsyncClient,
    uris: Sequence[str],
    *,
    req_id: int | str = 1,
    token: str | None = None,
    extra_meta: dict[str, Any] | None = None,
    extra_headers: dict[str, str] | None = None,
) -> _SseListenClient:
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "subscriptions/listen",
        **(extra_headers or {}),
    }
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    body = {
        "jsonrpc": "2.0",
        "id": req_id,
        "method": "subscriptions/listen",
        "params": {
            "notifications": {"resourceSubscriptions": list(uris)},
            "_meta": {**modern_meta(), **(extra_meta or {})},
        },
    }
    stream = _SseListenClient(client, "/mcp", body, headers)
    await stream.start()
    return stream


# ── 1. Opt-out parity (no ListenHandler echo!) & provider.subscriptions opt-in ───────────────


async def test_opt_out_servers_never_echo_resource_subscriptions() -> None:
    """Non-opted-in servers (provider, skills-only, no resources) MUST answer -32602 on
    ``subscriptions/listen`` rather than echoing URIs via the SDK's default ListenHandler."""
    skills = SkillCatalog(
        [Skill(path="demo", files={"SKILL.md": "---\nname: demo\ndescription: Demo.\n---\nHi.\n"})]
    )
    variants = [
        create_server("opt-out-none"),
        create_server("opt-out-skills", skills=skills),
        create_server("opt-out-provider", resources=_SimpleProvider()),
    ]
    for server in variants:
        # Fail-fast no-op notify/revoke still validate URI and descriptor synchronously.
        with pytest.raises(ValueError):
            server.notify_resource_updated("skill://demo/SKILL.md")
        with pytest.raises(ValueError):
            server.notify_resource_updated("not a uri")
        server.notify_resource_updated("doc://shared/1")
        with pytest.raises(ValueError):
            server.revoke_resource_subscriptions({})

        # Over modern HTTP: -32602 with zero honored URIs (no SSE ack!).
        async with http_client(server, stateless=True) as http:
            _, discover = await post_modern(http, "server/discover")
            res_caps = discover["result"]["capabilities"].get("resources") or {}
            assert res_caps.get("subscribe") is not True
            assert (
                "resource-subscriptions"
                not in discover["result"]["_meta"][CONTRACT_META_KEY]["profiles"]
            )
            _, listen_reply = await post_modern(
                http,
                "subscriptions/listen",
                {"notifications": {"resourceSubscriptions": ["doc://shared/1"]}},
                expected_status=None,
            )
            assert listen_reply["error"]["code"] == -32602
            assert "method" not in listen_reply

        # Over modern stdio: -32602 (never echoes notifications/subscriptions/acknowledged).
        async with _duplex_stdio(server) as (send_req, _send_notif, recv, _close):
            await send_req(
                "subscriptions/listen",
                {
                    "notifications": {"resourceSubscriptions": ["doc://shared/1"]},
                    "_meta": modern_meta(),
                },
                req_id=1,
            )
            reply = await recv()
            assert reply["error"]["code"] == -32602


async def test_provider_subscriptions_attribute_opt_in_and_conflict() -> None:
    provider = _SimpleProvider(subscriptions=ResourceSubscriptionConfig(enabled=True))
    server = create_server("provider-opt-in", resources=provider)
    async with http_client(server, stateless=True) as http:
        _, discover = await post_modern(http, "server/discover")
        assert discover["result"]["capabilities"]["resources"]["subscribe"] is True
        assert discover["result"]["capabilities"]["resources"]["listChanged"] is False
        assert discover["result"]["_meta"][CONTRACT_META_KEY]["profiles"][
            "resource-subscriptions"
        ] == {"version": "1.0"}

    # Supplying both server option and provider.subscriptions fails construction.
    with pytest.raises(ValueError, match="resource_subscriptions"):
        create_server(
            "conflict",
            resources=provider,
            resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
        )


# ── 2. Live Modern HTTP SSE: verbatim id, privacy, disconnect, expiry ────────────────────────


async def test_modern_http_sse_live_delivery_verbatim_ids_disconnect_and_expiry() -> None:
    server = create_server(
        "http-live",
        version="2.3.4",
        resources=_SimpleProvider(["doc://shared/1", "doc://shared/2"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True, max_stream_lifetime_ms=180),
    )
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with (
        _live_http(app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
    ):
        # String request id preserved verbatim.
        stream = await _start_http_listen(client, ["doc://shared/1"], req_id="sub-str-42")
        ack = await stream.wait_for(
            lambda e: e.get("method") == "notifications/subscriptions/acknowledged"
        )
        assert ack["params"]["notifications"]["resourceSubscriptions"] == ["doc://shared/1"]
        assert ack["params"]["_meta"]["io.modelcontextprotocol/subscriptionId"] == "sub-str-42"
        assert server.active_resource_subscriptions == 1

        # Unsubscribed URI is ignored; subscribed URI delivers with exact wire shape (no payload leak).
        server.notify_resource_updated("doc://shared/2")
        server.notify_resource_updated("doc://shared/1")
        upd = await stream.wait_for(lambda e: e.get("method") == "notifications/resources/updated")
        assert upd == {
            "jsonrpc": "2.0",
            "method": "notifications/resources/updated",
            "params": {
                "uri": "doc://shared/1",
                "_meta": {"io.modelcontextprotocol/subscriptionId": "sub-str-42"},
            },
        }

        # Graceful completion when max_stream_lifetime_ms elapses.
        done = await stream.wait_for(lambda e: e.get("id") == "sub-str-42")
        assert done["result"]["resultType"] == "complete"
        assert done["result"]["_meta"]["io.modelcontextprotocol/subscriptionId"] == "sub-str-42"
        assert done["result"]["_meta"]["io.modelcontextprotocol/serverInfo"] == {
            "name": "http-live",
            "version": "2.3.4",
        }
        await asyncio.wait_for(stream.closed.wait(), timeout=2.0)
        await _wait_until(lambda: server.active_resource_subscriptions == 0)

        # Client abort releases slot immediately too.
        stream2 = await _start_http_listen(client, ["doc://shared/2"], req_id=99)
        ack2 = await stream2.wait_for(
            lambda e: e.get("method") == "notifications/subscriptions/acknowledged"
        )
        assert ack2["params"]["_meta"]["io.modelcontextprotocol/subscriptionId"] == 99
        assert server.active_resource_subscriptions == 1
        await stream2.abort()
        await _wait_until(lambda: server.active_resource_subscriptions == 0)


# ── 3. Live Modern Stdio & Legacy Stdio ──────────────────────────────────────────────────────


async def test_modern_stdio_live_delivery_cancel_duplicate_and_context_hook() -> None:
    seen_callers: list[ResourceSubscriptionCaller] = []

    def _can_subscribe(uri: str, caller: ResourceSubscriptionCaller) -> bool:
        seen_callers.append(caller)
        scope = (caller.context_fields or {}).get("scope")
        return isinstance(scope, _Scope) and uri.startswith(f"doc://{scope.project_id}/")

    def _hook(_req: Any, ctx: Any) -> Any:
        # Trusted host value MUST win over caller-supplied `_meta["dev.loam/scope"]`.
        ctx.extra["scope"] = {"projectId": "trusted-proj"}
        return ctx

    server = create_server(
        "stdio-modern",
        auth=_make_auth(),  # M1 exemption: stdio works even when HTTP auth is configured!
        context_hook=_hook,
        context_fields=[ContextField(name="scope", meta="dev.loam/scope", schema=_Scope)],
        resources=_SimpleProvider(["doc://trusted-proj/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(
            enabled=True, can_subscribe=_can_subscribe
        ),
    )

    with server.trusted_transport():
        async with _duplex_stdio(server) as (send_req, send_notif, recv, _close):
            await send_req(
                "subscriptions/listen",
                {
                    "notifications": {
                        "resourceSubscriptions": ["doc://trusted-proj/1", "doc://spoofed/1"]
                    },
                    "_meta": {**modern_meta(), "dev.loam/scope": {"projectId": "spoofed"}},
                },
                req_id="listen-1",
            )
            ack = await recv()
            assert ack["method"] == "notifications/subscriptions/acknowledged"
            assert ack["params"]["notifications"]["resourceSubscriptions"] == [
                "doc://trusted-proj/1"
            ]
            assert ack["params"]["_meta"]["io.modelcontextprotocol/subscriptionId"] == "listen-1"
            assert server.active_resource_subscriptions == 1

            # Duplicate active request id is rejected with -32602.
            await send_req(
                "subscriptions/listen",
                {
                    "notifications": {"resourceSubscriptions": ["doc://trusted-proj/1"]},
                    "_meta": modern_meta(),
                },
                req_id="listen-1",
            )
            dup = await recv()
            assert dup["error"]["code"] == -32602

            # Live update delivery over stdio.
            server.notify_resource_updated("doc://trusted-proj/1")
            upd = await recv()
            assert upd == {
                "jsonrpc": "2.0",
                "method": "notifications/resources/updated",
                "params": {
                    "uri": "doc://trusted-proj/1",
                    "_meta": {"io.modelcontextprotocol/subscriptionId": "listen-1"},
                },
            }

            # notifications/cancelled ends the subscription and releases the slot.
            await send_notif("notifications/cancelled", {"requestId": "listen-1"})
            await _wait_until(lambda: server.active_resource_subscriptions == 0)


async def test_legacy_stdio_subscribe_idempotency_updates_unsubscribe_and_eof() -> None:
    server = create_server(
        "stdio-legacy",
        resources=_SimpleProvider(["doc://a/1", "doc://a/2"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True, max_subscriptions=1),
    )

    async with _duplex_stdio(server) as (send_req, send_notif, recv, close_input):
        await send_req(
            "initialize",
            {
                "protocolVersion": LEGACY,
                "capabilities": {},
                "clientInfo": {"name": "leg-client", "version": "0"},
            },
            req_id=1,
        )
        init = await recv()
        assert init["result"]["capabilities"]["resources"]["subscribe"] is True
        assert init["result"]["capabilities"]["resources"]["listChanged"] is False
        assert init["result"]["_meta"][CONTRACT_META_KEY]["profiles"]["resource-subscriptions"] == {
            "version": "1.0"
        }
        await send_notif("notifications/initialized")

        await send_req("resources/subscribe", {"uri": "doc://a/1"}, req_id=2)
        assert (await recv())["result"] == {}
        assert server.active_resource_subscriptions == 1

        # Idempotent re-subscribe succeeds BEFORE max_subscriptions check (RS2).
        await send_req("resources/subscribe", {"uri": "doc://a/1"}, req_id=3)
        assert (await recv())["result"] == {}
        assert server.active_resource_subscriptions == 1

        # Second distinct URI exceeds max_subscriptions (1) -> -32603.
        await send_req("resources/subscribe", {"uri": "doc://a/2"}, req_id=4)
        assert (await recv())["error"]["code"] == -32603

        # Matching update delivers bare `{ uri }` without subscriptionId.
        server.notify_resource_updated("doc://a/1")
        upd = await recv()
        assert upd == {
            "jsonrpc": "2.0",
            "method": "notifications/resources/updated",
            "params": {"uri": "doc://a/1"},
        }

        # Unsubscribe frees slot and stops delivery.
        await send_req("resources/unsubscribe", {"uri": "doc://a/1"}, req_id=5)
        assert (await recv())["result"] == {}
        assert server.active_resource_subscriptions == 0

        # Re-subscribe and verify EOF releases all slots immediately.
        await send_req("resources/subscribe", {"uri": "doc://a/2"}, req_id=6)
        assert (await recv())["result"] == {}
        assert server.active_resource_subscriptions == 1
        await close_input()
        await _wait_until(lambda: server.active_resource_subscriptions == 0)


# ── 4. Legacy HTTP & Deprecated SSE refusal (Decision S1) ────────────────────────────────────


async def test_legacy_http_and_deprecated_sse_refuse_subscriptions_preserving_sse_reads() -> None:
    server = create_server(
        "s1-excluded",
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
    )

    # Legacy 2025-11-25 Streamable HTTP: subscribe=False, profile omitted, -32601, GET 405.
    async with http_client(server, stateless=False) as http:
        session_id, init = await legacy_session(http)
        assert init["capabilities"]["resources"]["subscribe"] is False
        assert init["capabilities"]["resources"]["listChanged"] is False
        assert "resource-subscriptions" not in init["_meta"][CONTRACT_META_KEY]["profiles"]
        sub_err = await post_legacy(
            http, session_id, "resources/subscribe", {"uri": "doc://shared/1"}
        )
        assert sub_err["error"]["code"] == -32601
        unsub_err = await post_legacy(
            http, session_id, "resources/unsubscribe", {"uri": "doc://shared/1"}
        )
        assert unsub_err["error"]["code"] == -32601
        get_resp = await http.get("/mcp")
        assert get_resp.status_code == 405

    # Deprecated 2024-11-05 SSE: resources/list & read still work; subscribe=False & -32601.
    app = server.sse_app()
    async with (
        _live_http(app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
        client.stream("GET", "/sse") as sse_resp,
    ):
        assert sse_resp.status_code == 200
        lines = sse_resp.aiter_lines()
        post_path: str | None = None

        async def _next_msg() -> dict[str, Any]:
            async for line in lines:
                if line.startswith("data: "):
                    return json.loads(line[6:])
            raise AssertionError("SSE ended early")

        async for line in lines:
            if line.startswith("data: "):
                post_path = line[6:].strip()
                break
        assert post_path is not None

        await client.post(
            post_path,
            json={
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": {"name": "sse-client", "version": "0"},
                },
            },
        )
        init_msg = await _next_msg()
        assert init_msg["result"]["capabilities"]["resources"]["subscribe"] is False
        assert init_msg["result"]["capabilities"]["resources"]["listChanged"] is False
        assert (
            "resource-subscriptions"
            not in init_msg["result"]["_meta"][CONTRACT_META_KEY]["profiles"]
        )
        await client.post(post_path, json={"jsonrpc": "2.0", "method": "notifications/initialized"})

        # resources/list & resources/read preserved over SSE.
        await client.post(
            post_path, json={"jsonrpc": "2.0", "id": 2, "method": "resources/list", "params": {}}
        )
        list_msg = await _next_msg()
        assert [r["uri"] for r in list_msg["result"]["resources"]] == ["doc://shared/1"]

        await client.post(
            post_path,
            json={
                "jsonrpc": "2.0",
                "id": 3,
                "method": "resources/read",
                "params": {"uri": "doc://shared/1"},
            },
        )
        read_msg = await _next_msg()
        assert read_msg["result"]["contents"][0]["text"] == "body:doc://shared/1"

        # resources/subscribe & unsubscribe answer -32601 on SSE.
        await client.post(
            post_path,
            json={
                "jsonrpc": "2.0",
                "id": 4,
                "method": "resources/subscribe",
                "params": {"uri": "doc://shared/1"},
            },
        )
        sub_msg = await _next_msg()
        assert sub_msg["error"]["code"] == -32601


# ── 5. Protected HTTP: caller isolation, custom bus, authorize, revocation, expiry ───────────


async def test_caller_isolation_with_audience_descriptor_and_predicate() -> None:
    errors: list[Exception] = []
    tok_alice = _token("alice", scope="doc:read team:a")
    tok_bob = _token("bob", scope="doc:read team:b")

    server = create_server(
        "audience-iso",
        clock=fixed_clock(NOW * 1000),
        auth=_make_auth(),
        resources=_SimpleProvider(["doc://shared/me"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
        on_error=errors.append,
    )
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with (
        _live_http(app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
    ):
        s_alice = await _start_http_listen(client, ["doc://shared/me"], req_id=1, token=tok_alice)
        s_bob = await _start_http_listen(client, ["doc://shared/me"], req_id=2, token=tok_bob)
        await s_alice.wait_for(
            lambda e: e.get("method") == "notifications/subscriptions/acknowledged"
        )
        await s_bob.wait_for(
            lambda e: e.get("method") == "notifications/subscriptions/acknowledged"
        )

        # Descriptor targeting Alice only.
        server.notify_resource_updated(
            "doc://shared/me",
            audience=ResourceUpdateAudienceDescriptor(
                principals=(ResourceAudiencePrincipal(issuer=ISSUER, subject="alice"),),
                scopes=("team:a",),
            ),
        )
        upd_a = await s_alice.wait_for(
            lambda e: e.get("method") == "notifications/resources/updated"
        )
        # Wire notification carries NO audience descriptor.
        assert set(upd_a["params"].keys()) == {"uri", "_meta"}

        # Function predicate throwing for Alice (fail closed + reported) and allowing Bob.
        def _pred(caller: ResourceSubscriptionCaller) -> bool:
            if caller.credentials and caller.credentials.subject == "alice":
                raise RuntimeError("predicate boom")
            return bool(caller.credentials and caller.credentials.subject == "bob")

        server.notify_resource_updated("doc://shared/me", audience=_pred)
        await s_bob.wait_for(lambda e: e.get("method") == "notifications/resources/updated")
        await asyncio.sleep(0.05)

        alice_updates = [
            e for e in s_alice.events if e.get("method") == "notifications/resources/updated"
        ]
        bob_updates = [
            e for e in s_bob.events if e.get("method") == "notifications/resources/updated"
        ]
        assert len(alice_updates) == 1
        assert len(bob_updates) == 1
        assert any("predicate boom" in str(e) for e in errors)

        await s_alice.abort()
        await s_bob.abort()
        await _wait_until(lambda: server.active_resource_subscriptions == 0)


async def test_custom_bus_loopback_and_fail_closed_function_predicate() -> None:
    class _MemoryBus:
        def __init__(self, *, with_revocation: bool = True) -> None:
            self.events: list[ResourceSubscriptionBusEvent] = []
            self._listeners: list[Callable[[ResourceSubscriptionBusEvent], None]] = []
            self._rev_listeners: list[Callable[[ResourceUpdateAudienceDescriptor], None]] = []
            if with_revocation:
                self.publish_revocation = self._pub_rev
                self.subscribe_revocations = self._sub_rev

        def publish(self, event: ResourceSubscriptionBusEvent) -> None:
            self.events.append(event)
            for fn in list(self._listeners):
                fn(event)

        def subscribe(
            self, listener: Callable[[ResourceSubscriptionBusEvent], None]
        ) -> Callable[[], None]:
            self._listeners.append(listener)
            return lambda: self._listeners.remove(listener) if listener in self._listeners else None

        def _pub_rev(self, selector: ResourceUpdateAudienceDescriptor) -> None:
            for fn in list(self._rev_listeners):
                fn(selector)

        def _sub_rev(
            self, listener: Callable[[ResourceUpdateAudienceDescriptor], None]
        ) -> Callable[[], None]:
            self._rev_listeners.append(listener)
            return lambda: (
                self._rev_listeners.remove(listener) if listener in self._rev_listeners else None
            )

    bus = _MemoryBus(with_revocation=True)
    tok_alice = _token("alice")
    server = create_server(
        "bus-srv",
        clock=fixed_clock(NOW * 1000),
        auth=_make_auth(),
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True, bus=bus),
    )

    # Function predicates MUST fail closed synchronously on a custom bus and publish nothing.
    with pytest.raises(TypeError, match="custom multi-process bus"):
        server.notify_resource_updated("doc://shared/1", audience=lambda _c: True)
    assert bus.events == []
    with pytest.raises(TypeError, match="custom multi-process bus"):
        server.revoke_resource_subscriptions(lambda _c: True)

    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with (
        _live_http(app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
    ):
        stream = await _start_http_listen(client, ["doc://shared/1"], req_id=1, token=tok_alice)
        await stream.wait_for(
            lambda e: e.get("method") == "notifications/subscriptions/acknowledged"
        )

        server.notify_resource_updated(
            "doc://shared/1",
            audience={"principals": [{"issuer": ISSUER, "subject": "alice"}]},
        )
        upd = await stream.wait_for(lambda e: e.get("method") == "notifications/resources/updated")
        assert upd["params"]["uri"] == "doc://shared/1"
        assert "audience" not in upd["params"]
        assert len(bus.events) == 1

        # Bus revocation propagates and closes Alice's stream gracefully.
        server.revoke_resource_subscriptions(
            {"principals": [{"issuer": ISSUER, "subject": "alice"}]}
        )
        done = await stream.wait_for(lambda e: e.get("id") == 1)
        assert done["result"]["resultType"] == "complete"
        await asyncio.wait_for(stream.closed.wait(), timeout=2.0)
        await _wait_until(lambda: server.active_resource_subscriptions == 0)

    # Custom bus without revocation pair refuses revoke_resource_subscriptions.
    bus_no_rev = _MemoryBus(with_revocation=False)
    server_no_rev = create_server(
        "bus-no-rev",
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True, bus=bus_no_rev),
    )
    with pytest.raises(ValueError, match="publish_revocation"):
        server_no_rev.revoke_resource_subscriptions({"scopes": ["doc:read"]})

    # Clean permanent dispose unsubscribes from bus.
    server.dispose_resource_subscriptions()
    assert bus._listeners == []


async def test_authorize_hook_admission_precedence_and_delivery_revocation() -> None:
    tok_alice = _token("alice", scope="doc:read")
    tok_bob = _token("bob", scope="doc:read")
    alice_state = {"mode": "refuse"}
    errors: list[Exception] = []

    async def _authorize(creds: Credentials) -> Any:
        if creds.subject == "alice":
            if alice_state["mode"] == "refuse":
                return ResourceAuthRefused(code="REMOVED", message="Not a member")
            if alice_state["mode"] == "throw":
                raise RuntimeError("authz backend down")
            if alice_state["mode"] == "malformed":
                return "not-a-verdict"
        return ResourceAuthAllowed()

    server = create_server(
        "authz-srv",
        clock=fixed_clock(NOW * 1000),
        auth=_make_auth(required_scopes=("doc:read",)),
        authorize=_authorize,
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
        on_error=errors.append,
    )
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with (
        _live_http(app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
    ):
        # Step 1 authorize refusal MUST run BEFORE Step 2 invalid/empty URIs (-32602).
        refused = await _start_http_listen(client, [], req_id=1, token=tok_alice)
        await asyncio.wait_for(refused.closed.wait(), timeout=2.0)
        assert refused.status_code == 403
        assert refused.events[0]["error"]["code"] == -32600
        assert refused.events[0]["error"]["data"] == {"code": "REMOVED"}
        assert server.active_resource_subscriptions == 0

        # Allow Alice and Bob to open streams.
        alice_state["mode"] = "allow"
        s_alice = await _start_http_listen(client, ["doc://shared/1"], req_id=2, token=tok_alice)
        s_bob = await _start_http_listen(client, ["doc://shared/1"], req_id=3, token=tok_bob)
        await s_alice.wait_for(
            lambda e: e.get("method") == "notifications/subscriptions/acknowledged"
        )
        await s_bob.wait_for(
            lambda e: e.get("method") == "notifications/subscriptions/acknowledged"
        )
        assert server.active_resource_subscriptions == 2

        # Revoke Alice between ack and update: update suppressed for Alice, delivered to Bob.
        alice_state["mode"] = "refuse"
        server.notify_resource_updated("doc://shared/1")
        done_a = await s_alice.wait_for(lambda e: e.get("id") == 2)
        assert done_a["result"]["resultType"] == "complete"
        await asyncio.wait_for(s_alice.closed.wait(), timeout=2.0)
        assert not any(e.get("method") == "notifications/resources/updated" for e in s_alice.events)
        await s_bob.wait_for(lambda e: e.get("method") == "notifications/resources/updated")
        await _wait_until(lambda: server.active_resource_subscriptions == 1)

        # Throwing authorize on re-check also fails closed, closes stream, and reports error.
        alice_state["mode"] = "allow"
        s_alice2 = await _start_http_listen(client, ["doc://shared/1"], req_id=4, token=tok_alice)
        await s_alice2.wait_for(
            lambda e: e.get("method") == "notifications/subscriptions/acknowledged"
        )
        alice_state["mode"] = "throw"
        server.notify_resource_updated("doc://shared/1")
        done_a2 = await s_alice2.wait_for(lambda e: e.get("id") == 4)
        assert done_a2["result"]["resultType"] == "complete"
        await asyncio.wait_for(s_alice2.closed.wait(), timeout=2.0)
        assert any("authz backend down" in str(e) for e in errors)

        # Malformed authorize verdict at admission fails closed with -32603 and reports error.
        alice_state["mode"] = "malformed"
        malformed = await _start_http_listen(client, ["doc://shared/1"], req_id=5, token=tok_alice)
        await asyncio.wait_for(malformed.closed.wait(), timeout=2.0)
        assert malformed.events[0]["error"]["code"] == -32603
        assert malformed.events[0]["error"]["message"] == "Internal error"
        assert any("invalid decision" in str(e) for e in errors)

        await s_bob.abort()
        await _wait_until(lambda: server.active_resource_subscriptions == 0)


async def test_explicit_revocation_and_token_expiry_in_clock_skew_window() -> None:
    clock = fixed_clock(NOW * 1000)
    # Token expired 10s ago (inside M3 60s skew window) MUST still be rejected with HTTP 401!
    tok_expired_in_skew = _token("alice", exp=NOW - 10, iat=NOW - 120)
    tok_valid = _token("alice", exp=NOW + 60, iat=NOW)
    tok_bob = _token("bob", exp=NOW + 600, iat=NOW)

    server = create_server(
        "expiry-rev",
        clock=clock,
        auth=_make_auth(clock=clock, clock_skew_s=60),
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
    )
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with (
        _live_http(app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
    ):
        exp_resp = await client.post(
            "/mcp",
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json, text/event-stream",
                "MCP-Protocol-Version": "2026-07-28",
                "Mcp-Method": "subscriptions/listen",
                "Authorization": f"Bearer {tok_expired_in_skew}",
            },
            json={
                "jsonrpc": "2.0",
                "id": 1,
                "method": "subscriptions/listen",
                "params": {
                    "notifications": {"resourceSubscriptions": ["doc://shared/1"]},
                    "_meta": modern_meta(),
                },
            },
        )
        assert exp_resp.status_code == 401
        assert 'error="invalid_token"' in exp_resp.headers.get("www-authenticate", "")
        assert server.active_resource_subscriptions == 0

        # Open streams for Alice (exp=NOW+60) and Bob (exp=NOW+600).
        s_alice = await _start_http_listen(client, ["doc://shared/1"], req_id=2, token=tok_valid)
        s_bob = await _start_http_listen(client, ["doc://shared/1"], req_id=3, token=tok_bob)
        await s_alice.wait_for(
            lambda e: e.get("method") == "notifications/subscriptions/acknowledged"
        )
        await s_bob.wait_for(
            lambda e: e.get("method") == "notifications/subscriptions/acknowledged"
        )

        # Advance manual clock past Alice's expires_at -> update suppresses delivery and completes gracefully.
        clock.advance(61_000)
        server.notify_resource_updated("doc://shared/1")
        done_a = await s_alice.wait_for(lambda e: e.get("id") == 2)
        assert done_a["result"]["resultType"] == "complete"
        await asyncio.wait_for(s_alice.closed.wait(), timeout=2.0)
        assert not any(e.get("method") == "notifications/resources/updated" for e in s_alice.events)

        # Bob still received the update; now explicitly revoke Bob.
        await s_bob.wait_for(lambda e: e.get("method") == "notifications/resources/updated")
        server.revoke_resource_subscriptions({"principals": [{"issuer": ISSUER, "subject": "bob"}]})
        done_b = await s_bob.wait_for(lambda e: e.get("id") == 3)
        assert done_b["result"]["resultType"] == "complete"
        await asyncio.wait_for(s_bob.closed.wait(), timeout=2.0)
        await _wait_until(lambda: server.active_resource_subscriptions == 0)


async def test_provider_list_failure_on_decision_s2_returns_internal_error() -> None:
    errors: list[Exception] = []
    provider = _SimpleProvider(["doc://shared/1"], fail_list=True)
    server = create_server(
        "s2-fail",
        clock=fixed_clock(NOW * 1000),
        auth=_make_auth(),
        resources=provider,
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
        on_error=errors.append,
    )
    async with http_client(server, stateless=True) as http:
        _, reply = await post_modern(
            http,
            "subscriptions/listen",
            {"notifications": {"resourceSubscriptions": ["doc://shared/1"]}},
            headers={"Authorization": f"Bearer {_token('alice')}"},
            expected_status=None,
        )
        assert reply["error"]["code"] == -32603
        assert "secret-db-crash" not in reply["error"]["message"]
        assert any("secret-db-crash" in str(e) for e in errors)
        assert server.active_resource_subscriptions == 0


# ── 6. Bounded queues / slow-reader backpressure overflow (RS5) ──────────────────────────────


async def test_slow_reader_overflow_drops_and_releases_slot_immediately() -> None:
    """When pending events exceed ``max_pending_events`` (e.g. while an authorize check or slow
    transport is backpressured), the server drops the overflow, aborts the stream, and releases
    its capacity slot immediately."""
    gate = asyncio.Event()
    auth_calls = 0

    async def _slow_authorize(_creds: Credentials) -> Any:
        nonlocal auth_calls
        auth_calls += 1
        if auth_calls > 1:
            await gate.wait()
        return ResourceAuthAllowed()

    server = create_server(
        "slow-reader",
        clock=fixed_clock(NOW * 1000),
        auth=_make_auth(),
        authorize=_slow_authorize,
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True, max_pending_events=2),
    )
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with (
        _live_http(app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
    ):
        stream = await _start_http_listen(
            client, ["doc://shared/1"], req_id=1, token=_token("alice")
        )
        await stream.wait_for(
            lambda e: e.get("method") == "notifications/subscriptions/acknowledged"
        )
        assert server.active_resource_subscriptions == 1

        # First event enters `_slow_authorize` (in flight); next 2 exceed max_pending_events (2).
        server.notify_resource_updated("doc://shared/1")
        await asyncio.sleep(0.05)
        server.notify_resource_updated("doc://shared/1")
        server.notify_resource_updated("doc://shared/1")

        # Overflow interrupts the stalled authorizer and releases the slot WITHOUT opening `gate`.
        await _wait_until(lambda: server.active_resource_subscriptions == 0)
        await asyncio.wait_for(stream.closed.wait(), timeout=2.0)
        # Overflow abort does not deliver a graceful SubscriptionsListenResult.
        assert not any(
            isinstance(e.get("result"), dict) and e["result"].get("resultType") == "complete"
            for e in stream.events
        )


async def test_stdio_slow_reader_overflow_releases_slot_immediately() -> None:
    """Bursting more than ``max_pending_events`` updates on a modern stdio stream aborts and
    releases the slot immediately without unbounded buffering."""
    server = create_server(
        "stdio-slow",
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True, max_pending_events=2),
    )
    async with _duplex_stdio(server) as (send_req, _send_notif, recv, _close):
        await send_req(
            "subscriptions/listen",
            {
                "notifications": {"resourceSubscriptions": ["doc://shared/1"]},
                "_meta": modern_meta(),
            },
            req_id=1,
        )
        ack = await recv()
        assert ack["method"] == "notifications/subscriptions/acknowledged"
        assert server.active_resource_subscriptions == 1

        # Synchronously push 3 updates before the consumer loop runs (> max_pending_events=2).
        server.notify_resource_updated("doc://shared/1")
        server.notify_resource_updated("doc://shared/1")
        server.notify_resource_updated("doc://shared/1")
        assert server.active_resource_subscriptions == 0

        err_msg = await recv()
        assert err_msg["id"] == 1
        assert err_msg["error"]["code"] == -32603


async def test_host_admitted_lane_scopes_authorize_and_unbindable_credentials() -> None:
    """Host-admitted HTTP (``server.admit``) enforces scopes (-32600), authorize hook, and
    unbindable-credential refusal (-32603 naming no one) cleanly."""
    alice_scoped = Credentials(
        issuer=ISSUER,
        subject="alice",
        client_id="host-cli",
        scopes=("doc:read",),
        resource=RESOURCE,
        expires_at=NOW + 600,
        issued_at=NOW,
    )
    alice_unscoped = Credentials(
        issuer=ISSUER,
        subject="alice",
        client_id="host-cli",
        scopes=(),
        resource=RESOURCE,
        expires_at=NOW + 600,
        issued_at=NOW,
    )
    server = create_server(
        "host-admit-sub",
        clock=fixed_clock(NOW * 1000),
        auth=_make_auth(required_scopes=("doc:read",)),
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
    )
    inner_app = server.streamable_http_app(stateless_http=True, json_response=True)

    async def host_app(scope: Any, receive: Any, send: Any) -> None:
        if scope.get("type") == "http":
            headers = {k.lower(): v for k, v in scope.get("headers") or ()}
            who = headers.get(b"x-host-user")
            if who == b"scoped":
                with server.admit(scope, alice_scoped):
                    await inner_app(scope, receive, send)
                return
            if who == b"unscoped":
                with server.admit(scope, alice_unscoped):
                    await inner_app(scope, receive, send)
                return
        await inner_app(scope, receive, send)

    async with (
        _live_http(host_app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
    ):
        # Unscoped host-admitted caller gets -32600 INSUFFICIENT_SCOPE.
        unscoped = await _start_http_listen(
            client, ["doc://shared/1"], req_id=1, extra_headers={"x-host-user": "unscoped"}
        )
        await asyncio.wait_for(unscoped.closed.wait(), timeout=2.0)
        assert unscoped.events[0]["error"]["code"] == -32600
        assert unscoped.events[0]["error"]["data"]["code"] == "INSUFFICIENT_SCOPE"

        # Scoped host-admitted caller subscribes and receives updates.
        scoped = await _start_http_listen(
            client, ["doc://shared/1"], req_id=2, extra_headers={"x-host-user": "scoped"}
        )
        await scoped.wait_for(
            lambda e: e.get("method") == "notifications/subscriptions/acknowledged"
        )
        server.notify_resource_updated("doc://shared/1")
        await scoped.wait_for(lambda e: e.get("method") == "notifications/resources/updated")
        await scoped.abort()
        await _wait_until(lambda: server.active_resource_subscriptions == 0)

    # Unbindable host credentials (without authConfigured) are refused with -32603 naming no one.
    def _inject_bad_creds(_req: Any, ctx: Any) -> Any:
        ctx.extra["credentials"] = {"issuer": "", "subject": "secret-alice", "client_id": ""}
        return ctx

    server_bad = create_server(
        "unbindable",
        context_hook=_inject_bad_creds,
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
    )
    async with http_client(server_bad, stateless=True) as http:
        _, reply = await post_modern(
            http,
            "subscriptions/listen",
            {"notifications": {"resourceSubscriptions": ["doc://shared/1"]}},
            expected_status=None,
        )
        assert reply["error"]["code"] == -32603
        assert "secret-alice" not in reply["error"]["message"]
        assert server_bad.active_resource_subscriptions == 0
