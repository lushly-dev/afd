"""MCP Server Card (``spec/server-card.md``, SEP-2127, ``server-card`` profile ``1.0``).

Opt-in and off by default. Pass a :class:`ServerCard` as ``create_server(server_card=...)`` to
serve ``GET``, ``HEAD`` and ``OPTIONS`` at ``<mcp-path>/server-card`` from
:meth:`~afd.server.MCPServer.streamable_http_app` with ``application/mcp-server-card+json``,
wildcard CORS headers on that route only, ``Cache-Control: public, max-age=3600``, a
deterministic SHA-256 ``ETag``, and ``304 Not Modified`` on a matching ``If-None-Match``.
"""

from __future__ import annotations

import hashlib
import ipaddress
import json
import re
from collections.abc import Awaitable, Callable, Iterable, MutableMapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from afd.core.mcp_types import LEGACY_PROTOCOL_VERSIONS, MODERN_PROTOCOL_VERSION

__all__ = [
    "SERVER_CARD_CACHE_CONTROL",
    "SERVER_CARD_MEDIA_TYPE",
    "SERVER_CARD_NEGOTIATED_VERSIONS",
    "SERVER_CARD_SCHEMA_URL",
    "InvalidServerCardError",
    "PreparedServerCard",
    "ServerCard",
    "ServerCardRepository",
    "etag_matches",
    "wrap_server_card",
]

SERVER_CARD_SCHEMA_URL = "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json"
"""The SEP-2127 v1 Server Card JSON Schema URL emitted in ``$schema``."""

SERVER_CARD_MEDIA_TYPE = "application/mcp-server-card+json"
"""Media type of an MCP Server Card response (SC3)."""

SERVER_CARD_CACHE_CONTROL = "public, max-age=3600"
"""``Cache-Control`` sent on Server Card ``200``, ``304`` and ``204`` responses (SC5)."""

SERVER_CARD_NEGOTIATED_VERSIONS: tuple[str, ...] = (
    MODERN_PROTOCOL_VERSION,
    *LEGACY_PROTOCOL_VERSIONS,
)
"""The protocol versions this server negotiates over Streamable HTTP, newest first."""

_DEFAULT_ALLOWED_HOSTS = ("127.0.0.1:*", "localhost:*", "[::1]:*")
_CORS_ALLOW_METHODS = "GET, HEAD, OPTIONS"
_CORS_HEADERS: tuple[tuple[bytes, bytes], ...] = (
    (b"access-control-allow-origin", b"*"),
    (b"access-control-allow-methods", _CORS_ALLOW_METHODS.encode()),
    (b"access-control-allow-headers", b"Content-Type, If-None-Match"),
    (b"access-control-expose-headers", b"ETag"),
)
_MIN_NAME_CHARS = 3
_MAX_NAME_CHARS = 200
_MAX_DESCRIPTION_CHARS = 100
_MAX_TITLE_CHARS = 100
_MAX_VERSION_CHARS = 255


class InvalidServerCardError(ValueError):
    """A Server Card configuration broke ``spec/server-card.md`` (SC2)."""

    def __init__(self, message: str) -> None:
        super().__init__(f"[AFD] server card {message}")


# RFC 3986 character classes, with AFD's ``'`` exclusion where SC2 asks for it.
_UNRESERVED_SUBDELIMS = r"A-Za-z0-9\-._~!$&()*+,;="
_REG_NAME = re.compile(rf"(?:[{_UNRESERVED_SUBDELIMS}]|%[0-9A-Fa-f]{{2}})+")
_IPVFUTURE = re.compile(rf"[vV][0-9A-Fa-f]+\.[{_UNRESERVED_SUBDELIMS}:]+")
_PCHAR = r"A-Za-z0-9\-._~!$&'()*+,;=:@"
_PATH = re.compile(rf"(?:/(?:[{_PCHAR}]|%[0-9A-Fa-f]{{2}})*)*")
_QUERY_OR_FRAGMENT = re.compile(rf"(?:[{_PCHAR}/?]|%[0-9A-Fa-f]{{2}})*")
_DISALLOWED_URI_CHARS = re.compile(r"[\"'\\<>`{}|^]")
_VISIBLE_ASCII = re.compile(r"[\x21-\x7e]+")
_NAME = re.compile(r"[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+")


def _require_str(what: str, value: object) -> str:
    if not isinstance(value, str):
        raise InvalidServerCardError(f"{what} must be a string")
    return value


def _parse_strict_port(port: str, *, allow_padded_port: bool = True) -> int | None:
    """Parse an ASCII decimal port in ``0..=65535``."""
    if not port or not port.isascii() or not port.isdigit():
        return None
    # Drop leading zeros before length and int() checks when zero-padded ports are allowed,
    # so thousands of zeros cannot trip Python's int_max_str_digits limit.
    digits = (port.lstrip("0") or "0") if allow_padded_port else port
    if len(digits) > 5:
        return None
    value = int(digits)
    return value if value <= 65535 else None


def _validate_authority(what: str, url: str, authority: str) -> None:
    def bad() -> InvalidServerCardError:
        return InvalidServerCardError(f"{what} {url!r} has an invalid host or port")

    if not authority or "@" in authority:
        raise InvalidServerCardError(f"{what} {url!r} must carry a valid host without userinfo")
    if authority.startswith("["):
        close = authority.find("]")
        if close < 0:
            raise bad()
        inner = authority[1:close]
        try:
            # Python accepts an RFC 4007 zone (`fe80::1%eth0`); RFC 3986 does not.
            if "%" in inner:
                raise ValueError(inner)
            ipaddress.IPv6Address(inner)
        except ValueError:
            if not _IPVFUTURE.fullmatch(inner):
                raise bad() from None
        after = authority[close + 1 :]
        if after and not (after.startswith(":") and _parse_strict_port(after[1:]) is not None):
            raise bad()
        return
    if "]" in authority:
        raise bad()
    host, sep, port = authority.partition(":")
    if not host or not _REG_NAME.fullmatch(host):
        raise bad()
    if sep and _parse_strict_port(port) is None:
        raise bad()


def _split_http_uri(what: str, url: str) -> str:
    """Validate ``scheme://authority`` (lowercase http or https) and return the rest."""
    if not url or not _VISIBLE_ASCII.fullmatch(url) or _DISALLOWED_URI_CHARS.search(url):
        raise InvalidServerCardError(f"{what} {url!r} must be a visible-ASCII http or https URI")
    scheme, sep, rest = url.partition("://")
    if not sep:
        raise InvalidServerCardError(f"{what} {url!r} must start with http:// or https://")
    if scheme not in ("http", "https"):
        raise InvalidServerCardError(f"{what} {url!r} must use a lowercase http or https scheme")
    match = re.search(r"[/?#]", rest)
    end = match.start() if match else len(rest)
    _validate_authority(what, url, rest[:end])
    return rest[end:]


def _validate_http_uri(what: str, url: str) -> None:
    tail = _split_http_uri(what, url)
    before_fragment, hash_sep, fragment = tail.partition("#")
    if hash_sep and ("#" in fragment or not _QUERY_OR_FRAGMENT.fullmatch(fragment)):
        raise InvalidServerCardError(f"{what} {url!r} has an invalid URI fragment")
    path, q_sep, query = before_fragment.partition("?")
    if q_sep and not _QUERY_OR_FRAGMENT.fullmatch(query):
        raise InvalidServerCardError(f"{what} {url!r} has an invalid URI query")
    if not _PATH.fullmatch(path):
        raise InvalidServerCardError(f"{what} {url!r} has an invalid URI path")


def _remote_url_path(url: str) -> str:
    """Validate the remote URL (no query or fragment) and derive ``<mcp-path>/server-card``."""
    if "?" in url or "#" in url:
        raise InvalidServerCardError(
            f"remote URL {url!r} must not contain query, fragment or disallowed URI characters"
        )
    tail = _split_http_uri("remote URL", url)
    if not _PATH.fullmatch(tail):
        raise InvalidServerCardError(f"remote URL {url!r} has an invalid URI path")
    return f"{tail.rstrip('/')}/server-card"


def _validate_bounded_text(what: str, value: str, maximum: int) -> None:
    if not value.strip() or len(value) > maximum:
        raise InvalidServerCardError(f"{what} must be 1 to {maximum} non-blank characters")


def _validate_version(version: str) -> None:
    if len(version) > _MAX_VERSION_CHARS:
        raise InvalidServerCardError(f"version must be at most {_MAX_VERSION_CHARS} characters")
    if version == "":
        return
    core = re.split(r"[-+]", version, maxsplit=1)[0]
    is_range = (
        version[0] in "^~><="
        or "*" in version
        or any(ch.isspace() for ch in version)
        or ("." in core and any(seg.lower() == "x" for seg in core.split(".")))
    )
    if is_range:
        raise InvalidServerCardError(
            f"version {version!r} must not be a version range or contain whitespace"
        )


@dataclass(frozen=True)
class ServerCardRepository:
    """Source repository metadata in a :class:`ServerCard` (SC2)."""

    source: str
    """Hosting service, such as ``"github"``."""
    url: str
    """Browsing or clone URL: an absolute lowercase ``http://`` or ``https://`` URI."""
    id: str | None = None
    """The hosting service's immutable repository identifier."""
    subfolder: str | None = None
    """Clean relative path inside a monorepo, such as ``"endpoints/umbel"``."""

    def __post_init__(self) -> None:
        source = _require_str("repository source", self.source)
        if not source.strip():
            raise InvalidServerCardError("repository source must not be empty")
        _validate_http_uri("repository url", _require_str("repository url", self.url))
        if self.id is not None and not _require_str("repository id", self.id).strip():
            raise InvalidServerCardError("repository id must not be empty")
        if self.subfolder is not None:
            subfolder = _require_str("repository subfolder", self.subfolder)
            if (
                not subfolder.strip()
                or subfolder.startswith("/")
                or "\\" in subfolder
                or any(seg in ("", ".", "..") for seg in subfolder.split("/"))
            ):
                raise InvalidServerCardError(
                    f"repository subfolder {subfolder!r} must be a clean relative path"
                )

    def to_json(self) -> dict[str, str]:
        out = {"source": self.source, "url": self.url}
        if self.id is not None:
            out["id"] = self.id
        if self.subfolder is not None:
            out["subfolder"] = self.subfolder
        return out


@dataclass(frozen=True)
class ServerCard:
    """Configuration for an opt-in MCP Server Card (``spec/server-card.md``, SEP-2127).

    Validated at construction, so an invalid card raises :class:`InvalidServerCardError` before
    any server serves it.
    """

    name: str
    """Reverse-DNS name, ``<namespace>/<server>`` (3 to 200 characters)."""
    description: str
    """Human-readable description, 1 to 100 characters."""
    remote_url: str
    """Public Streamable HTTP URL advertised in ``remotes[0].url``, such as
    ``https://example.com/mcp``. Its path decides the card route: ``<path>/server-card``."""
    version: str | None = None
    """Card ``version``. Defaults to the server's own ``version``; ``""`` withholds it. Version
    ranges (``^1.2.3``, ``1.x``, ...) are refused."""
    title: str | None = None
    """Display title, 1 to 100 characters."""
    website_url: str | None = None
    """Homepage or documentation URL (``http://`` or ``https://``)."""
    repository: ServerCardRepository | None = None
    """Source repository metadata."""
    supported_protocol_versions: Sequence[str] | None = None
    """Protocol versions advertised on the remote. Defaults to every version this server
    negotiates over HTTP; each listed version must be one of them."""
    path: str = field(init=False)
    """The HTTP route path, ``<mcp-path>/server-card`` (SC1)."""

    def __post_init__(self) -> None:
        name = _require_str("name", self.name)
        if not _MIN_NAME_CHARS <= len(name) <= _MAX_NAME_CHARS:
            raise InvalidServerCardError(
                f"name {name!r} must be between {_MIN_NAME_CHARS} and {_MAX_NAME_CHARS} characters"
            )
        if not _NAME.fullmatch(name):
            raise InvalidServerCardError(
                f"name {name!r} must match ^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$"
            )
        _validate_bounded_text(
            "description", _require_str("description", self.description), _MAX_DESCRIPTION_CHARS
        )
        object.__setattr__(
            self, "path", _remote_url_path(_require_str("remote_url", self.remote_url))
        )
        if self.version is not None:
            _validate_version(_require_str("version", self.version))
        if self.title is not None:
            _validate_bounded_text("title", _require_str("title", self.title), _MAX_TITLE_CHARS)
        if self.website_url is not None:
            _validate_http_uri("websiteUrl", _require_str("website_url", self.website_url))
        if self.repository is not None and not isinstance(self.repository, ServerCardRepository):
            raise InvalidServerCardError("repository must be a ServerCardRepository")
        if self.supported_protocol_versions is not None:
            object.__setattr__(
                self,
                "supported_protocol_versions",
                _validate_protocol_versions(self.supported_protocol_versions),
            )

    def to_json(self, fallback_version: str = "") -> dict[str, Any]:
        """The card document (SEP-2127), with an unset ``version`` taken from
        ``fallback_version``. Key order is fixed."""
        doc: dict[str, Any] = {"$schema": SERVER_CARD_SCHEMA_URL, "name": self.name}
        if self.title is not None:
            doc["title"] = self.title
        doc["description"] = self.description
        doc["version"] = self.version if self.version is not None else fallback_version
        if self.website_url is not None:
            doc["websiteUrl"] = self.website_url
        if self.repository is not None:
            doc["repository"] = self.repository.to_json()
        doc["remotes"] = [
            {
                "type": "streamable-http",
                "url": self.remote_url,
                "supportedProtocolVersions": list(
                    self.supported_protocol_versions or SERVER_CARD_NEGOTIATED_VERSIONS
                ),
            }
        ]
        return doc

    def prepare(self, fallback_version: str) -> PreparedServerCard:
        """Resolve ``version`` and freeze the bytes and ``ETag`` served on every request."""
        version = self.version if self.version is not None else fallback_version
        _validate_version(version)
        document = self.to_json(version)
        body = (json.dumps(document, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
        return PreparedServerCard(card=self, document=document, body=body, etag=compute_etag(body))


def _validate_protocol_versions(versions: Iterable[object]) -> tuple[str, ...]:
    if isinstance(versions, str | bytes):
        raise InvalidServerCardError("supported_protocol_versions must be a list of strings")
    out: list[str] = []
    for version in versions:
        if not isinstance(version, str) or not _VISIBLE_ASCII.fullmatch(version):
            raise InvalidServerCardError(
                f"protocol version {version!r} must be non-empty visible ASCII"
            )
        if version not in SERVER_CARD_NEGOTIATED_VERSIONS:
            raise InvalidServerCardError(
                f"protocol version {version!r} is not supported by this server"
            )
        if version in out:
            raise InvalidServerCardError(f"protocol version {version!r} is listed more than once")
        out.append(version)
    if not out:
        raise InvalidServerCardError("supported_protocol_versions must not be empty")
    return tuple(out)


def compute_etag(body: bytes) -> str:
    """Strong ``ETag``: the first 32 lowercase hex characters (128 bits) of SHA-256 of ``body``."""
    return f'"{hashlib.sha256(body).hexdigest()[:32]}"'


@dataclass(frozen=True)
class PreparedServerCard:
    """A :class:`ServerCard` ready to serve: frozen bytes, ``ETag`` and route."""

    card: ServerCard
    document: dict[str, Any]
    body: bytes
    etag: str

    @property
    def path(self) -> str:
        return self.card.path


def _trim_ows(value: bytes) -> bytes:
    return value.strip(b" \t")


def _strip_weak(tag: bytes) -> bytes:
    return tag[2:] if tag.startswith(b"W/") else tag


def _is_quoted_tag(tag: bytes) -> bool:
    return len(tag) >= 2 and tag[:1] == b'"' and tag[-1:] == b'"' and b'"' not in tag[1:-1]


def _split_outside_quotes(value: bytes) -> list[bytes]:
    parts: list[bytes] = []
    in_quotes = False
    start = 0
    for i, byte in enumerate(value):
        if byte == 0x22:
            in_quotes = not in_quotes
        elif byte == 0x2C and not in_quotes:
            parts.append(value[start:i])
            start = i + 1
    parts.append(value[start:])
    return parts


def etag_matches(if_none_match: str | bytes, etag: str) -> bool:
    """RFC 9110 §13.1.2 weak comparison of an ``If-None-Match`` value against ``etag`` (SC5).

    Matches ``*``, an exact quoted tag, a ``W/`` weak tag, or any tag in a comma-separated list.
    Unquoted tags and a lowercase ``w/`` do not match. Compares raw bytes, so an ``obs-text``
    byte (``0x80``-``0xFF``) in another tag of the list leaves a valid match intact.
    """
    raw = if_none_match.encode("latin-1") if isinstance(if_none_match, str) else if_none_match
    trimmed = _trim_ows(raw)
    if not trimmed:
        return False
    if trimmed == b"*":
        return True
    target = _strip_weak(etag.encode("ascii"))
    if not _is_quoted_tag(target):
        return False
    return any(
        _is_quoted_tag(bare) and bare == target
        for bare in (_strip_weak(_trim_ows(part)) for part in _split_outside_quotes(trimmed))
    )


_Scope = MutableMapping[str, Any]
_Receive = Callable[[], Awaitable[MutableMapping[str, Any]]]
_Send = Callable[[MutableMapping[str, Any]], Awaitable[None]]


def _parse_host(raw: bytes, *, allow_padded_port: bool = True) -> tuple[str, int | None] | None:
    """Strictly parse ``host[:port]``: no userinfo, a valid bracketed IPv6, a numeric port."""
    try:
        text = raw.decode("ascii")
    except UnicodeDecodeError:
        return None
    if not text or not _VISIBLE_ASCII.fullmatch(text) or any(c in text for c in "@/?#\\"):
        return None
    if text.startswith("["):
        close = text.find("]")
        if close < 0:
            return None
        if "%" in text[1:close]:
            return None
        try:
            host = str(ipaddress.IPv6Address(text[1:close]))
        except ValueError:
            return None
        after = text[close + 1 :]
        if not after:
            return f"[{host}]", None
        if not after.startswith(":"):
            return None
        parsed_port = _parse_strict_port(after[1:], allow_padded_port=allow_padded_port)
        return (f"[{host}]", parsed_port) if parsed_port is not None else None
    if "]" in text:
        return None
    host, sep, port = text.partition(":")
    if not _REG_NAME.fullmatch(host) or ":" in port:
        return None
    if sep:
        parsed_port = _parse_strict_port(port, allow_padded_port=allow_padded_port)
        return (host.lower(), parsed_port) if parsed_port is not None else None
    return host.lower(), None


def _host_allowed(host: str, port: int | None, allowed_hosts: Sequence[str]) -> bool:
    """Match ``allowed_hosts`` entries: bare ``host`` and ``host:*`` match any port or no port;
    ``host:port`` matches only that exact port."""
    for entry in allowed_hosts:
        entry = entry.strip()
        if entry.endswith(":*"):
            parsed = _parse_host(entry[:-2].encode(), allow_padded_port=False)
            if parsed is not None and parsed[0] == host:
                return True
            continue
        parsed = _parse_host(entry.encode(), allow_padded_port=False)
        if parsed is not None and parsed[0] == host and parsed[1] in (None, port):
            return True
    return False


async def _plain(
    send: _Send, status: int, text: str, extra: Sequence[tuple[bytes, bytes]] = ()
) -> None:
    body = text.encode()
    await send(
        {
            "type": "http.response.start",
            "status": status,
            "headers": [
                (b"content-type", b"text/plain; charset=utf-8"),
                (b"content-length", str(len(body)).encode()),
                (b"cache-control", b"no-store"),
                (b"x-content-type-options", b"nosniff"),
                *extra,
            ],
        }
    )
    await send({"type": "http.response.body", "body": body})


async def _body_exceeds(scope: _Scope, receive: _Receive, max_body_bytes: int) -> bool:
    for name, value in scope.get("headers", ()):
        if name.lower() == b"content-length":
            try:
                if int(value.strip()) > max_body_bytes:
                    return True
            except ValueError:
                pass
    size = 0
    while True:
        message = await receive()
        if message.get("type") != "http.request":
            return False
        size += len(message.get("body", b""))
        if size > max_body_bytes:
            return True
        if not message.get("more_body", False):
            return False


def _host_refusal(scope: _Scope, allowed_hosts: Sequence[str]) -> tuple[int, str] | None:
    """SC6: ``(status, message)`` for a missing, repeated, malformed or disallowed ``Host``;
    ``None`` when the request may be served."""
    hosts = [v for k, v in scope.get("headers", ()) if k.lower() == b"host"]
    if len(hosts) > 1:
        return 400, "Bad Request: multiple Host headers\n"
    if not hosts:
        return 400, "Bad Request: missing Host header\n"
    parsed = _parse_host(hosts[0])
    if parsed is None:
        return 400, "Bad Request: Invalid Host header\n"
    if not _host_allowed(parsed[0], parsed[1], allowed_hosts):
        return 421, "Misdirected Request: Host header is not allowed\n"
    return None


def wrap_server_card(
    app: Any,
    card: PreparedServerCard,
    *,
    allowed_hosts: Sequence[str] | None,
    max_body_bytes: int,
    nested_mount: bool = False,
) -> Any:
    """Serve ``card`` in front of ``app`` (SC1 to SC6).

    Requests to the card route answer before ``app`` and any authorization layer it holds,
    behind ``Host`` validation and ``max_body_bytes``; every other request reaches ``app``
    unchanged. ``allowed_hosts`` entries match case-insensitively (with normalized IPv6
    addresses): a bare ``host`` or ``host:*`` matches that host with any port or no port, while
    ``host:port`` matches that host only when the request carries that exact numeric port (a
    missing or different port is refused); ``None`` fails closed to the loopback hosts.
    ``nested_mount`` also matches ``/server-card``, for an app mounted under a prefix-stripping
    router.

    The route is matched on the raw request path. An absolute-form target for the card route
    that an ASGI server passes through in ``raw_path`` (uvicorn with h11) is refused with 400,
    whatever its authority, as TypeScript refuses it; behind a uvicorn ``root_path``, which is
    prepended to the target, it reaches ``app`` instead and never the card. uvicorn with httptools
    passes only the target's path, so there SC6's Host and target-authority comparison cannot
    run: the card answers as for an origin-form request, behind the same Host checks.
    """
    hosts = tuple(allowed_hosts) if allowed_hosts is not None else _DEFAULT_ALLOWED_HOSTS
    etag_header = card.etag.encode("ascii")
    length_header = str(len(card.body)).encode("ascii")
    cache = SERVER_CARD_CACHE_CONTROL.encode("ascii")

    async def serve(scope: _Scope, receive: _Receive, send: _Send) -> None:
        refusal = _host_refusal(scope, hosts)
        if refusal is not None:
            await _plain(send, *refusal)
            return
        if await _body_exceeds(scope, receive, max_body_bytes):
            await _plain(send, 413, "Payload Too Large\n")
            return
        method = scope.get("method", "GET")
        if method == "OPTIONS":
            await send(
                {
                    "type": "http.response.start",
                    "status": 204,
                    "headers": [
                        *_CORS_HEADERS,
                        (b"cache-control", cache),
                        (b"x-content-type-options", b"nosniff"),
                    ],
                }
            )
            await send({"type": "http.response.body", "body": b""})
            return
        if method not in ("GET", "HEAD"):
            await _plain(
                send, 405, "Method Not Allowed\n", ((b"allow", _CORS_ALLOW_METHODS.encode()),)
            )
            return
        matched = any(
            etag_matches(v, card.etag)
            for k, v in scope.get("headers", ())
            if k.lower() == b"if-none-match"
        )
        common = [
            (b"etag", etag_header),
            (b"cache-control", cache),
            (b"x-content-type-options", b"nosniff"),
            *_CORS_HEADERS,
        ]
        if matched:
            await send({"type": "http.response.start", "status": 304, "headers": common})
            await send({"type": "http.response.body", "body": b""})
            return
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [
                    (b"content-type", SERVER_CARD_MEDIA_TYPE.encode("ascii")),
                    (b"content-length", length_header),
                    *common,
                ],
            }
        )
        await send({"type": "http.response.body", "body": b"" if method == "HEAD" else card.body})

    return _ServerCardAsgiApp(app, card.path, nested_mount, serve)


class _ServerCardAsgiApp:
    """ASGI wrapper serving the card route, proxying Starlette attributes (e.g. ``router``)."""

    def __init__(
        self,
        app: Any,
        path: str,
        nested_mount: bool,
        serve: Callable[[_Scope, _Receive, _Send], Awaitable[None]],
    ) -> None:
        self._app = app
        self._path = path
        self._nested_mount = nested_mount
        self._serve = serve

    async def __call__(self, scope: _Scope, receive: _Receive, send: _Send) -> None:
        if scope.get("type") == "http":
            # Compare the raw path, as TypeScript and Rust do: `path` is percent-decoded, so
            # `/a%20b/mcp/server-card` would miss and `/mcp%2Fserver-card` would match.
            raw = scope.get("raw_path")
            target = raw.split(b"?", 1)[0].decode("latin-1") if raw else scope.get("path", "")
            nested = self._nested_mount and scope.get("path") == "/server-card"
            scheme, sep, rest = target.partition("://")
            if sep and "/" not in scheme:  # absolute-form (RFC 9112 section 3.2.2)
                if nested or "/" + rest.partition("/")[2] == self._path:
                    await _plain(send, 400, "Bad Request: Invalid request target\n")
                    return
            elif target == self._path or (
                nested and target.endswith("/server-card") and not target.startswith("//")
            ):
                await self._serve(scope, receive, send)
                return
        await self._app(scope, receive, send)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._app, name)
