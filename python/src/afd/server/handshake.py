"""MCP handshake and HTTP endpoint helpers for :class:`afd.server.factory.MCPServer`.

Holds the Streamable HTTP route guard (``spec/http.md``, H3/H4), the per-instance
contract advertisement builder (``spec/tool-strategies.md``, #1927), handshake
response ``_meta``/capability decoration, and the cached ``tools/list`` entry.
"""

from __future__ import annotations

from collections.abc import Mapping
from contextvars import ContextVar
from typing import TYPE_CHECKING, Any

from pydantic import BaseModel

from afd.core.actor import Actor, with_context_defaults
from afd.core.commands import CommandContext
from afd.core.contract import (
    CONTRACT_META_KEY,
    PYTHON_SUPPORTED_PROFILES,
    build_server_contract,
)
from afd.server.auth import credentials_actor
from afd.server.auth_view import listed_commands
from afd.server.instance_state import approval_process_state
from afd.server.session_context import is_modern_protocol
from afd.server.skills import SKILLS_EXTENSION_ID
from afd.server.tools import get_tools_list

if TYPE_CHECKING:
    from afd.server.factory import MCPServer

_IN_STREAMABLE_HTTP: ContextVar[bool] = ContextVar("afd_in_streamable_http", default=False)
"""Per-request flag set only while the Streamable HTTP route is serving a request."""

_IN_SSE_APP: ContextVar[bool] = ContextVar("afd_in_sse_app", default=False)
"""Per-request flag set only while the deprecated SSE ASGI app is serving a request."""


def is_streamable_http_request(request_context: Any) -> bool:
    """Whether ``request_context`` is being served over Streamable HTTP (``/mcp``)."""
    if _IN_STREAMABLE_HTTP.get():
        return True
    transport = getattr(request_context, "transport", None)
    if getattr(transport, "kind", None) == "streamable-http":
        return True
    return getattr(request_context, "request", None) is not None and not is_sse_request(
        request_context
    )


def is_sse_request(request_context: Any) -> bool:
    """Whether ``request_context`` is being served over the deprecated SSE transport (``/sse``)."""
    if _IN_SSE_APP.get():
        return True
    transport = getattr(request_context, "transport", None)
    return getattr(transport, "kind", None) == "sse"


def subscriptions_supported_for(
    server: Any,
    request_context: Any,
    *,
    protocol_version: str | None = None,
) -> bool:
    """Whether ``server`` supports MCP resource subscriptions on this era and transport (RS1, RS2).

    Supported on modern ``2026-07-28`` Streamable HTTP, modern ``2026-07-28`` stdio, and legacy
    ``2025-11-25`` stateful stdio. Excluded on legacy HTTP and deprecated SSE (Decision S1).
    """
    if getattr(server, "_resource_subscriptions", None) is None:
        return False
    if is_sse_request(request_context):
        return False
    is_http = is_streamable_http_request(request_context)
    version = protocol_version
    if version is None and request_context is not None:
        version = getattr(request_context, "protocol_version", None)
    method = getattr(request_context, "method", None) if request_context is not None else None
    modern = method == "server/discover" or is_modern_protocol(version)
    return not (is_http and not modern)


def wrap_sse_app(app: Any) -> Any:
    """Wrap the deprecated SSE ASGI app so ``_IN_SSE_APP`` is bound for every request (Decision S1)."""

    class _SseTaggedApp:
        def __init__(self, inner: Any) -> None:
            self._app = inner

        def __getattr__(self, name: str) -> Any:
            return getattr(self._app, name)

        async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
            token = _IN_SSE_APP.set(True)
            try:
                await self._app(scope, receive, send)
            finally:
                _IN_SSE_APP.reset(token)

    return _SseTaggedApp(app)


_MAX_TOOL_LISTS = 64
"""Most cached tool lists a server keeps (one per strategy, active context and listed commands);
past this, the cache starts again rather than grow with every scope view a caller presents."""


def _copy_json(value: Any) -> Any:
    """A copy of JSON-shaped data: new dicts and lists all the way down.

    Tool definitions are JSON (``tool_meta`` and the schemas are checked to be), and this is
    several times faster than ``copy.deepcopy``, which would cost as much as rebuilding.
    """
    if isinstance(value, dict):
        return {key: _copy_json(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_copy_json(item) for item in value]
    return value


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

    def copy_definitions(self) -> list[dict[str, Any]]:
        copied: list[dict[str, Any]] = _copy_json(self.definitions)
        return copied

    def sdk_tools(self) -> list[Any]:
        if self._sdk_tools is None:
            from mcp.types import Tool as MCPTool

            self._sdk_tools = [MCPTool(**definition) for definition in self.definitions]
        return list(self._sdk_tools)


def cached_tool_list(server: MCPServer, context: CommandContext | None = None) -> ToolList:
    """The tool list this request sees, built once per strategy, context and commands.

    Building a tool list copies every command's input schema and, under ``grouped``,
    measures each group's schemas, so ``tools/list`` reuses the list it built for the same
    strategy, active context and listed commands (#1760). Registering a command, a change
    to the registered names or built-ins, or a change to these options builds it again.
    A registered definition is read once: changing one in place (its description, schema
    or contexts) is not seen until the list is built again, so register a new definition
    instead.
    """
    server._check_before_request()
    exposed = server.list_exposed_commands(
        interface="mcp", include_bootstrap=True, context_filtered=False
    )
    predicate = server.config.is_command_listed
    view = server._current_scope_view()
    if predicate is not None and context is None:
        credentials = server._current_admitted_credentials()
        context = CommandContext(
            credentials=credentials,
            actor=credentials_actor(credentials)
            if credentials
            else server.config.actor or Actor(kind="agent"),
            clock=server.config.clock,
            random=server.config.random,
        )
    if context is not None:
        context = with_context_defaults(context)
        context.extra.update(
            interface="mcp", remote=True, active_context=server._context_state.get_active()
        )
    listed = listed_commands(exposed, view, predicate, context)
    active_context = server._context_state.get_active()
    first_class = server.config.first_class_tools
    key = (
        tuple((id(command), command.name) for command in listed),
        server.config.tool_strategy,
        # By identity: the config holds it, and a callable object need not be hashable.
        id(server.config.group_by),
        active_context,
        server._confirmations,
        tuple(first_class) if first_class is not None else None,
        server.config.advertise_output_schema,
        server._scope_qualifier(),
    )
    cached = server._tool_lists.get(key) if predicate is None else None
    if cached is None or cached.group_by is not server.config.group_by:
        if len(server._tool_lists) >= _MAX_TOOL_LISTS:
            server._tool_lists.clear()
        cached = ToolList(
            get_tools_list(
                listed,
                server.config.tool_strategy,
                group_by_fn=server.config.group_by,
                active_context=active_context,
                confirmations=server._confirmations,
                first_class_tools=first_class,
                output_schema=server.config.advertise_output_schema,
                scope_qualifier=server._scope_qualifier(),
            ),
            server.config.group_by,
        )
        if predicate is None:
            server._tool_lists[key] = cached
    return cached


def build_tool_schemas(server: MCPServer) -> dict[str, dict[str, Any]]:
    """Collect the input schema of every tool any session may list.

    The SDK validates a 2026-07-28 HTTP request's ``Mcp-Param`` headers against the called
    tool's input schema before any middleware runs, so this is the whole list, in no
    context (``SessionMCPServer._tool_input_schema`` reads it). AFD does not register its
    tools with the SDK's tool manager: ``tools/list`` and ``tools/call`` are answered by
    ``SessionMCPServer`` itself (#1756). Rebuild on first read after registration or, for a command
    added through ``server.registry``, at the next request's checks: the SDK reads it
    before those run, so that request's headers are checked against the previous table.
    """

    # Session context must never narrow what every session may call.
    definitions = get_tools_list(
        server.list_exposed_commands(interface="mcp", include_bootstrap=True),
        server.config.tool_strategy,
        group_by_fn=server.config.group_by,
        active_context=None,
        confirmations=server._confirmations,
        first_class_tools=server.config.first_class_tools,
        output_schema=server.config.advertise_output_schema,
    )
    return {
        **server._extra_tool_schemas,
        **{
            definition["name"]: definition.get("inputSchema", {"type": "object", "properties": {}})
            for definition in definitions
        },
    }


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
    _add("atomic-batch")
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
        if server.config.prepared_server_card is not None:
            _add("server-card")
    if server._idempotency is not None:
        _add("idempotency")
    # A journal middleware (or a composition holding one) carries ``__afd_journal__``.
    if any(getattr(mw, "__afd_journal__", False) is True for mw in server._middleware):
        _add("journal")
    if server._resource_service is not None:
        _add("resources-and-skills")
    if subscriptions_supported_for(server, request_context):
        _add("resource-subscriptions")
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
        and isinstance(result, Mapping)
        and isinstance(result.get("capabilities"), Mapping)
    ):
        caps = dict(result["capabilities"])
        changed_caps = False
        if server._resource_service is not None and server._resource_service.has_skills:
            exts = dict(caps.get("extensions") or {})
            exts[SKILLS_EXTENSION_ID] = server._resource_service.skills_extension_settings()
            caps["extensions"] = exts
            changed_caps = True
        if isinstance(caps.get("resources"), Mapping):
            res_caps = dict(caps["resources"])
            want_subscribe = subscriptions_supported_for(server, ctx)
            if (
                res_caps.get("subscribe") != want_subscribe
                or res_caps.get("listChanged") is not False
            ):
                res_caps["subscribe"] = want_subscribe
                res_caps["listChanged"] = False
                caps["resources"] = res_caps
                changed_caps = True
        if changed_caps:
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
