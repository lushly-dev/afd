"""Request headers and credential redaction for the AFD CLI (`spec/authorization.md`, M9.5).

Mirrors ``packages/cli/src/credentials.ts``. Credentials reach the server as request
headers (from ``--header`` / ``AFD_HEADERS``) or through the separate OAuth token store;
they are never written to ``state.json``. Anything that prints or logs a URL redacts
userinfo and credential-like query/fragment parameters.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from typing import NamedTuple
from urllib.parse import unquote_plus, urlsplit, urlunsplit

from afd.cli.args import HEADERS_ENV, parse_header, resolve_headers

__all__ = [
    "HEADERS_ENV",
    "StrippedUrl",
    "has_authorization_header",
    "parse_header",
    "redact_header_value",
    "redact_headers",
    "redact_secrets",
    "redact_url",
    "redact_urls_in_text",
    "resolve_headers",
    "strip_oauth_url_credentials",
    "url_has_credentials",
]

_SCHEME_PATTERN = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*$")

# Query/fragment parameter names whose values are redacted when a URL is printed.
_SENSITIVE_PARAM = re.compile(
    r"^(?:code|assertion|jwt)$|token|key|secret|auth|pass(?:word)?|signature|credential|code_verifier",
    re.IGNORECASE,
)

# OAuth-specific query/fragment parameters stripped before persisting connection URLs (M9.5).
_OAUTH_URL_PARAM = re.compile(
    r"^(?:code|code_verifier|access_token|refresh_token|id_token|client_secret|assertion|jwt)$",
    re.IGNORECASE,
)

# Request/response header names whose values are redacted when printed or logged.
_SENSITIVE_HEADER = re.compile(r"token|secret|auth|key|cookie|credential", re.IGNORECASE)

_FALLBACK_USERINFO = re.compile(r"//[^/?#@]*@")

_REDACTED = "***"
_HEADER_REDACTED = "[redacted]"


class StrippedUrl(NamedTuple):
    """Result of stripping OAuth query/fragment credentials from a URL."""

    url: str
    stripped: bool


def _decode_param_name(raw_name: str) -> str:
    try:
        return unquote_plus(raw_name)
    except Exception:
        return raw_name


def _redact_params(params: str) -> str:
    if not params:
        return params
    parts: list[str] = []
    for param in params.split("&"):
        eq = param.find("=")
        if eq == -1:
            parts.append(param)
            continue
        raw_name = param[:eq]
        name = _decode_param_name(raw_name)
        if _SENSITIVE_PARAM.search(name):
            parts.append(f"{raw_name}={_REDACTED}")
        else:
            parts.append(param)
    return "&".join(parts)


def _redact_url_internal(url: str) -> tuple[str, bool]:
    try:
        parts = urlsplit(url)
    except ValueError:
        replaced = _FALLBACK_USERINFO.sub(f"//{_REDACTED}@", url, count=1)
        return replaced, replaced != url

    if not parts.scheme or not _SCHEME_PATTERN.fullmatch(parts.scheme):
        replaced = _FALLBACK_USERINFO.sub(f"//{_REDACTED}@", url, count=1)
        return replaced, replaced != url

    redacted = False
    netloc = parts.netloc
    at = netloc.rfind("@")
    if at != -1:
        userinfo = netloc[:at]
        hostport = netloc[at + 1 :]
        if userinfo:
            netloc = f"{_REDACTED}@{hostport}"
            redacted = True

    query = _redact_params(parts.query)
    if query != parts.query:
        redacted = True

    fragment = _redact_params(parts.fragment)
    if fragment != parts.fragment:
        redacted = True

    if not redacted:
        return url, False
    return urlunsplit((parts.scheme, netloc, parts.path, query, fragment)), True


def redact_url(url: str) -> str:
    """Return ``url`` with userinfo and credential-like query/fragment values replaced by ``***``.

    A URL without credentials is returned unchanged.
    """
    return _redact_url_internal(url)[0]


def url_has_credentials(url: str) -> bool:
    """Return ``True`` if printing or saving ``url`` would expose a credential."""
    return _redact_url_internal(url)[1]


def strip_oauth_url_credentials(url: str) -> StrippedUrl:
    """Strip OAuth-specific query/fragment parameters before saving ``url`` to CLI state (M9.5)."""
    try:
        parts = urlsplit(url)
    except ValueError:
        return StrippedUrl(url=url, stripped=False)

    if not parts.scheme or not _SCHEME_PATTERN.fullmatch(parts.scheme):
        return StrippedUrl(url=url, stripped=False)

    stripped = False

    def _strip_part(raw: str) -> str:
        nonlocal stripped
        if not raw:
            return ""
        kept: list[str] = []
        for param in raw.split("&"):
            if not param:
                continue
            eq = param.find("=")
            raw_name = param if eq == -1 else param[:eq]
            name = _decode_param_name(raw_name)
            if _OAUTH_URL_PARAM.fullmatch(name):
                stripped = True
            else:
                kept.append(param)
        return "&".join(kept)

    next_query = _strip_part(parts.query)
    next_fragment = _strip_part(parts.fragment)
    if not stripped:
        return StrippedUrl(url=url, stripped=False)
    return StrippedUrl(
        url=urlunsplit((parts.scheme, parts.netloc, parts.path, next_query, next_fragment)),
        stripped=True,
    )


def has_authorization_header(headers: Mapping[str, str]) -> bool:
    """Return ``True`` if ``headers`` already contains an ``Authorization`` header."""
    return any(name.lower() == "authorization" for name in headers)


def redact_header_value(name: str, value: str) -> str:
    """Redact a single header value when its name looks sensitive (M9.5)."""
    return _HEADER_REDACTED if _SENSITIVE_HEADER.search(name) else value


def redact_headers(headers: Mapping[str, str]) -> dict[str, str]:
    """Return a copy of ``headers`` with sensitive header values replaced by ``[redacted]``."""
    return {name: redact_header_value(name, value) for name, value in headers.items()}


_URL_IN_TEXT = re.compile(
    r"https?://(?:\[[0-9a-fA-F:.]+\]|[^\s'\"<>)\[\]])+",
    re.IGNORECASE,
)


def redact_urls_in_text(text: str) -> str:
    """Redact credentials inside every ``http(s)://`` URL appearing in ``text``."""
    return _URL_IN_TEXT.sub(lambda m: redact_url(m.group(0)), text)


def redact_secrets(text: str, secrets: Iterable[str | None]) -> str:
    """Replace any known secret value (length >= 4) occurring inside ``text`` with ``[redacted]``."""
    output = text
    for secret in secrets:
        if not secret or len(secret) < 4:
            continue
        output = output.replace(secret, _HEADER_REDACTED)
    return output
