"""Stdio-to-Streamable-HTTP MCP proxy for a served botcore host (``botcore.host_http``).

Standard library only. Reads newline-delimited JSON-RPC 2.0 messages from stdin, forwards them
to ``POST <url>/<route>/mcp`` with the caller's bearer token (unredirected, never following
redirects), and writes JSON-RPC responses to stdout. Diagnostics go only to stderr; the token
never appears in stdout, stderr, error messages or JSON-RPC payloads.
"""

from __future__ import annotations

import concurrent.futures
import http.client
import json
import sys
import threading
import urllib.error
import urllib.request
from typing import Any, TextIO

from botcore.host_client import _OPENER, HostClient, _error, _is_pre_connect_error

#: Protocol version advertised during ``--check`` handshakes.
CHECK_PROTOCOL_VERSION = "2025-03-26"
#: Timeout for fast control methods (everything except ``tools/call``).
CONTROL_TIMEOUT_SECONDS = 10.0
#: Maximum upstream HTTP response body read into memory (16 MiB).
MAX_RESPONSE_BYTES = 16 * 1024 * 1024
#: Maximum concurrent upstream MCP ``tools/call`` requests dispatched from one stdio stream.
MAX_CONCURRENT_REQUESTS = 8
#: Reserved worker threads for fast control traffic (``tools/list``, ``ping``, cancellations).
MAX_CONTROL_REQUESTS = 4
#: MCP 2026-07-28 metadata key carrying per-request protocol version.
_META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion"
#: Protocol versions advertised by the unconfigured setup stub.
_STUB_SUPPORTED_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"]


def _is_modern_version(version: str | None) -> bool:
    """True when ``version`` targets MCP 2026-07-28 or newer."""
    return isinstance(version, str) and version >= "2026-07-28"


class _ResponseTooLarge(ValueError):
    """Raised when an upstream HTTP response exceeds ``MAX_RESPONSE_BYTES``."""


def _is_header_safe(value: str) -> bool:
    """True when ``value`` is a non-empty single-line printable ASCII string."""
    return bool(value) and all(32 <= ord(ch) < 127 for ch in value)


def _read_bounded(stream: Any, limit: int = MAX_RESPONSE_BYTES) -> bytes:
    """Read at most ``limit`` bytes from ``stream``, raising ``_ResponseTooLarge`` beyond it."""
    raw: bytes = stream.read(limit + 1) or b""
    if len(raw) > limit:
        raise _ResponseTooLarge(f"upstream response exceeded {limit} bytes")
    return raw


def _is_valid_rpc_error(err: Any) -> bool:
    """True when ``err`` is a valid JSON-RPC 2.0 error object with int code and str message."""
    if not isinstance(err, dict):
        return False
    code = err.get("code")
    message = err.get("message")
    return isinstance(code, int) and not isinstance(code, bool) and isinstance(message, str)


def _is_rpc_response(obj: Any) -> bool:
    """True when ``obj`` is a valid JSON-RPC 2.0 response with exactly one of result/error."""
    if not isinstance(obj, dict) or obj.get("jsonrpc") != "2.0":
        return False
    has_result = "result" in obj
    has_error = "error" in obj
    if has_result == has_error:
        return False
    if has_error:
        return _is_valid_rpc_error(obj["error"])
    return isinstance(obj["result"], dict)


def _id_matches(reply: dict[str, Any], req_id: Any) -> bool:
    """True when ``reply`` carries the expected JSON-RPC ``id`` for ``req_id``."""
    if "id" not in reply:
        return False
    reply_id = reply["id"]
    if reply_id == req_id and type(reply_id) is type(req_id):
        return True
    # JSON-RPC parse errors (-32700) are permitted to reply with id=None.
    err = reply.get("error")
    return reply_id is None and isinstance(err, dict) and err.get("code") == -32700


def _normalize_reply_id(reply: dict[str, Any], req_id: Any) -> dict[str, Any]:
    """Ensure a correlated reply carries the caller's ``req_id`` (e.g. for HTTP 200 -32700)."""
    if reply.get("id") is None and req_id is not None:
        return {**reply, "id": req_id}
    return reply


def _parse_sse_events(text: str, req_id: Any) -> dict[str, Any]:
    """Assemble blank-line-delimited SSE events and return the matching JSON-RPC response."""
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    matched: dict[str, Any] | None = None
    for block in normalized.split("\n\n"):
        data_lines: list[str] = []
        for line in block.split("\n"):
            if line.startswith("data:"):
                payload_part = line[6:] if line.startswith("data: ") else line[5:]
                data_lines.append(payload_part)
        if not data_lines:
            continue
        candidate = "\n".join(data_lines).strip()
        if not candidate:
            continue
        parsed = json.loads(candidate)
        if not isinstance(parsed, dict):
            raise ValueError("SSE data payload is not a JSON object")
        if _is_rpc_response(parsed) and _id_matches(parsed, req_id):
            matched = _normalize_reply_id(parsed, req_id)
    if matched is None:
        raise ValueError("SSE stream contained no matching JSON-RPC response")
    return matched


def _parse_mcp_body(raw: bytes, content_type: str, req_id: Any) -> dict[str, Any]:
    """Decode and validate a JSON or SSE Streamable HTTP MCP response."""
    text = raw.decode("utf-8")
    if "text/event-stream" in content_type.lower() or text.startswith(("event:", "data:")):
        return _parse_sse_events(text, req_id)
    parsed_json = json.loads(text)
    if not isinstance(parsed_json, dict):
        raise ValueError("MCP response is not a JSON object")
    if not _is_rpc_response(parsed_json) or not _id_matches(parsed_json, req_id):
        raise ValueError("MCP response is not a matching JSON-RPC 2.0 reply")
    return _normalize_reply_id(parsed_json, req_id)


def _rpc_error_from_result(
    req_id: Any,
    method: Any,
    result: dict[str, Any],
    *,
    modern: bool = False,
) -> dict[str, Any]:
    """Wrap an AFD CommandResult refusal as a JSON-RPC reply for ``method``.

    ``tools/call`` receives an MCP ``CallToolResult`` with ``isError: true`` so the agent reads
    the structured AFD error (``code``, ``message``, ``suggestion``) directly; other methods
    receive a JSON-RPC error object carrying the same CommandResult in ``error.data``.
    """
    if method == "tools/call":
        call_result: dict[str, Any] = {
            "content": [{"type": "text", "text": json.dumps(result)}],
            "structuredContent": result,
            "isError": True,
        }
        if modern:
            call_result["resultType"] = "complete"
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": call_result,
        }
    raw_err = result.get("error")
    err: dict[str, Any] = raw_err if isinstance(raw_err, dict) else {}
    code = err.get("code") or "HOST_ERROR"
    message = err.get("message") or "MCP request failed"
    suggestion = err.get("suggestion")
    summary = f"{code}: {message}" + (f" ({suggestion})" if suggestion else "")
    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": -32000, "message": summary, "data": result},
    }


def _handle_http_error(
    client: HostClient,
    exc: urllib.error.HTTPError,
    req_id: Any,
    method: Any,
    *,
    modern: bool = False,
) -> dict[str, Any]:
    """Translate an upstream HTTP error while preserving upstream JSON-RPC error replies."""
    if exc.code in (502, 503, 504) or 300 <= exc.code < 400:
        return _rpc_error_from_result(
            req_id, method, client._unavailable(f"HTTP {exc.code}", reached=True), modern=modern
        )
    try:
        raw = _read_bounded(exc)
    except (OSError, http.client.HTTPException, _ResponseTooLarge):
        return _rpc_error_from_result(
            req_id, method, client._unavailable(f"HTTP {exc.code}", reached=True), modern=modern
        )
    try:
        payload = json.loads(raw.decode("utf-8")) if raw.strip() else None
    except (ValueError, UnicodeDecodeError):
        payload = None
    if isinstance(payload, dict):
        # Preserve protocol-level JSON-RPC errors (e.g. HTTP 400 with -32602 / -32700) verbatim.
        if _is_rpc_response(payload) and "error" in payload:
            return {"jsonrpc": "2.0", "id": req_id, "error": payload["error"]}
        # Wrap AFD CommandResult refusals (e.g. 401 UNAUTHORIZED, 403 FORBIDDEN, 413).
        if "success" in payload and isinstance(payload.get("error"), dict):
            return _rpc_error_from_result(req_id, method, payload, modern=modern)
    return _rpc_error_from_result(
        req_id, method, client._unavailable(f"HTTP {exc.code}", reached=True), modern=modern
    )


def _request_protocol_version(params: Any) -> str | None:
    """Extract a caller-supplied MCP 2026-07-28 protocol version from ``params._meta``."""
    if not isinstance(params, dict):
        return None
    meta = params.get("_meta")
    if not isinstance(meta, dict):
        return None
    version = meta.get(_META_PROTOCOL_VERSION)
    if isinstance(version, str) and _is_header_safe(version):
        return version
    return None


class StdioMcpProxy:
    """Forwards stdio JSON-RPC messages to ``POST <base_url>/<route>/mcp``."""

    def __init__(self, client: HostClient) -> None:
        self.client = client
        self.protocol_version: str | None = None
        self._state_lock = threading.Lock()

    def _effective_protocol_version(self, params: Any) -> str | None:
        per_request = _request_protocol_version(params)
        if per_request:
            return per_request
        with self._state_lock:
            return self.protocol_version

    def _remember_protocol_version(self, version: Any) -> None:
        if isinstance(version, str) and _is_header_safe(version):
            with self._state_lock:
                self.protocol_version = version

    def send_rpc(self, message: dict[str, Any]) -> dict[str, Any] | None:
        """Forward one JSON-RPC message; return the JSON-RPC reply, or None for a notification."""
        is_notification = "id" not in message
        req_id = message.get("id")
        method = message.get("method")
        params = message.get("params")

        request = urllib.request.Request(
            f"{self.client.base_url}/{self.client.route}/mcp",
            data=json.dumps(message).encode("utf-8"),
            method="POST",
        )
        # Unredirected: never copied onto a redirect, which _NoRedirects refuses anyway.
        request.add_unredirected_header("Authorization", f"Bearer {self.client.token}")
        request.add_header("Content-Type", "application/json")
        request.add_header("Accept", "application/json, text/event-stream")
        header_version = self._effective_protocol_version(params)
        modern = _is_modern_version(header_version)
        if header_version and _is_header_safe(header_version):
            request.add_header("MCP-Protocol-Version", header_version)
        if isinstance(method, str) and _is_header_safe(method):
            request.add_header("Mcp-Method", method)
        if (
            isinstance(params, dict)
            and isinstance(params.get("name"), str)
            and _is_header_safe(params["name"])
        ):
            request.add_header("Mcp-Name", params["name"])

        timeout = (
            self.client.timeout
            if method == "tools/call"
            else min(self.client.timeout, CONTROL_TIMEOUT_SECONDS)
        )

        try:
            with _OPENER.open(request, timeout=timeout) as response:
                raw = _read_bounded(response)
                if is_notification:
                    return None
                if response.status == 202 or not raw.strip():
                    return _rpc_error_from_result(
                        req_id,
                        method,
                        self.client._unavailable(
                            f"empty HTTP {response.status} MCP response", reached=True
                        ),
                        modern=modern,
                    )
                content_type = response.headers.get("Content-Type", "")
                reply = _parse_mcp_body(raw, content_type, req_id)
        except urllib.error.HTTPError as exc:
            if is_notification:
                return None
            return _handle_http_error(self.client, exc, req_id, method, modern=modern)
        except urllib.error.URLError as exc:
            if is_notification:
                return None
            reached = not _is_pre_connect_error(exc.reason)
            return _rpc_error_from_result(
                req_id,
                method,
                self.client._unavailable(str(exc.reason), reached=reached),
                modern=modern,
            )
        except (TimeoutError, ConnectionResetError, http.client.HTTPException) as exc:
            if is_notification:
                return None
            return _rpc_error_from_result(
                req_id,
                method,
                self.client._unavailable(str(exc) or type(exc).__name__, reached=True),
                modern=modern,
            )
        except ConnectionError as exc:
            if is_notification:
                return None
            return _rpc_error_from_result(
                req_id,
                method,
                self.client._unavailable(str(exc), reached=not _is_pre_connect_error(exc)),
                modern=modern,
            )
        except _ResponseTooLarge:
            if is_notification:
                return None
            return _rpc_error_from_result(
                req_id,
                method,
                self.client._unavailable("response exceeded size limit", reached=True),
                modern=modern,
            )
        except (ValueError, UnicodeDecodeError):
            if is_notification:
                return None
            return _rpc_error_from_result(
                req_id,
                method,
                self.client._unavailable("an answer that is not valid MCP JSON", reached=True),
                modern=modern,
            )

        if method in ("initialize", "server/discover") and isinstance(reply.get("result"), dict):
            self._remember_protocol_version(
                reply["result"].get("protocolVersion") or header_version
            )
        return reply

    def serve(self, stdin: TextIO | None = None, stdout: TextIO | None = None) -> int:
        """Read newline-delimited JSON-RPC from ``stdin`` and write replies to ``stdout``."""
        reader = sys.stdin if stdin is None else stdin
        writer = sys.stdout if stdout is None else stdout
        write_lock = threading.Lock()
        pipe_closed = threading.Event()

        def write_reply(payload: dict[str, Any]) -> bool:
            if pipe_closed.is_set():
                return False
            with write_lock:
                if pipe_closed.is_set():
                    return False
                try:
                    writer.write(json.dumps(payload) + "\n")
                    writer.flush()
                except BrokenPipeError:
                    pipe_closed.set()
                    return False
                return True

        def handle_async(msg: dict[str, Any]) -> None:
            reply = self.send_rpc(msg)
            if reply is not None:
                write_reply(reply)

        with (
            concurrent.futures.ThreadPoolExecutor(
                max_workers=MAX_CONCURRENT_REQUESTS, thread_name_prefix="botcore-mcp-call"
            ) as call_pool,
            concurrent.futures.ThreadPoolExecutor(
                max_workers=MAX_CONTROL_REQUESTS, thread_name_prefix="botcore-mcp-ctrl"
            ) as control_pool,
        ):
            for line in reader:
                if pipe_closed.is_set():
                    break
                stripped = line.strip()
                if not stripped:
                    continue
                try:
                    message = json.loads(stripped)
                except ValueError:
                    err = {
                        "jsonrpc": "2.0",
                        "id": None,
                        "error": {"code": -32700, "message": "Invalid JSON"},
                    }
                    if not write_reply(err):
                        break
                    continue
                if not isinstance(message, dict):
                    err = {
                        "jsonrpc": "2.0",
                        "id": None,
                        "error": {"code": -32600, "message": "JSON-RPC message must be an object"},
                    }
                    if not write_reply(err):
                        break
                    continue
                # Run handshake/discovery synchronously so protocol_version is set before
                # subsequent requests; dispatch tools/call on call_pool and reserve control_pool
                # for tools/list, ping, and cancellations so long waits never starve control work.
                method = message.get("method")
                if method in ("initialize", "server/discover"):
                    reply = self.send_rpc(message)
                    if reply is not None and not write_reply(reply):
                        break
                elif method == "tools/call":
                    call_pool.submit(handle_async, message)
                else:
                    control_pool.submit(handle_async, message)
        return 0


class UnconfiguredMcpServer:
    """Minimal stdio MCP server that surfaces a configuration refusal and suggestion to agents.

    When a workspace's ``.mcp.json`` registers a remote host proxy on a machine that has not yet
    configured its URL, route or token, exiting 1 causes MCP clients to show only a closed
    connection. Serving this stub lets the client connect, read ``instructions`` and receive the
    structured AFD error (with its ``suggestion``) on any tool call.
    """

    def __init__(self, name: str, error_result: dict[str, Any]) -> None:
        self.name = name
        self.error_result = error_result
        self.tool_name = "gateway-setup" if name == "factory-gateway" else f"{name}-setup"
        self.protocol_version: str | None = None

    def _instructions(self) -> str:
        raw_err = self.error_result.get("error")
        err: dict[str, Any] = raw_err if isinstance(raw_err, dict) else {}
        code = err.get("code") or "MISSING_CONFIG"
        message = err.get("message") or f"{self.name} is not configured"
        suggestion = err.get("suggestion") or ""
        return f"{code}: {message}. {suggestion}".strip()

    def _setup_tool(self) -> dict[str, Any]:
        return {
            "name": self.tool_name,
            "description": self._instructions(),
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
            "annotations": {"readOnlyHint": True, "destructiveHint": False},
        }

    def handle_rpc(self, message: dict[str, Any]) -> dict[str, Any] | None:
        """Handle one JSON-RPC message; return a reply dict or None for a notification."""
        if "id" not in message:
            return None
        req_id = message.get("id")
        method = message.get("method")
        raw_params = message.get("params")
        params: dict[str, Any] = raw_params if isinstance(raw_params, dict) else {}
        meta_version = _request_protocol_version(params)
        modern = _is_modern_version(meta_version or self.protocol_version)
        if method == "initialize":
            version = (
                params.get("protocolVersion")
                if isinstance(params.get("protocolVersion"), str)
                else CHECK_PROTOCOL_VERSION
            )
            self.protocol_version = version
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": version,
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": self.name, "version": "0.1.0"},
                    "instructions": self._instructions(),
                },
            }
        if method == "server/discover":
            self.protocol_version = meta_version or "2026-07-28"
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "supportedVersions": list(_STUB_SUPPORTED_VERSIONS),
                    "capabilities": {"tools": {}},
                    "instructions": self._instructions(),
                    "cacheScope": "private",
                    "ttlMs": 0,
                    "resultType": "complete",
                },
            }
        if method == "tools/list":
            list_result: dict[str, Any] = {"tools": [self._setup_tool()]}
            if modern:
                list_result.update({"cacheScope": "private", "ttlMs": 0, "resultType": "complete"})
            return {"jsonrpc": "2.0", "id": req_id, "result": list_result}
        if method == "tools/call":
            return _rpc_error_from_result(req_id, "tools/call", self.error_result, modern=modern)
        if method == "ping":
            return {"jsonrpc": "2.0", "id": req_id, "result": {}}
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32601, "message": f"Method not found: {method}"},
        }

    def serve(self, stdin: TextIO | None = None, stdout: TextIO | None = None) -> int:
        reader = sys.stdin if stdin is None else stdin
        writer = sys.stdout if stdout is None else stdout
        for line in reader:
            stripped = line.strip()
            if not stripped:
                continue
            try:
                message = json.loads(stripped)
            except ValueError:
                payload: dict[str, Any] = {
                    "jsonrpc": "2.0",
                    "id": None,
                    "error": {"code": -32700, "message": "Invalid JSON"},
                }
            else:
                if not isinstance(message, dict):
                    payload = {
                        "jsonrpc": "2.0",
                        "id": None,
                        "error": {"code": -32600, "message": "JSON-RPC message must be an object"},
                    }
                else:
                    reply = self.handle_rpc(message)
                    if reply is None:
                        continue
                    payload = reply
            try:
                writer.write(json.dumps(payload) + "\n")
                writer.flush()
            except BrokenPipeError:
                return 0
        return 0


def check_mcp_route(client: HostClient) -> dict[str, Any]:
    """Run ``initialize`` and ``tools/list`` against ``/<route>/mcp`` and return a CommandResult."""
    proxy = StdioMcpProxy(client)
    init = proxy.send_rpc(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": CHECK_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "botcore-mcp-check", "version": "1.0.0"},
            },
        }
    )
    if not isinstance(init, dict) or "error" in init:
        data = (init or {}).get("error", {}).get("data") if isinstance(init, dict) else None
        if isinstance(data, dict) and "success" in data:
            return data
        msg = (init or {}).get("error", {}).get("message", "MCP initialize failed")
        return _error(
            client.unavailable_code,
            str(msg),
            "Verify the gateway is running and your URL, route and token are valid",
        )
    init_result = init.get("result")
    protocol_version = init_result.get("protocolVersion") if isinstance(init_result, dict) else None
    if not isinstance(protocol_version, str) or not protocol_version:
        return client._unavailable("initialize reply omitted protocolVersion", reached=True)

    proxy.send_rpc({"jsonrpc": "2.0", "method": "notifications/initialized"})
    listed = proxy.send_rpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
    if not isinstance(listed, dict) or "error" in listed:
        data = (listed or {}).get("error", {}).get("data") if isinstance(listed, dict) else None
        if isinstance(data, dict) and "success" in data:
            return data
        msg = (listed or {}).get("error", {}).get("message", "MCP tools/list failed")
        return _error(
            client.unavailable_code,
            str(msg),
            "Verify the gateway is running and your token opens this route",
        )
    list_result = listed.get("result")
    raw_tools = list_result.get("tools") if isinstance(list_result, dict) else None
    if not isinstance(raw_tools, list):
        return client._unavailable("tools/list reply omitted tools array", reached=True)
    tools: list[str] = []
    for tool in raw_tools:
        if (
            not isinstance(tool, dict)
            or not isinstance(tool.get("name"), str)
            or not tool["name"]
            or not isinstance(tool.get("inputSchema"), dict)
        ):
            return client._unavailable("tools/list reply contained an invalid tool", reached=True)
        tools.append(tool["name"])
    return {
        "success": True,
        "data": {
            "url": f"{client.base_url}/{client.route}/mcp",
            "route": client.route,
            "protocolVersion": protocol_version,
            "tools": tools,
        },
    }
