"""Request ``_meta``, a token provider, and ``stream()``'s ``meta`` and ``confirm`` in the
Python client and CLI (#4183), the TypeScript client's ``RequestOptions.meta`` and #1749's
``authProvider``, ``stream()`` meta and confirmation, and ``afd call --meta --context``."""

import asyncio
import json
import sys
from unittest.mock import AsyncMock, MagicMock

import httpx
import httpx2
import pytest
from click.testing import CliRunner

import afd.cli.main  # noqa: F401
from afd._token_auth import resolve_token, token_auth
from afd.cli.args import parse_request_meta
from afd.cli.main import cli
from afd.client import McpClient, McpClientConfig
from afd.core.idempotency import AFD_IDEMPOTENCY_KEY_META_KEY
from afd.transports import MockTransport

_cli_main = sys.modules["afd.cli.main"]
DONE = {"type": "complete", "totalChunks": 0, "totalDurationMs": 1}


async def connected(transport=None):
    transport = transport or MockTransport()
    transport.add_mock_response("todo-list", {"success": True, "data": []})
    client = McpClient(McpClientConfig(url="http://localhost:3100/mcp"), transport=transport)
    await client.connect()
    return client, transport


# ── Request _meta on calls ────────────────────────────────────────────────────


async def test_call_sends_the_callers_meta():
    client, transport = await connected()
    result = await client.call("todo-list", {}, meta={"dev.afd/context": "billing", "tenant": 7})
    assert result.success
    assert transport.calls[-1].meta == {"dev.afd/context": "billing", "tenant": 7}


async def test_the_idempotency_key_wins_over_a_meta_entry_for_it():
    client, transport = await connected()
    await client.call(
        "todo-list",
        {},
        meta={AFD_IDEMPOTENCY_KEY_META_KEY: "from-meta", "tenant": 7},
        idempotency_key="from-option",
    )
    assert transport.calls[-1].meta == {AFD_IDEMPOTENCY_KEY_META_KEY: "from-option", "tenant": 7}


async def test_no_meta_sends_none():
    client, transport = await connected()
    await client.call("todo-list", {}, meta={})
    assert transport.calls[-1].meta is None


async def test_batch_and_pipe_send_the_callers_meta():
    transport = MockTransport()
    transport.add_mock_response("afd-batch", {"success": True})
    transport.add_mock_response("afd-pipe", {"success": True})
    client, _ = await connected(transport)
    await client.batch([{"name": "todo-list"}], meta={"dev.afd/context": "billing"})
    assert transport.calls[-1].meta == {"dev.afd/context": "billing"}
    await client.pipe([{"command": "todo-list"}], meta={"tenant": 7}, idempotency_key="k")
    assert transport.calls[-1].meta == {"tenant": 7, AFD_IDEMPOTENCY_KEY_META_KEY: "k"}


async def test_a_transport_that_cannot_send_meta_refuses_before_sending():
    class NoMeta(MockTransport):
        async def call_tool(self, name, arguments=None, *, timeout=None):  # no meta
            raise AssertionError("nothing may be sent")

    client, _ = await connected(NoMeta())
    result = await client.call("todo-list", {}, meta={"tenant": 7})
    assert not result.success
    assert result.error.code == "UNSUPPORTED_OPTION"
    assert "meta" in result.error.message


# ── The token provider ────────────────────────────────────────────────────────


def provider_of(*tokens):
    """A provider that hands out ``tokens`` in turn and records each ``refresh``."""
    asked = []
    remaining = list(tokens)

    def provide(refresh):
        asked.append(refresh)
        if refresh:
            remaining.pop(0)
        return remaining[0]

    provide.asked = asked
    return provide


@pytest.mark.parametrize("lib", [httpx, httpx2], ids=["httpx", "httpx2"])
async def test_a_401_asks_for_a_new_token_and_sends_the_request_once_more(lib):
    provide = provider_of("stale", "fresh")
    seen = []

    def handler(request):
        seen.append((request.headers.get("authorization"), request.content))
        ok = request.headers.get("authorization") == "Bearer fresh"
        return lib.Response(200 if ok else 401)

    async with lib.AsyncClient(
        transport=lib.MockTransport(handler), auth=token_auth(provide, lib.Auth)
    ) as http:
        first = await http.post("http://x/mcp", json={"id": 1})
        second = await http.post("http://x/mcp", json={"id": 2})
    assert (first.status_code, second.status_code) == (200, 200)
    assert seen == [
        ("Bearer stale", b'{"id":1}'),
        ("Bearer fresh", b'{"id":1}'),
        ("Bearer fresh", b'{"id":2}'),
    ]
    # The second False is the single-flight check: is the refused token still the current one?
    assert provide.asked == [False, False, True, False]


@pytest.mark.parametrize("lib", [httpx, httpx2], ids=["httpx", "httpx2"])
async def test_a_second_401_is_the_answer_with_no_loop(lib):
    asked = []

    async def provide(refresh):
        asked.append(refresh)
        return "never-good"

    calls = []

    def handler(request):
        calls.append(request)
        return lib.Response(401)

    async with lib.AsyncClient(
        transport=lib.MockTransport(handler), auth=token_auth(provide, lib.Auth)
    ) as http:
        response = await http.get("http://x/mcp")
    assert response.status_code == 401
    assert len(calls) == 2
    assert asked == [False, False, True]


async def test_requests_refused_together_refresh_the_token_once():
    """Single-flight: a second request refused with the same stale token resends with the
    token the first one's refresh got, without asking for another."""
    state = {"token": "stale", "refreshes": 0}
    both_refused = asyncio.Event()
    refused = []

    async def provide(refresh):
        if refresh:
            state["refreshes"] += 1
            await asyncio.sleep(0.05)
            state["token"] = f"fresh-{state['refreshes']}"
        return state["token"]

    async def handler(request):
        if request.headers["authorization"] == "Bearer stale":
            refused.append(request)
            if len(refused) == 2:
                both_refused.set()
            await asyncio.wait_for(both_refused.wait(), 5)
            return httpx.Response(401)
        return httpx.Response(200)

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handler), auth=token_auth(provide, httpx.Auth)
    ) as http:
        answers = await asyncio.gather(http.get("http://x/a"), http.get("http://x/b"))
    assert [answer.status_code for answer in answers] == [200, 200]
    assert state["refreshes"] == 1


async def test_on_retry_is_told_of_the_refused_401_before_the_resend():
    told = []
    statuses = []

    def handler(request):
        statuses.append(request.headers["authorization"])
        return httpx.Response(401 if request.headers["authorization"] == "Bearer stale" else 200)

    provide = provider_of("stale", "fresh")
    auth = token_auth(provide, httpx.Auth, on_retry=lambda response: told.append(list(statuses)))
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler), auth=auth) as http:
        await http.get("http://x/mcp")
    assert told == [["Bearer stale"]]


def test_a_resent_tools_call_401_is_forgotten_so_its_lost_answer_stays_unknown():
    """The blocker of the review: the 401 the token flow resends must not be read later as
    the call's refusal, or a lost resend of a write would read as refused (#1750)."""
    from afd.transports.streamable_http import StreamableHttpTransport

    transport = StreamableHttpTransport("http://x/mcp", token_provider=lambda refresh: "t")
    request = httpx2.Request(
        "POST", "http://x/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/call"}
    )
    refused = httpx2.Response(401, request=request)
    before = transport._post_http_auth_seq
    transport._record_http_auth_error(refused)
    assert transport._http_auth_error(
        since_seq=before, post_only=True, expected_rpc_method="tools/call"
    )
    transport._record_http_auth_error(refused)
    transport._forget_http_auth_error(refused)
    lost = ConnectionError("connection dropped after the resend")
    assert (
        transport._http_auth_error(
            lost, since_seq=before, post_only=True, expected_rpc_method="tools/call"
        )
        is None
    )


async def test_the_legacy_http_transport_sends_and_refreshes_the_token(monkeypatch):
    from afd.transports.http import HttpTransport

    seen = []
    real_client = httpx.AsyncClient

    def handler(request):
        seen.append((request.method, request.headers.get("authorization")))
        if request.headers.get("authorization") != "Bearer fresh":
            return httpx.Response(401)
        body = json.loads(request.content) if request.content else {}
        result = {"protocolVersion": "2024-11-05", "capabilities": {}, "serverInfo": {"name": "s"}}
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": body.get("id"), "result": result})

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda *a, **k: real_client(*a, transport=httpx.MockTransport(handler), **k),
    )
    transport = HttpTransport("http://x/message", token_provider=provider_of("stale", "fresh"))
    await transport.connect()
    await transport.disconnect()
    assert ("POST", "Bearer fresh") in seen
    assert seen[0][1] == "Bearer stale"


async def test_the_sse_transport_hands_the_sdk_the_token_flow(monkeypatch):
    import mcp.client.sse

    from afd.transports.sse import SseTransport

    handed = {}

    def fake_sse_client(url, **kwargs):
        handed.update(kwargs)
        raise RuntimeError("stop here")

    monkeypatch.setattr(mcp.client.sse, "sse_client", fake_sse_client)
    with pytest.raises(Exception):  # noqa: B017 - the fake refuses to connect
        await SseTransport("http://x/sse", token_provider=lambda refresh: "t", timeout=2).connect()
    assert isinstance(handed.get("auth"), httpx2.Auth)


def test_python_reads_structured_content_beside_a_text_block():
    from afd.transports._mcp_protocol import _HttpBasedTransport

    structured = {"success": True, "data": {"id": 1}}
    result = {
        "content": [{"type": "text", "text": "Created 1 todo."}],
        "structuredContent": structured,
    }
    assert _HttpBasedTransport._extract_content(result) == structured
    failed = {"success": False, "error": {"code": "X", "message": "m", "suggestion": "s"}}
    error_result = {
        "content": [{"type": "text", "text": "Failed."}],
        "structuredContent": failed,
        "isError": True,
    }
    assert _HttpBasedTransport._extract_content(error_result) == failed
    text_only = {"content": [{"type": "text", "text": '{"success": true}'}]}
    assert _HttpBasedTransport._extract_content(text_only) == {"success": True}
    assert (
        _HttpBasedTransport._extract_content({"content": [{"type": "text", "text": "hi"}]}) == "hi"
    )


@pytest.mark.parametrize("kind", ["streamable-http", "sse", "http"])
def test_create_client_hands_the_provider_to_each_transport(kind):
    from afd.client import _create_transport, create_client

    def provide(refresh):
        return "t"

    client = create_client("http://x/mcp", transport=kind, token_provider=provide)
    assert client._config.token_provider is provide
    assert _create_transport(client._config)._token_provider is provide


async def test_no_token_sends_the_configured_header_and_no_retry():
    calls = []

    def handler(request):
        calls.append(request.headers.get("authorization"))
        return httpx.Response(401)

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handler),
        headers={"Authorization": "Bearer static"},
        auth=token_auth(lambda refresh: None, httpx.Auth),
    ) as http:
        await http.get("http://x/mcp")
    assert calls == ["Bearer static"]


async def test_a_provider_must_return_a_string():
    with pytest.raises(TypeError, match="str or None"):
        await resolve_token(lambda refresh: 42, False)


# ── stream() meta, confirm and token ──────────────────────────────────────────


@pytest.fixture
def stream_requests(monkeypatch):
    """Answer ``stream()``'s requests with ``DONE`` (or 401 without ``Bearer fresh`` when a
    token is sent); the requests are recorded."""
    seen = []
    real_client = httpx.AsyncClient

    def handler(request):
        # The auth flow resends the same request object, so record its headers as sent.
        seen.append(
            httpx.Request(
                request.method, request.url, headers=dict(request.headers), content=request.content
            )
        )
        auth = request.headers.get("authorization")
        if auth is not None and auth != "Bearer fresh":
            return httpx.Response(401)
        body = f"event: chunk\ndata: {json.dumps(DONE)}\n\n".encode()
        return httpx.Response(200, content=body, headers={"content-type": "text/event-stream"})

    def client_factory(*args, **kwargs):
        return real_client(*args, transport=httpx.MockTransport(handler), **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", client_factory)
    return seen


async def test_stream_sends_meta_in_the_body_and_confirm_as_afd_confirm(stream_requests):
    client, _ = await connected()
    chunks = [
        chunk
        async for chunk in client.stream(
            "ledger-purge", {"before": 3}, meta={"dev.afd/context": "billing"}, confirm=True
        )
    ]
    assert chunks == [DONE]
    request = stream_requests[0]
    assert json.loads(request.content) == {"before": 3, "_meta": {"dev.afd/context": "billing"}}
    assert request.headers["afd-confirm"] == "ledger-purge"


async def test_stream_sends_neither_without_them(stream_requests):
    client, _ = await connected()
    assert [chunk async for chunk in client.stream("export-run", {"a": 1})] == [DONE]
    assert json.loads(stream_requests[0].content) == {"a": 1}
    assert "afd-confirm" not in stream_requests[0].headers


async def test_stream_sends_the_providers_token_and_refreshes_it_once(stream_requests):
    provide = provider_of("stale", "fresh")
    transport = MockTransport()
    client = McpClient(
        McpClientConfig(url="http://localhost:3100/mcp", token_provider=provide),
        transport=transport,
    )
    await client.connect()
    assert [chunk async for chunk in client.stream("export-run", {})] == [DONE]
    assert [r.headers["authorization"] for r in stream_requests] == ["Bearer stale", "Bearer fresh"]
    assert provide.asked == [False, False, True]


# ── Live: Streamable HTTP with an expired token ───────────────────────────────


def protocol_server(*args, **kwargs):
    pytest.importorskip("mcp.client.streamable_http")
    from tests.test_mcp_protocol_live import protocol_server as serve

    return serve(*args, **kwargs)


async def test_streamable_http_refreshes_an_expired_token_once_and_streams_with_it():
    async with protocol_server("individual", "streamable-http", fixture="stream_server.py") as url:
        locked = url.replace("/mcp", "/locked/mcp")
        provide = provider_of("stale", "fresh")
        client = McpClient(
            McpClientConfig(url=locked, token_provider=provide, auto_reconnect=False)
        )
        await client.connect()
        try:
            assert [tool.name for tool in await client.list_tools()] == ["export-run"]
            chunks = [
                chunk
                async for chunk in client.stream(
                    "echo-run", {"rows": 2}, meta={"tenant": "acme"}, confirm=True
                )
            ]
        finally:
            await client.disconnect()
        assert chunks[-1]["data"] == {
            "meta": {"tenant": "acme"},
            "args": {"rows": 2},
            "confirm": "echo-run",
        }
        assert provide.asked.count(True) == 1
        async with httpx.AsyncClient() as http:
            stats = (await http.get(url.replace("/mcp", "/locked/stats"))).json()
        assert stats == {"count": 1}


async def test_a_lost_resend_of_a_401_refused_call_is_an_unknown_outcome(monkeypatch):
    """End to end: a ``tools/call`` refused with 401, then lost on its resend with the new
    token, is ``OUTCOME_UNKNOWN``, not the 401 the token flow already answered (#1750)."""
    real_client = httpx2.AsyncClient
    calls = []

    class LoseTheResend(httpx2.AsyncBaseTransport):
        def __init__(self):
            self.inner = httpx2.AsyncHTTPTransport()

        async def handle_async_request(self, request):
            body = json.loads(request.content) if request.method == "POST" else {}
            if isinstance(body, dict) and body.get("method") == "tools/call":
                calls.append(request.headers.get("authorization"))
                if len(calls) == 1:
                    return httpx2.Response(401, request=request)
                raise httpx2.RemoteProtocolError("connection dropped", request=request)
            return await self.inner.handle_async_request(request)

        async def aclose(self):
            await self.inner.aclose()

    monkeypatch.setattr(
        httpx2, "AsyncClient", lambda *a, **k: real_client(*a, transport=LoseTheResend(), **k)
    )
    async with protocol_server("individual", "streamable-http", fixture="stream_server.py") as url:
        client = McpClient(
            McpClientConfig(
                url=url, token_provider=provider_of("stale", "fresh"), auto_reconnect=False
            )
        )
        await client.connect()
        try:
            result = await client.call("export-run", {})
        finally:
            await client.disconnect()
    assert calls == ["Bearer stale", "Bearer fresh"]
    assert result.success is False
    assert result.error.code == "OUTCOME_UNKNOWN", result.error


async def test_without_a_provider_the_locked_server_refuses_the_connection():
    from afd.transports.base import TransportError

    async with protocol_server("individual", "streamable-http", fixture="stream_server.py") as url:
        client = McpClient(
            McpClientConfig(url=url.replace("/mcp", "/locked/mcp"), auto_reconnect=False)
        )
        with pytest.raises((TransportError, ExceptionGroup)):
            await asyncio.wait_for(client.connect(), 30)


# ── CLI: --meta, --context and stream --confirm ───────────────────────────────


def test_parse_request_meta_reads_values_as_json_when_they_parse():
    assert parse_request_meta(["tenant=acme", "budget=200", 'flags={"a":true}'], "billing") == {
        "tenant": "acme",
        "budget": 200,
        "flags": {"a": True},
        "dev.afd/context": "billing",
    }
    assert parse_request_meta() == {}


@pytest.mark.parametrize(
    ("flags", "context", "message"),
    [
        (["novalue"], None, "--meta 1: expected key=value"),
        (["=x"], None, "--meta 1: expected key=value"),
        ([], "", "--context needs a context name"),
        (["dev.afd/context=a"], "b", "both set the context"),
    ],
)
def test_parse_request_meta_refuses_malformed_flags(flags, context, message):
    with pytest.raises(ValueError, match=message):
        parse_request_meta(flags, context)


@pytest.fixture
def cli_transport(monkeypatch, tmp_path):
    monkeypatch.setattr(_cli_main, "STATE_FILE", tmp_path / ".afd" / "state.json")
    monkeypatch.delenv("AFD_HEADERS", raising=False)
    fake = MagicMock()
    fake.connect = AsyncMock()
    fake.disconnect = AsyncMock()
    fake.call_tool = AsyncMock(return_value={"success": True, "data": {"ok": True}})
    monkeypatch.setattr(_cli_main, "_get_transport", lambda server=None, **options: fake)
    return fake


def test_call_sends_meta_and_context(cli_transport):
    outcome = CliRunner().invoke(
        cli,
        [
            "call",
            "invoice-list",
            "-s",
            "http://x/mcp",
            "--meta",
            "tenant=acme",
            "--meta",
            "budget=200",
            "--context",
            "billing",
            "--idempotency-key",
            "k1",
        ],
    )
    assert outcome.exit_code == 0, outcome.output
    cli_transport.call_tool.assert_awaited_once_with(
        "invoice-list",
        {},
        meta={
            "tenant": "acme",
            "budget": 200,
            "dev.afd/context": "billing",
            AFD_IDEMPOTENCY_KEY_META_KEY: "k1",
        },
    )


def test_call_without_meta_sends_none(cli_transport):
    outcome = CliRunner().invoke(cli, ["call", "invoice-list", "-s", "http://x/mcp"])
    assert outcome.exit_code == 0, outcome.output
    cli_transport.call_tool.assert_awaited_once_with("invoice-list", {})


def test_call_refuses_a_malformed_meta_before_connecting(cli_transport):
    outcome = CliRunner().invoke(cli, ["call", "x", "-s", "http://x/mcp", "--meta", "novalue"])
    assert outcome.exit_code == 2
    assert "--meta 1: expected key=value" in outcome.output
    cli_transport.connect.assert_not_awaited()


def test_call_refuses_meta_with_module(tmp_path):
    module = tmp_path / "m.py"
    module.write_text("registry = None\n")
    outcome = CliRunner().invoke(cli, ["call", "x", "--module", str(module), "--context", "a"])
    assert outcome.exit_code == 2
    assert "--meta and --context need a server" in outcome.output


async def test_stream_cli_sends_meta_context_and_confirm(tmp_path):
    from tests.test_cli_batch_stream import afd

    async with protocol_server("individual", "streamable-http", fixture="stream_server.py") as url:
        code, out = await afd(
            "stream",
            "echo-run",
            "rows=2",
            "--server",
            url,
            "--meta",
            "tenant=acme",
            "--context",
            "billing",
            "--confirm",
            "-f",
            "json",
            home=tmp_path,
        )
        assert code == 0, out
        assert json.loads(out.splitlines()[-1])["data"] == {
            "meta": {"tenant": "acme", "dev.afd/context": "billing"},
            "args": {"rows": 2},
            "confirm": "echo-run",
        }
