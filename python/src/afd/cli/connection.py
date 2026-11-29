"""Shared CLI OAuth connection resolution and reactive refresh (``spec/authorization.md``, M9.4).

Mirrors ``packages/cli/src/connection.ts``:
- Attaches stored OAuth bearer tokens automatically on exact-resource Streamable HTTP connections
- Refuses automatic OAuth attachment on derived routes (``afd stream``, legacy ``sse``/``http``)
- Keeps explicit ``--header`` / ``AFD_HEADERS`` ``Authorization`` headers strictly higher precedence
- Performs at most one reactive refresh retry on a real transport HTTP 401 (never on an
  application tool result carrying error code ``HTTP_401``)
- Surfaces actionable step-up suggestions on HTTP 403 ``insufficient_scope`` challenges
"""

from __future__ import annotations

import contextlib
import hashlib
import shlex
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlparse

from afd.cli.credentials import HEADERS_ENV, has_authorization_header, redact_url
from afd.cli.oauth_client import OAuthFlowError, resolve_oauth_bearer_token
from afd.cli.oauth_protocol import (
    BearerChallenge,
    is_token_expiring,
    parse_scopes,
    parse_www_authenticate,
)
from afd.cli.token_store import get_stored_token, get_token_store_path
from afd.transports.base import HttpStatusError

CliTransport = Literal["streamable-http", "sse", "http"]


def infer_transport(url: str) -> CliTransport:
    """Default transport for a URL: ``sse`` for ``/sse``, ``http`` for ``/message(s)``,
    else MCP Streamable HTTP."""
    try:
        path = urlparse(url).path.rstrip("/")
    except ValueError:
        return "streamable-http"
    if path.endswith("/sse"):
        return "sse"
    if path.endswith("/message") or path.endswith("/messages"):
        return "http"
    return "streamable-http"


def _walk_exceptions(exc: BaseException | None) -> list[BaseException]:
    if exc is None:
        return []
    visited: set[int] = set()
    stack: list[BaseException] = [exc]
    found: list[BaseException] = []
    while stack:
        current = stack.pop()
        obj_id = id(current)
        if obj_id in visited:
            continue
        visited.add(obj_id)
        found.append(current)
        if isinstance(current, BaseExceptionGroup):
            for sub in current.exceptions:
                stack.append(sub)
        cause = getattr(current, "cause", None)
        if isinstance(cause, BaseException):
            stack.append(cause)
        if isinstance(current.__cause__, BaseException):
            stack.append(current.__cause__)
        if not getattr(current, "__suppress_context__", False) and isinstance(
            current.__context__, BaseException
        ):
            stack.append(current.__context__)
    return found


def _http_status_of(node: BaseException) -> int | None:
    if isinstance(node, HttpStatusError):
        return node.status
    status = getattr(node, "status", None)
    if isinstance(status, int) and not isinstance(status, bool):
        return status
    response = getattr(node, "response", None)
    resp_status = getattr(response, "status_code", None)
    if isinstance(resp_status, int) and not isinstance(resp_status, bool):
        return resp_status
    return None


def is_unauthorized_error(exc: BaseException | None) -> bool:
    """Whether ``exc`` represents a real transport HTTP 401 Unauthorized error.

    Requires HTTP response status evidence (``HttpStatusError(401)`` or an HTTP exception
    whose ``status`` / ``response.status_code`` is 401). Generic JSON-RPC error codes such
    as ``JsonRpcError(code=401)`` over HTTP 200 are never treated as transport 401s.
    """
    return any(_http_status_of(node) == 401 for node in _walk_exceptions(exc))


def extract_www_authenticate(exc: BaseException | None) -> str | None:
    """Extract the ``WWW-Authenticate`` header from an HTTP transport exception if present."""
    for node in _walk_exceptions(exc):
        if isinstance(node, HttpStatusError) and node.www_authenticate:
            return node.www_authenticate
        response = getattr(node, "response", None)
        headers = getattr(response, "headers", None)
        if headers is not None:
            get = getattr(headers, "get", None)
            if callable(get):
                value = get("www-authenticate") or get("WWW-Authenticate")
                if isinstance(value, str) and value:
                    return value
    return None


def extract_insufficient_scope_challenge(exc: BaseException | None) -> BearerChallenge | None:
    """Return the parsed Bearer challenge if ``exc`` is an HTTP 403 ``insufficient_scope`` refusal."""
    saw_403 = any(_http_status_of(node) == 403 for node in _walk_exceptions(exc))
    if not saw_403:
        return None
    header = extract_www_authenticate(exc)
    challenge = parse_www_authenticate(header)
    if challenge is None:
        return None
    if challenge.error == "insufficient_scope" or challenge.scope is not None:
        return challenge
    return None


def _token_fingerprint(token: str) -> str:
    """Return a non-reversible digest identifying an attached bearer token."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:16]


def format_auth_failure_hint(url: str, exc: BaseException) -> str | None:
    """Return an actionable CLI suggestion for HTTP 401 or 403 ``insufficient_scope`` failures."""
    safe_url = redact_url(url)
    quoted_url = shlex.quote(safe_url)
    step_up = extract_insufficient_scope_challenge(exc)
    if step_up is not None:
        try:
            validated_scopes: tuple[str, ...] = (
                tuple(parse_scopes(step_up.scope)) if step_up.scope else ()
            )
        except ValueError:
            validated_scopes = ()
        if validated_scopes:
            scope_str = " ".join(validated_scopes)
            return (
                f"Server requires additional OAuth scope(s): {scope_str}. "
                f"Run: afd auth login {quoted_url} --scope {shlex.quote(scope_str)}"
            )
        return (
            "Server reported insufficient OAuth scopes. "
            f"Run: afd auth login {quoted_url} with the required --scope."
        )
    if is_unauthorized_error(exc):
        return (
            f"If the server requires authentication, run: afd auth login {quoted_url}, "
            f'pass --header "Name: value", or set {HEADERS_ENV}.'
        )
    return None


@dataclass(frozen=True)
class ResolvedConnectionAuth:
    """Resolved headers for a connection, including whether an OAuth token was attached."""

    headers: dict[str, str] | None = field(repr=False)
    used_oauth: bool
    has_refresh_token: bool
    token_fingerprint: str | None = field(default=None, repr=False)
    token_expires_at: int | None = None


@dataclass
class ConnectedTransport:
    """A connected transport paired with its OAuth retry/refresh metadata."""

    transport: Any
    url: str
    transport_kind: CliTransport | None
    explicit_headers: dict[str, str] | None = field(repr=False)
    store_path: Path | str | None
    used_oauth: bool
    has_refresh_token: bool
    attached_token_fingerprint: str | None = field(default=None, repr=False)
    attached_expires_at: int | None = None


async def resolve_connection_auth(
    url: str,
    explicit_headers: dict[str, str] | None = None,
    *,
    force_refresh: bool = False,
    store_path: Path | str | None = None,
    transport: CliTransport | None = None,
    derived_route: bool = False,
) -> ResolvedConnectionAuth:
    """Merge explicit headers with a stored OAuth bearer token for ``url`` (M9.4).

    Refuses to attach a stored OAuth token automatically to derived sibling routes
    (``afd stream`` targeting ``/stream/<command>``, or legacy ``http``/``sse`` transports).
    Explicit ``Authorization`` headers always take precedence.
    """
    base_headers = explicit_headers or {}
    if has_authorization_header(base_headers):
        return ResolvedConnectionAuth(
            headers=explicit_headers,
            used_oauth=False,
            has_refresh_token=False,
        )

    resolved_store = Path(store_path) if store_path is not None else get_token_store_path()
    is_derived_target = derived_route or (transport is not None and transport != "streamable-http")
    if is_derived_target:
        existing = get_stored_token(url, resolved_store)
        if existing is not None:
            route_desc = "/stream/<command>" if derived_route else f"{transport} transport"
            raise OAuthFlowError(
                "OAUTH_DERIVED_ROUTE_REFUSED",
                f"Refused to send the stored OAuth token for {redact_url(existing.resource)} "
                f"to a derived route ({route_desc}).",
                "OAuth tokens are bound to the exact Streamable HTTP MCP resource URL. "
                'Use Streamable HTTP, or pass an explicit --header "Authorization: Bearer ..." '
                "if you trust that route.",
            )
        return ResolvedConnectionAuth(
            headers=explicit_headers,
            used_oauth=False,
            has_refresh_token=False,
        )

    resolved = await resolve_oauth_bearer_token(
        url,
        store_path=resolved_store,
        force_refresh=force_refresh,
    )
    if resolved is None:
        return ResolvedConnectionAuth(
            headers=explicit_headers,
            used_oauth=False,
            has_refresh_token=False,
        )

    merged = {**base_headers, "Authorization": f"Bearer {resolved.token}"}
    return ResolvedConnectionAuth(
        headers=merged,
        used_oauth=True,
        has_refresh_token=bool(resolved.entry.refresh_token),
        token_fingerprint=_token_fingerprint(resolved.token),
        token_expires_at=resolved.entry.expires_at,
    )


def _apply_oauth_transport_policy(transport: Any, used_oauth: bool) -> None:
    """Refuse HTTP redirects when an automatic OAuth bearer token is attached."""
    if used_oauth:
        setter = getattr(transport, "set_allow_redirects", None)
        if callable(setter):
            setter(False)


def _replace_connected_transport(
    target: ConnectedTransport, replacement: ConnectedTransport
) -> None:
    """Transfer ownership of ``replacement`` into ``target`` in place."""
    target.transport = replacement.transport
    target.used_oauth = replacement.used_oauth
    target.has_refresh_token = replacement.has_refresh_token
    target.attached_token_fingerprint = replacement.attached_token_fingerprint
    target.attached_expires_at = replacement.attached_expires_at


async def connect_with_auth(
    url: str,
    transport_factory: Callable[[dict[str, str] | None], Any],
    *,
    explicit_headers: dict[str, str] | None = None,
    transport_kind: CliTransport | None = None,
    store_path: Path | str | None = None,
    force_refresh: bool = False,
    derived_route: bool = False,
) -> ConnectedTransport:
    """Connect a transport using explicit headers or stored OAuth tokens, refreshing once on 401."""
    kind = transport_kind or infer_transport(url)
    auth = await resolve_connection_auth(
        url,
        explicit_headers,
        force_refresh=force_refresh,
        store_path=store_path,
        transport=kind,
        derived_route=derived_route,
    )
    transport = transport_factory(auth.headers)
    _apply_oauth_transport_policy(transport, auth.used_oauth)
    try:
        await transport.connect()
        return ConnectedTransport(
            transport=transport,
            url=url,
            transport_kind=kind,
            explicit_headers=explicit_headers,
            store_path=store_path,
            used_oauth=auth.used_oauth,
            has_refresh_token=auth.has_refresh_token,
            attached_token_fingerprint=auth.token_fingerprint,
            attached_expires_at=auth.token_expires_at,
        )
    except Exception as exc:
        with contextlib.suppress(Exception):
            await transport.disconnect()
        if (
            force_refresh
            or not auth.used_oauth
            or not auth.has_refresh_token
            or not is_unauthorized_error(exc)
        ):
            raise
        # One reactive refresh retry on 401 (never loops).
        auth = await resolve_connection_auth(
            url,
            explicit_headers,
            force_refresh=True,
            store_path=store_path,
            transport=kind,
            derived_route=derived_route,
        )
        transport = transport_factory(auth.headers)
        _apply_oauth_transport_policy(transport, auth.used_oauth)
        try:
            await transport.connect()
            return ConnectedTransport(
                transport=transport,
                url=url,
                transport_kind=kind,
                explicit_headers=explicit_headers,
                store_path=store_path,
                used_oauth=auth.used_oauth,
                has_refresh_token=auth.has_refresh_token,
                attached_token_fingerprint=auth.token_fingerprint,
                attached_expires_at=auth.token_expires_at,
            )
        except Exception:
            with contextlib.suppress(Exception):
                await transport.disconnect()
            raise


async def run_with_oauth_retry(
    conn: ConnectedTransport,
    operation: Callable[[Any], Awaitable[Any]],
    transport_factory: Callable[[dict[str, str] | None], Any],
) -> tuple[Any, ConnectedTransport]:
    """Run ``operation(conn.transport)`` with at most one reactive OAuth refresh on transport 401.

    Transfers ownership of the reconnected transport into ``conn`` *before* replaying
    ``operation`` so callers' ``finally`` cleanup and interactive shells never leak the
    replacement or stay bound to a disconnected transport if the replay raises.
    """
    try:
        return await operation(conn.transport), conn
    except Exception as exc:
        if not conn.used_oauth or not conn.has_refresh_token or not is_unauthorized_error(exc):
            raise
        reconnected = await connect_with_auth(
            conn.url,
            transport_factory,
            explicit_headers=conn.explicit_headers,
            transport_kind=conn.transport_kind,
            store_path=conn.store_path,
            force_refresh=True,
        )
        old_transport = conn.transport
        _replace_connected_transport(conn, reconnected)
        with contextlib.suppress(Exception):
            await old_transport.disconnect()
        return await operation(conn.transport), conn


async def refresh_shell_oauth_if_needed(
    conn: ConnectedTransport,
    transport_factory: Callable[[dict[str, str] | None], Any],
    *,
    force: bool = False,
) -> tuple[ConnectedTransport, bool]:
    """Reconnect an OAuth-backed shell session when its attached token is expired, changed, or removed."""
    if not conn.used_oauth:
        return conn, False
    resolved_store = (
        Path(conn.store_path) if conn.store_path is not None else get_token_store_path()
    )
    stored = get_stored_token(conn.url, resolved_store)
    if stored is None:
        # Entry was logged out or removed; drop the connection so the shell never keeps
        # sending a revoked/logged-out bearer token.
        with contextlib.suppress(Exception):
            await conn.transport.disconnect()
        conn.used_oauth = False
        conn.has_refresh_token = False
        conn.attached_token_fingerprint = None
        conn.attached_expires_at = None
        raise OAuthFlowError(
            "OAUTH_TOKEN_REMOVED",
            f"Stored OAuth token for {redact_url(conn.url)} was removed or logged out.",
            f"Run: afd auth login {shlex.quote(redact_url(conn.url))} to sign in again.",
        )

    now_s = int(time.time())
    stored_fp = _token_fingerprint(stored.access_token)
    token_changed = (
        conn.attached_token_fingerprint is not None and conn.attached_token_fingerprint != stored_fp
    )
    attached_expired = is_token_expiring(conn.attached_expires_at, now_s, 0)
    attached_expiring = is_token_expiring(conn.attached_expires_at, now_s)
    stored_expired = is_token_expiring(stored.expires_at, now_s, 0)
    stored_expiring = is_token_expiring(stored.expires_at, now_s)
    can_refresh = conn.has_refresh_token or bool(stored.refresh_token)

    if not can_refresh:
        if stored_expired or (attached_expired and not token_changed):
            with contextlib.suppress(Exception):
                await conn.transport.disconnect()
            raise OAuthFlowError(
                "OAUTH_TOKEN_EXPIRED",
                f"Stored OAuth token for {redact_url(conn.url)} has expired and has no refresh token.",
                f"Run: afd auth login {shlex.quote(redact_url(conn.url))} to sign in again.",
            )
        if not token_changed and not force:
            return conn, False
    else:
        if not force and not token_changed and not attached_expiring and not stored_expiring:
            return conn, False

    reconnected = await connect_with_auth(
        conn.url,
        transport_factory,
        explicit_headers=conn.explicit_headers,
        transport_kind=conn.transport_kind,
        store_path=resolved_store,
        force_refresh=force,
    )
    old_transport = conn.transport
    _replace_connected_transport(conn, reconnected)
    with contextlib.suppress(Exception):
        await old_transport.disconnect()
    return conn, True
