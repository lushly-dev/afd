"""Shared JSON-RPC logic for HTTP-based MCP transports.

This private module provides the base class for SseTransport and HttpTransport,
encapsulating MCP JSON-RPC request building, content extraction, and the
initialize handshake.
"""

from __future__ import annotations

import itertools
import json
from collections.abc import Awaitable, Callable
from typing import Any
from urllib.parse import quote, urlsplit, urlunsplit

import httpx

from afd._token_auth import TokenProvider, token_auth
from afd.core.contract import ServerContract, parse_server_contract
from afd.transports.base import (
    HttpStatusError,
    JsonRpcError,
    ToolExecutionError,
    ToolInfo,
    TransportError,
    TransportState,
)

# MCP protocol version matching the TS client
MCP_PROTOCOL_VERSION = "2024-11-05"


class _HttpBasedTransport:
    """Base class for HTTP-based MCP transports.

    Provides shared JSON-RPC logic used by both HttpTransport and SseTransport.
    Subclasses must set ``_client`` (httpx.AsyncClient) and ``_message_url``
    before calling any request methods.
    """

    def __init__(
        self,
        url: str,
        *,
        headers: dict[str, str] | None = None,
        timeout: float = 30.0,
        client_name: str = "afd-python-client",
        client_version: str = "0.2.0",
        token_provider: TokenProvider | None = None,
    ) -> None:
        self._url = url
        self._headers = headers or {}
        self._token_provider = token_provider
        self._timeout = timeout
        self._client_name = client_name
        self._client_version = client_version
        self._state = TransportState.DISCONNECTED
        self._client: httpx.AsyncClient | None = None
        self._message_url: str = self._derive_message_url(url)
        self._request_counter = itertools.count(1)
        self._server_info: dict[str, Any] | None = None
        self._capabilities: dict[str, Any] | None = None
        self._handshake_meta: dict[str, Any] | None = None

    def _auth(self, auth_base: type) -> Any:
        """The ``auth_base`` flow that sends ``token_provider``'s bearer token, or ``None``."""
        return None if self._token_provider is None else token_auth(self._token_provider, auth_base)

    def _sdk_auth(self, on_retry: Any = None) -> Any:
        """The MCP SDK's ``httpx2`` flow for ``token_provider``, or ``None``."""
        if self._token_provider is None:
            return None
        import httpx2

        return token_auth(self._token_provider, httpx2.Auth, on_retry=on_retry)

    @property
    def server_contract(self) -> ServerContract | None:
        """The AFD contract advertised by the server in ``_meta["dev.afd/contract"]`` (#1927)."""
        return parse_server_contract(self._handshake_meta)

    @property
    def state(self) -> TransportState:
        """Get the current connection state."""
        return self._state

    @property
    def capabilities(self) -> dict[str, Any] | None:
        """Server capabilities reported during handshake/discovery, if known."""
        return self._capabilities

    async def send_request(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> Any:
        """Send an arbitrary JSON-RPC request and return its ``result`` payload."""
        return await self._send_request(method, params, timeout=timeout)

    # ── JSON-RPC helpers ──────────────────────────────────────────────────

    def _next_request_id(self) -> int:
        """Return the next monotonically-increasing request ID."""
        return next(self._request_counter)

    async def _send_request(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> Any:
        """Build a JSON-RPC request, POST it, and return the ``result`` field.

        Raises:
            RuntimeError: If not connected.
            TransportError: On HTTP or protocol errors.
        """
        if self._client is None:
            raise RuntimeError("Transport not connected. Call connect() first.")

        payload: dict[str, Any] = {
            "jsonrpc": "2.0",
            "id": self._next_request_id(),
            "method": method,
        }
        if params is not None:
            payload["params"] = params

        effective_timeout = self._timeout if timeout is None else timeout
        try:
            response = await self._client.post(
                self._message_url,
                json=payload,
                headers={"Content-Type": "application/json", **self._headers},
                timeout=effective_timeout,
            )
        except httpx.HTTPError as exc:
            self._state = TransportState.ERROR
            raise TransportError(str(exc), cause=exc) from exc

        try:
            data = response.json()
            json_exc: ValueError | None = None
        except ValueError as exc:
            data = None
            json_exc = exc
        err = data.get("error") if isinstance(data, dict) else None
        code = err.get("code") if isinstance(err, dict) else None
        if isinstance(err, dict) and isinstance(code, int) and not isinstance(code, bool):
            # A JSON-RPC error says what the server did, whatever the HTTP status.
            raise JsonRpcError(code, str(err.get("message", "Unknown")), err.get("data"))

        if not response.is_success:
            raise HttpStatusError(
                response.status_code,
                f"HTTP {response.status_code}: {response.text}",
                www_authenticate=response.headers.get("www-authenticate"),
            )
        if json_exc is not None:
            raise TransportError(
                f"Invalid JSON response (HTTP {response.status_code}): {json_exc}",
                cause=json_exc,
            ) from json_exc
        if not isinstance(data, dict):
            raise TransportError(
                f"Invalid JSON-RPC response: expected JSON object, got {type(data).__name__}",
            )

        if err is not None:
            if isinstance(err, dict):
                raise TransportError(
                    f"JSON-RPC error {err.get('code', '?')}: {err.get('message', 'Unknown')}"
                )
            raise TransportError(f"JSON-RPC error: {err}")

        return data.get("result")

    # ── MCP operations ────────────────────────────────────────────────────

    async def _initialize(self) -> dict[str, Any]:
        """Perform the MCP ``initialize`` handshake."""
        result = await self._send_request(
            "initialize",
            {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {
                    "name": self._client_name,
                    "version": self._client_version,
                },
            },
        )
        if not isinstance(result, dict):
            raise TransportError(
                f"Invalid initialize result: expected JSON object, got {type(result).__name__}",
            )
        self._server_info = result.get("serverInfo")
        self._capabilities = result.get("capabilities")
        meta = result.get("_meta")
        self._handshake_meta = dict(meta) if isinstance(meta, dict) else None
        return result

    async def call_tool(
        self,
        name: str,
        arguments: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
        meta: dict[str, Any] | None = None,
    ) -> Any:
        """Call a tool via the MCP ``tools/call`` method, with ``meta`` as the request's
        ``_meta`` when given.

        Returns the extracted text content (parsed as JSON when possible).
        """
        params: dict[str, Any] = {"name": name, "arguments": arguments or {}}
        if meta:
            params["_meta"] = dict(meta)
        result = await self._send_request("tools/call", params, timeout=timeout)
        return self._extract_content(result)

    async def list_tools(self) -> list[ToolInfo]:
        """List available tools via the MCP ``tools/list`` method."""

        async def fetch(cursor: str | None) -> Any:
            if cursor is None:
                return await self._send_request("tools/list")
            return await self._send_request("tools/list", {"cursor": cursor})

        return await self._collect_tools(fetch)

    @staticmethod
    async def _collect_tools(fetch: Callable[[str | None], Awaitable[Any]]) -> list[ToolInfo]:
        tools: list[ToolInfo] = []
        seen: set[str] = set()
        cursor: str | None = None
        for _ in range(1000):
            result = await fetch(cursor)
            tools.extend(_HttpBasedTransport._parse_tool_page(result))
            cursor = result.get("nextCursor")
            if cursor is None:
                return tools
            if not isinstance(cursor, str) or cursor in seen:
                raise TransportError("Invalid or repeated tools/list cursor")
            seen.add(cursor)
        raise TransportError("tools/list exceeded 1000 pages")

    @staticmethod
    def _parse_tool_page(result: Any) -> list[ToolInfo]:
        if not isinstance(result, dict):
            raise TransportError(
                f"Invalid tools/list result: expected JSON object, got {type(result).__name__}",
            )
        raw_tools = result.get("tools", [])
        if not isinstance(raw_tools, list):
            raise TransportError(
                f"Invalid tools/list result: 'tools' must be a list, got {type(raw_tools).__name__}",
            )
        tools: list[ToolInfo] = []
        for tool in raw_tools:
            if not isinstance(tool, dict) or not isinstance(tool.get("name"), str):
                raise TransportError(
                    "Invalid tools/list result: each tool entry must be an object with a string 'name'",
                )
            annotations = tool.get("annotations")
            tools.append(
                ToolInfo(
                    name=tool["name"],
                    description=tool.get("description", ""),
                    input_schema=tool.get("inputSchema"),
                    meta=tool.get("_meta"),
                    annotations=annotations if isinstance(annotations, dict) else None,
                )
            )
        return tools

    # ── Helpers ────────────────────────────────────────────────────────────

    @staticmethod
    def _derive_message_url(url: str) -> str:
        """Derive the JSON-RPC ``POST`` endpoint from a server URL.

        The AFD TypeScript server answers JSON-RPC synchronously on
        ``/message``, next to ``/sse``, the same endpoint its client uses:

        - ``http://host:3100/sse`` becomes ``http://host:3100/message``;
        - a bare origin (``http://host:3100``) gets ``/message``;
        - any other URL, such as an explicit ``/message`` or ``/messages/``
          endpoint, is used as given.
        """
        parts = urlsplit(url)
        path = parts.path.rstrip("/")
        if path.endswith("/sse"):
            path = path[: -len("/sse")] + "/message"
        elif path == "":
            path = "/message"
        else:
            return url
        return urlunsplit((parts.scheme, parts.netloc, path, parts.query, ""))

    @staticmethod
    def _derive_health_url(message_url: str) -> str:
        """Derive a best-effort health endpoint from the message URL."""
        parts = urlsplit(message_url)
        path = parts.path.rstrip("/")
        for suffix in ("/message", "/messages"):
            if path.endswith(suffix):
                path = path[: -len(suffix)]
                break
        return urlunsplit((parts.scheme, parts.netloc, path + "/health", "", ""))

    @staticmethod
    def _extract_content(result: Any) -> Any:
        """Extract usable data from an MCP tool call result.

        MCP results contain a ``content`` array of ``{type, text}`` objects and
        may carry ``structuredContent``. The structured content is the result when
        the server sends it, so a human-readable text block beside it does not turn
        the result into text, as in TypeScript's clients (#1752); otherwise this
        method joins the text content and attempts JSON parsing.

        A result flagged ``isError`` whose text is an AFD result (a
        CommandResult, BatchResult or PipelineResult, as the TypeScript and
        Python servers send for failures) is returned like any other result,
        so its ``error.code`` and ``error.suggestion`` survive. Any other
        ``isError`` result raises ``ToolExecutionError``.
        """
        if result is None:
            return None

        content = result.get("content", []) if isinstance(result, dict) else []
        texts = [
            c["text"]
            for c in content
            if isinstance(c, dict) and c.get("type") == "text" and isinstance(c.get("text"), str)
        ]
        combined = "".join(texts)

        structured = result.get("structuredContent") if isinstance(result, dict) else None
        if structured is not None:
            parsed: Any = structured
        else:
            try:
                parsed = json.loads(combined) if combined else _NO_JSON
            except (json.JSONDecodeError, TypeError):
                parsed = _NO_JSON

        # Check for isError flag — tool-level error, not transport
        if isinstance(result, dict) and result.get("isError"):
            if is_afd_result(parsed):
                return parsed
            raise ToolExecutionError(" ".join(texts) or "Tool execution failed")

        if parsed is not _NO_JSON:
            return parsed
        return combined if combined else result


_NO_JSON = object()


def is_afd_result(value: Any) -> bool:
    """Return True for a parsed CommandResult, BatchResult or PipelineResult body."""
    if not isinstance(value, dict):
        return False
    if isinstance(value.get("success"), bool):
        return True
    return isinstance(value.get("steps"), list) and isinstance(value.get("metadata"), dict)


def derive_stream_url(url: str, command_name: str) -> str:
    """Derive the ``/stream/<command>`` URL from a server URL.

    ``/sse``, ``/message`` and ``/messages`` are replaced; the command name is
    URL-encoded. ``http://host:3100/sse`` and ``todo-list`` give
    ``http://host:3100/stream/todo-list``.
    """
    parts = urlsplit(url)
    path = parts.path.rstrip("/")
    for suffix in ("/sse", "/message", "/messages"):
        if path.endswith(suffix):
            path = path[: -len(suffix)]
            break
    stream_path = f"{path}/stream/{quote(command_name, safe='')}"
    return urlunsplit((parts.scheme, parts.netloc, stream_path, "", ""))
