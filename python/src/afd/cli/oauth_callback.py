"""Loopback ``127.0.0.1`` OAuth 2.1 authorization callback server (``spec/authorization.md``, M9.3).

Accepts a single ``GET /callback`` on an ephemeral or explicitly configured port on
``127.0.0.1``, validates ``state`` in constant time, verifies RFC 9207 ``iss`` before
processing either ``error`` or ``code``, responds with static CSP-hardened HTML that echoes
no query parameters, flushes the response, and closes cleanly before token exchange.
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
from collections.abc import Mapping
from urllib.parse import parse_qs, urlsplit

from afd.cli.oauth_protocol import OAuthFlowError, sanitize_oauth_error_code

# Default timeout waiting for interactive browser authorization callback (seconds).
DEFAULT_LOGIN_TIMEOUT_S = 300.0
# Cap on invalid/unmatched requests accepted by the loopback callback server before aborting.
MAX_INVALID_CALLBACKS = 10

_SUCCESS_HTML = (
    '<!doctype html><html><head><meta charset="utf-8">'
    "<title>AFD CLI Authorized</title></head><body>"
    "<h1>Authorization complete</h1>"
    "<p>You can close this tab and return to your terminal.</p>"
    "</body></html>"
)
_DENIED_HTML = (
    '<!doctype html><html><head><meta charset="utf-8">'
    "<title>AFD CLI Authorization Denied</title></head><body>"
    "<h1>Authorization failed</h1>"
    "<p>The authorization was denied or cancelled. Return to your terminal for details.</p>"
    "</body></html>"
)
_INVALID_HTML = (
    '<!doctype html><html><head><meta charset="utf-8">'
    "<title>Invalid OAuth Callback</title></head><body>"
    "<h1>Invalid callback</h1>"
    "<p>This request was rejected.</p>"
    "</body></html>"
)


def _format_html_response(
    status: int,
    reason: str,
    html: str,
    extra_headers: Mapping[str, str] | None = None,
) -> bytes:
    body = html.encode("utf-8")
    lines = [
        f"HTTP/1.1 {status} {reason}",
        "Content-Type: text/html; charset=utf-8",
        "Cache-Control: no-store",
        "Content-Security-Policy: default-src 'none'",
        "X-Content-Type-Options: nosniff",
        "Connection: close",
        f"Content-Length: {len(body)}",
    ]
    if extra_headers:
        for key, value in extra_headers.items():
            lines.append(f"{key}: {value}")
    header_bytes = ("\r\n".join(lines) + "\r\n\r\n").encode("ascii")
    return header_bytes + body


class LoopbackCallbackServer:
    """Loopback ``127.0.0.1`` HTTP listener awaiting one OAuth authorization callback (M9.3)."""

    def __init__(
        self,
        *,
        server: asyncio.AbstractServer,
        port: int,
        future: asyncio.Future[str],
        writers: set[asyncio.StreamWriter],
        timer_handle: asyncio.TimerHandle | None,
        cancel_task: asyncio.Task[None] | None,
    ) -> None:
        self._server = server
        self._port = port
        self._future = future
        self._writers = writers
        self._timer_handle = timer_handle
        self._cancel_task = cancel_task

    @property
    def port(self) -> int:
        return self._port

    @property
    def redirect_uri(self) -> str:
        return f"http://127.0.0.1:{self._port}/callback"

    async def wait_for_code(self) -> str:
        return await self._future

    async def close(self) -> None:
        if self._timer_handle is not None:
            self._timer_handle.cancel()
            self._timer_handle = None
        if self._cancel_task is not None and not self._cancel_task.done():
            self._cancel_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._cancel_task
            self._cancel_task = None
        for writer in list(self._writers):
            with contextlib.suppress(Exception):
                writer.close()
        self._writers.clear()
        self._server.close()
        with contextlib.suppress(Exception):
            await self._server.wait_closed()


async def start_loopback_callback_server(
    *,
    expected_state: str,
    expected_issuer: str,
    require_issuer: bool,
    port: int = 0,
    timeout_s: float = DEFAULT_LOGIN_TIMEOUT_S,
    cancel_event: asyncio.Event | None = None,
) -> LoopbackCallbackServer:
    """Start a loopback ``127.0.0.1`` HTTP server waiting for one OAuth callback (M9.3)."""
    if isinstance(port, bool) or not isinstance(port, int) or port < 0 or port > 65535:
        raise OAuthFlowError(
            "OAUTH_INVALID_PORT",
            f"Invalid loopback redirect port: {port}.",
            "Use a port between 1 and 65535, or omit --redirect-port for an ephemeral port.",
        )

    loop = asyncio.get_running_loop()
    future: asyncio.Future[str] = loop.create_future()
    # Prevent unhandled-exception warnings if an error arrives before wait_for_code() is awaited.
    future.add_done_callback(lambda fut: fut.cancelled() or fut.exception())

    writers: set[asyncio.StreamWriter] = set()
    invalid_count = 0
    expected_state_bytes = expected_state.encode("utf-8")

    def finish_ok(code: str) -> None:
        if not future.done():
            future.set_result(code)

    def finish_err(error: Exception) -> None:
        if not future.done():
            future.set_exception(error)

    async def handle_client(
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        nonlocal invalid_count
        writers.add(writer)
        try:
            try:
                raw_line = await asyncio.wait_for(reader.readline(), timeout=5.0)
            except ValueError:
                writer.write(_format_html_response(400, "Bad Request", _INVALID_HTML))
                await writer.drain()
                return
            except (TimeoutError, OSError):
                return
            if not raw_line:
                return

            # Drain headers (bounded to prevent abuse).
            header_bytes = 0
            for _ in range(128):
                try:
                    hdr = await asyncio.wait_for(reader.readline(), timeout=2.0)
                except (TimeoutError, OSError, ValueError):
                    break
                if not hdr or hdr in (b"\r\n", b"\n"):
                    break
                header_bytes += len(hdr)
                if header_bytes > 16384:
                    break

            try:
                req_line = raw_line.decode("latin-1").strip()
            except UnicodeDecodeError:
                writer.write(_format_html_response(400, "Bad Request", _INVALID_HTML))
                await writer.drain()
                return

            parts = req_line.split(" ")
            if len(parts) < 2:
                writer.write(_format_html_response(400, "Bad Request", _INVALID_HTML))
                await writer.drain()
                return

            method, target = parts[0], parts[1]
            if method != "GET":
                writer.write(
                    _format_html_response(
                        405, "Method Not Allowed", _INVALID_HTML, {"Allow": "GET"}
                    )
                )
                await writer.drain()
                return

            try:
                parsed = urlsplit(target)
            except ValueError:
                writer.write(_format_html_response(400, "Bad Request", _INVALID_HTML))
                await writer.drain()
                return

            if parsed.path != "/callback":
                writer.write(_format_html_response(404, "Not Found", _INVALID_HTML))
                await writer.drain()
                return

            qs = parse_qs(parsed.query, keep_blank_values=True)

            def first_param(key: str) -> str | None:
                values = qs.get(key)
                return values[0] if values else None

            state = first_param("state") or ""
            if not hmac.compare_digest(state.encode("utf-8"), expected_state_bytes):
                invalid_count += 1
                too_many = invalid_count >= MAX_INVALID_CALLBACKS
                writer.write(_format_html_response(400, "Bad Request", _INVALID_HTML))
                await writer.drain()
                if too_many:
                    finish_err(
                        OAuthFlowError(
                            "OAUTH_STATE_MISMATCH",
                            "Too many OAuth callbacks with a missing or mismatched state parameter.",
                            'Restart "afd auth login" and complete the authorization flow in your browser.',
                        )
                    )
                return

            # RFC 9207: verify iss whenever required or present, BEFORE processing error or code.
            iss = first_param("iss")
            if require_issuer and iss is None:
                writer.write(_format_html_response(400, "Bad Request", _INVALID_HTML))
                await writer.drain()
                finish_err(
                    OAuthFlowError(
                        "OAUTH_ISSUER_MISMATCH",
                        'Authorization callback omitted the required "iss" parameter (RFC 9207).',
                        "Verify the authorization server configuration and retry.",
                    )
                )
                return
            if iss is not None and iss != expected_issuer:
                writer.write(_format_html_response(400, "Bad Request", _INVALID_HTML))
                await writer.drain()
                finish_err(
                    OAuthFlowError(
                        "OAUTH_ISSUER_MISMATCH",
                        'Authorization callback "iss" did not match the expected issuer (RFC 9207).',
                        "Aborting to prevent an OAuth mix-up attack; verify the server URL.",
                    )
                )
                return

            raw_oauth_error = first_param("error")
            if raw_oauth_error:
                oauth_error = sanitize_oauth_error_code(raw_oauth_error)
                writer.write(_format_html_response(200, "OK", _DENIED_HTML))
                await writer.drain()
                finish_err(
                    OAuthFlowError(
                        "OAUTH_AUTHORIZATION_DENIED",
                        f'Authorization server returned error "{oauth_error}".',
                        "Approve the consent prompt in your browser or check the requested scopes.",
                        oauth_error_code=oauth_error,
                    )
                )
                return

            code = first_param("code")
            if not code:
                writer.write(_format_html_response(400, "Bad Request", _INVALID_HTML))
                await writer.drain()
                finish_err(
                    OAuthFlowError(
                        "OAUTH_MISSING_CODE",
                        "Authorization callback did not include an authorization code.",
                        'Retry "afd auth login".',
                    )
                )
                return

            writer.write(_format_html_response(200, "OK", _SUCCESS_HTML))
            await writer.drain()
            finish_ok(code)
        except OSError:
            pass
        finally:
            writers.discard(writer)
            with contextlib.suppress(Exception):
                writer.close()

    try:
        server = await asyncio.start_server(handle_client, host="127.0.0.1", port=port)
    except OSError as exc:
        raise OAuthFlowError(
            "OAUTH_LOOPBACK_BIND_FAILED",
            f"Could not bind loopback callback listener on 127.0.0.1:{port}: {exc}",
            "Choose a free port with --redirect-port or omit it to use an ephemeral port.",
        ) from exc

    bound_port = int(server.sockets[0].getsockname()[1])

    def on_timeout() -> None:
        timeout_ms = int(round(timeout_s * 1000))
        finish_err(
            OAuthFlowError(
                "OAUTH_LOGIN_TIMEOUT",
                f"Timed out waiting for the browser authorization callback after {timeout_ms}ms.",
                'Run "afd auth login" again and complete sign-in in your browser.',
            )
        )

    timer_handle = loop.call_later(timeout_s, on_timeout)

    cancel_task: asyncio.Task[None] | None = None
    if cancel_event is not None:

        async def _watch_cancel() -> None:
            await cancel_event.wait()
            finish_err(
                OAuthFlowError(
                    "OAUTH_LOGIN_CANCELLED",
                    "OAuth authorization was cancelled.",
                    'Run "afd auth login" when you are ready to sign in.',
                )
            )

        if cancel_event.is_set():
            finish_err(
                OAuthFlowError(
                    "OAUTH_LOGIN_CANCELLED",
                    "OAuth authorization was cancelled.",
                    'Run "afd auth login" when you are ready to sign in.',
                )
            )
        else:
            cancel_task = asyncio.create_task(_watch_cancel())

    return LoopbackCallbackServer(
        server=server,
        port=bound_port,
        future=future,
        writers=writers,
        timer_handle=timer_handle,
        cancel_task=cancel_task,
    )
