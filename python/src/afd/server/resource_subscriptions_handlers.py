"""Thread-safe async transport sinks, non-AFD-auth Step 1 pre-check, and MCP SDK handlers
for ``resource-subscriptions`` 1.0 (``spec/resource-subscriptions.md``, RS1 to RS5).
"""

from __future__ import annotations

import asyncio
import math
from collections import deque
from collections.abc import Callable, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any

from afd.core.actor import Actor
from afd.core.errors import ErrorCodes
from afd.server.auth_rules import Credentials
from afd.server.idempotency_lane import CURRENT_CONNECTION
from afd.server.principal import IncompleteCredentials, sdk_access_token, sdk_credentials
from afd.server.resource_subscriptions import (
    _LISTEN_PRECHECKED,
    SUBSCRIPTION_ID_META_KEY,
    AdmittedSubscriptionHandle,
    LegacyStdioConnection,
    ResourceSubscriptionHub,
    RpcRefusal,
    SubscriptionAdmissionRefusal,
    SubscriptionSink,
    is_valid_jsonrpc_id,
    mark_listen_prechecked,
)
from afd.server.sdk_internals import connection_identity, request_handlers


@dataclass(frozen=True)
class _PreBoundaryListenState:
    """Host credentials and context-hook outcome resolved ahead of SDK param validation."""

    credentials: Any
    trusted_values: Mapping[str, Any] | None
    trusted_actor: Actor | None
    hook_ran: bool


_PRE_BOUNDARY_LISTEN: ContextVar[_PreBoundaryListenState | None] = ContextVar(
    "afd_pre_boundary_listen", default=None
)


@contextmanager
def _bind_pre_boundary_listen(state: _PreBoundaryListenState) -> Any:
    token = _PRE_BOUNDARY_LISTEN.set(state)
    try:
        yield
    finally:
        _PRE_BOUNDARY_LISTEN.reset(token)


def _rpc_error_from_refusal(refusal: SubscriptionAdmissionRefusal) -> Exception:
    from mcp import MCPError
    from mcp_types import INTERNAL_ERROR, INVALID_REQUEST

    if isinstance(refusal, RpcRefusal):
        return MCPError(code=refusal.code, message=refusal.message, data=refusal.data)
    if refusal.status == 401:
        return MCPError(
            code=INVALID_REQUEST,
            message="This server requires a verified access token",
            data={"code": ErrorCodes.UNAUTHORIZED},
        )
    if refusal.forbidden_scopes:
        return MCPError(
            code=INVALID_REQUEST,
            message="Insufficient scope",
            data={"code": "INSUFFICIENT_SCOPE", "scopes": list(refusal.forbidden_scopes)},
        )
    return MCPError(code=INTERNAL_ERROR, message="Internal error")


def _sdk_token_to_credentials() -> Any:
    """Convert an MCP-SDK-verified access token into M4 :class:`Credentials` (or unbindable sentinel)."""
    try:
        principal = sdk_credentials()
    except IncompleteCredentials:
        return object()  # unbindable sentinel -> Step 4 -32603
    if principal is None:
        return None
    token = sdk_access_token()
    if token is None:
        return None
    raw_scopes = getattr(token, "scopes", ()) or ()
    scopes = tuple(s for s in raw_scopes if isinstance(s, str) and s)
    raw_claims = getattr(token, "claims", None)
    raw_exp = getattr(token, "expires_at", None)
    if raw_exp is None and isinstance(raw_claims, Mapping):
        raw_exp = raw_claims.get("exp")
    expires_at = (
        int(raw_exp)
        if isinstance(raw_exp, (int, float))
        and not isinstance(raw_exp, bool)
        and math.isfinite(raw_exp)
        else 0
    )
    raw_iat = raw_claims.get("iat") if isinstance(raw_claims, Mapping) else None
    issued_at = int(raw_iat) if isinstance(raw_iat, int) and not isinstance(raw_iat, bool) else 0
    resource = getattr(token, "resource", None)
    if not isinstance(resource, str):
        resource = ""
    return Credentials(
        issuer=principal.issuer,
        subject=principal.subject,
        client_id=principal.client_id,
        scopes=scopes,
        resource=resource,
        expires_at=expires_at if raw_exp is not None else 10**12,
        issued_at=issued_at,
    )


async def _run_subscription_hook(
    server: Any, method: str, ctx: Any
) -> tuple[Mapping[str, Any] | None, Actor | None, RpcRefusal | None]:
    if server.config.context_hook is None:
        return None, None, None
    outcome = await server._run_context_hook(method, ctx)
    if outcome.refusal is not None:
        if outcome.refusal.code == ErrorCodes.INTERNAL_ERROR:
            return None, None, RpcRefusal(code=-32603, message="Internal error")
        return (
            None,
            None,
            RpcRefusal(
                code=-32600,
                message=outcome.refusal.message,
                data={"code": outcome.refusal.code},
            ),
        )
    if outcome.context is None:
        return None, None, None
    explicit_actor = outcome.actor_at_start if outcome.actor_explicit else None
    return outcome.context.extra, explicit_actor, None


async def call_with_unauth_http_listen_precheck(
    server: Any,
    ctx: Any,
    call_next: Any,
) -> Any:
    """Run RS2 Step 1 (host hook credentials, ``authorize``, expiry) BEFORE SDK param validation
    on HTTP ``subscriptions/listen`` when AFD's ``auth`` layer is not configured.
    """
    from afd.server.handshake import is_sse_request, is_streamable_http_request

    hub: ResourceSubscriptionHub | None = getattr(server, "_resource_subscriptions", None)
    if (
        hub is None
        or server._auth_layer is not None
        or is_sse_request(ctx)
        or not is_streamable_http_request(ctx)
    ):
        return await call_next(ctx)

    extra_credentials = _sdk_token_to_credentials()
    trusted_values: Mapping[str, Any] | None = None
    trusted_actor: Actor | None = None
    hook_ran = False
    if server.config.context_hook is not None:
        hook_ran = True
        trusted_values, trusted_actor, hook_refusal = await _run_subscription_hook(
            server, "subscriptions/listen", ctx
        )
        if hook_refusal is not None:
            raise _rpc_error_from_refusal(hook_refusal)
        if (
            extra_credentials is None
            and trusted_values is not None
            and "credentials" in trusted_values
            and trusted_values["credentials"] is not None
        ):
            extra_credentials = trusted_values["credentials"]

    resolved_creds = extra_credentials if isinstance(extra_credentials, Credentials) else None
    if hub.authorize is not None:
        if resolved_creds is None:
            if extra_credentials is not None:
                raise _rpc_error_from_refusal(RpcRefusal(code=-32603, message="Internal error"))
            raise _rpc_error_from_refusal(
                RpcRefusal(
                    code=-32600,
                    message="This server requires a verified access token",
                    data={"code": ErrorCodes.UNAUTHORIZED},
                )
            )
        refusal = await hub.precheck_http_listen(resolved_creds, host_admitted=True)
        if refusal is not None:
            raise _rpc_error_from_refusal(refusal)
    elif resolved_creds is not None:
        refusal = await hub.precheck_http_listen(resolved_creds, host_admitted=True)
        if refusal is not None:
            raise _rpc_error_from_refusal(refusal)

    state = _PreBoundaryListenState(
        credentials=extra_credentials,
        trusted_values=trusted_values,
        trusted_actor=trusted_actor,
        hook_ran=hook_ran,
    )
    with _bind_pre_boundary_listen(state), mark_listen_prechecked():
        return await call_next(ctx)


def _current_loop() -> asyncio.AbstractEventLoop | None:
    try:
        return asyncio.get_running_loop()
    except RuntimeError:
        return None


def _coerce_stdio_id(req_id: str | int) -> str | int:
    """Match the MCP SDK's ``JSONRPCDispatcher`` in-flight key normalization so integer ``7``
    and string ``"7"`` cannot overwrite each other in the SDK's cancellation table.
    """
    if isinstance(req_id, str):
        try:
            return int(req_id)
        except ValueError:
            pass
    return req_id


# ── Bounded thread-safe async sinks ──────────────────────────────────────────────────────────


class _ModernListenSink:
    """Bounded per-stream sink driven inside the ``subscriptions/listen`` handler task.

    Marshals cross-thread ``send_update`` / ``terminate`` calls onto the stream's owning
    event loop via ``call_soon_threadsafe`` while running synchronously on the owning loop.
    """

    def __init__(
        self,
        handle: AdmittedSubscriptionHandle,
        *,
        on_overflow: Callable[[], None] | None = None,
    ) -> None:
        import anyio

        self._handle = handle
        self._on_overflow = on_overflow
        self._loop = _current_loop()
        self.pending: deque[str] = deque()
        self.in_flight = 0
        self.closed = False
        self.graceful = True
        self.overflowed = False
        self.wake = anyio.Event()
        self.active_scope: Any = None

    def _on_owning_loop(self) -> bool:
        if self._loop is None:
            return True
        return _current_loop() is self._loop

    def _send_update_local(self, uri: str) -> None:
        if self.closed:
            return
        # RS5 slow-reader backpressure: count both queued and in-flight undelivered items.
        if len(self.pending) + self.in_flight >= self._handle.max_pending_events:
            self.closed = True
            self.graceful = False
            self.overflowed = True
            self.pending.clear()
            self._handle.release()
            if self._on_overflow is not None:
                self._on_overflow()
            if self.active_scope is not None:
                self.active_scope.cancel()
            self.wake.set()
            return
        self.pending.append(uri)
        self.wake.set()

    def _mark_closed_off_loop(self, *, graceful: bool) -> None:
        if self.closed:
            return
        self.closed = True
        self.graceful = graceful
        self.pending.clear()
        self._handle.release()

    def send_update(self, uri: str) -> None:
        if self._loop is not None and self._loop.is_closed():
            self._mark_closed_off_loop(graceful=True)
            return
        if self._on_owning_loop() or self._loop is None:
            self._send_update_local(uri)
            return
        try:
            self._loop.call_soon_threadsafe(self._send_update_local, uri)
        except RuntimeError:
            self._mark_closed_off_loop(graceful=True)

    def _terminate_local(self, graceful: bool) -> None:
        if self.closed:
            return
        self.closed = True
        self.graceful = graceful
        # Drop undelivered queued updates on revocation/expiry/shutdown so nothing slips out.
        self.pending.clear()
        self._handle.release()
        if self.active_scope is not None:
            self.active_scope.cancel()
        self.wake.set()

    def terminate(self, *, graceful: bool) -> None:
        if self._loop is not None and self._loop.is_closed():
            self._mark_closed_off_loop(graceful=graceful)
            return
        if self._on_owning_loop() or self._loop is None:
            self._terminate_local(graceful)
            return
        try:
            self._loop.call_soon_threadsafe(self._terminate_local, graceful)
        except RuntimeError:
            self._mark_closed_off_loop(graceful=graceful)


class _LegacyStdioSink:
    """Bounded thread-safe outbound sink for one legacy ``2025-11-25`` stdio connection."""

    def __init__(
        self,
        *,
        connection: Any,
        max_pending_events: int,
        on_overflow: Callable[[], None],
        report: Callable[[BaseException], None],
    ) -> None:
        self._connection = connection
        self._max_pending_events = max_pending_events
        self._on_overflow = on_overflow
        self._report = report
        self._loop = _current_loop()
        self._legacy_conn: LegacyStdioConnection | None = None
        self._pending: deque[tuple[str, int]] = deque()
        self._in_flight = False
        self._closed = False
        self._task: asyncio.Task[None] | None = None

    def bind_legacy_conn(self, legacy_conn: LegacyStdioConnection) -> None:
        self._legacy_conn = legacy_conn

    def _on_owning_loop(self) -> bool:
        if self._loop is None:
            return True
        return _current_loop() is self._loop

    def _mark_closed_off_loop(self) -> None:
        self._closed = True
        self._pending.clear()
        self._task = None

    def prune_uri(self, uri: str) -> None:
        if self._loop is not None and self._loop.is_closed():
            self._mark_closed_off_loop()
            return
        if self._on_owning_loop() or self._loop is None:
            self._prune_uri_local(uri)
            return
        try:
            self._loop.call_soon_threadsafe(self._prune_uri_local, uri)
        except RuntimeError:
            self._mark_closed_off_loop()

    def _prune_uri_local(self, uri: str) -> None:
        if self._pending:
            self._pending = deque(item for item in self._pending if item[0] != uri)

    def _send_update_local(self, uri: str) -> None:
        if self._closed or self._legacy_conn is None:
            return
        gen = self._legacy_conn.uri_generations.get(uri)
        if gen is None:
            return
        if len(self._pending) + (1 if self._in_flight else 0) >= self._max_pending_events:
            self._close_local()
            self._on_overflow()
            return
        self._pending.append((uri, gen))
        self._ensure_pump()

    def send_update(self, uri: str) -> None:
        if self._loop is not None and self._loop.is_closed():
            self._mark_closed_off_loop()
            return
        if self._on_owning_loop() or self._loop is None:
            self._send_update_local(uri)
            return
        try:
            self._loop.call_soon_threadsafe(self._send_update_local, uri)
        except RuntimeError:
            self._mark_closed_off_loop()

    def terminate(self, *, graceful: bool) -> None:  # noqa: ARG002
        if self._loop is not None and self._loop.is_closed():
            self._mark_closed_off_loop()
            return
        if self._on_owning_loop() or self._loop is None:
            self._close_local()
            return
        try:
            self._loop.call_soon_threadsafe(self._close_local)
        except RuntimeError:
            self._mark_closed_off_loop()

    def close_local(self) -> None:
        self.terminate(graceful=False)

    def _close_local(self) -> None:
        self._closed = True
        self._pending.clear()
        if self._task is not None and not self._task.done():
            self._task.cancel()
        self._task = None

    def _ensure_pump(self) -> None:
        if self._task is not None and not self._task.done():
            return
        loop = self._loop or _current_loop()
        if loop is None or loop.is_closed():
            return
        self._task = loop.create_task(self._pump())

    async def _pump(self) -> None:
        try:
            while not self._closed and self._pending:
                uri, gen = self._pending.popleft()
                if (
                    self._legacy_conn is None
                    or self._legacy_conn.closed
                    or self._legacy_conn.uri_generations.get(uri) != gen
                ):
                    continue
                self._in_flight = True
                try:
                    await self._connection.send_resource_updated(uri)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    self._report(exc)
                finally:
                    self._in_flight = False
        except asyncio.CancelledError:
            pass


# ── SDK handler installation ─────────────────────────────────────────────────────────────────


def install_subscription_handlers(
    server: Any,
    lowlevel: Any,
    *,
    is_http_transport: Callable[[Any], bool],
    is_sse_transport: Callable[[Any], bool],
) -> None:
    """Install opt-in or opt-out subscription handlers on the SDK's low-level server."""
    import anyio
    import mcp_types as types
    from mcp import MCPError
    from mcp_types import INTERNAL_ERROR, INVALID_PARAMS, METHOD_NOT_FOUND

    hub: ResourceSubscriptionHub | None = server._resource_subscriptions

    if hub is None:
        handlers = request_handlers(lowlevel)
        if handlers is not None:
            handlers.pop("resources/subscribe", None)
            handlers.pop("resources/unsubscribe", None)

        async def _opt_out_listen(
            ctx: Any, params: types.SubscriptionsListenRequestParams
        ) -> types.SubscriptionsListenResult:
            if is_sse_transport(ctx):
                raise MCPError(
                    code=METHOD_NOT_FOUND,
                    message="Method not found",
                    data="subscriptions/listen",
                )
            raise MCPError(
                code=INVALID_PARAMS,
                message="Resource subscriptions are not enabled on this server",
            )

        lowlevel.add_request_handler(
            "subscriptions/listen", types.SubscriptionsListenRequestParams, _opt_out_listen
        )
        return

    # Track active modern stdio listen streams keyed by SDK-coerced request id per connection.
    active_stdio_subs: dict[tuple[int, str | int], _ModernListenSink | None] = {}
    legacy_by_conn: dict[int, tuple[LegacyStdioConnection, _LegacyStdioSink]] = {}

    async def _handle_listen(
        ctx: Any, params: types.SubscriptionsListenRequestParams
    ) -> types.SubscriptionsListenResult:
        if is_sse_transport(ctx):
            raise MCPError(
                code=METHOD_NOT_FOUND,
                message="Method not found",
                data="subscriptions/listen",
            )
        request_id = getattr(ctx, "request_id", None)
        if not is_valid_jsonrpc_id(request_id):
            raise MCPError(
                code=INVALID_PARAMS, message="subscriptions/listen requires a request id"
            )

        is_http = is_http_transport(ctx)
        conn_obj = CURRENT_CONNECTION.get()
        conn_tag = (
            id(conn_obj if conn_obj is not None else connection_identity(ctx.session))
            if not is_http
            else 0
        )
        stdio_key = (conn_tag, _coerce_stdio_id(request_id))
        if not is_http:
            if stdio_key in active_stdio_subs:
                raise MCPError(
                    code=INVALID_PARAMS,
                    message="Duplicate active subscriptions/listen request id",
                )
            active_stdio_subs[stdio_key] = None

        handle: AdmittedSubscriptionHandle | None = None
        sink_box: list[_ModernListenSink] = []
        try:
            raw_params = getattr(ctx, "params", None)
            if not isinstance(raw_params, Mapping):
                raw_params = params.model_dump(by_alias=True, exclude_none=True)

            view = server._current_scope_view() if is_http else None
            host_admitted = server._is_host_admitted() if is_http else False
            extra_credentials: Any = None
            trusted_values: Mapping[str, Any] | None = None
            trusted_actor: Actor | None = None
            hook_ran = False

            pre_state = _PRE_BOUNDARY_LISTEN.get() if is_http else None
            if pre_state is not None:
                extra_credentials = pre_state.credentials
                trusted_values = pre_state.trusted_values
                trusted_actor = pre_state.trusted_actor
                hook_ran = pre_state.hook_ran
            elif is_http and server._auth_layer is None:
                extra_credentials = _sdk_token_to_credentials()
                if server.config.context_hook is not None:
                    hook_ran = True
                    trusted_values, trusted_actor, hook_refusal = await _run_subscription_hook(
                        server, "subscriptions/listen", ctx
                    )
                    if hook_refusal is not None:
                        raise _rpc_error_from_refusal(hook_refusal)
                    if (
                        extra_credentials is None
                        and trusted_values is not None
                        and "credentials" in trusted_values
                        and trusted_values["credentials"] is not None
                    ):
                        extra_credentials = trusted_values["credentials"]

            def _attach(admitted_handle: AdmittedSubscriptionHandle) -> SubscriptionSink:
                sink = _ModernListenSink(admitted_handle)
                sink_box.append(sink)
                if not is_http:
                    active_stdio_subs[stdio_key] = sink
                return sink

            outcome = await hub.admit_listen(
                transport="http" if is_http else "stdio",
                request_id=request_id,
                params=raw_params,
                attach_sink=_attach,
                view=view,
                credentials=extra_credentials,
                host_admitted=host_admitted,
                trusted_values=trusted_values,
                trusted_actor=trusted_actor,
                resolve_trusted=(
                    (lambda: _run_subscription_hook(server, "subscriptions/listen", ctx))
                    if not hook_ran and server.config.context_hook is not None
                    else None
                ),
                skip_step1_authorize=_LISTEN_PRECHECKED.get(),
            )

            if not outcome.ok or outcome.handle is None:
                refusal = outcome.refusal or RpcRefusal(code=-32603, message="Internal error")
                raise _rpc_error_from_refusal(refusal)

            handle = outcome.handle
            sink = sink_box[0]
            meta: dict[str, Any] = {SUBSCRIPTION_ID_META_KEY: request_id}
            creds = (
                view.credentials
                if view is not None
                else (extra_credentials if isinstance(extra_credentials, Credentials) else None)
            )

            async def _run_stream() -> None:
                # Emit acknowledgment strictly first before delivering any queued updates (RS2).
                await ctx.session.send_notification(
                    types.SubscriptionsAcknowledgedNotification(
                        params=types.SubscriptionsAcknowledgedNotificationParams(
                            notifications=types.SubscriptionFilter(
                                resource_subscriptions=list(handle.uris)
                            ),
                            _meta=meta,
                        )
                    ),
                    related_request_id=request_id,
                )

                while True:
                    if sink.overflowed or sink.closed:
                        return
                    if sink.pending:
                        uri = sink.pending.popleft()
                        sink.in_flight = 1
                        try:
                            if is_http and (
                                hub.is_token_expired(creds)
                                or (
                                    handle.deadline_ms is not None
                                    and hub.clock.now() >= handle.deadline_ms
                                )
                            ):
                                sink.terminate(graceful=True)
                                return
                            if is_http and hub.authorize is not None and creds is not None:
                                auth_scope = anyio.CancelScope()
                                sink.active_scope = auth_scope
                                auth_refusal: SubscriptionAdmissionRefusal | None = None
                                with auth_scope:
                                    auth_refusal = await hub.check_authorize(creds)
                                sink.active_scope = None
                                if auth_scope.cancelled_caught or sink.closed:
                                    return
                                if (
                                    hub.is_token_expired(creds)
                                    or (
                                        handle.deadline_ms is not None
                                        and hub.clock.now() >= handle.deadline_ms
                                    )
                                    or auth_refusal is not None
                                ):
                                    sink.terminate(graceful=True)
                                    return
                            if sink.closed:
                                return
                            send_scope = anyio.CancelScope()
                            sink.active_scope = send_scope
                            with send_scope:
                                await ctx.session.send_notification(
                                    types.ResourceUpdatedNotification(
                                        params=types.ResourceUpdatedNotificationParams(
                                            uri=uri,
                                            _meta=meta,
                                        )
                                    ),
                                    related_request_id=request_id,
                                )
                            sink.active_scope = None
                            if send_scope.cancelled_caught or sink.closed:
                                return
                        finally:
                            sink.in_flight = 0
                            sink.active_scope = None
                        continue

                    wait_scope = anyio.CancelScope()
                    sink.active_scope = wait_scope
                    with wait_scope:
                        await sink.wake.wait()
                    sink.active_scope = None
                    if not sink.closed:
                        sink.wake = anyio.Event()

            if is_http and handle.deadline_ms is not None:
                remaining_s = max(0.0, (handle.deadline_ms - hub.clock.now()) / 1000.0)
                with anyio.move_on_after(remaining_s):
                    await _run_stream()
            else:
                await _run_stream()
        finally:
            if handle is not None:
                handle.release()
            if not is_http:
                active_stdio_subs.pop(stdio_key, None)

        sink = sink_box[0]
        if sink.overflowed or not sink.graceful:
            raise MCPError(
                code=INTERNAL_ERROR,
                message="Subscription stream closed due to slow-reader overflow",
            )
        return types.SubscriptionsListenResult(_meta=meta)

    def _get_or_create_legacy_conn(ctx: Any) -> LegacyStdioConnection:
        sdk_conn = connection_identity(ctx.session)
        key = id(sdk_conn)
        existing = legacy_by_conn.get(key)
        if existing is not None and not existing[0].closed:
            return existing[0]

        def _cleanup() -> None:
            pair = legacy_by_conn.pop(key, None)
            if pair is not None:
                legacy_conn, legacy_sink = pair
                legacy_sink.close_local()
                hub.close_legacy_stdio_connection(legacy_conn)

        legacy_sink = _LegacyStdioSink(
            connection=sdk_conn,
            max_pending_events=hub.config.max_pending_events,
            on_overflow=_cleanup,
            report=hub._report,
        )
        legacy_conn = hub.create_legacy_stdio_connection(legacy_sink)
        legacy_sink.bind_legacy_conn(legacy_conn)
        legacy_by_conn[key] = (legacy_conn, legacy_sink)

        exit_stack = getattr(sdk_conn, "exit_stack", None)
        if exit_stack is not None and callable(getattr(exit_stack, "callback", None)):
            exit_stack.callback(_cleanup)
        return legacy_conn

    async def _handle_legacy_subscribe(
        ctx: Any, params: types.SubscribeRequestParams
    ) -> types.EmptyResult:
        if is_http_transport(ctx) or is_sse_transport(ctx):
            raise MCPError(
                code=METHOD_NOT_FOUND, message="Method not found", data="resources/subscribe"
            )
        raw_params = getattr(ctx, "params", None)
        if not isinstance(raw_params, Mapping):
            raw_params = params.model_dump(by_alias=True, exclude_none=True)
        trusted_values, trusted_actor, hook_refusal = await _run_subscription_hook(
            server, "resources/subscribe", ctx
        )
        if hook_refusal is not None:
            raise _rpc_error_from_refusal(hook_refusal)
        conn = _get_or_create_legacy_conn(ctx)
        outcome = await hub.admit_legacy_stdio_subscribe(
            conn,
            raw_params,
            trusted_values=trusted_values,
            trusted_actor=trusted_actor,
        )
        if not outcome.ok:
            refusal = outcome.refusal or RpcRefusal(code=-32603, message="Internal error")
            raise _rpc_error_from_refusal(refusal)
        return types.EmptyResult()

    async def _handle_legacy_unsubscribe(
        ctx: Any, params: types.UnsubscribeRequestParams
    ) -> types.EmptyResult:
        if is_http_transport(ctx) or is_sse_transport(ctx):
            raise MCPError(
                code=METHOD_NOT_FOUND, message="Method not found", data="resources/unsubscribe"
            )
        raw_params = getattr(ctx, "params", None)
        if not isinstance(raw_params, Mapping):
            raw_params = params.model_dump(by_alias=True, exclude_none=True)
        sdk_conn = connection_identity(ctx.session)
        pair = legacy_by_conn.get(id(sdk_conn))
        if pair is None:
            uri = raw_params.get("uri") if isinstance(raw_params, Mapping) else None
            if not isinstance(uri, str):
                raise MCPError(code=INVALID_PARAMS, message="Invalid params: uri must be a string")
            return types.EmptyResult()
        outcome = hub.legacy_stdio_unsubscribe(pair[0], raw_params)
        if not outcome.ok:
            refusal = outcome.refusal or RpcRefusal(code=-32603, message="Internal error")
            raise _rpc_error_from_refusal(refusal)
        return types.EmptyResult()

    async def _handle_cancelled(ctx: Any, params: types.CancelledNotificationParams) -> None:
        req_id = getattr(params, "request_id", None)
        if not is_valid_jsonrpc_id(req_id):
            return
        conn_obj = CURRENT_CONNECTION.get()
        conn_tag = id(conn_obj if conn_obj is not None else connection_identity(ctx.session))
        sink = active_stdio_subs.get((conn_tag, _coerce_stdio_id(req_id)))
        if sink is not None:
            sink.terminate(graceful=True)

    lowlevel.add_request_handler(
        "subscriptions/listen", types.SubscriptionsListenRequestParams, _handle_listen
    )
    lowlevel.add_notification_handler(
        "notifications/cancelled", types.CancelledNotificationParams, _handle_cancelled
    )
    lowlevel.add_request_handler(
        "resources/subscribe", types.SubscribeRequestParams, _handle_legacy_subscribe
    )
    lowlevel.add_request_handler(
        "resources/unsubscribe", types.UnsubscribeRequestParams, _handle_legacy_unsubscribe
    )


__all__ = [
    "call_with_unauth_http_listen_precheck",
    "install_subscription_handlers",
]
