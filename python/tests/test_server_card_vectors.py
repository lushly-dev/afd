"""Specification-authored server-card vectors (spec/server-card.md, spec/vectors/server-card.json)."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import httpx
import pytest
from jsonschema import Draft202012Validator
from mcp.server.transport_security import TransportSecuritySettings

from afd.core.contract import CONTRACT_META_KEY
from afd.server import (
    InvalidServerCardError,
    ServerCard,
    ServerCardRepository,
    create_server,
    etag_matches,
)
from afd.server.server_card import SERVER_CARD_NEGOTIATED_VERSIONS
from tests.vector_support import http_client, modern_meta, post_modern, stream_session

ROOT = Path(__file__).resolve().parents[2]
VECTORS = json.loads((ROOT / "spec" / "vectors" / "server-card.json").read_text(encoding="utf-8"))
HTTP_CASES = {case["id"]: case for case in VECTORS["http"]}


def _sample_card() -> ServerCard:
    return ServerCard(
        name="io.github.lushly-dev/umbel",
        description="Personal MCP host for knowledge, memory and plugins",
        remote_url="https://umbel.example.com/mcp",
        title="AFD Umbel",
        repository=ServerCardRepository(
            source="github",
            url="https://github.com/lushly-dev/afd",
            subfolder="endpoints/umbel",
        ),
    )


def _make_server(card: ServerCard | None) -> Any:
    return create_server(
        "card-vectors",
        version="1.2.3",
        tool_strategy="individual",
        instances="single",
        server_card=card,
    )


@pytest.mark.asyncio
async def test_first_missing_response_get_card() -> None:
    """The first missing response pinned before SC1-SC7 were implemented (#4955).

    A configured card served on GET <mcp-path>/server-card, its body checked field by field.
    """
    case = HTTP_CASES["get-200-with-cors-and-etag"]
    server = _make_server(_sample_card())
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://localhost",
        ) as client,
    ):
        res = await client.request(case["method"], case["path"], headers=case["headers"])

    assert res.status_code == case["expect"]["status"]
    assert res.headers["content-type"] == VECTORS["mediaType"]
    assert res.headers["cache-control"] == VECTORS["cacheControl"]
    assert res.headers["access-control-allow-origin"] == "*"
    # SC5, from the received bytes: not from the helper that produced the header.
    assert res.headers["etag"] == f'"{hashlib.sha256(res.content).hexdigest()[:32]}"'
    card = res.json()
    assert card["name"] == "io.github.lushly-dev/umbel"
    assert card["title"] == "AFD Umbel"
    assert card["repository"] == {
        "source": "github",
        "url": "https://github.com/lushly-dev/afd",
        "subfolder": "endpoints/umbel",
    }


SCHEMA_BYTES = (ROOT / "spec" / "schema" / "server-card.schema.json").read_bytes()
CORS = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, HEAD, OPTIONS",
    "access-control-allow-headers": "Content-Type, If-None-Match",
    "access-control-expose-headers": "ETag",
}
FORBIDDEN_KEYS = ("tools", "resources", "prompts", "commands", "spaces", "plugins")


def _card_from_config(cfg: Mapping[str, Any]) -> ServerCard:
    """Build a card from a vector's camelCase configuration."""
    repo = cfg.get("repository")
    return ServerCard(
        name=cfg["name"],
        description=cfg["description"],
        remote_url=cfg["remoteUrl"],
        version=cfg.get("version"),
        title=cfg.get("title"),
        website_url=cfg.get("websiteUrl"),
        repository=ServerCardRepository(
            source=repo["source"],
            url=repo["url"],
            id=repo.get("id"),
            subfolder=repo.get("subfolder"),
        )
        if repo is not None
        else None,
        supported_protocol_versions=cfg.get("supportedProtocolVersions"),
    )


def _assert_no_cors(headers: httpx.Headers) -> None:
    for name in CORS:
        assert name not in headers


def test_vendored_schema_matches_pinned_sha256() -> None:
    assert hashlib.sha256(SCHEMA_BYTES).hexdigest() == VECTORS["schemaSha256"]


@pytest.mark.parametrize("case", VECTORS["validation"], ids=lambda c: c["id"])
def test_validation_vector(case: dict[str, Any]) -> None:
    if not case["expect"]["accepted"]:
        with pytest.raises(InvalidServerCardError, match=r"^\[AFD\] server card "):
            _card_from_config(case["config"])
        return
    card = _card_from_config(case["config"])
    if "path" in case["expect"]:
        assert card.path == case["expect"]["path"]
    doc = json.loads(card.prepare("1.2.3").body)
    schema = json.loads(SCHEMA_BYTES)
    validator = Draft202012Validator({**schema, "$ref": "#/$defs/ServerCard"})
    errors = [e.message for e in validator.iter_errors(doc)]
    assert errors == []
    assert doc["$schema"] == VECTORS["schemaUrl"]
    for key in FORBIDDEN_KEYS:
        assert key not in doc


def test_version_defaults_to_server_and_empty_is_kept() -> None:
    assert json.loads(_sample_card().prepare("1.2.3").body)["version"] == "1.2.3"
    withheld = ServerCard(
        name="com.example/x", description="d", remote_url="https://x.example/mcp", version=""
    )
    assert json.loads(withheld.prepare("1.2.3").body)["version"] == ""


def test_default_protocol_versions_are_the_negotiated_ones() -> None:
    doc = _sample_card().prepare("1.2.3").document
    assert doc["remotes"][0]["supportedProtocolVersions"] == list(SERVER_CARD_NEGOTIATED_VERSIONS)
    assert "2026-07-28" in SERVER_CARD_NEGOTIATED_VERSIONS
    assert "2025-11-25" in SERVER_CARD_NEGOTIATED_VERSIONS


@pytest.mark.parametrize("case", VECTORS["etag"], ids=lambda c: c["id"])
def test_etag_vector(case: dict[str, Any]) -> None:
    assert etag_matches(case["ifNoneMatch"], case["etag"]) is case["expect"]


@pytest.mark.asyncio
@pytest.mark.parametrize("case", VECTORS["http"], ids=lambda c: c["id"])
async def test_http_vector(case: dict[str, Any]) -> None:
    expected = _sample_card().prepare("1.2.3")
    server = _make_server(_sample_card() if case["enabled"] else None)
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    headers = {k: (expected.etag if v == "$ETAG" else v) for k, v in case["headers"].items()}
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://localhost"
        ) as client,
    ):
        res = await client.request(case["method"], case["path"], headers=headers)
    want = case["expect"]
    if "status" in want:
        assert res.status_code == want["status"]
    if "statusIn" in want:
        assert res.status_code in want["statusIn"]
    if "contentType" in want:
        assert res.headers["content-type"] == want["contentType"]
    if "cacheControl" in want:
        assert res.headers["cache-control"] == want["cacheControl"]
    if "allow" in want:
        assert res.headers["allow"] == want["allow"]
    if want["cors"]:
        assert {k: res.headers.get(k) for k in CORS} == CORS
    else:
        _assert_no_cors(res.headers)
    if want["hasEtag"]:
        assert res.headers["etag"] == expected.etag
    else:
        assert "etag" not in res.headers
    if want.get("bodyNonEmpty") is True:
        assert res.content == expected.body
    if want.get("bodyNonEmpty") is False:
        assert res.content == b""
    if res.status_code in (200, 204, 304):
        assert res.headers["x-content-type-options"] == "nosniff"
    if res.status_code == 200:
        assert int(res.headers["content-length"]) == len(expected.body)
    if res.status_code == 405:
        assert res.headers["cache-control"] == "no-store"


def test_invalid_card_fails_server_construction() -> None:
    """SC2: a card whose version comes from a range-like server version never serves."""
    card = ServerCard(name="com.example/x", description="d", remote_url="https://x.example/mcp")
    with pytest.raises(InvalidServerCardError, match="version"):
        create_server("card-vectors", version="^1.2.3", server_card=card)


async def _call_asgi(
    app: Any,
    method: str,
    path: str,
    headers: list[tuple[bytes, bytes]],
    *,
    body: bytes = b"",
    raw_path: bytes | None = None,
) -> tuple[int, dict[str, bytes]]:
    """Drive ``app`` with a hand-built ASGI scope: for requests httpx will not build."""
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": raw_path if raw_path is not None else path.encode(),
        "query_string": b"",
        "headers": headers,
        "client": ("127.0.0.1", 1),
        "server": ("127.0.0.1", 8000),
    }
    sent = False

    async def receive() -> dict[str, Any]:
        nonlocal sent
        if sent:
            return {"type": "http.disconnect"}
        sent = True
        return {"type": "http.request", "body": body, "more_body": False}

    start: dict[str, Any] = {}

    async def send(message: Mapping[str, Any]) -> None:
        if message["type"] == "http.response.start":
            start.update(message)

    await app(scope, receive, send)
    return start["status"], {k.decode().lower(): v for k, v in start.get("headers", [])}


def _card_app(**options: Any) -> Any:
    return _make_server(_sample_card()).streamable_http_app(
        stateless_http=True, json_response=True, **options
    )


def _resolve_vector_host(case: Mapping[str, Any]) -> bytes:
    if "host" in case:
        return str(case["host"]).encode("utf-8")
    parts = case["hostParts"]
    text = f"{parts['prefix']}{parts['repeatChar'] * parts['repeatCount']}{parts['suffix']}"
    return text.encode("utf-8")


@pytest.mark.asyncio
@pytest.mark.parametrize("case", VECTORS["hostValidation"], ids=lambda c: c["id"])
async def test_host_validation_vector(case: dict[str, Any]) -> None:
    allowed = case.get("allowedHosts")
    options: dict[str, Any] = {}
    if allowed is not None:
        options["transport_security"] = TransportSecuritySettings(allowed_hosts=list(allowed))
    status, out = await _call_asgi(
        _card_app(**options),
        "GET",
        "/mcp/server-card",
        [(b"host", _resolve_vector_host(case))],
    )
    want = case["expect"]
    expected_status = want["status"] if "status" in want else want["statusByLanguage"]["python"]
    assert status == expected_status, case["id"]
    if expected_status == 200:
        assert out["access-control-allow-origin"] == b"*"
    else:
        assert "access-control-allow-origin" not in out
        assert "etag" not in out


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("entry", "host"),
    [
        ("x.example:000080", b"x.example:80"),
        ("x.example:000080:*", b"x.example:4321"),
    ],
)
async def test_configured_padded_port_in_allowed_hosts_stays_refused(
    entry: str, host: bytes
) -> None:
    app = _card_app(transport_security=TransportSecuritySettings(allowed_hosts=[entry]))
    status, out = await _call_asgi(app, "GET", "/mcp/server-card", [(b"host", host)])
    assert status == 421
    assert "access-control-allow-origin" not in out
    assert "etag" not in out


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("label", "headers", "raw_path"),
    [
        ("missing-host", [], None),
        ("repeated-host", [(b"host", b"localhost"), (b"host", b"localhost")], None),
        ("non-numeric-port", [(b"host", b"localhost:abc")], None),
        ("userinfo", [(b"host", b"user@localhost")], None),
        ("invalid reg-name", [(b"host", b"bad<host>")], None),
        ("oversized port", [(b"host", b"localhost:" + b"9" * 5000)], None),
    ],
)
async def test_bad_host_is_refused_with_400(
    label: str, headers: list[tuple[bytes, bytes]], raw_path: bytes | None
) -> None:
    status, out = await _call_asgi(
        _card_app(), "GET", "/mcp/server-card", headers, raw_path=raw_path
    )
    assert status == 400, label
    assert "access-control-allow-origin" not in out
    assert "etag" not in out


@pytest.mark.asyncio
async def test_body_over_cap_is_refused_with_413() -> None:
    status, out = await _call_asgi(
        _card_app(max_request_body_size=16),
        "GET",
        "/mcp/server-card",
        [(b"host", b"localhost")],
        body=b"x" * 64,
    )
    assert status == 413
    assert "access-control-allow-origin" not in out


@pytest.mark.asyncio
async def test_if_none_match_beside_obs_text_tag() -> None:
    etag = _sample_card().prepare("1.2.3").etag.encode()
    status, out = await _call_asgi(
        _card_app(),
        "GET",
        "/mcp/server-card",
        [(b"host", b"localhost"), (b"if-none-match", b'"caf\xe9", ' + etag)],
    )
    assert status == 304
    assert out["access-control-allow-origin"] == b"*"


@pytest.mark.asyncio
async def test_only_mcp_path_server_card_is_served() -> None:
    status, out = await _call_asgi(_card_app(), "GET", "/server-card", [(b"host", b"localhost")])
    assert status != 200
    assert "access-control-allow-origin" not in out


@pytest.mark.asyncio
async def test_nested_route_from_remote_url_path() -> None:
    card = ServerCard(name="com.example/x", description="d", remote_url="https://x.example/v1/mcp/")
    app = _make_server(card).streamable_http_app(stateless_http=True, json_response=True)
    status, _ = await _call_asgi(app, "GET", "/v1/mcp/server-card", [(b"host", b"localhost")])
    assert status == 200


@pytest.mark.asyncio
async def test_configured_allowed_hosts_admit_a_public_host() -> None:
    app = _card_app(
        transport_security=TransportSecuritySettings(allowed_hosts=["umbel.example.com"])
    )
    ok, _ = await _call_asgi(app, "GET", "/mcp/server-card", [(b"host", b"umbel.example.com")])
    assert ok == 200
    refused, _ = await _call_asgi(app, "GET", "/mcp/server-card", [(b"host", b"localhost")])
    assert refused in (403, 421)


@pytest.mark.asyncio
async def test_no_rebinding_protection_fails_closed_to_loopback() -> None:
    app = _card_app(
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False)
    )
    ok, _ = await _call_asgi(app, "GET", "/mcp/server-card", [(b"host", b"localhost:8000")])
    assert ok == 200
    refused, _ = await _call_asgi(app, "GET", "/mcp/server-card", [(b"host", b"evil.example")])
    assert refused in (403, 421)


@pytest.mark.asyncio
async def test_mcp_route_gets_no_cors() -> None:
    app = _card_app()
    async with app.router.lifespan_context(app):
        status, out = await _call_asgi(
            app,
            "POST",
            "/mcp",
            [
                (b"host", b"localhost:8000"),
                (b"origin", b"https://catalog.example.org"),
                (b"content-type", b"application/json"),
            ],
            body=b"{}",
        )
    assert status == 403
    assert "access-control-allow-origin" not in out


def _auth_server(card: ServerCard | None) -> Any:
    from afd.server.auth import McpAuthOptions
    from afd.server.auth_jwt import TokenRefused, TokenRequest, TokenVerification

    class _RefusingVerifier:
        async def verify(
            self, _token: str, _request: TokenRequest | None = None
        ) -> TokenVerification:
            return TokenRefused(rule="invalid_token")

    return create_server(
        "card-vectors",
        version="1.2.3",
        instances="single",
        server_card=card,
        auth=McpAuthOptions(
            resource="https://umbel.example.com/mcp",
            authorization_servers=["https://auth.example.test"],
            verifier=_RefusingVerifier(),
        ),
    )


@pytest.mark.asyncio
async def test_card_answers_without_token_when_authorization_is_active() -> None:
    app = _auth_server(_sample_card()).streamable_http_app(stateless_http=True, json_response=True)
    host = [(b"host", b"localhost")]
    for method in ("GET", "HEAD"):
        status, out = await _call_asgi(app, method, "/mcp/server-card", host)
        assert status == 200
        assert "www-authenticate" not in out
    status, _ = await _call_asgi(app, "OPTIONS", "/mcp/server-card", host)
    assert status == 204
    status, out = await _call_asgi(app, "GET", "/mcp/server-card", [(b"host", b"evil.example.net")])
    assert status in (403, 421)
    assert "access-control-allow-origin" not in out
    status, out = await _call_asgi(
        app, "POST", "/mcp", [*host, (b"content-type", b"application/json")], body=b"{}"
    )
    assert status == 401
    assert "access-control-allow-origin" not in out


async def _http_profiles(server: Any) -> dict[str, Any]:
    async with http_client(server) as client:
        _, payload = await post_modern(client, "server/discover")
    return payload["result"]["_meta"][CONTRACT_META_KEY]["profiles"]


@pytest.mark.asyncio
async def test_contract_advertises_server_card_over_http_with_a_card() -> None:
    assert (await _http_profiles(_make_server(_sample_card())))["server-card"] == {"version": "1.0"}


@pytest.mark.asyncio
async def test_contract_omits_server_card_without_a_card() -> None:
    assert "server-card" not in await _http_profiles(_make_server(None))


@pytest.mark.asyncio
async def test_contract_omits_server_card_on_stdio() -> None:
    async with stream_session(_make_server(_sample_card())) as (send, _notify):
        reply = await send("server/discover", {"_meta": modern_meta()})
    assert "server-card" not in reply["result"]["_meta"][CONTRACT_META_KEY]["profiles"]


@pytest.mark.parametrize("remote_url", ["https://[fe80::1%eth0]/mcp", "https://[::1%25eth0]/mcp"])
def test_ipv6_zone_in_remote_url_is_refused(remote_url: str) -> None:
    with pytest.raises(InvalidServerCardError):
        ServerCard(name="com.example/x", description="d", remote_url=remote_url)


@pytest.mark.asyncio
async def test_ipv6_zone_in_host_is_refused_with_400() -> None:
    status, _ = await _call_asgi(_card_app(), "GET", "/mcp/server-card", [(b"host", b"[::1%eth0]")])
    assert status == 400


@pytest.mark.asyncio
async def test_card_route_matches_the_raw_path() -> None:
    card = ServerCard(
        name="com.example/x", description="d", remote_url="https://x.example/a%20b/mcp"
    )
    app = _make_server(card).streamable_http_app(stateless_http=True, json_response=True)
    host = [(b"host", b"localhost")]
    async with app.router.lifespan_context(app):
        status, _ = await _call_asgi(
            app, "GET", "/a b/mcp/server-card", host, raw_path=b"/a%20b/mcp/server-card"
        )
        assert status == 200
        status, out = await _call_asgi(
            _card_app(), "GET", "/mcp/server-card", host, raw_path=b"/mcp%2Fserver-card"
        )
    assert status != 200
    assert "access-control-allow-origin" not in out


@pytest.mark.asyncio
async def test_absolute_form_target_is_refused_with_400() -> None:
    """SC6, when the ASGI server passes the absolute-form target in ``raw_path`` (h11);
    uvicorn with httptools passes only the path (see ``wrap_server_card``)."""
    app = _card_app()
    async with app.router.lifespan_context(app):
        status, out = await _call_asgi(
            app,
            "GET",
            "/mcp/server-card",
            [(b"host", b"localhost")],
            raw_path=b"http://127.0.0.1/mcp/server-card",
        )
    assert status == 400
    assert "access-control-allow-origin" not in out
    assert "etag" not in out


@pytest.mark.asyncio
async def test_nested_mount_matches_server_card_beside_the_raw_prefix() -> None:
    from afd.server.server_card import wrap_server_card

    async def inner(scope: Any, receive: Any, send: Any) -> None:
        await send({"type": "http.response.start", "status": 404, "headers": []})
        await send({"type": "http.response.body", "body": b""})

    async def get(raw_path: bytes, *, nested_mount: bool = True) -> tuple[int, Any]:
        app = wrap_server_card(
            inner,
            _sample_card().prepare("1.2.3"),
            allowed_hosts=None,
            max_body_bytes=1024,
            nested_mount=nested_mount,
        )
        host = [(b"host", b"localhost")]
        return await _call_asgi(app, "GET", "/server-card", host, raw_path=raw_path)

    assert (await get(b"/prefix/server-card"))[0] == 200
    assert (await get(b"/prefix/server-card", nested_mount=False))[0] == 404
    assert (await get(b"/prefix/%73erver-card"))[0] == 404
    # A target naming another authority never gets the card (SC6).
    for raw_path, want in (
        (b"http://evil.example/mcp/server-card", 400),
        (b"//evil.example/server-card", 404),
    ):
        status, out = await get(raw_path)
        assert status == want
        assert "access-control-allow-origin" not in out
