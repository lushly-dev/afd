"""Unit tests for OAuth 2.1 protocol validation, discovery, registration, loopback callback,
and refresh rotation (``spec/authorization.md``, M9).

Mirrors ``packages/cli/src/oauth.test.ts``.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, quote, urlsplit

import httpx
import pytest

from afd.cli.credentials import redact_headers, redact_secrets, redact_url
from afd.cli.oauth_client import (
    OAUTH_ISSUER_ENV,
    OAuthFlowError,
    OAuthHttpResponse,
    discover_oauth_metadata,
    login_with_oauth,
    resolve_client_registration,
    resolve_oauth_bearer_token,
    sanitize_oauth_error_code,
    start_loopback_callback_server,
)
from afd.cli.oauth_protocol import (
    DEFAULT_CLI_CLIENT_METADATA_URL,
    AuthorizationServerMetadata,
    BearerChallenge,
    assert_allowed_oauth_url,
    generate_oauth_state,
    generate_pkce_pair,
    is_token_expiring,
    pkce_challenge_s256,
    resolve_requested_scope,
    select_token_auth_method,
    validate_authorization_server_metadata,
    validate_protected_resource_metadata,
    validate_token_response,
)
from afd.cli.token_store import (
    StoredOAuthToken,
    get_stored_token,
    restrict_windows_acl,
    save_stored_token,
)


def _json_response(
    body: Any,
    status: int = 200,
    headers: dict[str, str] | None = None,
) -> OAuthHttpResponse:
    return OAuthHttpResponse(
        status=status,
        headers={"Content-Type": "application/json", **(headers or {})},
        text=json.dumps(body),
    )


@pytest.fixture
def private_store(tmp_path: Path) -> Path:
    d = tmp_path / "afd-oauth"
    d.mkdir(mode=0o700)
    if sys.platform != "win32":
        os.chmod(d, 0o700)
    return d / "tokens.json"


# ── Protocol validation and security rules ────────────────────────────────────


def test_refuses_non_loopback_http_and_https_to_http_downgrades() -> None:
    with pytest.raises(ValueError, match="HTTPS is required"):
        assert_allowed_oauth_url("resource", "http://example.com/mcp", False)
    with pytest.raises(ValueError, match="HTTPS is required"):
        assert_allowed_oauth_url("resource", "http://example.com/mcp", True)
    with pytest.raises(ValueError, match="HTTPS is required"):
        assert_allowed_oauth_url("token_endpoint", "http://127.0.0.1:8080/token", False)
    assert (
        assert_allowed_oauth_url("token_endpoint", "http://127.0.0.1:8080/token", True)
        == "http://127.0.0.1:8080/token"
    )
    with pytest.raises(ValueError, match="userinfo"):
        assert_allowed_oauth_url(
            "token_endpoint", "https://user:pass@auth.example.com/token", False
        )
    with pytest.raises(ValueError, match="query"):
        assert_allowed_oauth_url("token_endpoint", "https://auth.example.com/token?a=1", False)
    with pytest.raises(ValueError, match="fragment"):
        assert_allowed_oauth_url(
            "authorization_endpoint", "https://auth.example.com/auth#frag", False, allow_query=True
        )


def test_generates_valid_pkce_s256_pair_and_high_entropy_state() -> None:
    pair = generate_pkce_pair()
    assert pair.method == "S256"
    assert len(pair.verifier) == 43
    assert pkce_challenge_s256(pair.verifier) == pair.challenge
    assert pair.verifier not in repr(pair)
    assert generate_oauth_state() != generate_oauth_state()


def test_validates_protected_resource_metadata_strictly() -> None:
    valid = validate_protected_resource_metadata(
        {
            "resource": "https://todo.example.com/mcp",
            "authorization_servers": ["https://auth.example.com"],
            "scopes_supported": ["todo:read"],
            "bearer_methods_supported": ["header"],
        },
        "https://todo.example.com/mcp",
        False,
    )
    assert valid.authorization_servers == ("https://auth.example.com",)

    with pytest.raises(ValueError, match="does not match"):
        validate_protected_resource_metadata(
            {
                "resource": "https://other.example.com/mcp",
                "authorization_servers": ["https://auth.example.com"],
            },
            "https://todo.example.com/mcp",
            False,
        )

    with pytest.raises(ValueError, match="Authorization header"):
        validate_protected_resource_metadata(
            {
                "resource": "https://todo.example.com/mcp",
                "authorization_servers": ["https://auth.example.com"],
                "bearer_methods_supported": ["query"],
            },
            "https://todo.example.com/mcp",
            False,
        )

    with pytest.raises(ValueError, match="certificate-bound"):
        validate_protected_resource_metadata(
            {
                "resource": "https://todo.example.com/mcp",
                "authorization_servers": ["https://auth.example.com"],
                "tls_client_certificate_bound_access_tokens": True,
            },
            "https://todo.example.com/mcp",
            False,
        )


def test_validates_as_metadata_strictly() -> None:
    base = {
        "issuer": "https://auth.example.com",
        "authorization_endpoint": "https://auth.example.com/authorize",
        "token_endpoint": "https://auth.example.com/token",
        "code_challenge_methods_supported": ["S256"],
    }
    assert (
        validate_authorization_server_metadata(base, "https://auth.example.com", False).issuer
        == "https://auth.example.com"
    )

    with pytest.raises(ValueError, match="issuer"):
        validate_authorization_server_metadata(
            {**base, "issuer": "https://evil.example.com"}, "https://auth.example.com", False
        )

    with pytest.raises(ValueError, match="S256"):
        validate_authorization_server_metadata(
            {**base, "code_challenge_methods_supported": ["plain"]},
            "https://auth.example.com",
            False,
        )

    with pytest.raises(ValueError, match="HTTPS is required"):
        validate_authorization_server_metadata(
            {**base, "token_endpoint": "http://127.0.0.1:9999/token"},
            "https://auth.example.com",
            False,
        )

    with pytest.raises(ValueError, match="credential"):
        validate_authorization_server_metadata(
            {
                **base,
                "authorization_endpoint": "https://auth.example.com/authorize?client_secret=leaked",
            },
            "https://auth.example.com",
            False,
        )


def test_validates_token_responses_and_refuses_non_bearer() -> None:
    parsed = validate_token_response(
        {
            "access_token": "abc.def.ghi",
            "token_type": "bearer",
            "expires_in": 600,
            "refresh_token": "rt-1",
            "scope": "loam:read loam:write",
        },
        now_seconds=1000,
    )
    assert parsed.access_token == "abc.def.ghi"
    assert parsed.token_type == "Bearer"
    assert parsed.expires_at == 1600
    assert parsed.refresh_token == "rt-1"
    assert parsed.scope == "loam:read loam:write"
    assert "abc.def.ghi" not in repr(parsed)
    assert "rt-1" not in repr(parsed)

    assert is_token_expiring(1600, 1569, 30) is False
    assert is_token_expiring(1600, 1570, 30) is True

    with pytest.raises(ValueError, match="Bearer"):
        validate_token_response({"access_token": "abc", "token_type": "DPoP"}, now_seconds=1000)
    with pytest.raises(ValueError, match="access_token"):
        validate_token_response(
            {"access_token": "has spaces", "token_type": "Bearer"}, now_seconds=1000
        )
    with pytest.raises(ValueError, match="expires_in"):
        validate_token_response(
            {"access_token": "abc", "token_type": "Bearer", "expires_in": True}, now_seconds=1000
        )


def test_selects_client_auth_method_and_scopes() -> None:
    assert select_token_auth_method(False, ["none"]) == "none"
    with pytest.raises(ValueError, match="public clients"):
        select_token_auth_method(False, ["client_secret_basic"])
    assert (
        select_token_auth_method(True, ["client_secret_post", "client_secret_basic"])
        == "client_secret_basic"
    )
    assert select_token_auth_method(True, ["client_secret_post"]) == "client_secret_post"
    with pytest.raises(ValueError, match="client_secret_basic or client_secret_post"):
        select_token_auth_method(True, ["private_key_jwt"])

    assert (
        resolve_requested_scope(
            resource_scopes=["loam:read"],
            as_scopes=["loam:read", "offline_access"],
        )
        == "loam:read offline_access"
    )
    assert (
        resolve_requested_scope(
            explicit_scope="loam:read",
            as_scopes=["loam:read", "offline_access"],
            offline=False,
        )
        == "loam:read"
    )


def test_redacts_headers_urls_and_secret_substrings() -> None:
    assert redact_headers(
        {
            "Authorization": "Bearer secret-token",
            "X-Api-Key": "api-key-val",
            "Cookie": "sid=123",
            "X-Tenant": "acme",
        }
    ) == {
        "Authorization": "[redacted]",
        "X-Api-Key": "[redacted]",
        "Cookie": "[redacted]",
        "X-Tenant": "acme",
    }
    assert (
        redact_secrets("failed with tok_secret_123 in body", ["tok_secret_123"])
        == "failed with [redacted] in body"
    )
    assert redact_url("https://user:pass@example.com/mcp") == "https://***@example.com/mcp"


# ── Discovery and registration (M9.1 & M9.2) ─────────────────────────────────


async def test_discovery_probes_mcp_endpoint_first_then_rfc9728_and_oidc() -> None:
    requested: list[str] = []
    probe_headers: dict[str, str] = {}

    async def mock_fetch(
        method: str,
        url: str,
        headers: dict[str, str],
        body: str | None,
        timeout_s: float,
    ) -> OAuthHttpResponse:
        requested.append(url)
        if url == "https://loam.example.com/mcp" and method == "POST":
            probe_headers.update(headers)
            return OAuthHttpResponse(status=401, headers={}, text="")
        if url == "https://loam.example.com/.well-known/oauth-protected-resource/mcp":
            return OAuthHttpResponse(status=404, headers={}, text="")
        if url == "https://loam.example.com/.well-known/oauth-protected-resource":
            return _json_response(
                {
                    "resource": "https://loam.example.com/mcp",
                    "authorization_servers": ["https://auth.example.com/tenant"],
                    "scopes_supported": ["loam:read", "loam:write"],
                }
            )
        if url == "https://auth.example.com/.well-known/oauth-authorization-server/tenant":
            return OAuthHttpResponse(status=404, headers={}, text="")
        if url == "https://auth.example.com/.well-known/openid-configuration/tenant":
            return _json_response(
                {
                    "issuer": "https://auth.example.com/tenant",
                    "authorization_endpoint": "https://auth.example.com/tenant/authorize",
                    "token_endpoint": "https://auth.example.com/tenant/token",
                    "code_challenge_methods_supported": ["S256"],
                    "client_id_metadata_document_supported": True,
                }
            )
        return OAuthHttpResponse(status=404, headers={}, text="")

    discovered = await discover_oauth_metadata("https://loam.example.com/mcp", fetch_fn=mock_fetch)
    assert "text/event-stream" in probe_headers["Accept"]
    assert probe_headers["MCP-Protocol-Version"] == "2026-07-28"
    assert probe_headers["Mcp-Method"] == "server/discover"
    assert discovered.as_metadata.token_endpoint == "https://auth.example.com/tenant/token"
    assert requested == [
        "https://loam.example.com/mcp",
        "https://loam.example.com/.well-known/oauth-protected-resource/mcp",
        "https://loam.example.com/.well-known/oauth-protected-resource",
        "https://auth.example.com/.well-known/oauth-authorization-server/tenant",
        "https://auth.example.com/.well-known/openid-configuration/tenant",
    ]


async def test_discovery_refuses_cross_origin_redirects_and_oversized_bodies() -> None:
    async def never_fetch(*_args: Any) -> OAuthHttpResponse:
        raise AssertionError("Should not fetch")

    with pytest.raises(OAuthFlowError) as cross_err:
        await discover_oauth_metadata(
            "https://loam.example.com/mcp",
            challenge=BearerChallenge(
                resource_metadata="https://evil.example.com/.well-known/oauth-protected-resource/mcp"
            ),
            fetch_fn=never_fetch,
        )
    assert cross_err.value.code == "OAUTH_METADATA_ORIGIN_MISMATCH"

    async def redirect_fetch(*_args: Any) -> OAuthHttpResponse:
        return OAuthHttpResponse(
            status=302, headers={"Location": "https://evil.example.com/meta"}, text=""
        )

    with pytest.raises(OAuthFlowError) as redir_err:
        await discover_oauth_metadata("https://loam.example.com/mcp", fetch_fn=redirect_fetch)
    assert redir_err.value.code == "OAUTH_REDIRECT_REFUSED"

    async def huge_fetch(*_args: Any) -> OAuthHttpResponse:
        return OAuthHttpResponse(status=200, headers={}, text="x" * 300_000)

    with pytest.raises(OAuthFlowError) as huge_err:
        await discover_oauth_metadata("https://loam.example.com/mcp", fetch_fn=huge_fetch)
    assert huge_err.value.code == "OAUTH_RESPONSE_TOO_LARGE"


def test_resolves_cimd_vs_preregistered_and_enforces_issuer_binding(tmp_path: Path) -> None:
    secret_path = tmp_path / "secret.txt"
    secret_path.write_text("pre-reg-secret\n")
    if sys.platform == "win32":
        restrict_windows_acl(secret_path)
    else:
        os.chmod(secret_path, 0o600)

    cimd_as = AuthorizationServerMetadata(
        issuer="https://auth.example.com",
        authorization_endpoint="https://auth.example.com/authorize",
        token_endpoint="https://auth.example.com/token",
        code_challenge_methods_supported=("S256",),
        client_id_metadata_document_supported=True,
    )
    reg = resolve_client_registration(cimd_as, env={})
    assert reg.client_id == DEFAULT_CLI_CLIENT_METADATA_URL
    assert reg.auth_method == "none"
    assert reg.mode == "cimd"

    with pytest.raises(OAuthFlowError) as cimd_secret_err:
        resolve_client_registration(
            cimd_as,
            client_id="https://afd.dev/oauth/cli-client.json",
            client_secret_file=secret_path,
            env={},
        )
    assert cimd_secret_err.value.code == "OAUTH_CLIENT_AUTH_INVALID"

    no_cimd_as = AuthorizationServerMetadata(
        issuer="https://auth.example.com",
        authorization_endpoint="https://auth.example.com/authorize",
        token_endpoint="https://auth.example.com/token",
        code_challenge_methods_supported=("S256",),
        client_id_metadata_document_supported=False,
    )

    # Confidential client without issuer binding MUST be refused.
    with pytest.raises(OAuthFlowError, match="explicit authorization server issuer"):
        resolve_client_registration(
            no_cimd_as, client_id="my-client", client_secret_file=secret_path, env={}
        )

    # Confidential client bound to a different issuer MUST be refused.
    with pytest.raises(OAuthFlowError, match="bound to"):
        resolve_client_registration(
            no_cimd_as,
            client_id="my-client",
            client_secret_file=secret_path,
            env={OAUTH_ISSUER_ENV: "https://other-issuer.example.com"},
        )

    # Confidential client bound to exact issuer succeeds.
    bound = resolve_client_registration(
        no_cimd_as,
        client_id="my-client",
        client_secret_file=secret_path,
        issuer="https://auth.example.com",
        env={},
    )
    assert bound.client_id == "my-client"
    assert bound.client_secret == "pre-reg-secret"
    assert bound.auth_method == "client_secret_basic"
    assert bound.mode == "pre-registered"
    assert "pre-reg-secret" not in repr(bound)

    with pytest.raises(OAuthFlowError, match="does not support Client ID Metadata Documents"):
        resolve_client_registration(
            no_cimd_as, client_id="https://afd.dev/oauth/cli-client.json", env={}
        )


# ── Loopback callback server (M9.3) ──────────────────────────────────────────


async def test_loopback_callback_validates_state_iss_csp_and_resolves_code() -> None:
    cb = await start_loopback_callback_server(
        expected_state="state-123",
        expected_issuer="https://auth.example.com",
        require_issuer=True,
        timeout_s=5.0,
    )
    try:
        async with httpx.AsyncClient() as client:
            bad_state = await client.get(f"{cb.redirect_uri}?code=evil&state=wrong")
            assert bad_state.status_code == 400
            assert bad_state.headers["content-security-policy"] == "default-src 'none'"
            assert bad_state.headers["cache-control"] == "no-store"
            assert "evil" not in bad_state.text

            not_found = await client.get(f"http://127.0.0.1:{cb.port}/favicon.ico")
            assert not_found.status_code == 404

            good = await client.get(
                f"{cb.redirect_uri}?code=good-code&state=state-123"
                f"&iss={quote('https://auth.example.com', safe='')}"
            )
            assert good.status_code == 200
            assert "good-code" not in good.text
            assert "state-123" not in good.text
            assert await cb.wait_for_code() == "good-code"
    finally:
        await cb.close()


async def test_loopback_callback_rejects_iss_mismatch_before_error_or_code_and_caps_flood() -> None:
    # 1. iss mismatch with code
    cb1 = await start_loopback_callback_server(
        expected_state="st-1",
        expected_issuer="https://auth.example.com",
        require_issuer=True,
        timeout_s=5.0,
    )
    try:
        async with httpx.AsyncClient() as client:
            res = await client.get(
                f"{cb1.redirect_uri}?code=stolen&state=st-1"
                f"&iss={quote('https://evil.example.com', safe='')}"
            )
            assert res.status_code == 400
        with pytest.raises(OAuthFlowError) as err1:
            await cb1.wait_for_code()
        assert err1.value.code == "OAUTH_ISSUER_MISMATCH"
    finally:
        await cb1.close()

    # 2. iss mismatch with error MUST still fail with OAUTH_ISSUER_MISMATCH (RFC 9207)
    cb2 = await start_loopback_callback_server(
        expected_state="st-2",
        expected_issuer="https://auth.example.com",
        require_issuer=True,
        timeout_s=5.0,
    )
    try:
        async with httpx.AsyncClient() as client:
            res = await client.get(
                f"{cb2.redirect_uri}?error=access_denied&state=st-2"
                f"&iss={quote('https://evil.example.com', safe='')}"
            )
            assert res.status_code == 400
        with pytest.raises(OAuthFlowError) as err2:
            await cb2.wait_for_code()
        assert err2.value.code == "OAUTH_ISSUER_MISMATCH"
    finally:
        await cb2.close()

    # 3. missing required iss with error MUST fail with OAUTH_ISSUER_MISMATCH
    cb3 = await start_loopback_callback_server(
        expected_state="st-3",
        expected_issuer="https://auth.example.com",
        require_issuer=True,
        timeout_s=5.0,
    )
    try:
        async with httpx.AsyncClient() as client:
            res = await client.get(f"{cb3.redirect_uri}?error=access_denied&state=st-3")
            assert res.status_code == 400
        with pytest.raises(OAuthFlowError) as err3:
            await cb3.wait_for_code()
        assert err3.value.code == "OAUTH_ISSUER_MISMATCH"
    finally:
        await cb3.close()

    # 4. 10 invalid-state callbacks abort with OAUTH_STATE_MISMATCH
    cb4 = await start_loopback_callback_server(
        expected_state="st-good",
        expected_issuer="https://auth.example.com",
        require_issuer=False,
        timeout_s=5.0,
    )
    try:
        async with httpx.AsyncClient() as client:
            for i in range(10):
                res = await client.get(f"{cb4.redirect_uri}?code=x&state=wrong-{i}")
                assert res.status_code == 400
        with pytest.raises(OAuthFlowError) as err4:
            await cb4.wait_for_code()
        assert err4.value.code == "OAUTH_STATE_MISMATCH"
    finally:
        await cb4.close()


async def test_loopback_callback_handles_405_denied_missing_code_and_cancel() -> None:
    cb_deny = await start_loopback_callback_server(
        expected_state="st-deny",
        expected_issuer="https://auth.example.com",
        require_issuer=False,
        timeout_s=5.0,
    )
    try:
        async with httpx.AsyncClient() as client:
            post_res = await client.post(cb_deny.redirect_uri)
            assert post_res.status_code == 405
            deny_res = await client.get(f"{cb_deny.redirect_uri}?error=access_denied&state=st-deny")
            assert deny_res.status_code == 200
        with pytest.raises(OAuthFlowError) as deny_err:
            await cb_deny.wait_for_code()
        assert deny_err.value.code == "OAUTH_AUTHORIZATION_DENIED"
        assert deny_err.value.oauth_error_code == "access_denied"
    finally:
        await cb_deny.close()

    cb_miss = await start_loopback_callback_server(
        expected_state="st-miss",
        expected_issuer="https://auth.example.com",
        require_issuer=False,
        timeout_s=5.0,
    )
    try:
        async with httpx.AsyncClient() as client:
            miss_res = await client.get(f"{cb_miss.redirect_uri}?state=st-miss")
            assert miss_res.status_code == 400
        with pytest.raises(OAuthFlowError) as miss_err:
            await cb_miss.wait_for_code()
        assert miss_err.value.code == "OAUTH_MISSING_CODE"
    finally:
        await cb_miss.close()

    cancel = asyncio.Event()
    cb_cancel = await start_loopback_callback_server(
        expected_state="st-cancel",
        expected_issuer="https://auth.example.com",
        require_issuer=False,
        timeout_s=5.0,
        cancel_event=cancel,
    )
    try:
        cancel.set()
        with pytest.raises(OAuthFlowError) as cancel_err:
            await cb_cancel.wait_for_code()
        assert cancel_err.value.code == "OAUTH_LOGIN_CANCELLED"
    finally:
        await cb_cancel.close()


# ── Login flow, refresh rotation, concurrency, and sanitization (M9.3–M9.5) ──


async def test_login_with_oauth_closes_listener_before_token_exchange(private_store: Path) -> None:
    captured_params: dict[str, str] = {}
    callback_url_during_exchange = ""

    async def mock_fetch(
        method: str,
        url: str,
        headers: dict[str, str],
        body: str | None,
        timeout_s: float,
    ) -> OAuthHttpResponse:
        if url == "http://127.0.0.1:4444/mcp" and method == "POST":
            return OAuthHttpResponse(status=401, headers={}, text="")
        if url == "http://127.0.0.1:4444/.well-known/oauth-protected-resource/mcp":
            return _json_response(
                {
                    "resource": "http://127.0.0.1:4444/mcp",
                    "authorization_servers": ["http://127.0.0.1:4444/auth"],
                    "scopes_supported": ["todo:read"],
                }
            )
        if url == "http://127.0.0.1:4444/.well-known/oauth-authorization-server/auth":
            return _json_response(
                {
                    "issuer": "http://127.0.0.1:4444/auth",
                    "authorization_endpoint": "http://127.0.0.1:4444/auth/authorize",
                    "token_endpoint": "http://127.0.0.1:4444/auth/token",
                    "code_challenge_methods_supported": ["S256"],
                    "client_id_metadata_document_supported": True,
                    "authorization_response_iss_parameter_supported": True,
                }
            )
        if url == "http://127.0.0.1:4444/auth/token":
            # Loopback listener MUST already be closed before token exchange starts (M9.3).
            async with httpx.AsyncClient() as check_client:
                with pytest.raises(httpx.ConnectError):
                    await check_client.get(callback_url_during_exchange)
            for k, v in parse_qs(body or "").items():
                captured_params[k] = v[0]
            return _json_response(
                {
                    "access_token": "issued-access-token",
                    "token_type": "Bearer",
                    "expires_in": 600,
                    "refresh_token": "issued-refresh-token",
                }
            )
        return OAuthHttpResponse(status=404, headers={}, text="")

    async def simulate_browser(auth_url: str) -> None:
        nonlocal callback_url_during_exchange
        qs = parse_qs(urlsplit(auth_url).query)
        redirect_uri = qs["redirect_uri"][0]
        state = qs["state"][0]
        callback_url_during_exchange = redirect_uri
        assert qs["code_challenge_method"][0] == "S256"
        assert qs["resource"][0] == "http://127.0.0.1:4444/mcp"

        async def _deliver() -> None:
            async with httpx.AsyncClient() as client:
                await client.get(
                    f"{redirect_uri}?code=test-auth-code&state={quote(state, safe='')}"
                    f"&iss={quote('http://127.0.0.1:4444/auth', safe='')}"
                )

        asyncio.create_task(_deliver())

    result = await login_with_oauth(
        "http://127.0.0.1:4444/mcp",
        no_browser=True,
        store_path=private_store,
        fetch_fn=mock_fetch,
        on_authorization_url=simulate_browser,
    )
    assert result.registration_mode == "cimd"
    assert result.summary.has_refresh_token is True
    assert captured_params["grant_type"] == "authorization_code"
    assert captured_params["code"] == "test-auth-code"
    assert captured_params["resource"] == "http://127.0.0.1:4444/mcp"
    assert captured_params.get("code_verifier")
    stored = get_stored_token("http://127.0.0.1:4444/mcp", private_store)
    assert stored is not None and stored.access_token == "issued-access-token"


async def test_refresh_rotation_preservation_revocation_and_secret_sanitization(
    private_store: Path,
) -> None:
    save_stored_token(
        StoredOAuthToken(
            resource="https://loam.example.com/mcp",
            issuer="https://auth.example.com",
            token_endpoint="https://auth.example.com/oauth2/token",
            client_id="cli-client",
            client_auth_method="none",
            access_token="old-access-token",
            refresh_token="rt-super-secret-value",
            expires_at=1020,
            scope="loam:read offline_access",
            updated_at="2026-11-24T00:00:00Z",
        ),
        private_store,
    )

    # 1. Echoed secret in error is sanitized and never leaked.
    assert sanitize_oauth_error_code("invalid_grant") == "invalid_grant"
    assert sanitize_oauth_error_code("echoed-secret", ["echoed-secret"]) == "unknown_error"
    assert sanitize_oauth_error_code("arbitrary\x1b[31m_inj") == "unknown_error"

    async def echo_fetch(*_args: Any) -> OAuthHttpResponse:
        return _json_response({"error": "failed: rt-super-secret-value"}, status=400)

    with pytest.raises(OAuthFlowError) as echo_err:
        await resolve_oauth_bearer_token(
            "https://loam.example.com/mcp",
            store_path=private_store,
            fetch_fn=echo_fetch,
            now=lambda: 1000,
        )
    assert "rt-super-secret-value" not in str(echo_err.value)
    assert echo_err.value.oauth_error_code == "unknown_error"

    # 2. Refresh omitting refresh_token preserves existing refresh_token (RFC 6749 §6).
    async def preserve_fetch(*_args: Any) -> OAuthHttpResponse:
        return _json_response(
            {"access_token": "rotated-access-only", "token_type": "Bearer", "expires_in": 600}
        )

    preserved = await resolve_oauth_bearer_token(
        "https://loam.example.com/mcp",
        store_path=private_store,
        fetch_fn=preserve_fetch,
        now=lambda: 1000,
    )
    assert preserved is not None and preserved.token == "rotated-access-only"
    stored_after_preserve = get_stored_token("https://loam.example.com/mcp", private_store)
    assert (
        stored_after_preserve is not None
        and stored_after_preserve.refresh_token == "rt-super-secret-value"
    )

    # 3. Refresh rotating refresh_token persists the new refresh_token.
    last_body = ""

    async def rotate_fetch(
        _m: str, _u: str, _h: dict[str, str], body: str | None, _t: float
    ) -> OAuthHttpResponse:
        nonlocal last_body
        last_body = body or ""
        return _json_response(
            {
                "access_token": "new-access-token",
                "token_type": "Bearer",
                "expires_in": 600,
                "refresh_token": "rt-2",
            }
        )

    rotated = await resolve_oauth_bearer_token(
        "https://loam.example.com/mcp",
        store_path=private_store,
        fetch_fn=rotate_fetch,
        force_refresh=True,
        now=lambda: 1100,
    )
    assert rotated is not None and rotated.refreshed is True and rotated.token == "new-access-token"
    assert "grant_type=refresh_token" in last_body
    assert "refresh_token=rt-super-secret-value" in last_body
    stored_rotated = get_stored_token("https://loam.example.com/mcp", private_store)
    assert stored_rotated is not None and stored_rotated.refresh_token == "rt-2"

    # 4. Permanent invalid_grant clears the stored entry cleanly.
    async def invalid_grant_fetch(*_args: Any) -> OAuthHttpResponse:
        return _json_response({"error": "invalid_grant"}, status=400)

    with pytest.raises(OAuthFlowError) as revoked_err:
        await resolve_oauth_bearer_token(
            "https://loam.example.com/mcp",
            store_path=private_store,
            fetch_fn=invalid_grant_fetch,
            force_refresh=True,
            now=lambda: 1200,
        )
    assert revoked_err.value.code == "OAUTH_REFRESH_FAILED"
    assert get_stored_token("https://loam.example.com/mcp", private_store) is None


async def test_concurrent_refresh_serializes_and_reuses_rotated_token(private_store: Path) -> None:
    save_stored_token(
        StoredOAuthToken(
            resource="https://race.example.com/mcp",
            issuer="https://auth.example.com",
            token_endpoint="https://auth.example.com/token",
            client_id="cli",
            client_auth_method="none",
            access_token="stale-tok",
            refresh_token="rt-v1",
            expires_at=100,
            updated_at="2026-11-24T00:00:00Z",
        ),
        private_store,
    )

    calls = 0

    async def slow_refresh(*_args: Any) -> OAuthHttpResponse:
        nonlocal calls
        calls += 1
        await asyncio.sleep(0.05)
        return _json_response(
            {
                "access_token": f"fresh-tok-{calls}",
                "token_type": "Bearer",
                "expires_in": 600,
                "refresh_token": f"rt-v{calls + 1}",
            }
        )

    a, b = await asyncio.gather(
        resolve_oauth_bearer_token(
            "https://race.example.com/mcp",
            store_path=private_store,
            fetch_fn=slow_refresh,
            now=lambda: 500,
        ),
        resolve_oauth_bearer_token(
            "https://race.example.com/mcp",
            store_path=private_store,
            fetch_fn=slow_refresh,
            now=lambda: 500,
        ),
    )
    assert calls == 1
    assert a is not None and a.token == "fresh-tok-1"
    assert b is not None and b.token == "fresh-tok-1"


async def test_discovers_prm_via_401_probe_and_supports_client_secret_post(
    private_store: Path,
) -> None:
    async def mock_fetch(
        method: str,
        url: str,
        headers: dict[str, str],
        body: str | None,
        timeout_s: float,
    ) -> OAuthHttpResponse:
        if url == "https://probe.example.com/mcp" and method == "POST":
            return OAuthHttpResponse(
                status=401,
                headers={
                    "WWW-Authenticate": (
                        'Bearer resource_metadata="https://probe.example.com/custom-prm.json", '
                        'scope="loam:read"'
                    )
                },
                text="",
            )
        if url == "https://probe.example.com/custom-prm.json":
            return _json_response(
                {
                    "resource": "https://probe.example.com/mcp",
                    "authorization_servers": ["https://auth.example.com"],
                }
            )
        if url == "https://auth.example.com/.well-known/oauth-authorization-server":
            return _json_response(
                {
                    "issuer": "https://auth.example.com",
                    "authorization_endpoint": "https://auth.example.com/authorize",
                    "token_endpoint": "https://auth.example.com/token",
                    "code_challenge_methods_supported": ["S256"],
                    "token_endpoint_auth_methods_supported": ["client_secret_post"],
                }
            )
        if url == "https://auth.example.com/token":
            qs = parse_qs(body or "")
            assert qs["client_id"] == ["post-client"]
            assert qs["client_secret"] == ["post-secret"]
            return _json_response(
                {"access_token": "post-access-token", "token_type": "Bearer", "expires_in": 60}
            )
        return OAuthHttpResponse(status=404, headers={}, text="")

    discovered = await discover_oauth_metadata("https://probe.example.com/mcp", fetch_fn=mock_fetch)
    assert discovered.challenge is not None and discovered.challenge.scope == "loam:read"

    async def deliver(auth_url: str) -> None:
        qs = parse_qs(urlsplit(auth_url).query)
        redirect_uri = qs["redirect_uri"][0]
        state = qs["state"][0]

        async def _send() -> None:
            async with httpx.AsyncClient() as client:
                await client.get(f"{redirect_uri}?code=post-code&state={quote(state, safe='')}")

        asyncio.create_task(_send())

    result = await login_with_oauth(
        "https://probe.example.com/mcp",
        client_id="post-client",
        client_secret="post-secret",
        issuer="https://auth.example.com",
        no_browser=True,
        store_path=private_store,
        fetch_fn=mock_fetch,
        now=lambda: 2000,
        on_authorization_url=deliver,
    )
    assert result.registration_mode == "pre-registered"
    assert result.summary.client_auth_method == "client_secret_post"

    # Expired token with no refresh token raises OAUTH_TOKEN_EXPIRED.
    with pytest.raises(OAuthFlowError) as exp_err:
        await resolve_oauth_bearer_token(
            "https://probe.example.com/mcp", store_path=private_store, now=lambda: 2100
        )
    assert exp_err.value.code == "OAUTH_TOKEN_EXPIRED"


# ── Security hardening regression tests (B7, B8, B12, IPv6 loopback, oversized callback) ──


def test_explicit_json_null_rejected_in_oauth_validators() -> None:
    from afd.cli.oauth_protocol import (
        validate_authorization_server_metadata,
        validate_protected_resource_metadata,
        validate_token_response,
    )

    for bad_token in (
        {"access_token": "tok", "token_type": "Bearer", "expires_in": None},
        {"access_token": "tok", "token_type": "Bearer", "refresh_token": None},
        {"access_token": "tok", "token_type": "Bearer", "scope": None},
    ):
        with pytest.raises(ValueError):
            validate_token_response(bad_token)

    base_as = {
        "issuer": "https://auth.example.com",
        "authorization_endpoint": "https://auth.example.com/authorize",
        "token_endpoint": "https://auth.example.com/token",
        "code_challenge_methods_supported": ["S256"],
    }
    for key in (
        "response_types_supported",
        "grant_types_supported",
        "token_endpoint_auth_methods_supported",
        "scopes_supported",
        "client_id_metadata_document_supported",
        "authorization_response_iss_parameter_supported",
    ):
        with pytest.raises(ValueError):
            validate_authorization_server_metadata(
                {**base_as, key: None}, "https://auth.example.com", False
            )

    base_prm = {
        "resource": "https://api.example.com/mcp",
        "authorization_servers": ["https://auth.example.com"],
    }
    for key in (
        "scopes_supported",
        "bearer_methods_supported",
        "tls_client_certificate_bound_access_tokens",
        "resource_name",
    ):
        with pytest.raises(ValueError):
            validate_protected_resource_metadata(
                {**base_prm, key: None}, "https://api.example.com/mcp", False
            )


def test_oauth_http_response_repr_hides_secrets() -> None:
    resp = OAuthHttpResponse(
        status=200,
        headers={"authorization": "Bearer super-secret-hdr"},
        text='{"access_token": "super-secret-body-token"}',
    )
    rendered = repr(resp)
    assert "super-secret-hdr" not in rendered
    assert "super-secret-body-token" not in rendered


def test_uncompressed_ipv6_loopback_accepted() -> None:
    from afd.cli.oauth_protocol import is_loopback_host

    assert is_loopback_host("0:0:0:0:0:0:0:1") is True
    assert is_loopback_host("[0:0:0:0:0:0:0:1]") is True
    assert (
        assert_allowed_oauth_url("MCP server URL", "http://[0:0:0:0:0:0:0:1]:8787/mcp", True)
        == "http://[0:0:0:0:0:0:0:1]:8787/mcp"
    )


async def test_loopback_callback_handles_oversized_request_line_cleanly() -> None:
    cb = await start_loopback_callback_server(
        expected_state="st-big",
        expected_issuer="https://auth.example.com",
        require_issuer=False,
        timeout_s=5.0,
    )
    try:
        parsed = urlsplit(cb.redirect_uri)
        reader, writer = await asyncio.open_connection(
            parsed.hostname or "127.0.0.1", parsed.port or 80
        )
        try:
            # Exceed asyncio.StreamReader's default 64 KiB readline limit.
            writer.write(
                b"GET /callback?x=" + (b"a" * 70_000) + b" HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            )
            await writer.drain()
            status_line = await asyncio.wait_for(reader.readline(), timeout=2.0)
            assert b"400" in status_line
        finally:
            writer.close()
            await writer.wait_closed()

        # Listener remains alive and accepts the real callback after the oversized request.
        async with httpx.AsyncClient() as client:
            ok = await client.get(f"{cb.redirect_uri}?code=good-code&state=st-big")
            assert ok.status_code == 200
        assert (await cb.wait_for_code()) == "good-code"
    finally:
        await cb.close()


async def test_default_fetch_enforces_total_wall_clock_timeout() -> None:
    from afd.cli.oauth_client import _fetch_oauth_raw

    async def slow_handler(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            await reader.read(4096)
            writer.write(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n"
            )
            await writer.drain()
            for _ in range(20):
                await asyncio.sleep(0.05)
                writer.write(b"x")
                await writer.drain()
        except Exception:
            pass
        finally:
            writer.close()

    server = await asyncio.start_server(slow_handler, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    try:
        with pytest.raises(OAuthFlowError) as err:
            await _fetch_oauth_raw("GET", f"http://127.0.0.1:{port}/slow", {}, None, timeout_s=0.15)
        assert err.value.code == "OAUTH_NETWORK_ERROR"
    finally:
        server.close()
        await server.wait_closed()
