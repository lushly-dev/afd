"""MCP handshake and HTTP endpoint helpers for :class:`afd.server.factory.MCPServer`.

Holds the Streamable HTTP route guard (``spec/http.md``, H3/H4), the per-instance
contract advertisement builder (``spec/tool-strategies.md``, #1927), handshake
response ``_meta``/capability decoration, and the cached ``tools/list`` entry.
"""

from __future__ import annotations

from collections.abc import Mapping
from contextvars import ContextVar
from typing import Any

from pydantic import BaseModel

from afd.core.contract import (
    CONTRACT_META_KEY,
    PYTHON_SUPPORTED_PROFILES,
    build_server_contract,
)
from afd.server.instance_state import approval_process_state
from afd.server.skills import SKILLS_EXTENSION_ID

_IN_STREAMABLE_HTTP: ContextVar[bool] = ContextVar("afd_in_streamable_http", default=False)
"""Per-request flag set only while the Streamable HTTP route is serving a request."""


class ToolList:
    """One cached ``tools/list`` answer: its definitions and, once asked for, the SDK's models.

    Shared between requests and never handed out: ``get_tool_definitions`` returns a copy, and
    the SDK only serializes the models.
    """

    __slots__ = ("definitions", "group_by", "_sdk_tools")

    def __init__(self, definitions: list[dict[str, Any]], group_by: Any) -> None:
        self.definitions = definitions
        # The key holds group_by by id; holding the object here keeps that id from being
        # reused by another function while this list is cached.
        self.group_by = group_by
        self._sdk_tools: list[Any] | None = None

    def sdk_tools(self) -> list[Any]:
        if self._sdk_tools is None:
            from mcp.types import Tool as MCPTool

            self._sdk_tools = [MCPTool(**definition) for definition in self.definitions]
        return list(self._sdk_tools)


def wrap_streamable_http_route(
    app: Any,
    streamable_http_path: str = "/mcp",
    security_settings: Any = None,
) -> Any:
    """Guard only the Streamable HTTP route on ``app`` (``spec/http.md``, H3 and H4).

    - Runs Host/Origin validation before returning ``405 Method Not Allowed`` on ``GET`` so
      disallowed ``Host`` (421) and ``Origin`` (403) keep precedence (H4).
    - Rejects valid-origin ``GET`` on ``streamable_http_path`` with ``405`` and ``Allow: POST`` (H3).
    - Leaves unrelated routes (e.g. ``/health``, ``/.well-known/*``) and the Starlette app object
      intact.
    - Binds ``_IN_STREAMABLE_HTTP`` only for the duration of requests hitting this route so the
      ``http`` profile is never advertised on stdio or legacy SSE.
    """
    from mcp.server.transport_security import TransportSecurityMiddleware
    from starlette.requests import Request
    from starlette.routing import Route

    security = TransportSecurityMiddleware(security_settings)

    def _wrap_endpoint(inner: Any) -> Any:
        async def _guarded(scope: Any, receive: Any, send: Any) -> None:
            if scope.get("type") == "http" and scope.get("method") == "GET":
                error_response = await security.validate_request(
                    Request(scope, receive), is_post=False
                )
                if error_response is not None:
                    await error_response(scope, receive, send)
                    return
                await send(
                    {
                        "type": "http.response.start",
                        "status": 405,
                        "headers": [
                            (b"allow", b"POST"),
                            (b"content-type", b"text/plain; charset=utf-8"),
                            (b"content-length", b"18"),
                        ],
                    }
                )
                await send({"type": "http.response.body", "body": b"Method Not Allowed"})
                return
            token = _IN_STREAMABLE_HTTP.set(True)
            try:
                await inner(scope, receive, send)
            finally:
                _IN_STREAMABLE_HTTP.reset(token)

        return _guarded

    for route in getattr(app, "routes", ()):
        if isinstance(route, Route) and route.path == streamable_http_path:
            wrapped = _wrap_endpoint(route.app)
            route.app = wrapped
            route.endpoint = wrapped
            break
    return app


def build_instance_contract(server: Any, request_context: Any) -> dict[str, Any]:
    """Compute ``_meta["dev.afd/contract"]`` for ``server`` and ``request_context`` (#1927)."""
    active: dict[str, str] = {}

    def _add(profile_id: str) -> None:
        ver = PYTHON_SUPPORTED_PROFILES.get(profile_id)
        if ver is not None:
            active[profile_id] = ver

    _add("app-calls")
    _add("output-budgets")
    _add("streaming")
    if any(approval_process_state(mw) is not None for mw in server._middleware):
        _add("approvals")
    if server.config.confirmations != "off" or server.config.human_relay is not None:
        _add("confirmations")
    transport = getattr(request_context, "transport", None)
    is_http = _IN_STREAMABLE_HTTP.get() or getattr(transport, "kind", None) == "streamable-http"
    if is_http:
        _add("http")
        if server._auth_layer is not None:
            _add("authorization")
    if server._idempotency is not None:
        _add("idempotency")
    # A journal middleware (or a composition holding one) carries ``__afd_journal__``.
    if any(getattr(mw, "__afd_journal__", False) is True for mw in server._middleware):
        _add("journal")
    if server._resource_service is not None:
        _add("resources-and-skills")
    # `tasks` 1.1 when the server asks a person in a task; without asking it follows 1.0 exactly.
    if server._task_runtime.declares_tasks_for(request_context):
        _add("tasks")
        if "tasks" in active and not server._task_runtime.allow_input:
            active["tasks"] = "1.0"
    return build_server_contract(active)


def attach_handshake_meta(server: Any, ctx: Any, result: Any) -> Any:
    """Attach AFD skills extension (2025 ``initialize``) and ``_meta["dev.afd/contract"]``."""
    method = getattr(ctx, "method", None)
    # S1: declare `io.modelcontextprotocol/skills` in `initialize` capabilities on
    # the 2025 era too (the SDK's 2025-11-25 wire sieve strips `extensions` inside
    # `_inner`, before returning to middleware).
    if (
        method == "initialize"
        and server._resource_service is not None
        and server._resource_service.has_skills
        and isinstance(result, Mapping)
        and isinstance(result.get("capabilities"), Mapping)
    ):
        caps = dict(result["capabilities"])
        exts = dict(caps.get("extensions") or {})
        exts[SKILLS_EXTENSION_ID] = server._resource_service.skills_extension_settings()
        caps["extensions"] = exts
        result = {**result, "capabilities": caps}
    if method in ("server/discover", "initialize"):
        contract = server._server_contract(ctx)
        if isinstance(result, BaseModel):
            existing = getattr(result, "meta", None)
            result = result.model_copy(
                update={"meta": {**(existing or {}), CONTRACT_META_KEY: contract}}
            )
        elif isinstance(result, Mapping):
            existing = result.get("_meta")
            merged = dict(existing) if isinstance(existing, Mapping) else {}
            merged[CONTRACT_META_KEY] = contract
            result = {**result, "_meta": merged}
    return result
