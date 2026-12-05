"""Pure OAuth 2.1 client protocol rules (``spec/authorization.md``, M9).

Mirrors ``packages/cli/src/oauth-protocol.ts``:
- RFC 9110 / RFC 6750 / RFC 9728 ``WWW-Authenticate: Bearer`` challenge parsing
- RFC 9728 protected-resource metadata URLs and validation
- RFC 8414 and OpenID Connect Discovery 1.0 authorization-server metadata URLs and validation
- Client ID Metadata Document (CIMD) URL validation
- RFC 7636 PKCE S256 generation and challenge computation
- RFC 8707 canonical resource URI normalization and M3.1 resource equality
- Token response and expiry checks
"""

from __future__ import annotations

import base64
import hashlib
import ipaddress
import json
import math
import re
import secrets
import time
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal, TypeGuard
from urllib.parse import unquote_to_bytes, urlsplit

from afd.cli.credentials import redact_secrets, url_has_credentials

# Default Client ID Metadata Document URL for the AFD CLI.
DEFAULT_CLI_CLIENT_METADATA_URL = "https://afd.dev/oauth/cli-client.json"

# Refresh a stored token when it expires within this many seconds.
EXPIRY_SKEW_SECONDS = 30

# Standard OAuth 2.0 / 2.1 error codes safe to surface verbatim in CLI diagnostics.
RECOGNIZED_OAUTH_ERRORS = frozenset(
    {
        "invalid_request",
        "invalid_client",
        "invalid_grant",
        "unauthorized_client",
        "unsupported_grant_type",
        "invalid_scope",
        "invalid_target",
        "access_denied",
        "unsupported_response_type",
        "server_error",
        "temporarily_unavailable",
        "interaction_required",
        "login_required",
        "consent_required",
        "insufficient_scope",
        "invalid_token",
    }
)

PERMANENT_REFRESH_ERRORS = frozenset(
    {
        "invalid_grant",
        "invalid_client",
        "unauthorized_client",
    }
)


class OAuthFlowError(Exception):
    """Structured error raised during OAuth 2.1 discovery, login, or token refresh."""

    def __init__(
        self,
        code: str,
        message: str,
        suggestion: str,
        oauth_error_code: str | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.suggestion = suggestion
        self.oauth_error_code = oauth_error_code


def sanitize_oauth_error_code(
    raw: Any,
    secrets_list: Sequence[str | None] = (),
) -> str:
    """Sanitize an OAuth ``error`` code so arbitrary server strings or echoed secrets never leak."""
    if not isinstance(raw, str):
        return "unknown_error"
    redacted = redact_secrets(raw.strip(), secrets_list)
    if redacted in RECOGNIZED_OAUTH_ERRORS:
        return redacted
    return "unknown_error"


_PRM_WELL_KNOWN = "/.well-known/oauth-protected-resource"
_AS_OAUTH_WELL_KNOWN = "/.well-known/oauth-authorization-server"
_AS_OIDC_WELL_KNOWN = "/.well-known/openid-configuration"

# RFC 6749 §3.3 scope token: %x21 / %x23-5B / %x5D-7E.
_SCOPE_TOKEN = re.compile(r"^[\x21\x23-\x5B\x5D-\x7E]+$")
# RFC 6750 §2.1 / M2 b64token.
_BEARER_TOKEN = re.compile(r"^[A-Za-z0-9\-._~+/]+=*$")
# RFC 9110 token character.
_HTTP_TOKEN_CHAR = re.compile(r"^[!#$%&'*+.^_`|~0-9A-Za-z-]$")
_VISIBLE_ASCII = re.compile(r"^[\x21-\x7E]+$")
_FORBIDDEN_URL_CHARS = re.compile(r'["\\<>`{}|^]')
_FORBIDDEN_RESOURCE_CHARS = re.compile(r'[?#"\\<>`{}|^]')
_SCHEME_PATTERN = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*$")
_DIGITS = re.compile(r"^[0-9]+$")
_BAD_PERCENT_ESCAPE = re.compile(r"%(?![0-9A-Fa-f]{2})")
_ENCODED_SLASH = re.compile(r"%2f|%5c", re.IGNORECASE)

TokenAuthMethod = Literal["none", "client_secret_basic", "client_secret_post"]


@dataclass(frozen=True)
class BearerChallenge:
    """Parsed ``WWW-Authenticate: Bearer`` challenge parameters."""

    scheme: Literal["Bearer"] = "Bearer"
    resource_metadata: str | None = None
    scope: str | None = None
    error: str | None = None
    error_description: str | None = None

    def to_wire(self) -> dict[str, str]:
        """Return camelCase representation matching ``spec/vectors/authorization-client.json``."""
        out: dict[str, str] = {"scheme": self.scheme}
        if self.resource_metadata is not None:
            out["resourceMetadata"] = self.resource_metadata
        if self.scope is not None:
            out["scope"] = self.scope
        if self.error is not None:
            out["error"] = self.error
        if self.error_description is not None:
            out["errorDescription"] = self.error_description
        return out


@dataclass(frozen=True)
class ProtectedResourceMetadata:
    """Validated RFC 9728 protected-resource metadata document."""

    resource: str
    authorization_servers: tuple[str, ...]
    scopes_supported: tuple[str, ...] | None = None
    resource_name: str | None = None


@dataclass(frozen=True)
class AuthorizationServerMetadata:
    """Validated RFC 8414 / OIDC Discovery 1.0 authorization-server metadata."""

    issuer: str
    authorization_endpoint: str
    token_endpoint: str
    code_challenge_methods_supported: tuple[str, ...]
    token_endpoint_auth_methods_supported: tuple[str, ...] | None = None
    scopes_supported: tuple[str, ...] | None = None
    client_id_metadata_document_supported: bool | None = None
    authorization_response_iss_parameter_supported: bool | None = None


@dataclass(frozen=True)
class ValidatedTokenSet:
    """Validated OAuth 2.1 token endpoint response."""

    access_token: str
    token_type: Literal["Bearer"] = "Bearer"
    expires_at: int | None = None
    refresh_token: str | None = None
    scope: str | None = None

    def __repr__(self) -> str:
        return (
            f"ValidatedTokenSet(access_token='[redacted]', token_type={self.token_type!r}, "
            f"expires_at={self.expires_at!r}, "
            f"refresh_token={'[redacted]' if self.refresh_token is not None else None!r}, "
            f"scope={self.scope!r})"
        )


@dataclass(frozen=True)
class PkcePair:
    """Generated RFC 7636 PKCE verifier and S256 challenge."""

    verifier: str
    challenge: str
    method: Literal["S256"] = "S256"

    def __repr__(self) -> str:
        return (
            f"PkcePair(verifier='[redacted]', challenge={self.challenge!r}, method={self.method!r})"
        )


@dataclass(frozen=True)
class _UrlParts:
    scheme: str
    host: str
    port: str | None
    path: str
    origin: str


def _is_valid_host(host: str) -> bool:
    if not host:
        return False
    if host.startswith("["):
        if not host.endswith("]"):
            return False
        inner = host[1:-1]
        try:
            ipaddress.IPv6Address(inner)
            return True
        except ValueError:
            return False
    return not (":" in host or "[" in host or "]" in host)


def _split_resource_url(url: str) -> _UrlParts | None:
    """Split a URL with no query or fragment into exact parts without normalizing ports or paths."""
    if not _VISIBLE_ASCII.fullmatch(url) or _FORBIDDEN_RESOURCE_CHARS.search(url):
        return None
    separator = url.find("://")
    if separator < 0:
        return None
    scheme = url[:separator]
    if not _SCHEME_PATTERN.fullmatch(scheme):
        return None
    rest = url[separator + 3 :]
    slash = rest.find("/")
    authority = rest if slash < 0 else rest[:slash]
    path = "" if slash < 0 else rest[slash:]
    if authority == "" or "@" in authority:
        return None

    host: str
    port: str | None
    if authority.startswith("["):
        close = authority.find("]")
        if close < 0:
            return None
        host = authority[: close + 1]
        after = authority[close + 1 :]
        if after == "":
            port = None
        else:
            if not after.startswith(":"):
                return None
            port = after[1:]
    else:
        colon = authority.rfind(":")
        host = authority if colon < 0 else authority[:colon]
        port = None if colon < 0 else authority[colon + 1 :]

    if not _is_valid_host(host):
        return None
    if port is not None and (not _DIGITS.fullmatch(port) or int(port) > 65535):
        return None

    return _UrlParts(
        scheme=scheme,
        host=host,
        port=port,
        path=path,
        origin=f"{scheme}://{authority}",
    )


def _split_http_origin(url: str) -> tuple[str, str, int] | None:
    """Parse an http(s) URL (possibly with query/fragment) into ``(scheme, host, effective_port)``."""
    if not _VISIBLE_ASCII.fullmatch(url) or _FORBIDDEN_URL_CHARS.search(url):
        return None
    q_idx = url.find("?")
    h_idx = url.find("#")
    cuts = [idx for idx in (q_idx, h_idx) if idx != -1]
    base = url[: min(cuts)] if cuts else url
    parts = _split_resource_url(base)
    if parts is None:
        return None
    scheme = parts.scheme.lower()
    if scheme not in ("https", "http"):
        return None
    port = int(parts.port) if parts.port is not None else (443 if scheme == "https" else 80)
    # Normalize IPv6 canonical form for origin comparison.
    host = parts.host.lower()
    if host.startswith("[") and host.endswith("]"):
        try:
            host = f"[{ipaddress.IPv6Address(host[1:-1]).compressed}]"
        except ValueError:
            return None
    return scheme, host, port


def is_loopback_host(hostname: str) -> bool:
    """Whether ``hostname`` is a loopback host (``127.0.0.1``, ``::1``, ``[::1]``, ``localhost``)."""
    normalized = hostname.lower()
    if normalized in ("127.0.0.1", "::1", "[::1]", "localhost"):
        return True
    candidate = (
        normalized[1:-1] if normalized.startswith("[") and normalized.endswith("]") else normalized
    )
    if ":" in candidate:
        try:
            return ipaddress.IPv6Address(candidate).compressed == "::1"
        except ValueError:
            return False
    return False


def canonical_resource_uri(server_url: str) -> str:
    """Canonical resource URI (``spec/authorization.md``, M3.1 & M9.1).

    Strips query and fragment, lowercases scheme and host, and preserves port and path
    exactly as written.
    """
    if not _VISIBLE_ASCII.fullmatch(server_url) or _FORBIDDEN_URL_CHARS.search(server_url):
        raise ValueError("Server URL is not a valid HTTP(S) URL.")
    q_idx = server_url.find("?")
    h_idx = server_url.find("#")
    cuts = [idx for idx in (q_idx, h_idx) if idx != -1]
    base = server_url[: min(cuts)] if cuts else server_url
    parts = _split_resource_url(base)
    if parts is None:
        raise ValueError(
            "Server URL must be an absolute http(s) URL without userinfo or control characters."
        )
    scheme = parts.scheme.lower()
    if scheme not in ("https", "http"):
        raise ValueError("Server URL must use the https (or loopback http) scheme.")
    # Cross-check with stdlib urlsplit for port/netloc sanity.
    try:
        parsed = urlsplit(base)
        _ = parsed.port
    except ValueError as exc:
        raise ValueError("Server URL is not a valid URL.") from exc
    port_suffix = f":{parts.port}" if parts.port is not None else ""
    return f"{scheme}://{parts.host.lower()}{port_suffix}{parts.path}"


def same_resource(expected: str, candidate: str) -> bool:
    """Exact M3.1 resource equality (ASCII case-insensitive scheme/host; exact port and path)."""
    a = _split_resource_url(expected)
    b = _split_resource_url(candidate)
    if a is None or b is None:
        return False
    return (
        a.scheme.lower() == b.scheme.lower()
        and a.host.lower() == b.host.lower()
        and a.port == b.port
        and a.path == b.path
    )


def same_origin(a: str, b: str) -> bool:
    """Whether two HTTP(S) URLs share the same origin (scheme, host, effective port) with no userinfo."""
    origin_a = _split_http_origin(a)
    origin_b = _split_http_origin(b)
    return origin_a is not None and origin_b is not None and origin_a == origin_b


def is_loopback_http_url(server_url: str) -> bool:
    """Whether ``server_url`` is a loopback ``http://`` URL."""
    origin = _split_http_origin(server_url)
    return origin is not None and origin[0] == "http" and is_loopback_host(origin[1])


def assert_allowed_oauth_url(
    what: str,
    raw_url: Any,
    allow_loopback_http: bool,
    *,
    allow_query: bool = False,
) -> str:
    """Validate an OAuth URL (``spec/authorization.md``, M9.1).

    Requires ``https:`` unless ``allow_loopback_http`` is ``True`` and the URL points to a
    loopback host; refuses userinfo and fragments; rejects queries unless ``allow_query`` is ``True``.
    """
    if (
        not isinstance(raw_url, str)
        or not _VISIBLE_ASCII.fullmatch(raw_url)
        or _FORBIDDEN_URL_CHARS.search(raw_url)
    ):
        raise ValueError(f"Invalid {what}: must be a valid URL.")

    if "#" in raw_url:
        raise ValueError(f"Invalid {what}: fragment is not allowed.")

    has_query = "?" in raw_url
    if not allow_query and has_query:
        raise ValueError(f"Invalid {what}: query string is not allowed.")

    base = raw_url.split("?", 1)[0] if has_query else raw_url
    separator = base.find("://")
    if separator < 0:
        raise ValueError(f"Invalid {what}: must be an absolute URL.")
    rest = base[separator + 3 :]
    slash = rest.find("/")
    authority = rest if slash < 0 else rest[:slash]
    if "@" in authority:
        raise ValueError(f"Invalid {what}: userinfo is not allowed.")

    parts = _split_resource_url(base)
    if parts is None:
        raise ValueError(f"Invalid {what}: must be an absolute URL.")

    scheme = parts.scheme.lower()
    if scheme == "https":
        return raw_url
    if scheme == "http" and allow_loopback_http and is_loopback_host(parts.host):
        return raw_url
    raise ValueError(
        f"Refusing insecure {what}: HTTPS is required "
        "(non-loopback HTTP and HTTPS-to-HTTP downgrades are not allowed)."
    )


def parse_www_authenticate(header: str | None) -> BearerChallenge | None:
    """Parse a ``WWW-Authenticate`` header for a ``Bearer`` challenge (M5 & M9.1).

    Handles multiple challenges, quoted-strings with ``\\"`` / ``\\\\`` escapes,
    ``==``-padded token68 values, and unquoted tokens.
    """
    if not header:
        return None
    length = len(header)
    pos = 0

    def skip_ws() -> None:
        nonlocal pos
        while pos < length and header[pos] in (" ", "\t"):
            pos += 1

    def read_token() -> str:
        nonlocal pos
        start = pos
        while pos < length and _HTTP_TOKEN_CHAR.fullmatch(header[pos]):
            pos += 1
        return header[start:pos]

    def read_quoted_string() -> str | None:
        nonlocal pos
        if pos >= length or header[pos] != '"':
            return None
        pos += 1  # opening quote
        chars: list[str] = []
        while pos < length:
            ch = header[pos]
            if ch == "\\":
                if pos + 1 >= length:
                    return None
                chars.append(header[pos + 1])
                pos += 2
                continue
            if ch == '"':
                pos += 1  # closing quote
                return "".join(chars)
            chars.append(ch)
            pos += 1
        return None

    def looks_like_auth_param() -> bool:
        scan = pos
        while scan < length and _HTTP_TOKEN_CHAR.fullmatch(header[scan]):
            scan += 1
        if scan == pos:
            return False
        while scan < length and header[scan] in (" ", "\t"):
            scan += 1
        if scan >= length or header[scan] != "=":
            return False
        scan += 1
        while scan < length and header[scan] in (" ", "\t"):
            scan += 1
        if scan >= length:
            return False
        nxt = header[scan]
        return nxt == '"' or bool(_HTTP_TOKEN_CHAR.fullmatch(nxt))

    while pos < length:
        while pos < length and header[pos] in (" ", "\t", ","):
            pos += 1
        if pos >= length:
            break

        scheme = read_token()
        if not scheme:
            return None
        is_bearer = scheme.lower() == "bearer"
        params: dict[str, str] = {}

        skip_ws()
        if pos < length and header[pos] != ",":
            if not looks_like_auth_param():
                # Skip token68 value.
                while pos < length and header[pos] not in (",", " ", "\t"):
                    pos += 1
            else:
                while pos < length:
                    name = read_token()
                    if not name:
                        break
                    skip_ws()
                    if pos >= length or header[pos] != "=":
                        break
                    pos += 1  # '='
                    skip_ws()
                    if pos < length and header[pos] == '"':
                        value = read_quoted_string()
                    else:
                        value = read_token()
                    if value is None:
                        return None
                    lower_name = name.lower()
                    if lower_name not in params:
                        params[lower_name] = value
                    skip_ws()
                    if pos >= length or header[pos] != ",":
                        break
                    pos += 1  # ','
                    skip_ws()
                    if pos >= length or not looks_like_auth_param():
                        break

        if is_bearer:
            return BearerChallenge(
                scheme="Bearer",
                resource_metadata=params.get("resource_metadata"),
                scope=params.get("scope"),
                error=params.get("error"),
                error_description=params.get("error_description"),
            )

    return None


def protected_resource_metadata_urls(resource: str) -> list[str]:
    """RFC 9728 protected-resource metadata URLs for ``resource`` in M7 probe order."""
    canonical = canonical_resource_uri(resource)
    parts = _split_resource_url(canonical)
    if parts is None:
        raise ValueError("Resource URL is not a valid HTTP(S) URL.")
    bare = f"{parts.origin}{_PRM_WELL_KNOWN}"
    if parts.path in ("", "/"):
        return [bare]
    return [f"{bare}{parts.path}", bare]


def authorization_server_metadata_urls(issuer: str) -> list[str]:
    """RFC 8414 and OpenID Connect Discovery 1.0 candidate metadata URLs in MCP probe order."""
    parts = _split_resource_url(issuer)
    if parts is None:
        raise ValueError(
            "Authorization server issuer must be an absolute URL without query or fragment."
        )
    normalized_path = "" if parts.path == "/" else parts.path.rstrip("/")
    if normalized_path == "":
        return [
            f"{parts.origin}{_AS_OAUTH_WELL_KNOWN}",
            f"{parts.origin}{_AS_OIDC_WELL_KNOWN}",
        ]
    return [
        f"{parts.origin}{_AS_OAUTH_WELL_KNOWN}{normalized_path}",
        f"{parts.origin}{_AS_OIDC_WELL_KNOWN}{normalized_path}",
        f"{parts.origin}{normalized_path}{_AS_OIDC_WELL_KNOWN}",
    ]


def is_client_id_metadata_document_url(client_id: str) -> bool:
    """Whether ``client_id`` is a syntactically valid Client ID Metadata Document URL (M9.2)."""
    if not _VISIBLE_ASCII.fullmatch(client_id) or _FORBIDDEN_URL_CHARS.search(client_id):
        return False
    parts = _split_resource_url(client_id)
    if parts is None or parts.scheme.lower() != "https":
        return False
    if parts.path in ("", "/"):
        return False
    segments = parts.path[1:].split("/")
    if not any(len(segment) > 0 for segment in segments):
        return False
    for segment in segments:
        if segment in (".", ".."):
            return False
        if _ENCODED_SLASH.search(segment):
            return False
        if _BAD_PERCENT_ESCAPE.search(segment):
            return False
        try:
            decoded = unquote_to_bytes(segment).decode("utf-8")
        except UnicodeDecodeError:
            return False
        if decoded in (".", "..") or "/" in decoded or "\\" in decoded:
            return False
    return True


def pkce_challenge_s256(verifier: str) -> str:
    """RFC 7636 PKCE S256 challenge: ``BASE64URL-ENCODE(SHA256(ASCII(verifier)))`` without padding."""
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


def generate_pkce_pair() -> PkcePair:
    """Generate a 32-byte CSPRNG PKCE verifier (43 base64url chars) and its S256 challenge."""
    verifier = base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode("ascii")
    return PkcePair(verifier=verifier, challenge=pkce_challenge_s256(verifier), method="S256")


def generate_oauth_state() -> str:
    """Generate a 32-byte CSPRNG OAuth ``state`` parameter (43 base64url chars)."""
    return base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode("ascii")


def is_scope_token(value: Any) -> bool:
    """Whether ``value`` is a single RFC 6749 §3.3 scope token."""
    return isinstance(value, str) and bool(_SCOPE_TOKEN.fullmatch(value))


def parse_scopes(scope_string: str) -> list[str]:
    """Parse and validate a space-delimited scope string; raises ``ValueError`` on malformed tokens."""
    trimmed = scope_string.strip()
    if not trimmed:
        return []
    seen: set[str] = set()
    scopes: list[str] = []
    for token in trimmed.split():
        if not is_scope_token(token):
            raise ValueError(f"Invalid OAuth scope token: {json.dumps(token)}")
        if token not in seen:
            seen.add(token)
            scopes.append(token)
    return scopes


def is_valid_bearer_token(token: Any) -> TypeGuard[str]:
    """Whether ``token`` matches M2's ``b64token`` bearer syntax."""
    return isinstance(token, str) and len(token) > 0 and bool(_BEARER_TOKEN.fullmatch(token))


def validate_protected_resource_metadata(
    raw: Any,
    expected_resource: str,
    allow_loopback_http: bool,
) -> ProtectedResourceMetadata:
    """Validate an RFC 9728 protected-resource metadata document (``spec/authorization.md``, M9.1)."""
    if not isinstance(raw, dict):
        raise ValueError("Protected-resource metadata must be a JSON object.")

    resource = raw.get("resource")
    if not isinstance(resource, str) or not same_resource(expected_resource, resource):
        raise ValueError(
            'Protected-resource metadata "resource" does not match the target MCP server URL.'
        )

    raw_servers = raw.get("authorization_servers")
    if not isinstance(raw_servers, list) or len(raw_servers) == 0:
        raise ValueError("Protected-resource metadata must list at least one authorization server.")
    authorization_servers: list[str] = []
    for server in raw_servers:
        assert_allowed_oauth_url("authorization server", server, allow_loopback_http)
        if server not in authorization_servers:
            authorization_servers.append(server)

    if "bearer_methods_supported" in raw:
        methods = raw["bearer_methods_supported"]
        if not isinstance(methods, list) or "header" not in methods:
            raise ValueError(
                "Protected resource does not accept Bearer tokens in the Authorization header."
            )

    if "tls_client_certificate_bound_access_tokens" in raw:
        tls_bound = raw["tls_client_certificate_bound_access_tokens"]
        if not isinstance(tls_bound, bool):
            raise ValueError(
                'Protected-resource metadata "tls_client_certificate_bound_access_tokens" '
                "must be a boolean."
            )
        if tls_bound:
            raise ValueError(
                "Protected resource requires TLS client-certificate-bound tokens, "
                "which afd-cli does not support."
            )

    scopes_supported: tuple[str, ...] | None = None
    if "scopes_supported" in raw:
        raw_scopes = raw["scopes_supported"]
        if not isinstance(raw_scopes, list) or not all(is_scope_token(s) for s in raw_scopes):
            raise ValueError(
                'Protected-resource metadata "scopes_supported" contains an invalid scope.'
            )
        scopes_supported = tuple(raw_scopes)

    resource_name: str | None = None
    if "resource_name" in raw:
        raw_name = raw["resource_name"]
        if not isinstance(raw_name, str):
            raise ValueError('Protected-resource metadata "resource_name" must be a string.')
        resource_name = raw_name
    return ProtectedResourceMetadata(
        resource=resource,
        authorization_servers=tuple(authorization_servers),
        scopes_supported=scopes_supported,
        resource_name=resource_name,
    )


def validate_authorization_server_metadata(
    raw: Any,
    expected_issuer: str,
    allow_loopback_http: bool,
) -> AuthorizationServerMetadata:
    """Validate an RFC 8414 / OIDC Discovery authorization-server metadata document (M9.1)."""
    if not isinstance(raw, dict):
        raise ValueError("Authorization-server metadata must be a JSON object.")

    issuer = raw.get("issuer")
    if not isinstance(issuer, str) or issuer != expected_issuer:
        raise ValueError(
            'Authorization-server metadata "issuer" does not match the discovered '
            "authorization server (RFC 8414 §3.3)."
        )

    auth_endpoint = assert_allowed_oauth_url(
        "authorization_endpoint",
        raw.get("authorization_endpoint"),
        allow_loopback_http,
        allow_query=True,
    )
    if url_has_credentials(auth_endpoint):
        raise ValueError(
            'Authorization-server metadata "authorization_endpoint" must not contain '
            "credentials or credential-like query parameters."
        )

    token_endpoint = assert_allowed_oauth_url(
        "token_endpoint",
        raw.get("token_endpoint"),
        allow_loopback_http,
        allow_query=False,
    )

    raw_pkce = raw.get("code_challenge_methods_supported")
    if not isinstance(raw_pkce, list) or "S256" not in raw_pkce:
        raise ValueError(
            "Authorization server does not advertise PKCE S256 support "
            '(code_challenge_methods_supported must include "S256").'
        )

    if "response_types_supported" in raw:
        rts = raw["response_types_supported"]
        if not isinstance(rts, list) or "code" not in rts:
            raise ValueError('Authorization server does not support response_type "code".')

    if "grant_types_supported" in raw:
        gts = raw["grant_types_supported"]
        if not isinstance(gts, list) or "authorization_code" not in gts:
            raise ValueError(
                'Authorization server does not support grant_type "authorization_code".'
            )

    token_endpoint_auth_methods: tuple[str, ...] | None = None
    if "token_endpoint_auth_methods_supported" in raw:
        raw_auth_methods = raw["token_endpoint_auth_methods_supported"]
        if not isinstance(raw_auth_methods, list):
            raise ValueError(
                'Authorization-server metadata "token_endpoint_auth_methods_supported" must be a list.'
            )
        token_endpoint_auth_methods = tuple(v for v in raw_auth_methods if isinstance(v, str))

    scopes_supported: tuple[str, ...] | None = None
    if "scopes_supported" in raw:
        raw_scopes = raw["scopes_supported"]
        if not isinstance(raw_scopes, list):
            raise ValueError('Authorization-server metadata "scopes_supported" must be a list.')
        scopes_supported = tuple(v for v in raw_scopes if is_scope_token(v))

    cimd_supported: bool | None = None
    if "client_id_metadata_document_supported" in raw:
        raw_cimd = raw["client_id_metadata_document_supported"]
        if not isinstance(raw_cimd, bool):
            raise ValueError(
                'Authorization-server metadata "client_id_metadata_document_supported" must be a boolean.'
            )
        cimd_supported = raw_cimd

    iss_param_supported: bool | None = None
    if "authorization_response_iss_parameter_supported" in raw:
        raw_iss_param = raw["authorization_response_iss_parameter_supported"]
        if not isinstance(raw_iss_param, bool):
            raise ValueError(
                'Authorization-server metadata "authorization_response_iss_parameter_supported" must be a boolean.'
            )
        iss_param_supported = raw_iss_param

    return AuthorizationServerMetadata(
        issuer=issuer,
        authorization_endpoint=auth_endpoint,
        token_endpoint=token_endpoint,
        code_challenge_methods_supported=tuple(v for v in raw_pkce if isinstance(v, str)),
        token_endpoint_auth_methods_supported=token_endpoint_auth_methods,
        scopes_supported=scopes_supported,
        client_id_metadata_document_supported=cimd_supported,
        authorization_response_iss_parameter_supported=iss_param_supported,
    )


def select_token_auth_method(
    has_secret: bool,
    supported: Sequence[str] | None = None,
) -> TokenAuthMethod:
    """Choose the token-endpoint client authentication method (M9.2)."""
    if not has_secret:
        if supported and "none" not in supported:
            raise ValueError(
                "Authorization server does not allow public clients "
                '(token_endpoint_auth_methods_supported excludes "none"). '
                "Supply a client secret via AFD_OAUTH_CLIENT_SECRET or --client-secret-file."
            )
        return "none"
    if not supported or "client_secret_basic" in supported:
        return "client_secret_basic"
    if "client_secret_post" in supported:
        return "client_secret_post"
    raise ValueError(
        "Authorization server does not support client_secret_basic or client_secret_post authentication."
    )


def validate_token_response(
    raw: Any,
    now_seconds: int | None = None,
) -> ValidatedTokenSet:
    """Validate an OAuth 2.1 token endpoint JSON response (M9.3)."""
    if not isinstance(raw, dict):
        raise ValueError("Token endpoint response must be a JSON object.")

    token_type = raw.get("token_type")
    if not isinstance(token_type, str) or token_type.lower() != "bearer":
        raise ValueError(
            "Token endpoint returned an unsupported token_type; only Bearer tokens are accepted."
        )

    access_token = raw.get("access_token")
    if not is_valid_bearer_token(access_token):
        raise ValueError("Token endpoint response is missing a valid Bearer access_token.")

    now = int(time.time()) if now_seconds is None else now_seconds

    expires_at: int | None = None
    if "expires_in" in raw:
        expires_in = raw["expires_in"]
        if (
            isinstance(expires_in, bool)
            or not isinstance(expires_in, (int, float))
            or not math.isfinite(expires_in)
            or expires_in <= 0
        ):
            raise ValueError("Token endpoint response has an invalid expires_in value.")
        expires_at = math.floor(now + expires_in)

    refresh_token: str | None = None
    if "refresh_token" in raw:
        rt = raw["refresh_token"]
        if not isinstance(rt, str) or len(rt) == 0:
            raise ValueError("Token endpoint response has an invalid refresh_token value.")
        refresh_token = rt

    scope: str | None = None
    if "scope" in raw:
        raw_scope = raw["scope"]
        if not isinstance(raw_scope, str):
            raise ValueError("Token endpoint response has an invalid scope value.")
        parsed = parse_scopes(raw_scope)
        if parsed:
            scope = " ".join(parsed)

    return ValidatedTokenSet(
        access_token=access_token,
        token_type="Bearer",
        expires_at=expires_at,
        refresh_token=refresh_token,
        scope=scope,
    )


def is_token_expiring(
    expires_at: int | None,
    now_seconds: int | None = None,
    skew_seconds: int = EXPIRY_SKEW_SECONDS,
) -> bool:
    """Whether a token with ``expires_at`` (epoch seconds) is expired or within ``skew_seconds``."""
    if expires_at is None:
        return False
    now = int(time.time()) if now_seconds is None else now_seconds
    return now >= expires_at - skew_seconds


def resolve_requested_scope(
    *,
    explicit_scope: str | None = None,
    challenge_scope: str | None = None,
    resource_scopes: Sequence[str] | None = None,
    as_scopes: Sequence[str] | None = None,
    offline: bool = True,
) -> str | None:
    """Resolve the space-separated ``scope`` parameter for an authorization request (M9.3).

    Precedence: explicit ``--scope`` > challenge ``scope`` > PRM ``scopes_supported``,
    appending ``offline_access`` when advertised by the server and not disabled.
    """
    if explicit_scope is not None:
        scopes = parse_scopes(explicit_scope)
    elif challenge_scope is not None:
        scopes = parse_scopes(challenge_scope)
    elif resource_scopes:
        scopes = list(resource_scopes)
    else:
        scopes = []

    supports_offline = (as_scopes is not None and "offline_access" in as_scopes) or (
        resource_scopes is not None and "offline_access" in resource_scopes
    )
    if offline and supports_offline and "offline_access" not in scopes:
        scopes.append("offline_access")

    return " ".join(scopes) if scopes else None
