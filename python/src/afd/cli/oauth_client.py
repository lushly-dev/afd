"""OAuth 2.1 client for the AFD Python CLI (``spec/authorization.md``, M9).

Mirrors ``packages/cli/src/oauth-client.ts``:
- RFC 9728 protected-resource metadata + RFC 8414 / OIDC Discovery 1.0 AS metadata discovery
- Client ID Metadata Document (CIMD) and pre-registered client flows
- Authorization code flow with PKCE (S256), RFC 8707 ``resource``, RFC 9207 ``iss``
  verification, constant-time ``state`` check, and loopback ``127.0.0.1`` callback listener
- Automatic token refresh on expiry with refresh-token rotation and revocation cleanup
"""

from __future__ import annotations

import asyncio
import base64
import inspect
import json
import os
import re
import subprocess
import sys
import time
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal
from urllib.parse import parse_qsl, quote, urlencode, urlsplit, urlunsplit

import httpx

from afd.cli.credentials import redact_secrets, redact_url
from afd.cli.oauth_callback import (
    DEFAULT_LOGIN_TIMEOUT_S,
    MAX_INVALID_CALLBACKS,
    LoopbackCallbackServer,
    start_loopback_callback_server,
)
from afd.cli.oauth_protocol import (
    DEFAULT_CLI_CLIENT_METADATA_URL,
    EXPIRY_SKEW_SECONDS,
    PERMANENT_REFRESH_ERRORS,
    RECOGNIZED_OAUTH_ERRORS,
    AuthorizationServerMetadata,
    BearerChallenge,
    OAuthFlowError,
    ProtectedResourceMetadata,
    TokenAuthMethod,
    ValidatedTokenSet,
    assert_allowed_oauth_url,
    authorization_server_metadata_urls,
    canonical_resource_uri,
    generate_oauth_state,
    generate_pkce_pair,
    is_client_id_metadata_document_url,
    is_loopback_http_url,
    is_token_expiring,
    parse_www_authenticate,
    protected_resource_metadata_urls,
    resolve_requested_scope,
    same_origin,
    sanitize_oauth_error_code,
    select_token_auth_method,
    validate_authorization_server_metadata,
    validate_protected_resource_metadata,
    validate_token_response,
)
from afd.cli.token_store import (
    StoredOAuthToken,
    StoredOAuthTokenSummary,
    delete_stored_token_if_refresh_matches_unlocked,
    get_stored_token,
    get_token_store_path,
    read_secret_file,
    save_stored_token,
    save_stored_token_unlocked,
    with_token_store_lock_async,
)

# Environment variable for a default OAuth client ID (CIMD URL or pre-registered ID).
OAUTH_CLIENT_ID_ENV = "AFD_OAUTH_CLIENT_ID"
# Environment variable for a pre-registered confidential client secret.
OAUTH_CLIENT_SECRET_ENV = "AFD_OAUTH_CLIENT_SECRET"
# Environment variable binding a pre-registered confidential client secret to one exact issuer.
OAUTH_ISSUER_ENV = "AFD_OAUTH_ISSUER"

# Maximum response size accepted from metadata or token endpoints (256 KiB).
MAX_OAUTH_RESPONSE_BYTES = 262_144
# Default HTTP timeout for metadata and token requests (seconds).
DEFAULT_OAUTH_HTTP_TIMEOUT_S = 15.0

_URL_LIKE = re.compile(r"^https?://", re.IGNORECASE)

__all__ = [
    "DEFAULT_LOGIN_TIMEOUT_S",
    "DEFAULT_OAUTH_HTTP_TIMEOUT_S",
    "MAX_INVALID_CALLBACKS",
    "MAX_OAUTH_RESPONSE_BYTES",
    "OAUTH_CLIENT_ID_ENV",
    "OAUTH_CLIENT_SECRET_ENV",
    "OAUTH_ISSUER_ENV",
    "PERMANENT_REFRESH_ERRORS",
    "RECOGNIZED_OAUTH_ERRORS",
    "ClientRegistration",
    "DiscoveredOAuthMetadata",
    "LoopbackCallbackServer",
    "OAuthFetchFn",
    "OAuthFlowError",
    "OAuthHttpResponse",
    "OAuthLoginResult",
    "ResolvedOAuthToken",
    "discover_oauth_metadata",
    "exchange_authorization_code",
    "login_with_oauth",
    "open_browser",
    "refresh_access_token",
    "resolve_client_registration",
    "resolve_client_secret",
    "resolve_oauth_bearer_token",
    "sanitize_oauth_error_code",
    "start_loopback_callback_server",
]


@dataclass(frozen=True)
class OAuthHttpResponse:
    """Minimal HTTP response returned by :data:`OAuthFetchFn`."""

    status: int
    headers: Mapping[str, str] = field(repr=False)
    text: str = field(repr=False)


OAuthFetchFn = Callable[
    [str, str, dict[str, str], str | None, float],
    Awaitable[OAuthHttpResponse],
]


@dataclass(frozen=True)
class DiscoveredOAuthMetadata:
    """Validated protected-resource and authorization-server metadata for an MCP server."""

    resource: str
    allow_loopback_http: bool
    resource_metadata: ProtectedResourceMetadata
    as_metadata: AuthorizationServerMetadata
    challenge: BearerChallenge | None = None


@dataclass(frozen=True)
class ClientRegistration:
    """Resolved OAuth client identity and token-endpoint authentication method."""

    client_id: str
    auth_method: TokenAuthMethod
    mode: Literal["cimd", "pre-registered"]
    client_secret: str | None = None

    def __repr__(self) -> str:
        return (
            f"ClientRegistration(client_id={self.client_id!r}, auth_method={self.auth_method!r}, "
            f"mode={self.mode!r}, "
            f"client_secret={'[redacted]' if self.client_secret is not None else None!r})"
        )


@dataclass(frozen=True)
class OAuthLoginResult:
    """Outcome of a completed :func:`login_with_oauth` flow."""

    summary: StoredOAuthTokenSummary
    registration_mode: Literal["cimd", "pre-registered"]
    browser_opened: bool


@dataclass(frozen=True)
class ResolvedOAuthToken:
    """A ready-to-send OAuth bearer token resolved from the separate token store."""

    token: str
    entry: StoredOAuthToken
    refreshed: bool

    def __repr__(self) -> str:
        return (
            f"ResolvedOAuthToken(token='[redacted]', entry={self.entry!r}, "
            f"refreshed={self.refreshed!r})"
        )


def _get_header(headers: Mapping[str, str], name: str) -> str | None:
    target = name.lower()
    for key, value in headers.items():
        if key.lower() == target:
            return value
    return None


async def _default_fetch(
    method: str,
    url: str,
    headers: dict[str, str],
    body: str | None,
    timeout_s: float,
) -> OAuthHttpResponse:
    async with (
        asyncio.timeout(timeout_s),
        httpx.AsyncClient(follow_redirects=False, timeout=timeout_s) as client,
        client.stream(
            method,
            url,
            headers=headers,
            content=body.encode("utf-8") if body is not None else None,
        ) as response,
    ):
        if 300 <= response.status_code < 400:
            raise OAuthFlowError(
                "OAUTH_REDIRECT_REFUSED",
                f"Refused HTTP {response.status_code} redirect from {redact_url(url)}.",
                "OAuth metadata and token endpoints must answer directly without redirecting.",
            )
        content_length = response.headers.get("content-length")
        if content_length is not None:
            try:
                parsed_len = int(content_length)
            except ValueError:
                parsed_len = -1
            if parsed_len > MAX_OAUTH_RESPONSE_BYTES:
                raise OAuthFlowError(
                    "OAUTH_RESPONSE_TOO_LARGE",
                    f"OAuth endpoint response exceeded the {MAX_OAUTH_RESPONSE_BYTES}-byte limit.",
                    "Verify the server URL and authorization server configuration.",
                )

        chunks: list[bytes] = []
        total = 0
        async for chunk in response.aiter_bytes():
            if not chunk:
                continue
            total += len(chunk)
            if total > MAX_OAUTH_RESPONSE_BYTES:
                raise OAuthFlowError(
                    "OAUTH_RESPONSE_TOO_LARGE",
                    f"OAuth endpoint response exceeded the {MAX_OAUTH_RESPONSE_BYTES}-byte limit.",
                    "Verify the server URL and authorization server configuration.",
                )
            chunks.append(chunk)
        text = b"".join(chunks).decode("utf-8", errors="replace")
        return OAuthHttpResponse(
            status=response.status_code,
            headers=dict(response.headers.items()),
            text=text,
        )


async def _fetch_oauth_raw(
    method: str,
    url: str,
    headers: dict[str, str],
    body: str | None = None,
    *,
    fetch_fn: OAuthFetchFn | None = None,
    timeout_s: float = DEFAULT_OAUTH_HTTP_TIMEOUT_S,
    secrets_list: Sequence[str | None] = (),
) -> OAuthHttpResponse:
    runner = fetch_fn or _default_fetch
    try:
        res = await runner(method, url, headers, body, timeout_s)
    except OAuthFlowError:
        raise
    except Exception as exc:
        reason = redact_secrets(str(exc), secrets_list)
        raise OAuthFlowError(
            "OAUTH_NETWORK_ERROR",
            f"OAuth request to {redact_url(url)} failed: {reason}",
            "Check network connectivity and the server URL.",
        ) from exc

    if 300 <= res.status < 400:
        raise OAuthFlowError(
            "OAUTH_REDIRECT_REFUSED",
            f"Refused HTTP {res.status} redirect from {redact_url(url)}.",
            "OAuth metadata and token endpoints must answer directly without redirecting.",
        )
    if len(res.text.encode("utf-8")) > MAX_OAUTH_RESPONSE_BYTES:
        raise OAuthFlowError(
            "OAUTH_RESPONSE_TOO_LARGE",
            f"OAuth endpoint response exceeded the {MAX_OAUTH_RESPONSE_BYTES}-byte limit.",
            "Verify the server URL and authorization server configuration.",
        )
    return res


async def discover_oauth_metadata(
    server_url: str,
    *,
    issuer: str | None = None,
    challenge: BearerChallenge | None = None,
    fetch_fn: OAuthFetchFn | None = None,
    timeout_s: float = DEFAULT_OAUTH_HTTP_TIMEOUT_S,
) -> DiscoveredOAuthMetadata:
    """Discover RFC 9728 protected-resource and RFC 8414 / OIDC AS metadata (M9.1)."""
    try:
        resource = canonical_resource_uri(server_url)
        allow_loopback_http = is_loopback_http_url(resource)
        assert_allowed_oauth_url("MCP server URL", resource, allow_loopback_http)
    except ValueError as exc:
        raise OAuthFlowError(
            "OAUTH_INVALID_URL",
            str(exc),
            "Use an https:// MCP server URL (or http:// on loopback 127.0.0.1 / localhost / [::1]).",
        ) from exc

    active_challenge = challenge

    # Probe the MCP endpoint first with a valid Streamable HTTP request to capture any
    # authoritative 401 WWW-Authenticate challenge (`resource_metadata` and `scope`).
    if active_challenge is None:
        try:
            probe = await _fetch_oauth_raw(
                "POST",
                resource,
                {
                    "Accept": "application/json, text/event-stream",
                    "Content-Type": "application/json",
                    "MCP-Protocol-Version": "2026-07-28",
                    "Mcp-Method": "server/discover",
                    "Cache-Control": "no-store",
                },
                json.dumps(
                    {"jsonrpc": "2.0", "id": 1, "method": "server/discover", "params": {}},
                    separators=(",", ":"),
                ),
                fetch_fn=fetch_fn,
                timeout_s=timeout_s,
            )
            if probe.status == 401:
                parsed_challenge = parse_www_authenticate(
                    _get_header(probe.headers, "www-authenticate")
                )
                if parsed_challenge is not None:
                    active_challenge = parsed_challenge
        except OAuthFlowError as exc:
            if exc.code in ("OAUTH_REDIRECT_REFUSED", "OAUTH_RESPONSE_TOO_LARGE"):
                raise

    prm_candidates: list[str] = []
    if active_challenge is not None and active_challenge.resource_metadata is not None:
        rm_url = active_challenge.resource_metadata
        try:
            assert_allowed_oauth_url("resource_metadata URL", rm_url, allow_loopback_http)
        except ValueError as exc:
            raise OAuthFlowError(
                "OAUTH_METADATA_INVALID",
                str(exc),
                "Protected-resource metadata URL must use https:// "
                "(or loopback http:// for a loopback MCP server).",
            ) from exc
        if not same_origin(resource, rm_url):
            raise OAuthFlowError(
                "OAUTH_METADATA_ORIGIN_MISMATCH",
                f"Refused cross-origin resource_metadata URL {redact_url(rm_url)}.",
                "Protected-resource metadata must be served from the same origin as the MCP server.",
            )
        prm_candidates.append(rm_url)

    for well_known in protected_resource_metadata_urls(resource):
        if well_known not in prm_candidates:
            prm_candidates.append(well_known)

    prm_raw: Any = None
    prm_found = False
    for candidate in prm_candidates:
        res = await _fetch_oauth_raw(
            "GET",
            candidate,
            {"Accept": "application/json", "Cache-Control": "no-store"},
            fetch_fn=fetch_fn,
            timeout_s=timeout_s,
        )
        if res.status == 404:
            continue
        if res.status != 200:
            raise OAuthFlowError(
                "OAUTH_DISCOVERY_FAILED",
                f"Protected-resource metadata endpoint {redact_url(candidate)} returned HTTP {res.status}.",
                "Verify that the server publishes RFC 9728 metadata.",
            )
        try:
            prm_raw = json.loads(res.text)
        except json.JSONDecodeError as exc:
            raise OAuthFlowError(
                "OAUTH_DISCOVERY_FAILED",
                f"Protected-resource metadata at {redact_url(candidate)} is not valid JSON.",
                "Verify the server RFC 9728 metadata response.",
            ) from exc
        prm_found = True
        break

    if not prm_found:
        raise OAuthFlowError(
            "OAUTH_DISCOVERY_FAILED",
            f"No RFC 9728 protected-resource metadata found for {redact_url(resource)}.",
            "Confirm the server supports MCP OAuth 2.1 authorization, "
            "or authenticate with --header / AFD_HEADERS.",
        )

    try:
        resource_metadata = validate_protected_resource_metadata(
            prm_raw, resource, allow_loopback_http
        )
    except ValueError as exc:
        raise OAuthFlowError(
            "OAUTH_METADATA_INVALID",
            str(exc),
            "Verify that the server protected-resource metadata conforms to RFC 9728 and MCP 2026-07-28.",
        ) from exc

    selected_issuer = issuer if issuer is not None else resource_metadata.authorization_servers[0]
    if issuer is not None and issuer not in resource_metadata.authorization_servers:
        raise OAuthFlowError(
            "OAUTH_ISSUER_NOT_LISTED",
            f"Issuer {redact_url(issuer)} is not listed in the server's authorization_servers.",
            "Choose one of the issuers advertised by the server protected-resource metadata.",
        )

    as_candidates = authorization_server_metadata_urls(selected_issuer)
    as_raw: Any = None
    as_found = False
    for candidate in as_candidates:
        res = await _fetch_oauth_raw(
            "GET",
            candidate,
            {"Accept": "application/json", "Cache-Control": "no-store"},
            fetch_fn=fetch_fn,
            timeout_s=timeout_s,
        )
        if res.status == 404:
            continue
        if res.status != 200:
            raise OAuthFlowError(
                "OAUTH_DISCOVERY_FAILED",
                f"Authorization-server metadata endpoint {redact_url(candidate)} returned HTTP {res.status}.",
                "Verify that the authorization server publishes RFC 8414 or OpenID Connect Discovery metadata.",
            )
        try:
            as_raw = json.loads(res.text)
        except json.JSONDecodeError as exc:
            raise OAuthFlowError(
                "OAUTH_DISCOVERY_FAILED",
                f"Authorization-server metadata at {redact_url(candidate)} is not valid JSON.",
                "Verify the authorization server metadata response.",
            ) from exc
        as_found = True
        break

    if not as_found:
        raise OAuthFlowError(
            "OAUTH_DISCOVERY_FAILED",
            f"No RFC 8414 or OpenID Connect metadata found for issuer {redact_url(selected_issuer)}.",
            "Confirm the authorization server publishes well-known metadata.",
        )

    try:
        as_metadata = validate_authorization_server_metadata(
            as_raw, selected_issuer, allow_loopback_http
        )
    except ValueError as exc:
        raise OAuthFlowError(
            "OAUTH_METADATA_INVALID",
            str(exc),
            "Verify that the authorization server metadata conforms to RFC 8414 and supports PKCE S256.",
        ) from exc

    return DiscoveredOAuthMetadata(
        resource=resource,
        allow_loopback_http=allow_loopback_http,
        resource_metadata=resource_metadata,
        as_metadata=as_metadata,
        challenge=active_challenge,
    )


def resolve_client_secret(
    *,
    client_secret: str | None = None,
    client_secret_file: Path | str | None = None,
    env: Mapping[str, str] | None = None,
) -> str | None:
    """Resolve client secret from explicit option, ``--client-secret-file``, or ``AFD_OAUTH_CLIENT_SECRET``."""
    if client_secret:
        return client_secret
    if client_secret_file is not None:
        return read_secret_file(client_secret_file)
    source_env = os.environ if env is None else env
    env_secret = source_env.get(OAUTH_CLIENT_SECRET_ENV)
    return env_secret if env_secret else None


def _pick_token_auth_method(
    has_client_secret: bool,
    supported: Sequence[str] | None,
) -> TokenAuthMethod:
    try:
        return select_token_auth_method(has_client_secret, supported)
    except ValueError as exc:
        raise OAuthFlowError(
            "OAUTH_CLIENT_AUTH_INVALID",
            str(exc),
            (
                "Check that the authorization server supports client_secret_basic or client_secret_post."
                if has_client_secret
                else "Pass a pre-registered --client-id and secret if the server does not allow public clients."
            ),
        ) from exc


def _assert_confidential_issuer_binding(
    actual_issuer: str,
    *,
    issuer: str | None = None,
    env: Mapping[str, str] | None = None,
) -> None:
    source_env = os.environ if env is None else env
    bound_issuer = issuer if issuer else source_env.get(OAUTH_ISSUER_ENV)
    if not bound_issuer:
        raise OAuthFlowError(
            "OAUTH_ISSUER_BINDING_REQUIRED",
            "A confidential client secret must be bound to an explicit authorization server issuer.",
            f'Pass --issuer "{actual_issuer}" or set {OAUTH_ISSUER_ENV}="{actual_issuer}" '
            "so the secret is never sent to a different authorization server.",
        )
    if bound_issuer != actual_issuer:
        raise OAuthFlowError(
            "OAUTH_ISSUER_MISMATCH",
            f"Refused to send confidential client secret to {redact_url(actual_issuer)}: "
            f"secret is bound to {redact_url(bound_issuer)}.",
            f"Verify the server's authorization_servers or update --issuer / {OAUTH_ISSUER_ENV}.",
        )


def resolve_client_registration(
    as_metadata: AuthorizationServerMetadata,
    *,
    client_id: str | None = None,
    client_secret: str | None = None,
    client_secret_file: Path | str | None = None,
    issuer: str | None = None,
    env: Mapping[str, str] | None = None,
) -> ClientRegistration:
    """Resolve client registration: Client ID Metadata Document (CIMD) or pre-registered client (M9.2)."""
    source_env = os.environ if env is None else env
    explicit_client_id = client_id if client_id else source_env.get(OAUTH_CLIENT_ID_ENV)
    resolved_secret = resolve_client_secret(
        client_secret=client_secret,
        client_secret_file=client_secret_file,
        env=source_env,
    )

    if explicit_client_id:
        if _URL_LIKE.match(explicit_client_id):
            if not is_client_id_metadata_document_url(explicit_client_id):
                raise OAuthFlowError(
                    "OAUTH_CLIENT_ID_INVALID",
                    f"Invalid Client ID Metadata Document URL: {redact_url(explicit_client_id)}.",
                    "A CIMD client_id must be an HTTPS URL with a non-empty path and no "
                    "userinfo, query, fragment or dot segments.",
                )
            if as_metadata.client_id_metadata_document_supported is False:
                raise OAuthFlowError(
                    "OAUTH_CIMD_UNSUPPORTED",
                    "This authorization server does not support Client ID Metadata Documents.",
                    "Pass a pre-registered client ID with --client-id <id> or AFD_OAUTH_CLIENT_ID.",
                )
            if resolved_secret is not None:
                raise OAuthFlowError(
                    "OAUTH_CLIENT_AUTH_INVALID",
                    "A Client ID Metadata Document client is public and cannot be combined with a client secret.",
                    "Unset AFD_OAUTH_CLIENT_SECRET / omit --client-secret-file, or use a pre-registered client ID.",
                )
            return ClientRegistration(
                client_id=explicit_client_id,
                auth_method=_pick_token_auth_method(
                    False, as_metadata.token_endpoint_auth_methods_supported
                ),
                mode="cimd",
            )

        if resolved_secret is not None:
            _assert_confidential_issuer_binding(as_metadata.issuer, issuer=issuer, env=source_env)
        auth_method = _pick_token_auth_method(
            resolved_secret is not None, as_metadata.token_endpoint_auth_methods_supported
        )
        return ClientRegistration(
            client_id=explicit_client_id,
            client_secret=resolved_secret,
            auth_method=auth_method,
            mode="pre-registered",
        )

    if as_metadata.client_id_metadata_document_supported is True:
        if resolved_secret is not None:
            raise OAuthFlowError(
                "OAUTH_CLIENT_AUTH_INVALID",
                "A client secret was supplied without --client-id or AFD_OAUTH_CLIENT_ID.",
                "Provide the pre-registered --client-id that owns the secret.",
            )
        return ClientRegistration(
            client_id=DEFAULT_CLI_CLIENT_METADATA_URL,
            auth_method=_pick_token_auth_method(
                False, as_metadata.token_endpoint_auth_methods_supported
            ),
            mode="cimd",
        )

    raise OAuthFlowError(
        "OAUTH_CLIENT_ID_REQUIRED",
        "No OAuth client ID is configured and the authorization server does not advertise "
        "Client ID Metadata Document support.",
        f"Pass --client-id <id> (or set {OAUTH_CLIENT_ID_ENV}) with a pre-registered client ID "
        "or CIMD HTTPS URL.",
    )


def _build_token_request_headers_and_body(
    params: dict[str, str],
    *,
    client_id: str,
    client_secret: str | None,
    auth_method: TokenAuthMethod,
) -> tuple[dict[str, str], str]:
    form = dict(params)
    headers: dict[str, str] = {
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json",
        "Cache-Control": "no-store",
    }
    if auth_method == "client_secret_basic":
        if not client_secret:
            raise OAuthFlowError(
                "OAUTH_CLIENT_SECRET_REQUIRED",
                "This OAuth client requires a client secret for token requests.",
                f"Set {OAUTH_CLIENT_SECRET_ENV} or pass --client-secret-file <path>.",
            )
        # RFC 6749 §2.3.1: URL-encode client_id and client_secret before base64.
        pair = f"{quote(client_id, safe='')}:{quote(client_secret, safe='')}"
        encoded = base64.b64encode(pair.encode("utf-8")).decode("ascii")
        headers["Authorization"] = f"Basic {encoded}"
    elif auth_method == "client_secret_post":
        if not client_secret:
            raise OAuthFlowError(
                "OAUTH_CLIENT_SECRET_REQUIRED",
                "This OAuth client requires a client secret for token requests.",
                f"Set {OAUTH_CLIENT_SECRET_ENV} or pass --client-secret-file <path>.",
            )
        form["client_id"] = client_id
        form["client_secret"] = client_secret
    else:
        form["client_id"] = client_id
    return headers, urlencode(form)


async def _post_token_request(
    token_endpoint: str,
    params: dict[str, str],
    *,
    client_id: str,
    client_secret: str | None,
    auth_method: TokenAuthMethod,
    fetch_fn: OAuthFetchFn | None = None,
    timeout_s: float = DEFAULT_OAUTH_HTTP_TIMEOUT_S,
    now: Callable[[], int] | None = None,
    extra_secrets: Sequence[str | None] = (),
) -> ValidatedTokenSet:
    headers, body = _build_token_request_headers_and_body(
        params,
        client_id=client_id,
        client_secret=client_secret,
        auth_method=auth_method,
    )
    secrets_list: list[str | None] = [
        client_secret,
        params.get("code"),
        params.get("code_verifier"),
        params.get("refresh_token"),
        *extra_secrets,
    ]
    res = await _fetch_oauth_raw(
        "POST",
        token_endpoint,
        headers,
        body,
        fetch_fn=fetch_fn,
        timeout_s=timeout_s,
        secrets_list=secrets_list,
    )

    try:
        parsed = json.loads(res.text)
    except json.JSONDecodeError as exc:
        if res.status != 200:
            raise OAuthFlowError(
                "OAUTH_TOKEN_ERROR",
                f"Token endpoint returned HTTP {res.status}.",
                'Verify client registration and retry "afd auth login".',
            ) from exc
        raise OAuthFlowError(
            "OAUTH_TOKEN_INVALID",
            "Token endpoint returned non-JSON body.",
            "Verify the authorization server token endpoint.",
        ) from exc

    if res.status != 200:
        record = parsed if isinstance(parsed, dict) else {}
        raw_err = record.get("error")
        has_err = isinstance(raw_err, str) and len(raw_err.strip()) > 0
        oauth_error = sanitize_oauth_error_code(raw_err, secrets_list) if has_err else None
        message = (
            f'Token endpoint refused request with "{oauth_error}" (HTTP {res.status}).'
            if oauth_error
            else f"Token endpoint returned HTTP {res.status}."
        )
        raise OAuthFlowError(
            "OAUTH_TOKEN_ERROR",
            message,
            'Run "afd auth login" to obtain a new token.',
            oauth_error_code=oauth_error,
        )

    now_s = now() if now is not None else int(time.time())
    try:
        return validate_token_response(parsed, now_s)
    except ValueError as exc:
        raise OAuthFlowError(
            "OAUTH_TOKEN_INVALID",
            redact_secrets(str(exc), secrets_list),
            "Verify the authorization server issues OAuth 2.1 Bearer tokens.",
        ) from exc


async def exchange_authorization_code(
    *,
    token_endpoint: str,
    code: str,
    redirect_uri: str,
    code_verifier: str,
    resource: str,
    client_id: str,
    client_secret: str | None = None,
    auth_method: TokenAuthMethod = "none",
    fetch_fn: OAuthFetchFn | None = None,
    timeout_s: float = DEFAULT_OAUTH_HTTP_TIMEOUT_S,
    now: Callable[[], int] | None = None,
) -> ValidatedTokenSet:
    """Exchange an authorization code for access (and optional refresh) tokens (M9.3)."""
    return await _post_token_request(
        token_endpoint,
        {
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": redirect_uri,
            "code_verifier": code_verifier,
            "resource": resource,
        },
        client_id=client_id,
        client_secret=client_secret,
        auth_method=auth_method,
        fetch_fn=fetch_fn,
        timeout_s=timeout_s,
        now=now,
    )


async def refresh_access_token(
    *,
    token_endpoint: str,
    refresh_token: str,
    resource: str,
    client_id: str,
    client_secret: str | None = None,
    auth_method: TokenAuthMethod = "none",
    fetch_fn: OAuthFetchFn | None = None,
    timeout_s: float = DEFAULT_OAUTH_HTTP_TIMEOUT_S,
    now: Callable[[], int] | None = None,
) -> ValidatedTokenSet:
    """Refresh an access token using a stored refresh token (M9.4)."""
    return await _post_token_request(
        token_endpoint,
        {
            "grant_type": "refresh_token",
            "refresh_token": refresh_token,
            "resource": resource,
        },
        client_id=client_id,
        client_secret=client_secret,
        auth_method=auth_method,
        fetch_fn=fetch_fn,
        timeout_s=timeout_s,
        now=now,
    )


async def open_browser(url: str) -> bool:
    """Open ``url`` in the system browser without shell interpolation.

    Returns ``False`` if launching fails; callers always print the URL as a fallback.
    """
    parsed = urlsplit(url)
    if parsed.scheme.lower() not in ("https", "http"):
        return False

    env = dict(os.environ)
    if sys.platform == "darwin":
        cmd = ["open", url]
    elif sys.platform == "win32":
        root = os.environ.get("SYSTEMROOT")
        ps = (
            str(Path(root) / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe")
            if root
            else "powershell.exe"
        )
        cmd = [
            ps,
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Start-Process -FilePath $env:AFD_OPEN_URL",
        ]
        env["AFD_OPEN_URL"] = url
    else:
        cmd = ["xdg-open", url]

    try:
        kwargs: dict[str, Any] = {
            "stdin": subprocess.DEVNULL,
            "stdout": subprocess.DEVNULL,
            "stderr": subprocess.DEVNULL,
            "env": env,
        }
        if sys.platform == "win32":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        proc = await asyncio.create_subprocess_exec(*cmd, **kwargs)
        try:
            rc = await asyncio.wait_for(proc.wait(), timeout=10.0)
            return rc == 0
        except TimeoutError:
            return True  # Browser launcher stayed running (e.g., xdg-open)
    except OSError:
        return False


def _build_authorization_url(endpoint: str, params: dict[str, str]) -> str:
    parsed = urlsplit(endpoint)
    existing = dict(parse_qsl(parsed.query, keep_blank_values=True))
    existing.update(params)
    return urlunsplit(
        (parsed.scheme, parsed.netloc, parsed.path, urlencode(existing), parsed.fragment)
    )


async def login_with_oauth(
    server_url: str,
    *,
    client_id: str | None = None,
    client_secret: str | None = None,
    client_secret_file: Path | str | None = None,
    scope: str | None = None,
    issuer: str | None = None,
    challenge: BearerChallenge | None = None,
    offline: bool = True,
    redirect_port: int | None = None,
    no_browser: bool = False,
    timeout_s: float = DEFAULT_OAUTH_HTTP_TIMEOUT_S,
    login_timeout_s: float = DEFAULT_LOGIN_TIMEOUT_S,
    store_path: Path | str | None = None,
    fetch_fn: OAuthFetchFn | None = None,
    env: Mapping[str, str] | None = None,
    now: Callable[[], int] | None = None,
    cancel_event: asyncio.Event | None = None,
    on_authorization_url: Callable[[str], Any] | None = None,
    open_url: Callable[[str], Awaitable[bool]] | None = None,
) -> OAuthLoginResult:
    """Run the full OAuth 2.1 authorization code + PKCE (S256) login flow and persist tokens (M9)."""
    discovery = await discover_oauth_metadata(
        server_url,
        issuer=issuer,
        challenge=challenge,
        fetch_fn=fetch_fn,
        timeout_s=timeout_s,
    )
    registration = resolve_client_registration(
        discovery.as_metadata,
        client_id=client_id,
        client_secret=client_secret,
        client_secret_file=client_secret_file,
        issuer=issuer,
        env=env,
    )

    pkce = generate_pkce_pair()
    state = generate_oauth_state()

    try:
        requested_scope = resolve_requested_scope(
            explicit_scope=scope,
            challenge_scope=discovery.challenge.scope if discovery.challenge else None,
            resource_scopes=discovery.resource_metadata.scopes_supported,
            as_scopes=discovery.as_metadata.scopes_supported,
            offline=offline,
        )
    except ValueError as exc:
        raise OAuthFlowError(
            "OAUTH_INVALID_SCOPE",
            str(exc),
            "Pass space-separated RFC 6749 scope tokens with --scope.",
        ) from exc

    callback_server = await start_loopback_callback_server(
        port=0 if redirect_port is None else redirect_port,
        expected_state=state,
        expected_issuer=discovery.as_metadata.issuer,
        require_issuer=discovery.as_metadata.authorization_response_iss_parameter_supported is True,
        timeout_s=login_timeout_s,
        cancel_event=cancel_event,
    )

    redirect_uri = callback_server.redirect_uri
    browser_opened = False
    try:
        auth_params: dict[str, str] = {
            "response_type": "code",
            "client_id": registration.client_id,
            "redirect_uri": redirect_uri,
            "code_challenge": pkce.challenge,
            "code_challenge_method": pkce.method,
            "state": state,
            "resource": discovery.resource,
        }
        if requested_scope:
            auth_params["scope"] = requested_scope

        auth_url = _build_authorization_url(
            discovery.as_metadata.authorization_endpoint, auth_params
        )
        if on_authorization_url is not None:
            maybe_coro = on_authorization_url(auth_url)
            if inspect.isawaitable(maybe_coro):
                await maybe_coro

        if not no_browser:
            opener = open_url or open_browser
            try:
                browser_opened = bool(await opener(auth_url))
            except Exception:
                browser_opened = False

        code = await callback_server.wait_for_code()
    finally:
        # Close loopback listener immediately after receiving the callback (M9.3), before token exchange.
        await callback_server.close()

    token_set = await exchange_authorization_code(
        token_endpoint=discovery.as_metadata.token_endpoint,
        code=code,
        redirect_uri=redirect_uri,
        code_verifier=pkce.verifier,
        resource=discovery.resource,
        client_id=registration.client_id,
        client_secret=registration.client_secret,
        auth_method=registration.auth_method,
        fetch_fn=fetch_fn,
        timeout_s=timeout_s,
        now=now,
    )

    updated_at = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    final_scope = token_set.scope if token_set.scope is not None else requested_scope
    entry = StoredOAuthToken(
        resource=discovery.resource,
        issuer=discovery.as_metadata.issuer,
        token_endpoint=discovery.as_metadata.token_endpoint,
        client_id=registration.client_id,
        client_auth_method=registration.auth_method,
        access_token=token_set.access_token,
        refresh_token=token_set.refresh_token,
        expires_at=token_set.expires_at,
        scope=final_scope,
        updated_at=updated_at,
    )
    save_stored_token(entry, store_path if store_path is not None else get_token_store_path())

    return OAuthLoginResult(
        summary=entry.to_summary(),
        registration_mode=registration.mode,
        browser_opened=browser_opened,
    )


async def resolve_oauth_bearer_token(
    server_url: str,
    *,
    store_path: Path | str | None = None,
    fetch_fn: OAuthFetchFn | None = None,
    timeout_s: float = DEFAULT_OAUTH_HTTP_TIMEOUT_S,
    force_refresh: bool = False,
    client_secret: str | None = None,
    client_secret_file: Path | str | None = None,
    issuer: str | None = None,
    env: Mapping[str, str] | None = None,
    now: Callable[[], int] | None = None,
    skew_seconds: int = EXPIRY_SKEW_SECONDS,
) -> ResolvedOAuthToken | None:
    """Return a valid Bearer token for ``server_url`` from the separate token store (M9.4).

    Automatically refreshes when expired/expiring or when ``force_refresh=True``.
    Serializes refresh across processes via the store lockfile, reuses a token already
    rotated by another process, enforces issuer binding for confidential clients, and
    conditionally clears permanent refresh failures only when the stored refresh token
    still matches.

    Returns ``None`` when no OAuth token is stored for ``server_url``.
    """
    resolved_store = Path(store_path) if store_path is not None else get_token_store_path()
    initial_entry = get_stored_token(server_url, resolved_store)
    if initial_entry is None:
        return None

    now_fn = now or (lambda: int(time.time()))
    initial_now = now_fn()

    if not force_refresh and not is_token_expiring(
        initial_entry.expires_at, initial_now, skew_seconds
    ):
        return ResolvedOAuthToken(
            token=initial_entry.access_token, entry=initial_entry, refreshed=False
        )

    async def _refresh_locked() -> ResolvedOAuthToken | None:
        entry = get_stored_token(server_url, resolved_store)
        if entry is None:
            return None

        now_seconds = now_fn()
        # If another process already rotated this token while we waited for the lock, reuse it.
        if entry.access_token != initial_entry.access_token and not is_token_expiring(
            entry.expires_at, now_seconds, skew_seconds
        ):
            return ResolvedOAuthToken(token=entry.access_token, entry=entry, refreshed=True)

        if not force_refresh and not is_token_expiring(entry.expires_at, now_seconds, skew_seconds):
            return ResolvedOAuthToken(token=entry.access_token, entry=entry, refreshed=False)

        if not entry.refresh_token:
            raise OAuthFlowError(
                "OAUTH_TOKEN_EXPIRED",
                f"Stored OAuth token for {redact_url(entry.resource)} has expired and has no refresh token.",
                f'Run "afd auth login {redact_url(entry.resource)}" to sign in again.',
            )

        try:
            allow_loopback_http = is_loopback_http_url(entry.resource)
            assert_allowed_oauth_url(
                "token_endpoint", entry.token_endpoint, allow_loopback_http, allow_query=False
            )
        except ValueError as exc:
            raise OAuthFlowError(
                "OAUTH_INVALID_URL",
                str(exc),
                f'Re-authenticate with "afd auth login {redact_url(entry.resource)}".',
            ) from exc

        resolved_secret: str | None = None
        if entry.client_auth_method != "none":
            _assert_confidential_issuer_binding(entry.issuer, issuer=issuer, env=env)
            resolved_secret = resolve_client_secret(
                client_secret=client_secret,
                client_secret_file=client_secret_file,
                env=env,
            )

        try:
            refreshed = await refresh_access_token(
                token_endpoint=entry.token_endpoint,
                refresh_token=entry.refresh_token,
                resource=entry.resource,
                client_id=entry.client_id,
                client_secret=resolved_secret,
                auth_method=entry.client_auth_method,
                fetch_fn=fetch_fn,
                timeout_s=timeout_s,
                now=lambda: now_seconds,
            )

            updated = StoredOAuthToken(
                resource=entry.resource,
                issuer=entry.issuer,
                token_endpoint=entry.token_endpoint,
                client_id=entry.client_id,
                client_auth_method=entry.client_auth_method,
                access_token=refreshed.access_token,
                # Preserve previous refresh token if the AS did not rotate it (RFC 6749 §6).
                refresh_token=refreshed.refresh_token or entry.refresh_token,
                expires_at=refreshed.expires_at,
                scope=refreshed.scope if refreshed.scope is not None else entry.scope,
                updated_at=datetime.now(UTC).isoformat().replace("+00:00", "Z"),
            )
            save_stored_token_unlocked(updated, resolved_store)
            return ResolvedOAuthToken(token=updated.access_token, entry=updated, refreshed=True)
        except OAuthFlowError as exc:
            if exc.oauth_error_code in PERMANENT_REFRESH_ERRORS:
                delete_stored_token_if_refresh_matches_unlocked(
                    entry.resource, entry.refresh_token, resolved_store
                )
                raise OAuthFlowError(
                    "OAUTH_REFRESH_FAILED",
                    f"Stored OAuth session for {redact_url(entry.resource)} is no longer valid "
                    f"({exc.oauth_error_code}) and was cleared.",
                    f'Run "afd auth login {redact_url(entry.resource)}" to sign in again.',
                    oauth_error_code=exc.oauth_error_code,
                ) from exc
            raise

    return await with_token_store_lock_async(resolved_store, _refresh_locked)
