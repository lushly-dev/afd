"""Regression tests for Pass 1 review findings on MCP resource subscriptions (#5051).

Every test here targets a concrete security, contract, or concurrency defect identified
against the initial Python resource-subscriptions implementation and uses only public
``afd`` / ``afd.server`` entry points so ``scripts/findings.mjs prove`` can verify each
check against the pre-fix snapshot tree.
"""

from __future__ import annotations

import asyncio
import json
import socket
import threading
import time
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager, suppress
from typing import Any

import pytest

pytest.importorskip("mcp")
pytest.importorskip("cryptography")

import httpx  # noqa: E402
import uvicorn  # noqa: E402
from mcp.server.auth.middleware.auth_context import auth_context_var  # noqa: E402
from mcp.server.auth.middleware.bearer_auth import AuthenticatedUser  # noqa: E402
from mcp.server.auth.provider import AccessToken  # noqa: E402

from afd import Actor, fixed_clock  # noqa: E402
from afd.server import (  # noqa: E402
    Credentials,
    ResourceAudiencePrincipal,
    ResourceAuthAllowed,
    ResourceAuthRefused,
    ResourceSubscriptionCaller,
    ResourceSubscriptionConfig,
    ResourceUpdateAudienceDescriptor,
    create_server,
)
from tests.test_auth_verifier import ISSUER, NOW, RESOURCE  # noqa: E402
from tests.test_resource_subscriptions import (  # noqa: E402
    _duplex_stdio,
    _live_http,
    _make_auth,
    _SimpleProvider,
    _start_http_listen,
    _token,
    _wait_until,
)
from tests.vector_support import http_client, modern_meta, post_modern  # noqa: E402


def _make_creds(
    subject: str = "alice",
    *,
    client_id: str = "client-1",
    expires_at: int = NOW + 600,
    scopes: tuple[str, ...] = ("doc:read",),
) -> Credentials:
    return Credentials(
        issuer=ISSUER,
        subject=subject,
        client_id=client_id,
        scopes=scopes,
        resource=RESOURCE,
        expires_at=expires_at,
        issued_at=NOW,
    )


@asynccontextmanager
async def _live_http_debug(app: Any) -> AsyncIterator[str]:
    """Run ``app`` on Uvicorn in a worker thread with asyncio debug mode enabled."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()

    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error")
    uv_server = uvicorn.Server(config)

    def _run() -> None:
        loop = asyncio.new_event_loop()
        loop.set_debug(True)
        asyncio.set_event_loop(loop)
        try:
            loop.run_until_complete(uv_server.serve())
        finally:
            loop.close()

    thread = threading.Thread(target=_run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 5.0
    while not uv_server.started and time.monotonic() < deadline:
        await asyncio.sleep(0.02)
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        uv_server.should_exit = True
        thread.join(timeout=5.0)


# ── Finding #10: Deprecated SSE must reject subscriptions/listen with -32601 ─────────────────


@pytest.mark.parametrize("opted_in", [True, False])
async def test_deprecated_sse_rejects_subscriptions_listen_with_method_not_found(
    opted_in: bool,
) -> None:
    """Deprecated SSE must answer -32601 on subscriptions/listen (never falling into trusted stdio)."""
    server = create_server(
        "sse-listen-refuse",
        clock=fixed_clock(NOW * 1000),
        auth=_make_auth(),
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True) if opted_in else None,
    )
    app = server.sse_app()
    tok = _token("alice")
    headers = {"Authorization": f"Bearer {tok}"}

    async with (
        _live_http(app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
    ):
        endpoint_ready = asyncio.Event()
        endpoint_box: list[str] = []
        responses: dict[Any, dict[str, Any]] = {}
        resp_event = asyncio.Event()

        async def _reader() -> None:
            async with client.stream("GET", "/sse", headers=headers) as sse_resp:
                assert sse_resp.status_code == 200
                event_name = ""
                async for line in sse_resp.aiter_lines():
                    if line.startswith("event:"):
                        event_name = line[6:].strip()
                    elif line.startswith("data:"):
                        data = line[5:].strip()
                        if event_name == "endpoint":
                            endpoint_box.append(data)
                            endpoint_ready.set()
                        elif data.startswith("{"):
                            msg = json.loads(data)
                            if "id" in msg:
                                responses[msg["id"]] = msg
                                resp_event.set()

        reader_task = asyncio.create_task(_reader())
        try:
            await asyncio.wait_for(endpoint_ready.wait(), timeout=3.0)
            post_url = endpoint_box[0]

            # Attempt modern subscriptions/listen over deprecated SSE.
            post_resp = await client.post(
                post_url,
                headers=headers,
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
            assert post_resp.status_code in (200, 202)
            await asyncio.wait_for(resp_event.wait(), timeout=3.0)
            reply = responses[1]
            assert reply["error"]["code"] == -32601
            assert server.active_resource_subscriptions == 0
        finally:
            reader_task.cancel()
            with suppress(asyncio.CancelledError, httpx.HTTPError):
                await reader_task


# ── Finding #11: Per-update authorize re-check (no batch-wide bypass) ────────────────────────


async def test_per_update_authorize_recheck_suppresses_second_queued_event_after_revocation() -> (
    None
):
    """When two updates are queued in the same wake cycle and membership is revoked after the
    first update is checked, the second update MUST NOT be delivered."""
    auth_calls = 0
    uv_loop_box: list[asyncio.AbstractEventLoop] = []

    async def _authorize(_creds: Credentials) -> Any:
        nonlocal auth_calls
        auth_calls += 1
        if auth_calls == 1:
            uv_loop_box.append(asyncio.get_running_loop())
            return ResourceAuthAllowed()
        if auth_calls == 2:
            # Allow ONLY the first update; subsequent update in the same queued burst is revoked.
            return ResourceAuthAllowed()
        return ResourceAuthRefused(code="REVOKED", message="Revoked after first update")

    server = create_server(
        "per-update-authz",
        clock=fixed_clock(NOW * 1000),
        auth=_make_auth(),
        authorize=_authorize,
        resources=_SimpleProvider(["doc://shared/1", "doc://shared/2"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True, max_pending_events=8),
    )
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with (
        _live_http(app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
    ):
        stream = await _start_http_listen(
            client, ["doc://shared/1", "doc://shared/2"], req_id=1, token=_token("alice")
        )
        await stream.wait_for(
            lambda e: e.get("method") == "notifications/subscriptions/acknowledged"
        )

        # Queue BOTH updates synchronously in a single Uvicorn event-loop callback so both are
        # sitting in `sink.pending` together before the pump wakes up.
        def _queue_burst() -> None:
            server.notify_resource_updated("doc://shared/1")
            server.notify_resource_updated("doc://shared/2")

        uv_loop_box[0].call_soon_threadsafe(_queue_burst)

        done = await stream.wait_for(lambda e: e.get("id") == 1)
        assert done["result"]["resultType"] == "complete"
        await asyncio.wait_for(stream.closed.wait(), timeout=2.0)

        delivered_uris = [
            e["params"]["uri"]
            for e in stream.events
            if e.get("method") == "notifications/resources/updated"
        ]
        assert delivered_uris == ["doc://shared/1"]


# ── Finding #12: Explicit revocation interrupts a stalled authorize/send ─────────────────────


async def test_explicit_revocation_interrupts_stalled_authorize_and_completes_stream() -> None:
    """Explicit revoke_resource_subscriptions interrupts an in-flight stalled authorize await
    and completes the stream without waiting for the authorizer."""
    auth_calls = 0
    in_second_auth = threading.Event()
    never_unblocks = asyncio.Event()

    async def _stalled_authorize(_creds: Credentials) -> Any:
        nonlocal auth_calls
        auth_calls += 1
        if auth_calls == 1:
            return ResourceAuthAllowed()
        in_second_auth.set()
        await never_unblocks.wait()
        return ResourceAuthAllowed()

    server = create_server(
        "revoke-stalled-authz",
        clock=fixed_clock(NOW * 1000),
        auth=_make_auth(),
        authorize=_stalled_authorize,
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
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
        server.notify_resource_updated("doc://shared/1")
        await _wait_until(in_second_auth.is_set)

        # Revoke while authorize is permanently stalled -> stream MUST complete immediately.
        server.revoke_resource_subscriptions(
            ResourceUpdateAudienceDescriptor(
                principals=(ResourceAudiencePrincipal(issuer=ISSUER, subject="alice"),)
            )
        )
        done = await stream.wait_for(lambda e: e.get("id") == 1, timeout=2.0)
        assert done["result"]["resultType"] == "complete"
        await asyncio.wait_for(stream.closed.wait(), timeout=2.0)
        assert not any(e.get("method") == "notifications/resources/updated" for e in stream.events)
        assert server.active_resource_subscriptions == 0


# ── Finding #13: Explicit audience=None rejected on notify and bus mapping ───────────────────


async def test_explicit_none_audience_rejected_on_notify_and_bus_mapping() -> None:
    """Explicit audience=None MUST fail closed (never silently broadcasting), both on
    notify_resource_updated() (opted-in and opted-out) and on mapping bus events."""
    opt_out = create_server("opt-out-none", resources=_SimpleProvider(["doc://a/1"]))
    with pytest.raises(TypeError):
        opt_out.notify_resource_updated("doc://a/1", audience=None)

    listeners: list[Callable[[Any], None]] = []
    errors: list[Exception] = []

    class _RawBus:
        def publish(self, event: Any) -> None:
            for cb in list(listeners):
                cb(event)

        def subscribe(self, cb: Callable[[Any], None]) -> Callable[[], None]:
            listeners.append(cb)
            return lambda: listeners.remove(cb) if cb in listeners else None

    opt_in = create_server(
        "opt-in-none",
        resources=_SimpleProvider(["doc://a/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True, bus=_RawBus()),
        on_error=errors.append,
    )
    with pytest.raises(TypeError):
        opt_in.notify_resource_updated("doc://a/1", audience=None)

    async with _duplex_stdio(opt_in) as (send_req, _send_notif, recv, _close):
        await send_req(
            "subscriptions/listen",
            {
                "notifications": {"resourceSubscriptions": ["doc://a/1"]},
                "_meta": modern_meta(),
            },
            req_id=1,
        )
        ack = await recv()
        assert ack["method"] == "notifications/subscriptions/acknowledged"

        # Inject a raw mapping event with explicit `"audience": None` through the bus.
        for cb in list(listeners):
            cb({"uri": "doc://a/1", "audience": None})

        # Send a valid follow-up update to prove the invalid event was dropped (not delivered).
        opt_in.notify_resource_updated("doc://a/1")
        notif = await recv()
        assert notif["method"] == "notifications/resources/updated"
        assert notif["params"]["uri"] == "doc://a/1"
        assert errors, "expected bus explicit audience=None to be rejected and reported"
        with pytest.raises(asyncio.TimeoutError):
            await recv(timeout=0.1)


# ── Finding #14: dev_mode=True authorize exception never leaks details ───────────────────────


async def test_dev_mode_authorize_exception_never_leaks_internal_details() -> None:
    """RS3 requires host authorizer exceptions to stay private even when dev_mode=True."""
    errors: list[Exception] = []

    def _boom(_creds: Credentials) -> Any:
        raise RuntimeError("pg-password-secret-leak")

    server = create_server(
        "dev-authz-leak",
        dev_mode=True,
        clock=fixed_clock(NOW * 1000),
        auth=_make_auth(),
        authorize=_boom,
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
        on_error=errors.append,
    )
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with (
        _live_http(app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
    ):
        resp = await _start_http_listen(client, ["doc://shared/1"], req_id=1, token=_token("alice"))
        await asyncio.wait_for(resp.closed.wait(), timeout=2.0)
        err = resp.events[0]["error"]
        assert err["code"] == -32603
        assert err["message"] == "Internal error"
        assert "pg-password-secret-leak" not in json.dumps(err)
        assert any("pg-password-secret-leak" in str(e) for e in errors)


# ── Finding #15: Malformed typed ResourceAuthAllowed discriminator fails closed ──────────────


async def test_malformed_typed_auth_allowed_discriminator_fails_closed() -> None:
    """ResourceAuthAllowed(ok=False) must fail closed and report to on_error."""
    errors: list[Exception] = []

    def _bad_typed(_creds: Credentials) -> Any:
        return ResourceAuthAllowed(ok=False)  # type: ignore[arg-type]

    server = create_server(
        "bad-typed-verdict",
        clock=fixed_clock(NOW * 1000),
        auth=_make_auth(),
        authorize=_bad_typed,
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
        on_error=errors.append,
    )
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with (
        _live_http(app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
    ):
        resp = await _start_http_listen(client, ["doc://shared/1"], req_id=1, token=_token("alice"))
        await asyncio.wait_for(resp.closed.wait(), timeout=2.0)
        assert resp.events[0]["error"]["code"] == -32603
        assert server.active_resource_subscriptions == 0
        assert errors


# ── Finding #16: Slow admission re-checks absolute deadline before slot reservation ──────────


async def test_slow_admission_rechecks_deadline_before_acknowledging_expired_token() -> None:
    """If the token expires while async can_subscribe is awaiting, admission MUST refuse
    instead of acknowledging and opening a slot past expiry."""
    clock = fixed_clock(NOW * 1000)

    async def _slow_can_subscribe(_uri: str, _caller: ResourceSubscriptionCaller) -> bool:
        # Advance clock past token expiry (exp = NOW + 5s) during admission.
        clock.advance(10_000)
        return True

    server = create_server(
        "slow-admit-expiry",
        clock=clock,
        auth=_make_auth(clock=clock),
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(
            enabled=True, can_subscribe=_slow_can_subscribe
        ),
    )
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with (
        _live_http(app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
    ):
        tok_short = _token("alice", exp=NOW + 5, iat=NOW)
        stream = await _start_http_listen(client, ["doc://shared/1"], req_id=1, token=tok_short)
        await asyncio.wait_for(stream.closed.wait(), timeout=2.0)
        assert not any(
            e.get("method") == "notifications/subscriptions/acknowledged" for e in stream.events
        )
        assert server.active_resource_subscriptions == 0


# ── Finding #3 / #17: Valid SDK-authenticated HTTP caller admitted as M4 Credentials ─────────


async def test_sdk_authenticated_http_caller_admitted_as_m4_credentials() -> None:
    """An HTTP caller verified by the MCP SDK (auth_context_var) on a server without AFD auth
    MUST be adapted into M4 Credentials so authorize, Decision S2, and audience matching work."""
    seen_creds: list[Credentials] = []

    def _authorize(creds: Credentials) -> Any:
        seen_creds.append(creds)
        return ResourceAuthAllowed()

    server = create_server(
        "sdk-auth-http",
        clock=fixed_clock(NOW * 1000),
        authorize=_authorize,
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
    )
    inner_app = server.streamable_http_app(stateless_http=True, json_response=True)

    async def sdk_auth_app(scope: Any, receive: Any, send: Any) -> None:
        if scope.get("type") == "http":
            tok = AccessToken(
                token="opaque",
                client_id="sdk-cli",
                subject="alice",
                scopes=["doc:read"],
                expires_at=NOW + 600,
                resource=RESOURCE,
                claims={"iss": ISSUER, "sub": "alice", "iat": NOW},
            )
            token_ctx = auth_context_var.set(AuthenticatedUser(tok))
            try:
                await inner_app(scope, receive, send)
            finally:
                auth_context_var.reset(token_ctx)
            return
        await inner_app(scope, receive, send)

    async with (
        _live_http(sdk_auth_app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
    ):
        stream = await _start_http_listen(client, ["doc://shared/1"], req_id=1)
        await stream.wait_for(
            lambda e: e.get("method") == "notifications/subscriptions/acknowledged"
        )
        assert seen_creds and seen_creds[0].subject == "alice"
        assert seen_creds[0].issuer == ISSUER
        assert seen_creds[0].client_id == "sdk-cli"

        # Issuer-bound audience targeting alice delivers cleanly.
        server.notify_resource_updated(
            "doc://shared/1",
            audience=ResourceUpdateAudienceDescriptor(
                principals=(ResourceAudiencePrincipal(issuer=ISSUER, subject="alice"),)
            ),
        )
        await stream.wait_for(lambda e: e.get("method") == "notifications/resources/updated")
        await stream.abort()
        await _wait_until(lambda: server.active_resource_subscriptions == 0)


# ── Finding #18: Non-AFD-auth credentialed HTTP runs Step 1 authorize BEFORE malformed params


async def test_unauth_http_credentialed_runs_authorize_before_malformed_params() -> None:
    """When AFD auth is off but a host hook supplies credentials + authorize refuses,
    malformed subscriptions/listen params MUST NOT take precedence over authorization."""

    def _inject_creds(_req: Any, ctx: Any) -> Any:
        ctx.extra["credentials"] = _make_creds("alice")
        return ctx

    def _deny(_creds: Credentials) -> Any:
        return ResourceAuthRefused(code="MEMBERSHIP_REVOKED", message="Denied")

    server = create_server(
        "unauth-step1-order",
        clock=fixed_clock(NOW * 1000),
        context_hook=_inject_creds,
        authorize=_deny,
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
    )
    async with http_client(server, stateless=True) as http:
        _, reply = await post_modern(
            http,
            "subscriptions/listen",
            {"notifications": {"resourceSubscriptions": "not-a-list"}},
            expected_status=None,
        )
        assert reply["error"]["code"] == -32600
        assert reply["error"]["data"] == {"code": "MEMBERSHIP_REVOKED"}


# ── Finding #19: Host hook credentials without explicit actor derives credentials_actor ──────


async def test_unauth_http_context_hook_derives_credentials_actor_unless_explicit() -> None:
    """If context_hook supplies credentials in extra without mapping context.actor, caller.actor
    MUST come from credentials_actor(credentials); an explicit actor mapping is preserved."""
    observed_actors: list[Actor | None] = []
    mode = {"explicit": False}

    def _hook(_req: Any, ctx: Any) -> Any:
        ctx.extra["credentials"] = _make_creds("alice-sub")
        if mode["explicit"]:
            ctx.actor = Actor(kind="human", id="explicit-human")
        return ctx

    def _capture(_uri: str, caller: ResourceSubscriptionCaller) -> bool:
        observed_actors.append(caller.actor)
        return True

    server = create_server(
        "hook-actor-derive",
        clock=fixed_clock(NOW * 1000),
        context_hook=_hook,
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True, can_subscribe=_capture),
    )
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with (
        _live_http(app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
    ):
        s1 = await _start_http_listen(client, ["doc://shared/1"], req_id=1)
        await s1.wait_for(lambda e: e.get("method") == "notifications/subscriptions/acknowledged")
        assert observed_actors[-1] is not None
        assert observed_actors[-1].id == "client-1"
        assert observed_actors[-1].on_behalf_of == "alice-sub"
        await s1.abort()
        await _wait_until(lambda: server.active_resource_subscriptions == 0)

        mode["explicit"] = True
        s2 = await _start_http_listen(client, ["doc://shared/1"], req_id=2)
        await s2.wait_for(lambda e: e.get("method") == "notifications/subscriptions/acknowledged")
        assert observed_actors[-1] is not None
        assert observed_actors[-1].id == "explicit-human"
        await s2.abort()
        await _wait_until(lambda: server.active_resource_subscriptions == 0)


# ── Finding #7: context_hook returning None on unauth HTTP runs only once ────────────────────


async def test_unauth_http_context_hook_returning_none_extra_runs_only_once() -> None:
    """When context_hook returns context with extra=None on HTTP without AFD auth, it must run once."""
    calls = 0

    def _noop_hook(_req: Any, ctx: Any) -> Any:
        nonlocal calls
        calls += 1
        ctx.extra = None
        return ctx

    server = create_server(
        "hook-once",
        context_hook=_noop_hook,
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
    )
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with (
        _live_http(app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
    ):
        s = await _start_http_listen(client, ["doc://shared/1"], req_id=1)
        await s.wait_for(lambda e: e.get("method") == "notifications/subscriptions/acknowledged")
        assert calls == 1
        await s.abort()
        await _wait_until(lambda: server.active_resource_subscriptions == 0)


# ── Finding #4 / #20: Cross-thread notify and revoke safe under asyncio debug mode ───────────


async def test_cross_thread_notify_and_revoke_safe_under_asyncio_debug() -> None:
    """Publishing and revoking from a different thread than the subscriber's event loop MUST NOT
    raise RuntimeError when asyncio debug mode is enabled."""
    server = create_server(
        "debug-cross-thread",
        clock=fixed_clock(NOW * 1000),
        auth=_make_auth(),
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
    )
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with (
        _live_http_debug(app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
    ):
        stream = await _start_http_listen(
            client, ["doc://shared/1"], req_id=1, token=_token("alice")
        )
        await stream.wait_for(
            lambda e: e.get("method") == "notifications/subscriptions/acknowledged"
        )
        # Called from pytest thread while Uvicorn runs on a debug-mode loop in another thread.
        server.notify_resource_updated("doc://shared/1")
        upd = await stream.wait_for(lambda e: e.get("method") == "notifications/resources/updated")
        assert upd["params"]["uri"] == "doc://shared/1"

        server.revoke_resource_subscriptions(
            ResourceUpdateAudienceDescriptor(
                principals=(ResourceAudiencePrincipal(issuer=ISSUER, subject="alice"),)
            )
        )
        done = await stream.wait_for(lambda e: e.get("id") == 1)
        assert done["result"]["resultType"] == "complete"
        await asyncio.wait_for(stream.closed.wait(), timeout=2.0)


# ── Finding #6 / #21: Slow-reader overflow counts in-flight sends accurately ─────────────────


async def test_slow_reader_counts_in_flight_send_on_modern_stream() -> None:
    """With max_pending_events=2, once event 1 is popped and in-flight inside a blocked send
    (not just authorize), queueing 2 more events MUST overflow immediately."""
    # Exercise on modern HTTP by blocking on a 2nd update's send via a slow authorize on call #2
    # AND on modern stdio by using a 1-item queue boundary: max_pending_events=1 with 2 updates.
    server = create_server(
        "in-flight-bound",
        resources=_SimpleProvider(["doc://shared/1", "doc://shared/2"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True, max_pending_events=2),
    )
    # Build a 2-event burst where the transport write stream stalls on the first write.
    import anyio
    from mcp.shared.message import SessionMessage
    from mcp_types import JSONRPCRequest

    from afd.server.sdk_internals import lowlevel_server

    c2s_send, c2s_recv = anyio.create_memory_object_stream[SessionMessage | Exception](8)
    s2c_send, s2c_recv = anyio.create_memory_object_stream[SessionMessage](0)  # zero-buffer!

    sdk = server._create_mcp_server()
    lowlevel = lowlevel_server(sdk)
    init_opts = lowlevel.create_initialization_options()

    server_task = asyncio.create_task(lowlevel.run(c2s_recv, s2c_send, init_opts))
    try:
        await c2s_send.send(
            SessionMessage(
                message=JSONRPCRequest(
                    jsonrpc="2.0",
                    id=1,
                    method="subscriptions/listen",
                    params={
                        "notifications": {"resourceSubscriptions": ["doc://shared/1"]},
                        "_meta": modern_meta(),
                    },
                )
            )
        )
        ack_msg = await asyncio.wait_for(s2c_recv.receive(), timeout=2.0)
        ack = ack_msg.message.model_dump(by_alias=True, exclude_none=True)
        assert ack["method"] == "notifications/subscriptions/acknowledged"

        # Event 1 is popped from pending and blocks in zero-buffered s2c_send (in_flight=1).
        server.notify_resource_updated("doc://shared/1")
        await asyncio.sleep(0.03)
        # Event 2 enters pending (len=1 + in_flight=1 == 2 == max_pending_events).
        server.notify_resource_updated("doc://shared/1")
        assert server.active_resource_subscriptions == 1
        # Event 3 MUST overflow because 1 pending + 1 in_flight >= max_pending_events (2)!
        server.notify_resource_updated("doc://shared/1")
        assert server.active_resource_subscriptions == 0

        err_msg = await asyncio.wait_for(s2c_recv.receive(), timeout=2.0)
        err = err_msg.message.model_dump(by_alias=True, exclude_none=True)
        assert err["id"] == 1
        assert err["error"]["code"] == -32603
    finally:
        await c2s_send.aclose()
        await s2c_recv.aclose()
        server_task.cancel()
        with suppress(asyncio.CancelledError):
            await server_task


# ── Finding #22: Closing connection 2 does not terminate connection 1's subscriptions ────────


async def test_closing_second_stdio_connection_preserves_first_connection_subscriptions() -> None:
    """Closing a second independent stdio connection on the same MCPServer MUST NOT terminate
    the first connection's active subscriptions."""
    server = create_server(
        "multi-conn-stdio",
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
    )
    async with _duplex_stdio(server) as (send_req1, _send_notif1, recv1, _close1):
        await send_req1(
            "subscriptions/listen",
            {
                "notifications": {"resourceSubscriptions": ["doc://shared/1"]},
                "_meta": modern_meta(),
            },
            req_id=1,
        )
        ack1 = await recv1()
        assert ack1["method"] == "notifications/subscriptions/acknowledged"
        assert server.active_resource_subscriptions == 1

        # Open and close a second independent stdio connection on the same server.
        async with _duplex_stdio(server) as (send_req2, _send_notif2, recv2, _close2):
            await send_req2("resources/list", {"_meta": modern_meta()}, req_id=10)
            list_reply = await recv2()
            assert "result" in list_reply

        # Connection 1 MUST still be alive and receive updates!
        await asyncio.sleep(0.03)
        assert server.active_resource_subscriptions == 1
        server.notify_resource_updated("doc://shared/1")
        upd1 = await recv1()
        assert upd1["method"] == "notifications/resources/updated"
        assert upd1["params"]["uri"] == "doc://shared/1"


# ── Finding #2 / #23: Cancelling stdio admission cleans up active_stdio_subs for id reuse ────


async def test_cancelling_stdio_admission_releases_request_id_for_reuse() -> None:
    """Cancelling a stdio subscriptions/listen while async can_subscribe is awaiting MUST clean
    up the pending request id so the client can reuse that id cleanly."""
    entered = asyncio.Event()
    gate = asyncio.Event()
    attempt = 0

    async def _gated_can_subscribe(_uri: str, _caller: ResourceSubscriptionCaller) -> bool:
        nonlocal attempt
        attempt += 1
        if attempt == 1:
            entered.set()
            await gate.wait()
        return True

    server = create_server(
        "cancel-admit-stdio",
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(
            enabled=True, can_subscribe=_gated_can_subscribe
        ),
    )
    async with _duplex_stdio(server) as (send_req, send_notif, recv, _close):
        await send_req(
            "subscriptions/listen",
            {
                "notifications": {"resourceSubscriptions": ["doc://shared/1"]},
                "_meta": modern_meta(),
            },
            req_id=42,
        )
        await asyncio.wait_for(entered.wait(), timeout=2.0)

        # Cancel request 42 while it is still awaiting can_subscribe.
        await send_notif("notifications/cancelled", {"requestId": 42, "reason": "abort"})
        await asyncio.sleep(0.05)

        # Reusing request id 42 MUST succeed (not fail with -32602 duplicate id).
        await send_req(
            "subscriptions/listen",
            {
                "notifications": {"resourceSubscriptions": ["doc://shared/1"]},
                "_meta": modern_meta(),
            },
            req_id=42,
        )
        msg = await recv()
        # Drain an optional cancellation error from attempt 1 if the SDK emitted one.
        if msg.get("id") == 42 and "error" in msg:
            msg = await recv()
        assert msg["method"] == "notifications/subscriptions/acknowledged"
        assert server.active_resource_subscriptions == 1


# ── Finding #24: Coerced int 7 and string "7" stdio ids cannot cancel both streams ───────────


async def test_stdio_int_and_string_coerced_ids_cannot_cancel_both_streams() -> None:
    """Opening stdio listens with int 7 and string "7" must not allow cancelling 7 to kill both."""
    server = create_server(
        "coerce-id-stdio",
        resources=_SimpleProvider(["doc://shared/1", "doc://shared/2"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
    )
    async with _duplex_stdio(server) as (send_req, send_notif, recv, _close):
        await send_req(
            "subscriptions/listen",
            {
                "notifications": {"resourceSubscriptions": ["doc://shared/1"]},
                "_meta": modern_meta(),
            },
            req_id=7,
        )
        ack = await recv()
        assert ack["method"] == "notifications/subscriptions/acknowledged"
        assert server.active_resource_subscriptions == 1

        # Second listen with string "7" collides with SDK's coerced id 7 -> rejected -32602,
        # preserving stream 7 intact!
        await send_req(
            "subscriptions/listen",
            {
                "notifications": {"resourceSubscriptions": ["doc://shared/2"]},
                "_meta": modern_meta(),
            },
            req_id="7",
        )
        dup_err = await recv()
        assert dup_err["id"] == "7"
        assert dup_err["error"]["code"] == -32602
        assert server.active_resource_subscriptions == 1

        # Cancelling int 7 cleanly terminates stream 7.
        await send_notif("notifications/cancelled", {"requestId": 7})
        done = await recv()
        assert done["id"] == 7
        assert done["result"]["resultType"] == "complete"
        await _wait_until(lambda: server.active_resource_subscriptions == 0)


# ── Finding #25: Legacy stdio unsubscribe invalidates queued notifications across resubscribe


async def test_legacy_stdio_unsubscribe_suppresses_queued_updates_even_after_resubscribe() -> None:
    """A notification queued before resources/unsubscribe MUST NOT be delivered after
    unsubscribe, even if the client immediately re-subscribes to the same URI."""
    server = create_server(
        "legacy-unsub-queue",
        resources=_SimpleProvider(["doc://legacy/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
    )
    async with _duplex_stdio(server) as (send_req, send_notif, recv, _close):
        await send_req(
            "initialize",
            {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": {"name": "legacy-cli", "version": "1.0.0"},
            },
            req_id=1,
        )
        init_res = await recv()
        assert "result" in init_res
        await send_notif("notifications/initialized", {})

        await send_req("resources/subscribe", {"uri": "doc://legacy/1"}, req_id=2)
        assert "result" in await recv()

        # Queue an update synchronously, then immediately send unsubscribe + re-subscribe
        # before the legacy pump flushes.
        server.notify_resource_updated("doc://legacy/1")
        await send_req("resources/unsubscribe", {"uri": "doc://legacy/1"}, req_id=3)
        await send_req("resources/subscribe", {"uri": "doc://legacy/1"}, req_id=4)

        seen_ids: set[int] = set()
        seen_updates: list[dict[str, Any]] = []
        while len(seen_ids) < 2:
            msg = await recv(timeout=2.0)
            if msg.get("method") == "notifications/resources/updated":
                seen_updates.append(msg)
            elif "id" in msg:
                seen_ids.add(msg["id"])

        # Wait briefly to verify no stale pre-unsubscribe notification arrives after resubscribe.
        with pytest.raises(asyncio.TimeoutError):
            extra = await recv(timeout=0.15)
            seen_updates.append(extra)
        # Note: if the pump happened to flush BEFORE unsubscribe arrived, that's valid;
        # we verify strictly via direct hub+sink queue ordering below too.
        assert len(seen_updates) <= 1

    # Deterministic check: unsubscribe while an update is queued in the legacy sink's pending
    # queue before the pump runs, then immediately re-subscribe -> queued update is dropped!
    import anyio
    from mcp.shared.message import SessionMessage
    from mcp_types import JSONRPCNotification, JSONRPCRequest

    from afd.server.sdk_internals import lowlevel_server

    c2s_send, c2s_recv = anyio.create_memory_object_stream[SessionMessage | Exception](16)
    s2c_send, s2c_recv = anyio.create_memory_object_stream[SessionMessage](0)  # zero-buffer!
    sdk = server._create_mcp_server()
    lowlevel = lowlevel_server(sdk)
    init_opts = lowlevel.create_initialization_options()
    server_task = asyncio.create_task(lowlevel.run(c2s_recv, s2c_send, init_opts))
    try:
        await c2s_send.send(
            SessionMessage(
                message=JSONRPCRequest(
                    jsonrpc="2.0",
                    id=10,
                    method="initialize",
                    params={
                        "protocolVersion": "2025-11-25",
                        "capabilities": {},
                        "clientInfo": {"name": "legacy-cli", "version": "1.0.0"},
                    },
                )
            )
        )
        await asyncio.wait_for(s2c_recv.receive(), timeout=2.0)
        await c2s_send.send(
            SessionMessage(
                message=JSONRPCNotification(jsonrpc="2.0", method="notifications/initialized")
            )
        )
        await c2s_send.send(
            SessionMessage(
                message=JSONRPCRequest(
                    jsonrpc="2.0",
                    id=11,
                    method="resources/subscribe",
                    params={"uri": "doc://legacy/1"},
                )
            )
        )
        await asyncio.wait_for(s2c_recv.receive(), timeout=2.0)

        # Queue 2 notifications while s2c_send is blocked (zero-buffered -> #1 blocks in pump,
        # #2 sits in _pending).
        server.notify_resource_updated("doc://legacy/1")
        await asyncio.sleep(0.02)
        server.notify_resource_updated("doc://legacy/1")

        # Send unsubscribe while #1 is blocked in s2c_send and #2 sits in _pending, and wait
        # until unsubscribe has actually removed the subscription from the hub.
        await c2s_send.send(
            SessionMessage(
                message=JSONRPCRequest(
                    jsonrpc="2.0",
                    id=12,
                    method="resources/unsubscribe",
                    params={"uri": "doc://legacy/1"},
                )
            )
        )
        await _wait_until(lambda: server.active_resource_subscriptions == 0)

        # Immediately re-subscribe to the same URI while #1 is still blocked.
        await c2s_send.send(
            SessionMessage(
                message=JSONRPCRequest(
                    jsonrpc="2.0",
                    id=13,
                    method="resources/subscribe",
                    params={"uri": "doc://legacy/1"},
                )
            )
        )
        await _wait_until(lambda: server.active_resource_subscriptions == 1)

        # Drain responses for 12 and 13 plus at most the 1 in-flight notification that entered
        # send_resource_updated BEFORE unsubscribe ran. The queued 2nd notification MUST be pruned.
        notifs = 0
        replies: set[int] = set()
        while len(replies) < 2:
            m = await asyncio.wait_for(s2c_recv.receive(), timeout=2.0)
            d = m.message.model_dump(by_alias=True, exclude_none=True)
            if d.get("method") == "notifications/resources/updated":
                notifs += 1
            elif "id" in d:
                replies.add(d["id"])
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(s2c_recv.receive(), timeout=0.15)
        assert notifs <= 1, f"expected queued post-unsubscribe update to be dropped, got {notifs}"
    finally:
        await c2s_send.aclose()
        await s2c_recv.aclose()
        server_task.cancel()
        with suppress(asyncio.CancelledError):
            await server_task


# ── Pass 2 Finding #26: Closed-loop / failing sink never aborts revocation fan-out or bus ────


async def test_closed_loop_or_failing_sink_does_not_abort_revocation_fanout_or_bus_publish() -> (
    None
):
    """A closed-loop or throwing subscriber sink MUST NOT abort revoke_resource_subscriptions
    fan-out to remaining active subscribers or skip bus.publish_revocation()."""
    from afd.server.resource_subscriptions import (
        AdmittedSubscriptionHandle,
        ResourceSubscriptionHub,
    )
    from afd.server.resource_subscriptions_handlers import _ModernListenSink

    # 1. _ModernListenSink created on a loop that subsequently closes must never raise on
    #    off-loop terminate() or send_update() even when a waiter was parked on its event.
    released = False

    def _release() -> None:
        nonlocal released
        released = True

    def _build_on_closed_loop() -> _ModernListenSink:
        temp_loop = asyncio.new_event_loop()
        asyncio.set_event_loop(temp_loop)

        async def _build_sink() -> _ModernListenSink:
            handle = AdmittedSubscriptionHandle(
                id=1,
                uris=("doc://a/1",),
                effective_lifetime_ms=1000,
                deadline_ms=None,
                max_pending_events=4,
                release=_release,
            )
            sink = _ModernListenSink(handle)
            temp_loop.create_task(sink.wake.wait())
            await asyncio.sleep(0)
            return sink

        try:
            return temp_loop.run_until_complete(_build_sink())
        finally:
            temp_loop.close()

    closed_sink = await asyncio.to_thread(_build_on_closed_loop)
    closed_sink.terminate(graceful=True)
    assert closed_sink.closed is True
    assert released is True

    # 2. In ResourceSubscriptionHub, a failing sink on subscriber 1 must not stop subscriber 2
    #    from being revoked or stop bus.publish_revocation() from firing.
    bus_revocations: list[Any] = []
    errors: list[Exception] = []

    class _Bus:
        def publish(self, _event: Any) -> None:
            pass

        def subscribe(self, _cb: Any) -> Callable[[], None]:
            return lambda: None

        def publish_revocation(self, selector: Any) -> None:
            bus_revocations.append(selector)

        def subscribe_revocations(self, _cb: Any) -> Callable[[], None]:
            return lambda: None

    terminated_second: list[bool] = []

    class _BrokenSink:
        def send_update(self, _uri: str) -> None:
            raise RuntimeError("Event loop is closed")

        def terminate(self, *, graceful: bool) -> None:
            raise RuntimeError("Event loop is closed")

    class _HealthySink:
        def send_update(self, _uri: str) -> None:
            pass

        def terminate(self, *, graceful: bool) -> None:
            terminated_second.append(graceful)

    server = create_server(
        "revoke-isolation",
        clock=fixed_clock(NOW * 1000),
        auth=_make_auth(),
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True, bus=_Bus()),
        on_error=errors.append,
    )
    hub: ResourceSubscriptionHub = server._resource_subscriptions  # type: ignore[assignment]
    alice_creds = _make_creds("alice")
    out1 = await hub.admit_listen(
        transport="http",
        request_id=1,
        params={"notifications": {"resourceSubscriptions": ["doc://shared/1"]}},
        attach_sink=lambda _h: _BrokenSink(),
        credentials=alice_creds,
        host_admitted=True,
    )
    out2 = await hub.admit_listen(
        transport="http",
        request_id=2,
        params={"notifications": {"resourceSubscriptions": ["doc://shared/1"]}},
        attach_sink=lambda _h: _HealthySink(),
        credentials=alice_creds,
        host_admitted=True,
    )
    assert out1.ok and out2.ok
    assert hub.active_slot_count == 2

    selector = ResourceUpdateAudienceDescriptor(
        principals=(ResourceAudiencePrincipal(issuer=ISSUER, subject="alice"),)
    )
    server.revoke_resource_subscriptions(selector)
    assert terminated_second == [True]
    assert len(bus_revocations) == 1
    assert hub.active_slot_count == 0
    assert any("Event loop is closed" in str(e) for e in errors)


# ── Pass 2 Finding #28: Non-finite float exp in SDK token claims fails closed as expired ─────


async def test_sdk_token_non_finite_exp_fails_closed_as_expired() -> None:
    """An SDK AccessToken with non-finite float claims['exp'] (inf/nan) must fail closed as
    expired (-32602) rather than raising OverflowError/ValueError (-32603)."""
    server = create_server(
        "sdk-nonfinite-exp",
        clock=fixed_clock(NOW * 1000),
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(enabled=True),
    )
    inner_app = server.streamable_http_app(stateless_http=True, json_response=True)

    async def sdk_inf_exp_app(scope: Any, receive: Any, send: Any) -> None:
        if scope.get("type") == "http":
            tok = AccessToken(
                token="opaque",
                client_id="sdk-cli",
                subject="alice",
                scopes=["doc:read"],
                expires_at=None,
                resource=RESOURCE,
                claims={"iss": ISSUER, "sub": "alice", "exp": float("inf")},
            )
            token_ctx = auth_context_var.set(AuthenticatedUser(tok))
            try:
                await inner_app(scope, receive, send)
            finally:
                auth_context_var.reset(token_ctx)
            return
        await inner_app(scope, receive, send)

    async with (
        _live_http(sdk_inf_exp_app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
    ):
        resp = await _start_http_listen(client, ["doc://shared/1"], req_id=1)
        await asyncio.wait_for(resp.closed.wait(), timeout=2.0)
        assert resp.events[0]["error"]["code"] == -32602
        assert server.active_resource_subscriptions == 0


# ── Pass 2 Finding #29: Post-authorize deadline check under custom clock ─────────────────────


async def test_deadline_checked_after_async_authorize_with_manual_clock() -> None:
    """If a custom clock advances past max_stream_lifetime_ms during an async authorize check,
    the queued update MUST NOT be delivered after authorize returns."""
    clock = fixed_clock(NOW * 1000)
    auth_calls = 0

    async def _advancing_authorize(_creds: Credentials) -> Any:
        nonlocal auth_calls
        auth_calls += 1
        if auth_calls == 2:
            # Advance past max_stream_lifetime_ms (10_000 ms), while token expires_at is far away.
            clock.advance(20_000)
        return ResourceAuthAllowed()

    server = create_server(
        "post-authz-deadline",
        clock=clock,
        auth=_make_auth(clock=clock),
        authorize=_advancing_authorize,
        resources=_SimpleProvider(["doc://shared/1"]),
        resource_subscriptions=ResourceSubscriptionConfig(
            enabled=True, max_stream_lifetime_ms=10_000
        ),
    )
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with (
        _live_http(app) as base_url,
        httpx.AsyncClient(base_url=base_url, timeout=5.0) as client,
    ):
        stream = await _start_http_listen(
            client, ["doc://shared/1"], req_id=1, token=_token("alice", exp=NOW + 600, iat=NOW)
        )
        await stream.wait_for(
            lambda e: e.get("method") == "notifications/subscriptions/acknowledged"
        )
        server.notify_resource_updated("doc://shared/1")
        done = await stream.wait_for(lambda e: e.get("id") == 1)
        assert done["result"]["resultType"] == "complete"
        await asyncio.wait_for(stream.closed.wait(), timeout=2.0)
        assert not any(e.get("method") == "notifications/resources/updated" for e in stream.events)
