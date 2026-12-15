"""A client for a host served over HTTP (``botcore.host_http``): call, catalog, docs, upload.

Standard library only, so scripts and agents need no extras. Every method returns a
CommandResult as a dict. When the server cannot be reached, or answers with a gateway or
server failure, the result is an error with ``unavailable_code`` (``HOST_UNAVAILABLE`` by
default; the factory gateway's CLI passes ``GATEWAY_UNAVAILABLE``) and a suggestion, never an
exception, so a caller never falls back to another way of writing.
"""

from __future__ import annotations

import errno
import http.client
import json
import socket
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import Any, TypeVar

_F = TypeVar("_F", bound=Callable[..., Any])

DEFAULT_TIMEOUT_SECONDS = 330.0  # Longer than a gateway-wait's own five minutes.

_PRE_CONNECT_ERRNOS = frozenset(
    code
    for name in ("ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EADDRNOTAVAIL")
    if (code := getattr(errno, name, None)) is not None
)


def _is_pre_connect_error(reason: Any) -> bool:
    """True only when ``reason`` proves no request bytes left the client."""
    if isinstance(reason, (ConnectionRefusedError, socket.gaierror)):
        return True
    if isinstance(reason, OSError) and reason.errno in _PRE_CONNECT_ERRNOS:
        return True
    return False


_DEFAULT_TOKEN_EXCLUDED_ROUTES = frozenset({"owner"})


def _is_safe_segment(segment: str) -> bool:
    """True when ``segment`` is a single safe path segment without delimiters or controls."""
    return (
        bool(segment)
        and segment not in (".", "..")
        and not any(
            ch in "/\\?#" or ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in segment
        )
    )


def _default_route_token_path(name: str, route: str) -> Path | None:
    """Default per-route token path ``~/.config/<name>/<route>.token`` for non-owner routes.

    Returns ``None`` when ``name`` or ``route`` is not a single safe filename segment, when the
    route is excluded from on-disk default files (``owner``), or when the home directory cannot
    be resolved.
    """
    if (
        not _is_safe_segment(name)
        or not _is_safe_segment(route)
        or ":" in name
        or ":" in route
        or route.lower() in _DEFAULT_TOKEN_EXCLUDED_ROUTES
    ):
        return None
    try:
        base = Path.home()
    except (RuntimeError, OSError):
        return None
    return base / ".config" / name / f"{route}.token"


def _is_token_safe(value: str) -> bool:
    """True when ``value`` is non-empty printable ASCII without whitespace or controls."""
    return bool(value) and all(33 <= ord(ch) < 127 for ch in value)


def load_token(
    token: str | None = None, token_file: str | None = None
) -> tuple[str | None, str | None, str | None, str | None]:
    """Load and validate a bearer token from an inline value or regular file (with ``~`` expansion).

    Returns ``(token, error_code, detail, expanded_path)``. Rejects non-regular files (such as
    FIFOs or directories) before reading so startup never blocks, and catches ``RuntimeError`` when
    expanding ``~unknownuser``.
    """
    import os
    import stat
    from pathlib import Path

    resolved = (token or "").strip()
    if resolved:
        if not _is_token_safe(resolved):
            return None, "INVALID_CONFIG", "contains whitespace or non-ASCII characters", None
        return resolved, None, None, None
    path_str = (token_file or "").strip()
    if not path_str:
        return None, "MISSING_CONFIG", "missing", None
    try:
        expanded = Path(path_str).expanduser()
    except (RuntimeError, OSError) as exc:
        return None, "TOKEN_UNREADABLE", f"unreadable ({type(exc).__name__})", None
    flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
    try:
        fd = os.open(expanded, flags)
    except OSError as exc:
        # Windows denies opening a directory before fstat can classify it.
        if isinstance(exc, PermissionError) and os.path.isdir(expanded):
            return None, "TOKEN_UNREADABLE", "not a regular file", None
        return None, "TOKEN_UNREADABLE", f"unreadable ({type(exc).__name__})", None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            return None, "TOKEN_UNREADABLE", "not a regular file", None
        chunks: list[bytes] = []
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            chunks.append(chunk)
        resolved = b"".join(chunks).decode("utf-8").strip()
    except (OSError, UnicodeDecodeError) as exc:
        return None, "TOKEN_UNREADABLE", f"unreadable ({type(exc).__name__})", None
    finally:
        os.close(fd)
    if not resolved:
        return None, "TOKEN_UNREADABLE", "is empty", None
    if not _is_token_safe(resolved):
        return None, "INVALID_CONFIG", "contains whitespace or non-ASCII characters", None
    return resolved, None, None, str(expanded)


def _error(code: str, message: str, suggestion: str, **details: Any) -> dict[str, Any]:
    body: dict[str, Any] = {"code": code, "message": message, "suggestion": suggestion}
    if details:
        body["details"] = details
    return {"success": False, "error": body}


class _NoRedirects(urllib.request.HTTPRedirectHandler):
    """A served host never redirects; following one would carry the token elsewhere."""

    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


_OPENER = urllib.request.build_opener(_NoRedirects)


class HostClient:
    """Calls one route of a served host with one token."""

    def __init__(
        self,
        base_url: str,
        route: str,
        token: str,
        *,
        unavailable_code: str = "HOST_UNAVAILABLE",
        timeout: float = DEFAULT_TIMEOUT_SECONDS,
    ) -> None:
        cleaned_url = base_url.rstrip("/")
        if "?" in cleaned_url or "#" in cleaned_url:
            raise ValueError(
                "Host URL must be http://<host>[:<port>] or https://<host>[:<port>] "
                "without credentials, query, or fragment"
            )
        try:
            parsed = urllib.parse.urlsplit(cleaned_url)
            _ = parsed.port
        except ValueError:
            raise ValueError(
                "Host URL must be http://<host>[:<port>] or https://<host>[:<port>] "
                "without credentials, query, or fragment"
            ) from None
        if (
            parsed.scheme not in ("http", "https")
            or not parsed.hostname
            or parsed.username is not None
            or parsed.password is not None
            or parsed.query
            or parsed.fragment
        ):
            raise ValueError(
                "Host URL must be http://<host>[:<port>] or https://<host>[:<port>] "
                "without credentials, query, or fragment"
            )
        cleaned_route = route.strip("/")
        if not _is_safe_segment(cleaned_route):
            raise ValueError("Host route must be a single path segment")
        if not _is_token_safe(token):
            raise ValueError(
                "Host token must contain only printable ASCII characters without whitespace"
            )
        self.base_url = cleaned_url
        self.route = cleaned_route
        self.token = token
        self.unavailable_code = unavailable_code
        self.timeout = timeout

    def call(
        self,
        command: str,
        arguments: dict[str, Any] | None = None,
        *,
        on_behalf_of: str | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {"command": command, "arguments": arguments or {}}
        if on_behalf_of:
            body["onBehalfOf"] = on_behalf_of
        return self._send("POST", "call", json.dumps(body).encode(), "application/json")

    def catalog(self) -> dict[str, Any]:
        return self._send("GET", "catalog")

    def docs(self, topic: str) -> dict[str, Any]:
        return self._send("GET", f"docs/{topic}")

    def upload(self, data: bytes, params: dict[str, Any] | None = None) -> dict[str, Any]:
        path = "uploads"
        if params:
            path += "?" + urllib.parse.urlencode(params)
        return self._send("POST", path, data, "application/octet-stream")

    def _unavailable(self, reason: str, *, reached: bool = False) -> dict[str, Any]:
        """``reached``: the request may have arrived (a timeout, or a proxy's 502/503/504),
        so its outcome is unknown; otherwise the connection never opened."""
        outcome = (
            "The call may or may not have run. Read the state before acting on it, or retry the "
            "same call: the factory gateway's writes are idempotent, and a repeated upload only "
            "returns another id"
            if reached
            else "Nothing was sent. Retry the same call when it is back"
        )
        return _error(
            self.unavailable_code,
            f"{self.base_url}/{self.route} cannot be reached: {reason}",
            f"{outcome}; do not write another way",
            url=f"{self.base_url}/{self.route}",
            outcomeKnown=not reached,
        )

    def _send(
        self, method: str, path: str, data: bytes | None = None, content_type: str | None = None
    ) -> dict[str, Any]:
        request = urllib.request.Request(
            f"{self.base_url}/{self.route}/{path}", data=data, method=method
        )
        # Unredirected: never copied onto a redirect, which _NoRedirects refuses anyway.
        request.add_unredirected_header("Authorization", f"Bearer {self.token}")
        request.add_header("Accept", "application/json")
        if content_type:
            request.add_header("Content-Type", content_type)
        try:
            with _OPENER.open(request, timeout=self.timeout) as response:
                parsed: dict[str, Any] = json.loads(response.read() or b"{}")
                return parsed
        except urllib.error.HTTPError as exc:
            if exc.code in (502, 503, 504) or 300 <= exc.code < 400:
                return self._unavailable(f"HTTP {exc.code}", reached=True)
            try:
                error_payload: dict[str, Any] = json.loads(exc.read() or b"{}")
                return error_payload
            except ValueError:
                return self._unavailable(f"HTTP {exc.code} without a result", reached=True)
        except urllib.error.URLError as exc:
            reason = exc.reason
            reached = not _is_pre_connect_error(reason)
            return self._unavailable(str(reason), reached=reached)
        except (TimeoutError, ConnectionResetError, http.client.HTTPException) as exc:
            return self._unavailable(str(exc) or type(exc).__name__, reached=True)
        except ConnectionError as exc:
            return self._unavailable(str(exc), reached=not _is_pre_connect_error(exc))
        except ValueError:
            return self._unavailable("an answer that is not JSON", reached=True)


def resolve_remote_client(
    name: str,
    env_prefix: str,
    unavailable_code: str,
    setup_doc: str | None,
    url: str | None,
    route: str | None,
    token: str | None,
) -> HostClient | dict[str, Any]:
    """Resolve URL, route and token from CLI options, environment variables, or default files.

    When neither an inline token nor ``<env_prefix>_TOKEN_FILE`` is set, non-owner routes fall
    back to ``~/.config/<name>/<route>.token`` if that file exists. The ``owner`` route never
    reads an on-disk default file.
    """
    import os

    doc_hint = f" See {setup_doc}." if setup_doc else ""
    resolved_url = (url or os.environ.get(f"{env_prefix}_URL") or "").strip()
    raw_route = (route or os.environ.get(f"{env_prefix}_ROUTE") or "").strip()
    resolved_route = raw_route.strip("/")
    if raw_route and not _is_safe_segment(resolved_route):
        return _error(
            "INVALID_CONFIG",
            f"{env_prefix}_ROUTE must be a single path segment",
            f"Set {env_prefix}_ROUTE to a single route name.{doc_hint}",
        )
    inline_token = (token or os.environ.get(f"{env_prefix}_TOKEN") or "").strip()
    token_file = (os.environ.get(f"{env_prefix}_TOKEN_FILE") or "").strip()
    used_default_file = False
    default_label = f"~/.config/{name}/{resolved_route}.token"
    if inline_token or token_file:
        loaded_token, token_err_code, token_err_detail, _ = load_token(inline_token, token_file)
    else:
        loaded_token, token_err_code, token_err_detail = None, "MISSING_CONFIG", "missing"
        default_path = _default_route_token_path(name, resolved_route)
        if default_path is not None:
            try:
                os.lstat(default_path)
            except FileNotFoundError:
                pass
            except OSError as exc:
                used_default_file = True
                token_err_code = "TOKEN_UNREADABLE"
                token_err_detail = f"unreadable ({type(exc).__name__})"
            else:
                used_default_file = True
                loaded_token, token_err_code, token_err_detail, _ = load_token(
                    token_file=str(default_path)
                )
    if token_err_code == "TOKEN_UNREADABLE":
        if used_default_file:
            if token_err_detail == "is empty":
                return _error(
                    "TOKEN_UNREADABLE",
                    f"Default token file {default_label} is empty",
                    f"Write the route's token to {default_label}, or set "
                    f"{env_prefix}_TOKEN_FILE or {env_prefix}_TOKEN.{doc_hint}",
                )
            return _error(
                "TOKEN_UNREADABLE",
                f"Could not read default token file {default_label} ({token_err_detail})",
                f"Check the path and permissions of {default_label}, or set "
                f"{env_prefix}_TOKEN_FILE or {env_prefix}_TOKEN.{doc_hint}",
            )
        if token_err_detail == "is empty":
            return _error(
                "TOKEN_UNREADABLE",
                f"{env_prefix}_TOKEN_FILE is empty",
                f"Write the route's token to {env_prefix}_TOKEN_FILE, or set "
                f"{env_prefix}_TOKEN.{doc_hint}",
            )
        return _error(
            "TOKEN_UNREADABLE",
            f"Could not read {env_prefix}_TOKEN_FILE ({token_err_detail})",
            f"Check the path and permissions of {env_prefix}_TOKEN_FILE, or set "
            f"{env_prefix}_TOKEN.{doc_hint}",
        )
    resolved_token = loaded_token or (inline_token if token_err_code == "INVALID_CONFIG" else "")
    missing = [
        label
        for label, value in (
            ("URL", resolved_url),
            ("ROUTE", resolved_route),
            ("TOKEN", resolved_token if token_err_code != "INVALID_CONFIG" else "invalid"),
        )
        if not value
    ]
    if missing:
        names = ", ".join(
            f"{env_prefix}_TOKEN_FILE (or {env_prefix}_TOKEN)"
            if label == "TOKEN"
            else f"{env_prefix}_{label}"
            for label in missing
        )
        missing_vars: list[str] = []
        for label in missing:
            if label == "TOKEN":
                missing_vars.extend([f"{env_prefix}_TOKEN_FILE", f"{env_prefix}_TOKEN"])
            else:
                missing_vars.append(f"{env_prefix}_{label}")
        return _error(
            "MISSING_CONFIG",
            f"Missing required {name} configuration: {names}",
            f"Set {names} in your environment or pass the matching option.{doc_hint}",
            missing=missing_vars,
        )
    if token_err_code == "INVALID_CONFIG" or not loaded_token:
        if used_default_file:
            return _error(
                "INVALID_CONFIG",
                f"Default token file {default_label} contains whitespace or non-ASCII characters",
                f"Check {default_label}, {env_prefix}_TOKEN_FILE, or {env_prefix}_TOKEN for "
                f"stray characters or reissue the token.{doc_hint}",
            )
        return _error(
            "INVALID_CONFIG",
            f"{env_prefix}_TOKEN contains whitespace or non-ASCII characters",
            f"Check {env_prefix}_TOKEN_FILE or {env_prefix}_TOKEN for stray characters or "
            f"reissue the token.{doc_hint}",
        )
    try:
        return HostClient(
            resolved_url,
            resolved_route,
            loaded_token,
            unavailable_code=unavailable_code,
        )
    except ValueError:
        return _error(
            "INVALID_CONFIG",
            f"Invalid {env_prefix}_URL, {env_prefix}_ROUTE, or token configuration",
            f"Set {env_prefix}_URL to http://<address>:<port> (or https://...) without "
            f"credentials, query, or fragment, and {env_prefix}_ROUTE to a single route name."
            f"{doc_hint}",
        )


_resolve_remote_client = resolve_remote_client


def create_remote_cli(
    name: str,
    *,
    env_prefix: str,
    unavailable_code: str = "HOST_UNAVAILABLE",
    setup_doc: str | None = None,
) -> Any:
    """A click CLI calling a served host: ``call``, ``catalog``, ``docs``, ``upload`` and ``mcp``.

    The URL, route and token come from ``--url``/``--route``/``--token`` or
    ``<env_prefix>_URL``, ``<env_prefix>_ROUTE`` and ``<env_prefix>_TOKEN`` (or a file named
    by ``<env_prefix>_TOKEN_FILE``, falling back to ``~/.config/<name>/<route>.token`` for
    non-owner routes). Output is the CommandResult as JSON (except ``mcp``, which
    serves JSON-RPC over stdio unless ``--check`` is passed); the exit code is 0 on success,
    1 on a refusal or missing configuration, and 2 when the host cannot be reached.
    """
    import sys
    from pathlib import Path

    import click

    def resolve_client(
        url: str | None, route: str | None, token: str | None
    ) -> HostClient | dict[str, Any]:
        return _resolve_remote_client(
            name, env_prefix, unavailable_code, setup_doc, url, route, token
        )

    def client(url: str | None, route: str | None, token: str | None) -> HostClient:
        resolved = resolve_client(url, route, token)
        if isinstance(resolved, dict):
            err = resolved.get("error") or {}
            message = err.get("message") or "Invalid host configuration"
            suggestion = err.get("suggestion")
            raise click.UsageError(f"{message}. {suggestion}" if suggestion else str(message))
        return resolved

    def emit(result: dict[str, Any]) -> None:
        click.echo(json.dumps(result, indent=2))
        if result.get("success"):
            sys.exit(0)
        code = (result.get("error") or {}).get("code")
        sys.exit(2 if code == unavailable_code else 1)

    options = [
        click.option("--url", default=None, help=f"Base URL ({env_prefix}_URL)"),
        click.option("--route", default=None, help=f"Route ({env_prefix}_ROUTE)"),
        click.option("--token", default=None, help=f"Bearer token ({env_prefix}_TOKEN)"),
    ]

    def with_options(function: _F) -> _F:
        wrapped: Any = function
        for option in reversed(options):
            wrapped = option(wrapped)
        return wrapped  # type: ignore[no-any-return]

    @click.group(name=name)
    def group() -> None:
        """Call a served host's commands."""

    @group.command("call")
    @click.argument("command")
    @click.option("--args", "arguments", default="{}", help="Arguments as a JSON object")
    @click.option("--on-behalf-of", default=None, help="Who this call serves, as you say")
    @with_options
    def call_cmd(
        command: str,
        arguments: str,
        on_behalf_of: str | None,
        url: str | None,
        route: str | None,
        token: str | None,
    ) -> None:
        """Call COMMAND with --args '{...}'."""
        try:
            parsed = json.loads(arguments)
        except ValueError as exc:
            raise click.BadParameter(f"--args is not JSON: {exc}") from None
        emit(client(url, route, token).call(command, parsed, on_behalf_of=on_behalf_of))

    @group.command("catalog")
    @with_options
    def catalog_cmd(url: str | None, route: str | None, token: str | None) -> None:
        """List the route's commands and their schemas."""
        result = client(url, route, token).catalog()
        emit(result if "success" in result else {"success": True, "data": result})

    @group.command("docs")
    @click.argument("topic")
    @with_options
    def docs_cmd(topic: str, url: str | None, route: str | None, token: str | None) -> None:
        """Read a documentation topic."""
        result = client(url, route, token).docs(topic)
        emit(result if "success" in result else {"success": True, "data": result})

    @group.command("upload")
    @click.argument("file", type=click.Path(exists=True, dir_okay=False, path_type=Path))
    @click.option(
        "--param", "params", multiple=True, help="A query parameter KEY=VALUE (repeatable)"
    )
    @with_options
    def upload_cmd(
        file: Path,
        params: tuple[str, ...],
        url: str | None,
        route: str | None,
        token: str | None,
    ) -> None:
        """Upload FILE (a git bundle for the factory gateway); prints its upload id."""
        pairs = dict(param.split("=", 1) for param in params if "=" in param)
        emit(client(url, route, token).upload(file.read_bytes(), pairs))

    @group.command("mcp")
    @click.option(
        "--check",
        is_flag=True,
        help="Verify MCP initialize and tools/list against the route and print a CommandResult",
    )
    @with_options
    def mcp_cmd(
        check: bool,
        url: str | None,
        route: str | None,
        token: str | None,
    ) -> None:
        """Serve the route's MCP endpoint over stdio (reads URL, route and token from env)."""
        from botcore.host_mcp_proxy import StdioMcpProxy, UnconfiguredMcpServer, check_mcp_route

        resolved = resolve_client(url, route, token)
        if isinstance(resolved, dict):
            if check:
                emit(resolved)
            sys.exit(UnconfiguredMcpServer(name, resolved).serve())
        if check:
            emit(check_mcp_route(resolved))
        sys.exit(StdioMcpProxy(resolved).serve())

    return group
