"""Builds the MCP SDK server behind an AFD ``MCPServer``.

The SDK server binds each request's context state, admits callers before ``tools/list`` and
``tools/call``, wraps the HTTP apps in the auth layer and seals confirmation request state.
``MCPServer._create_mcp_server`` calls :func:`create_sdk_server`, which builds a new SDK server each
time: once per ``run``, ``run_async``, ``streamable_http_app`` or ``sse_app`` call.
"""

from __future__ import annotations

import os
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
from typing import TYPE_CHECKING, Any, Literal

from afd.core.output_budget import output_budget_ask_from_meta
from afd.core.result import failure
from afd.server import approver as _approver
from afd.server import idempotency_lane as lane
from afd.server.auth import bind_trusted_transport
from afd.server.config import DEFAULT_TOOLS_LIST_TTL_MS, default_instructions
from afd.server.context_fields import context_field_values
from afd.server.context_hook import HookOutcome, bind_hook_outcome, current_hook_outcome
from afd.server.handshake import (
    attach_handshake_meta,
    is_sse_request,
    is_streamable_http_request,
    wrap_sse_app,
    wrap_streamable_http_route,
)
from afd.server.instance_state import warn_instances_once
from afd.server.meta_argument import lift_meta_argument, meta_argument_keys
from afd.server.relay_wire import request_meta as _request_meta
from afd.server.resource_subscriptions_handlers import install_subscription_handlers
from afd.server.resources import strip_unused_sdk_handlers
from afd.server.sdk_internals import lowlevel_server
from afd.server.server_card import wrap_server_card
from afd.server.session_context import UnknownContextError
from afd.server.tool_results import tool_call_result as _tool_call_result

if TYPE_CHECKING:
    from afd.server.factory import MCPServer

# The SDK request context (``ServerRequestContext``) of the MCP request being handled,
# captured by middleware so tools/list and tools/call can bind its context state.
CURRENT_REQUEST: ContextVar[Any] = ContextVar("afd_mcp_request", default=None)


def create_sdk_server(server: MCPServer) -> Any:
    """Create the underlying MCP SDK server (``mcp.server.mcpserver.MCPServer``)."""

    try:
        from mcp.server import CacheHint
        from mcp.server.mcpserver import MCPServer as SdkMCPServer
        from mcp.server.request_state import RequestStateSecurity
    except ImportError as exc:  # pragma: no cover - optional dependency
        raise ImportError("mcp not installed. Install with: pip install afd[server]") from exc

    server._check_before_request()
    context_names = {item.name for item in server.config.contexts}
    ttl_ms = server.config.tools_list_ttl_ms
    if ttl_ms is None:
        # With contexts, tools/list varies by _meta["dev.afd/context"], which SDK
        # clients leave out of their cache key, so the default is "always stale". The
        # hybrid and lazy lists never vary by context (H4, #533), so they keep the default.
        varies = bool(server.config.contexts) and server.config.tool_strategy not in (
            "hybrid",
            "lazy",
        )
        ttl_ms = 0 if varies else DEFAULT_TOOLS_LIST_TTL_MS
    if isinstance(ttl_ms, bool) or not isinstance(ttl_ms, int) or ttl_ms < 0:
        raise ValueError("tools_list_ttl_ms must be a non-negative integer")
    tools_list_scope: Literal["public", "private"] = (
        "private"
        if server._auth_layer is not None and server._auth_layer.filter_tools_by_scope
        else "public"
    )
    hint = CacheHint(ttl_ms=ttl_ms, scope=tools_list_scope)
    if server.config.is_command_listed is not None:
        hint = CacheHint(ttl_ms=0, scope="private")
    # When task advertisement can vary by verified credentials on HTTP, discovery must
    # not be cached publicly across anonymous and authenticated callers.
    discover_hint = (
        CacheHint(ttl_ms=ttl_ms, scope="private")
        if server._task_runtime.serves_tasks and not server._task_runtime._hook_identifies_callers
        else CacheHint(ttl_ms=ttl_ms, scope="public")
    )

    @asynccontextmanager
    async def _server_lifespan(_app: Any) -> AsyncIterator[dict[str, Any]]:
        try:
            yield {}
        finally:
            server.stop_tasks()

    async def capture_request(ctx: Any, call_next: Any) -> Any:
        token = CURRENT_REQUEST.set(ctx)
        try:
            result = await call_next(ctx)
            return attach_handshake_meta(server, ctx, result)
        finally:
            CURRENT_REQUEST.reset(token)

    meta_keys = meta_argument_keys(server.config.context_fields)

    @contextmanager
    def bound_request(**meta: Any) -> Iterator[None]:
        try:
            with server._context_state.bind(
                CURRENT_REQUEST.get(),
                stateless=server._stateless_http,
                contexts=context_names,
                **meta,
            ):
                yield
        except UnknownContextError as exc:
            from mcp import MCPError
            from mcp.types import INVALID_PARAMS

            raise MCPError(
                INVALID_PARAMS,
                str(exc),
                {"suggestion": f"Use one of: {', '.join(sorted(context_names))}"},
            ) from exc

    def _with_auth(app: Any, options: dict[str, Any]) -> Any:
        if server._auth_layer is not None:
            sub_hub = server._resource_subscriptions
            precheck = (
                (
                    lambda creds, host_admitted, hub=sub_hub: hub.precheck_http_listen(
                        creds, host_admitted=host_admitted
                    )
                )
                if sub_hub is not None
                else None
            )
            return server._auth_layer.wrap_asgi_app(
                app,
                max_body_bytes=options.get("max_request_body_size"),
                decide_post_body=True,
                on_listen_precheck=precheck,
            )
        return app

    def _with_server_card(app: Any, session_mgr: Any, options: dict[str, Any]) -> Any:
        # SC1, SC6: the card answers in front of the authorization layer, behind Host
        # validation and the body cap; without DNS rebinding protection it fails closed to
        # the loopback hosts.
        if server.config.prepared_server_card is None:
            return app
        from mcp.server.transport_security import DEFAULT_MAX_REQUEST_BODY_SIZE

        settings = getattr(session_mgr, "security_settings", None)
        allowed = (
            list(settings.allowed_hosts)
            if settings is not None and settings.enable_dns_rebinding_protection
            else None
        )
        return wrap_server_card(
            app,
            server.config.prepared_server_card,
            allowed_hosts=allowed,
            max_body_bytes=options.get("max_request_body_size", DEFAULT_MAX_REQUEST_BODY_SIZE),
        )

    class SessionMCPServer(SdkMCPServer):
        def streamable_http_app(self, **options: Any) -> Any:
            warn_instances_once(server._instances_http_warning)
            app = super().streamable_http_app(**options)
            session_mgr = getattr(self._lowlevel_server, "_session_manager", None)
            app = wrap_streamable_http_route(
                app,
                streamable_http_path=options.get("streamable_http_path", "/mcp"),
                security_settings=getattr(session_mgr, "security_settings", None),
            )
            return _with_server_card(_with_auth(app, options), session_mgr, options)

        def sse_app(self, **options: Any) -> Any:
            warn_instances_once(server._instances_http_warning)
            app = wrap_sse_app(super().sse_app(**options))
            if server._auth_layer is not None:
                return server._auth_layer.wrap_asgi_app(
                    app,
                    max_body_bytes=options.get("max_request_body_size"),
                    decide_post_body=False,
                )
            return app

        async def run_stdio_async(self) -> None:
            with bind_trusted_transport(server._auth_layer):
                await super().run_stdio_async()

        async def run_sse_async(
            self, *, host: str = "127.0.0.1", port: int = 8000, **options: Any
        ) -> None:
            warn_instances_once(server._instances_http_warning)
            if server._auth_layer is None:
                await super().run_sse_async(host=host, port=port, **options)
                return
            import uvicorn

            starlette_app = self.sse_app(host=host, **options)
            # Disable Uvicorn access logs when auth is configured so raw query strings
            # (e.g. a rejected `?access_token=...`) are never written to logs (M2/M5).
            config = uvicorn.Config(
                starlette_app,
                host=host,
                port=port,
                log_level=self.settings.log_level.lower(),
                access_log=False,
            )
            uvicorn_server = uvicorn.Server(config)
            await uvicorn_server.serve()

        async def run_streamable_http_async(
            self, *, host: str = "127.0.0.1", port: int = 8000, **options: Any
        ) -> None:
            warn_instances_once(server._instances_http_warning)
            if server._auth_layer is None:
                await super().run_streamable_http_async(host=host, port=port, **options)
                return
            import uvicorn

            starlette_app = self.streamable_http_app(host=host, **options)
            config = uvicorn.Config(
                starlette_app,
                host=host,
                port=port,
                log_level=self.settings.log_level.lower(),
                access_log=False,
            )
            uvicorn_server = uvicorn.Server(config)
            await uvicorn_server.serve()

        async def list_tools(self) -> Any:
            if not server._is_auth_admitted():
                raise server._unauthorized_rpc_error()
            view = server._current_scope_view()
            if view is not None:
                req_dec = view.decide_request()
                if req_dec != "proceed":
                    raise server._insufficient_scope_rpc_error(view, req_dec.forbidden)
            context = None
            if (
                server.config.is_command_listed is not None
                and server.config.context_hook is not None
            ):
                outcome = await server._run_context_hook("tools/list", CURRENT_REQUEST.get())
                if outcome.refusal is not None:
                    from mcp import MCPError
                    from mcp_types import INTERNAL_ERROR, INVALID_REQUEST

                    from afd.core.errors import ErrorCodes

                    refusal = outcome.refusal
                    if refusal.code == ErrorCodes.INTERNAL_ERROR:
                        raise MCPError(code=INTERNAL_ERROR, message="Internal error")
                    data = {
                        key: value
                        for key in ("code", "suggestion", "retryable")
                        if (value := getattr(refusal, key)) is not None
                    }
                    raise MCPError(code=INVALID_REQUEST, message=refusal.message, data=data)
                context = outcome.context
            with bound_request():
                return server._tool_list(context).sdk_tools()

        def _tool_input_schema(self, name: str) -> dict[str, Any] | None:
            # SDK internal (afd.server.sdk_internals): the low-level server reads it to
            # validate Mcp-Param headers, before any middleware runs.
            return server._sdk_tool_schemas.get(name)

        async def _dispatch_tool_call(
            self, name: Any, arguments: Any, context: Any, outcome: HookOutcome | None
        ) -> Any:
            # A hook or fail-closed auth refusal answers every route before meta-argument
            # lifting, context checks, confirmations or command lookup, so a refused caller
            # learns nothing about which tools or contexts exist.
            if outcome is not None and outcome.refusal is not None:
                return _tool_call_result(failure(outcome.refusal))
            if (keyed := _approver.approval_key_in_input(arguments)) is not None:
                return _tool_call_result(failure(keyed))
            raw_meta = _request_meta(CURRENT_REQUEST.get())
            # A meta-tool's `meta` argument counts as _meta from here on.
            lifted = lift_meta_argument(name, arguments, raw_meta, meta_keys)
            if lifted.error is not None:
                return _tool_call_result(failure(lifted.error))
            # Declared context fields and output budget ask come from this request's _meta,
            # on both eras and every transport; undeclared keys are dropped. The router puts
            # them on the context (with hook values winning) and execution validates them.
            values = context_field_values(server.config.context_fields, lifted.meta)
            budget_ask = output_budget_ask_from_meta(lifted.meta)
            decision = _approver.resolve_mcp_approver(
                server, name, outcome, values, raw_meta, context, CURRENT_REQUEST.get()
            )
            if decision.kind == "refuse" and decision.error is not None:
                return _tool_call_result(failure(decision.error))
            with (
                bound_request(meta=lifted.meta),
                lane.bind_meta_values(values, budget_ask, lifted.meta),
                _approver.bind_approver_call(decision.approver),
            ):
                return await server._call_sdk_tool(
                    name if isinstance(name, str) else "", lifted.arguments, context
                )

        async def call_tool(self, name: Any, arguments: Any, context: Any = None) -> Any:
            if not server._is_auth_admitted():
                return _tool_call_result(failure(server._unauthorized_error()))
            if (keyed := _approver.approval_key_in_input(arguments)) is not None:
                return _tool_call_result(failure(keyed))
            outcome = current_hook_outcome()
            if outcome is None and server.config.context_hook is not None:
                # Direct SDK call_tool outside ServerRunner middleware: still run the hook.
                outcome = await server._run_context_hook(
                    name if isinstance(name, str) else "", CURRENT_REQUEST.get()
                )
                with bind_hook_outcome(outcome):
                    return await self._dispatch_tool_call(name, arguments, context, outcome)
            return await self._dispatch_tool_call(name, arguments, context, outcome)

    cache_hints: Any = {
        "tools/list": hint,
        "server/discover": discover_hint,
    }
    extensions: list[Any] = [server._task_runtime.create_extension()]
    if server._resource_service is not None:
        cache_hints.update(
            server._resource_service.cache_hints(auth_configured=server._auth_layer is not None)
        )
        skills_ext = server._resource_service.create_skills_extension()
        if skills_ext is not None:
            extensions.append(skills_ext)

    server._mcp_server = SessionMCPServer(
        server.config.name,
        description=server.config.description,
        # A host's own instructions win, even an empty string, as in TypeScript.
        instructions=server.config.instructions
        if server.config.instructions is not None
        else default_instructions(
            server.config.name,
            server.config.tool_strategy,
            server.config.contexts,
            server.config.bootstrap,
        ),
        version=server.config.version,
        cache_hints=cache_hints,
        middleware=[capture_request],
        extensions=extensions,
        lifespan=_server_lifespan,
        # The requestState of confirmation elicitations is sealed (AES-256-GCM) and bound
        # by the SDK to the request, the audience (the server name) and the call's principal
        # binding (spec/authorization.md, M8; #532): this server's actor and the verified
        # token's issuer, subject and client. A retry by another principal fails the SDK's
        # check exactly as an altered state does (JSON-RPC -32602), before any handler runs.
        # Without a configured key each process uses its own, as the SDK's default would.
        request_state_security=RequestStateSecurity(
            keys=[
                server._confirmation_key if server._confirmation_key is not None else os.urandom(32)
            ],
            bind_principal=lambda _ctx: server._request_principal(),
        ),
    )
    lowlevel = lowlevel_server(server._mcp_server)
    lane.tag_connections(lowlevel)
    strip_unused_sdk_handlers(lowlevel, serve_resources=server._resource_service is not None)
    if server._resource_service is not None:
        server._resource_service.install_handlers(
            lowlevel,
            get_admitted_credentials=server._current_admitted_credentials,
            auth_configured=server._auth_layer is not None,
        )
    install_subscription_handlers(
        server,
        lowlevel,
        is_http_transport=is_streamable_http_request,
        is_sse_transport=is_sse_request,
    )
    server._install_pre_boundary_middleware()
    server._sync_mcp_tool_definitions()
    server._advertise_fixed_tools_list()
    server._advertise_context_fields()
    return server._mcp_server
