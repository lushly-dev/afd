"""AFD-owned MCP resource subscription hub (``spec/resource-subscriptions.md``, RS1 to RS5).

Holds :class:`ResourceSubscriptionHub`, which enforces admission order, slot accounting,
per-caller audience filtering, revocation suppression, epoch-second lifetime caps, and
custom multi-process event bus wiring across HTTP and stdio transports. Transport sinks and
SDK request handlers live in :mod:`afd.server.resource_subscriptions_handlers`.
"""

from __future__ import annotations

import copy
import inspect
import logging
import threading
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol, TypeGuard

from pydantic import ValidationError as PydanticValidationError

from afd.core.actor import Actor
from afd.core.clock import Clock, system_clock
from afd.core.errors import ErrorCodes
from afd.core.single_executor import report_error_sync
from afd.server.auth import credentials_actor
from afd.server.auth_rules import Credentials
from afd.server.auth_view import ScopeView
from afd.server.context_fields import ContextField, context_field_values
from afd.server.resource_subscriptions_types import (
    NormalizedSubscriptionConfig,
    ResourceAudienceSelector,
    ResourceAuthAllowed,
    ResourceAuthorizer,
    ResourceAuthRefused,
    ResourceSubscriptionBusEvent,
    ResourceSubscriptionCaller,
    ResourceUpdateAudienceDescriptor,
    assert_valid_notification_uri,
    effective_stream_lifetime_ms,
    is_skill_scheme_uri,
    matches_audience_descriptor,
    normalize_subscription_config,
    principal_quota_key,
    resource_uri_scheme,
    validate_audience_descriptor,
    validate_notification_uri,
)
from afd.server.resources import ResourceCaller, _call_list, check_entries

logger = logging.getLogger("afd.server")

SUBSCRIPTION_ID_META_KEY = "io.modelcontextprotocol/subscriptionId"
"""MCP 2026-07-28 ``_meta`` key carrying the ``subscriptions/listen`` request id verbatim (RS2)."""

JsonRpcId = str | int

_UNSET: Any = object()
"""Sentinel distinguishing omitted ``audience`` from explicit ``audience=None`` (RS4)."""

# Marks a modern HTTP `subscriptions/listen` request whose Step 1 pre-check
# (`authorize` + immediate token expiry) already ran before SDK param validation.
_LISTEN_PRECHECKED: ContextVar[bool] = ContextVar("afd_listen_prechecked", default=False)


@contextmanager
def mark_listen_prechecked() -> Any:
    """Record that Step 1 HTTP auth/authorize/expiry already passed for this request."""
    token = _LISTEN_PRECHECKED.set(True)
    try:
        yield
    finally:
        _LISTEN_PRECHECKED.reset(token)


# ── Refusal, handle, and sink abstractions ───────────────────────────────────────────────────


@dataclass(frozen=True)
class HttpAuthRefusal:
    """HTTP-level 401/403 refusal for protected HTTP ``subscriptions/listen`` (RS2 Step 1)."""

    status: Literal[401, 403]
    rule: str
    forbidden_scopes: tuple[str, ...] = ()


@dataclass(frozen=True)
class RpcRefusal:
    """JSON-RPC error refusal returned before a stream opens or a subscription is recorded."""

    code: Literal[-32600, -32602, -32603]
    message: str
    data: dict[str, Any] | None = None
    http_status: int | None = None


SubscriptionAdmissionRefusal = HttpAuthRefusal | RpcRefusal


class SubscriptionSink(Protocol):
    """Transport sink callbacks receiving resource update and termination signals."""

    def send_update(self, uri: str) -> None: ...

    def terminate(self, *, graceful: bool) -> None: ...


@dataclass(frozen=True)
class AdmittedSubscriptionHandle:
    """Handle returned when a modern ``subscriptions/listen`` stream is admitted."""

    id: JsonRpcId
    uris: tuple[str, ...]
    effective_lifetime_ms: float | int | None
    deadline_ms: float | int | None
    max_pending_events: int
    release: Callable[[], None]


@dataclass(frozen=True)
class ListenAdmissionOutcome:
    """Result of :meth:`ResourceSubscriptionHub.admit_listen`."""

    ok: bool
    handle: AdmittedSubscriptionHandle | None = None
    refusal: SubscriptionAdmissionRefusal | None = None


@dataclass(frozen=True)
class LegacySubscribeOutcome:
    """Result of legacy stdio ``resources/subscribe`` or ``resources/unsubscribe``."""

    ok: bool
    refusal: SubscriptionAdmissionRefusal | None = None


@dataclass
class LegacyStdioConnection:
    """Per-connection legacy ``2025-11-25`` stdio subscription state."""

    sink: SubscriptionSink
    uris: dict[str, ResourceSubscriptionCaller] = field(default_factory=dict)
    uri_generations: dict[str, int] = field(default_factory=dict)
    next_generation: int = 0
    closed: bool = False


@dataclass
class _ActiveSubscriber:
    kind: Literal["modern-http", "modern-stdio", "legacy-stdio"]
    uris: set[str]
    caller: ResourceSubscriptionCaller
    sink: SubscriptionSink
    release: Callable[[], None]
    principal_key: tuple[str, str, str] | None = None
    legacy_uri_callers: dict[str, ResourceSubscriptionCaller] | None = None
    closed: bool = False

    def __hash__(self) -> int:
        return id(self)

    def __eq__(self, other: object) -> bool:
        return self is other


def is_valid_jsonrpc_id(value: Any) -> TypeGuard[JsonRpcId]:
    return isinstance(value, str) or (isinstance(value, int) and not isinstance(value, bool))


def _parse_authorizer_verdict(
    decision: Any,
) -> tuple[Literal["allow", "refuse", "invalid"], str, str]:
    if isinstance(decision, ResourceAuthAllowed):
        if decision.ok is True:
            return ("allow", "", "")
        return ("invalid", "", "")
    if isinstance(decision, ResourceAuthRefused):
        if (
            decision.ok is False
            and isinstance(decision.code, str)
            and len(decision.code) > 0
            and isinstance(decision.message, str)
            and len(decision.message) > 0
        ):
            return ("refuse", decision.code, decision.message)
        return ("invalid", "", "")
    if isinstance(decision, Mapping):
        ok = decision.get("ok")
        if ok is True:
            return ("allow", "", "")
        if ok is False:
            code = decision.get("code")
            message = decision.get("message")
            if (
                isinstance(code, str)
                and len(code) > 0
                and isinstance(message, str)
                and len(message) > 0
            ):
                return ("refuse", code, message)
    return ("invalid", "", "")


# ── Central Subscription Hub ─────────────────────────────────────────────────────────────────


class ResourceSubscriptionHub:
    """Central AFD resource subscription manager shared across HTTP and stdio transports."""

    def __init__(
        self,
        *,
        server_name: str,
        server_version: str,
        config: NormalizedSubscriptionConfig,
        provider: Any,
        context_fields: Sequence[ContextField],
        auth_configured: bool,
        authorize: ResourceAuthorizer | None = None,
        actor: Actor | None = None,
        clock: Clock | None = None,
        dev_mode: bool = False,
        on_error: Callable[[Exception], Any] | None = None,
    ) -> None:
        self.server_name = server_name
        self.server_version = server_version
        self.config = config
        self._provider = provider
        self._context_fields = tuple(context_fields)
        self._auth_configured = auth_configured
        self._authorize = authorize
        self._default_actor = actor
        self._clock = clock or system_clock
        self._dev_mode = dev_mode
        self._on_error = on_error

        self._lock = threading.RLock()
        self._open_slots = 0
        self._principal_slots: dict[tuple[str, str, str], int] = {}
        self._subscribers: set[_ActiveSubscriber] = set()
        self._legacy_connections: dict[int, tuple[LegacyStdioConnection, _ActiveSubscriber]] = {}
        self._bus_unsubscribers: list[Callable[[], None]] = []
        self._disposed = False

        if self.config.bus is not None:
            bus = self.config.bus

            def _on_bus_event(event: Any) -> None:
                if event is None:
                    return
                if isinstance(event, Mapping):
                    uri = event.get("uri")
                    has_audience = "audience" in event
                    raw_audience = event.get("audience")
                else:
                    uri = getattr(event, "uri", None)
                    raw_audience = getattr(event, "audience", None)
                    has_audience = raw_audience is not None
                if not validate_notification_uri(uri).ok:
                    return
                validated_audience: ResourceUpdateAudienceDescriptor | None = None
                if has_audience:
                    try:
                        validated_audience = validate_audience_descriptor(raw_audience)
                    except Exception as exc:
                        self._report(exc)
                        return
                self._dispatch_update(str(uri), validated_audience)

            self._bus_unsubscribers.append(bus.subscribe(_on_bus_event))

            sub_rev = getattr(bus, "subscribe_revocations", None)
            if callable(sub_rev):

                def _on_bus_revocation(selector: Any) -> None:
                    try:
                        validated_selector = validate_audience_descriptor(selector)
                    except Exception as exc:
                        self._report(exc)
                        return
                    self._apply_revocation(validated_selector)

                self._bus_unsubscribers.append(sub_rev(_on_bus_revocation))

    @property
    def active_slot_count(self) -> int:
        """Current occupied subscription slots across modern streams and legacy stdio URIs."""
        with self._lock:
            return self._open_slots

    @property
    def authorize(self) -> ResourceAuthorizer | None:
        return self._authorize

    @property
    def clock(self) -> Clock:
        return self._clock

    def _report(self, exc: BaseException) -> None:
        err = exc if isinstance(exc, Exception) else RuntimeError(str(exc))
        logger.error("Resource subscription hook raised an error", exc_info=err)
        report_error_sync(self._on_error, err)

    def notify_resource_updated(
        self,
        uri: str,
        *,
        audience: ResourceAudienceSelector | Any = _UNSET,
    ) -> None:
        """Publish a resource update notification (RS4).

        Validates ``uri`` and any explicitly supplied ``audience`` (including ``None``)
        synchronously; raises on invalid input or a function predicate with a custom bus.
        """
        assert_valid_notification_uri(uri)
        if audience is not _UNSET:
            if callable(audience):
                if self.config.bus is not None:
                    raise TypeError(
                        "notify_resource_updated: function audience predicates are not permitted "
                        "when a custom multi-process bus is configured; use a serializable "
                        "ResourceUpdateAudienceDescriptor"
                    )
                if self._disposed:
                    return
                self._dispatch_update(uri, audience)
                return
            validated = validate_audience_descriptor(audience)
            if self._disposed:
                return
            if self.config.bus is not None:
                self.config.bus.publish(ResourceSubscriptionBusEvent(uri=uri, audience=validated))
                return
            self._dispatch_update(uri, validated)
            return
        if self._disposed:
            return
        if self.config.bus is not None:
            self.config.bus.publish(ResourceSubscriptionBusEvent(uri=uri))
            return
        self._dispatch_update(uri, None)

    def revoke_resource_subscriptions(self, selector: ResourceAudienceSelector) -> None:
        """Immediately revoke all matching open HTTP subscriptions (RS5).

        Enforces the exact same selector validation and custom-bus fail-closed rule as ``audience``.
        """
        if callable(selector):
            if self.config.bus is not None:
                raise TypeError(
                    "revoke_resource_subscriptions: function selectors are not permitted when a "
                    "custom multi-process bus is configured; use a serializable "
                    "ResourceUpdateAudienceDescriptor"
                )
            if self._disposed:
                return
            self._apply_revocation(selector)
            return
        validated = validate_audience_descriptor(selector)
        if self.config.bus is not None and not callable(
            getattr(self.config.bus, "publish_revocation", None)
        ):
            raise ValueError(
                "revoke_resource_subscriptions: custom bus must implement publish_revocation() "
                "and subscribe_revocations() so revocation propagates across processes"
            )
        if self._disposed:
            return
        self._apply_revocation(validated)
        if self.config.bus is not None:
            self.config.bus.publish_revocation(validated)

    async def check_authorize(
        self, credentials: Credentials
    ) -> SubscriptionAdmissionRefusal | None:
        """Evaluate the host ``authorize`` hook once (RS3, RS5); returns refusal or ``None``.

        Authorizer exceptions and malformed verdicts always fail closed with a generic message
        (never leaking internal details even in ``dev_mode``) and report to ``on_error`` (RS3).
        """
        if self._authorize is None:
            return None
        try:
            raw = self._authorize(credentials)
            if inspect.isawaitable(raw):
                raw = await raw
            kind, code, message = _parse_authorizer_verdict(raw)
            if kind == "allow":
                return None
            if kind == "refuse":
                return RpcRefusal(
                    code=-32600,
                    message=message,
                    data={"code": code},
                    http_status=403,
                )
            raise ValueError("authorize hook returned an invalid decision")
        except Exception as exc:
            self._report(exc)
            return RpcRefusal(code=-32603, message="Internal error")

    async def precheck_http_listen(
        self,
        credentials: Credentials,
        *,
        host_admitted: bool,
    ) -> SubscriptionAdmissionRefusal | None:
        """Step 1 protected HTTP ``authorize`` + immediate expiry check ahead of param parsing."""
        if self._authorize is not None:
            refusal = await self.check_authorize(credentials)
            if refusal is not None:
                return refusal
        lifetime = effective_stream_lifetime_ms(
            self._clock.now(),
            self.config.max_stream_lifetime_ms,
            credentials.expires_at,
        )
        if not lifetime.admit:
            if self._auth_configured and not host_admitted:
                return HttpAuthRefusal(status=401, rule="expired")
            return RpcRefusal(code=-32602, message="Access token has expired")
        return None

    async def admit_listen(
        self,
        *,
        transport: Literal["http", "stdio"],
        request_id: JsonRpcId,
        params: Any,
        attach_sink: Callable[[AdmittedSubscriptionHandle], SubscriptionSink],
        view: ScopeView | None = None,
        credentials: Any = None,
        host_admitted: bool = False,
        trusted_values: Mapping[str, Any] | None = None,
        trusted_actor: Actor | None = None,
        resolve_trusted: Callable[
            [], Awaitable[tuple[Mapping[str, Any] | None, Actor | None, RpcRefusal | None]]
        ]
        | None = None,
        skip_step1_authorize: bool = False,
    ) -> ListenAdmissionOutcome:
        """Admit a modern ``2026-07-28`` ``subscriptions/listen`` request in exact RS2 order (1 to 4)."""
        if self._disposed:
            return ListenAdmissionOutcome(
                ok=False, refusal=RpcRefusal(code=-32603, message="Server is shutting down")
            )

        is_http = transport == "http"
        raw_credentials = (
            (view.credentials if view is not None else credentials) if is_http else None
        )
        resolved_credentials: Credentials | None = (
            raw_credentials if isinstance(raw_credentials, Credentials) else None
        )
        has_unbindable_host_credentials = (
            is_http and raw_credentials is not None and resolved_credentials is None
        )
        require_http_auth = is_http and self._auth_configured

        # Step 1: Protected HTTP authorization and immediate token expiry (RS2, RS3, RS5).
        effective_lifetime: float | int | None = None
        deadline_ms: float | int | None = None
        if is_http:
            if require_http_auth and resolved_credentials is None:
                return ListenAdmissionOutcome(
                    ok=False,
                    refusal=RpcRefusal(
                        code=-32600,
                        message="This server requires a verified access token",
                        data={"code": ErrorCodes.UNAUTHORIZED},
                    ),
                )
            if view is not None:
                scope_dec = view.decide_request()
                if scope_dec != "proceed":
                    if not host_admitted:
                        return ListenAdmissionOutcome(
                            ok=False,
                            refusal=HttpAuthRefusal(
                                status=403,
                                rule="insufficient-scope",
                                forbidden_scopes=tuple(scope_dec.forbidden),
                            ),
                        )
                    err = view.insufficient_scope(scope_dec.forbidden)
                    return ListenAdmissionOutcome(
                        ok=False,
                        refusal=RpcRefusal(
                            code=-32600,
                            message=err.message,
                            data={
                                "code": err.code,
                                "suggestion": err.suggestion,
                                "scopes": list(
                                    (err.details or {}).get("scopes", scope_dec.forbidden)
                                ),
                            },
                        ),
                    )
            if self._authorize is not None:
                if resolved_credentials is None:
                    if has_unbindable_host_credentials:
                        return ListenAdmissionOutcome(
                            ok=False,
                            refusal=RpcRefusal(code=-32603, message="Internal error"),
                        )
                    return ListenAdmissionOutcome(
                        ok=False,
                        refusal=RpcRefusal(
                            code=-32600,
                            message="This server requires a verified access token",
                            data={"code": ErrorCodes.UNAUTHORIZED},
                        ),
                    )
                if not skip_step1_authorize:
                    auth_refusal = await self.check_authorize(resolved_credentials)
                    if auth_refusal is not None:
                        return ListenAdmissionOutcome(ok=False, refusal=auth_refusal)
            admit_now_ms = self._clock.now()
            lifetime = effective_stream_lifetime_ms(
                admit_now_ms,
                self.config.max_stream_lifetime_ms,
                resolved_credentials.expires_at if resolved_credentials is not None else None,
            )
            if not lifetime.admit:
                if self._auth_configured and not host_admitted:
                    return ListenAdmissionOutcome(
                        ok=False, refusal=HttpAuthRefusal(status=401, rule="expired")
                    )
                return ListenAdmissionOutcome(
                    ok=False,
                    refusal=RpcRefusal(code=-32602, message="Access token has expired"),
                )
            effective_lifetime = lifetime.effective_lifetime_ms
            deadline_ms = admit_now_ms + effective_lifetime

        # Step 2: Request parameter, URI syntax, and declared context-field validation (-32602).
        if not isinstance(params, Mapping):
            return ListenAdmissionOutcome(
                ok=False,
                refusal=RpcRefusal(
                    code=-32602,
                    message="Invalid params: notifications.resourceSubscriptions is required",
                ),
            )
        notifications = params.get("notifications")
        if not isinstance(notifications, Mapping):
            return ListenAdmissionOutcome(
                ok=False,
                refusal=RpcRefusal(
                    code=-32602,
                    message="Invalid params: notifications.resourceSubscriptions is required",
                ),
            )
        raw_uris = notifications.get("resourceSubscriptions")
        if (
            not isinstance(raw_uris, Sequence)
            or isinstance(raw_uris, (str, bytes, bytearray))
            or len(raw_uris) == 0
        ):
            return ListenAdmissionOutcome(
                ok=False,
                refusal=RpcRefusal(
                    code=-32602,
                    message="Invalid params: notifications.resourceSubscriptions must be a non-empty array",
                ),
            )
        if len(raw_uris) > self.config.max_uris_per_subscription:
            return ListenAdmissionOutcome(
                ok=False,
                refusal=RpcRefusal(
                    code=-32602,
                    message=(
                        "Too many URIs in subscriptions/listen "
                        f"(maximum {self.config.max_uris_per_subscription})"
                    ),
                ),
            )
        for item in raw_uris:
            if not isinstance(item, str) or resource_uri_scheme(item) is None:
                return ListenAdmissionOutcome(
                    ok=False,
                    refusal=RpcRefusal(code=-32602, message=f"Invalid resource URI: {item}"),
                )

        if trusted_values is None and resolve_trusted is not None:
            try:
                trusted_values, resolved_actor, hook_refusal = await resolve_trusted()
            except Exception as exc:
                self._report(exc)
                return ListenAdmissionOutcome(
                    ok=False,
                    refusal=RpcRefusal(
                        code=-32603,
                        message=str(exc) if self._dev_mode else "Internal error",
                    ),
                )
            if hook_refusal is not None:
                return ListenAdmissionOutcome(ok=False, refusal=hook_refusal)
            if resolved_actor is not None:
                trusted_actor = resolved_actor

        caller, ctx_refusal = self._resolve_caller_context(
            params.get("_meta"),
            trusted_values=trusted_values,
            trusted_actor=trusted_actor,
            credentials=resolved_credentials,
        )
        if ctx_refusal is not None or caller is None:
            return ListenAdmissionOutcome(ok=False, refusal=ctx_refusal)

        # Step 3: Per-URI admission & deduplication (exact strings; case-insensitive skill:// refusal).
        deduped: list[str] = []
        seen: set[str] = set()
        for uri in raw_uris:
            if uri not in seen:
                seen.add(uri)
                deduped.append(uri)

        honored, filter_refusal = await self._filter_authorized_uris(deduped, caller, is_http)
        if filter_refusal is not None:
            return ListenAdmissionOutcome(ok=False, refusal=filter_refusal)
        if self._disposed:
            return ListenAdmissionOutcome(
                ok=False, refusal=RpcRefusal(code=-32603, message="Server is shutting down")
            )
        if not honored:
            return ListenAdmissionOutcome(
                ok=False,
                refusal=RpcRefusal(
                    code=-32602,
                    message="No requested resource URIs were honored for subscription",
                ),
            )

        # Re-check absolute HTTP deadline after async context_hook/can_subscribe awaits (RS5).
        if is_http and deadline_ms is not None:
            remaining_ms = deadline_ms - self._clock.now()
            if remaining_ms <= 0 or self.is_token_expired(resolved_credentials):
                if self._auth_configured and not host_admitted:
                    return ListenAdmissionOutcome(
                        ok=False, refusal=HttpAuthRefusal(status=401, rule="expired")
                    )
                return ListenAdmissionOutcome(
                    ok=False,
                    refusal=RpcRefusal(code=-32602, message="Access token has expired"),
                )
            effective_lifetime = remaining_ms

        # Step 4: Capacity checks (-32603): unbindable credentials (RS5, M8) -> per-principal -> global.
        principal_key: tuple[str, str, str] | None = None
        if is_http and (
            self._auth_configured
            or resolved_credentials is not None
            or has_unbindable_host_credentials
        ):
            if resolved_credentials is None:
                return ListenAdmissionOutcome(
                    ok=False, refusal=RpcRefusal(code=-32603, message="Internal error")
                )
            principal_key = principal_quota_key(resolved_credentials)
            if principal_key is None:
                return ListenAdmissionOutcome(
                    ok=False, refusal=RpcRefusal(code=-32603, message="Internal error")
                )

        with self._lock:
            if principal_key is not None:
                used_by_principal = self._principal_slots.get(principal_key, 0)
                if used_by_principal >= self.config.max_subscriptions_per_principal:
                    return ListenAdmissionOutcome(
                        ok=False,
                        refusal=RpcRefusal(
                            code=-32603, message="Per-principal subscription limit reached"
                        ),
                    )
            if self._open_slots >= self.config.max_subscriptions:
                return ListenAdmissionOutcome(
                    ok=False, refusal=RpcRefusal(code=-32603, message="Subscription limit reached")
                )
            # Reserve 1 slot for this stream.
            self._open_slots += 1
            if principal_key is not None:
                self._principal_slots[principal_key] = (
                    self._principal_slots.get(principal_key, 0) + 1
                )

        released = False
        subscriber: _ActiveSubscriber | None = None

        def release() -> None:
            nonlocal released
            with self._lock:
                if released:
                    return
                released = True
                if subscriber is not None:
                    subscriber.closed = True
                    self._subscribers.discard(subscriber)
                self._open_slots = max(0, self._open_slots - 1)
                if principal_key is not None:
                    remaining = self._principal_slots.get(principal_key, 1) - 1
                    if remaining <= 0:
                        self._principal_slots.pop(principal_key, None)
                    else:
                        self._principal_slots[principal_key] = remaining

        handle = AdmittedSubscriptionHandle(
            id=request_id,
            uris=tuple(honored),
            effective_lifetime_ms=effective_lifetime,
            deadline_ms=deadline_ms,
            max_pending_events=self.config.max_pending_events,
            release=release,
        )
        sink = attach_sink(handle)
        with self._lock:
            if released:
                return ListenAdmissionOutcome(ok=True, handle=handle)
            subscriber = _ActiveSubscriber(
                kind="modern-http" if is_http else "modern-stdio",
                uris=set(honored),
                caller=caller,
                sink=sink,
                release=release,
                principal_key=principal_key,
            )
            self._subscribers.add(subscriber)
        return ListenAdmissionOutcome(ok=True, handle=handle)

    def create_legacy_stdio_connection(self, sink: SubscriptionSink) -> LegacyStdioConnection:
        """Create per-connection state for a legacy ``2025-11-25`` stdio connection."""
        return LegacyStdioConnection(sink=sink)

    def close_legacy_stdio_connection(self, conn: LegacyStdioConnection) -> None:
        """Release all slots held by a legacy ``2025-11-25`` stdio connection on close/EOF."""
        with self._lock:
            if conn.closed:
                return
            conn.closed = True
            entry = self._legacy_connections.pop(id(conn), None)
            if entry is not None:
                _, sub = entry
                sub.closed = True
                self._subscribers.discard(sub)
            if conn.uris:
                self._open_slots = max(0, self._open_slots - len(conn.uris))
                conn.uris.clear()
            conn.uri_generations.clear()

    async def admit_legacy_stdio_subscribe(
        self,
        conn: LegacyStdioConnection,
        params: Any,
        *,
        trusted_values: Mapping[str, Any] | None = None,
        trusted_actor: Actor | None = None,
    ) -> LegacySubscribeOutcome:
        """Handle legacy ``2025-11-25`` stdio ``resources/subscribe`` in exact RS2 order (1 to 4)."""
        if self._disposed or conn.closed:
            return LegacySubscribeOutcome(
                ok=False, refusal=RpcRefusal(code=-32603, message="Connection is closed")
            )
        uri = params.get("uri") if isinstance(params, Mapping) else None
        if not isinstance(uri, str):
            return LegacySubscribeOutcome(
                ok=False,
                refusal=RpcRefusal(code=-32602, message="Invalid params: uri must be a string"),
            )
        if resource_uri_scheme(uri) is None:
            return LegacySubscribeOutcome(
                ok=False,
                refusal=RpcRefusal(code=-32602, message="Resource not found", data={"uri": uri}),
            )

        meta = params.get("_meta") if isinstance(params, Mapping) else None
        caller, ctx_refusal = self._resolve_caller_context(
            meta,
            trusted_values=trusted_values,
            trusted_actor=trusted_actor,
            credentials=None,
        )
        if ctx_refusal is not None or caller is None:
            if isinstance(ctx_refusal, RpcRefusal):
                merged = {**(ctx_refusal.data or {}), "uri": uri}
                return LegacySubscribeOutcome(
                    ok=False,
                    refusal=RpcRefusal(
                        code=ctx_refusal.code, message=ctx_refusal.message, data=merged
                    ),
                )
            return LegacySubscribeOutcome(ok=False, refusal=ctx_refusal)

        if is_skill_scheme_uri(uri):
            return LegacySubscribeOutcome(
                ok=False,
                refusal=RpcRefusal(code=-32602, message="Resource not found", data={"uri": uri}),
            )
        if self.config.can_subscribe is not None:
            try:
                maybe = self.config.can_subscribe(uri, caller)
                allowed = await maybe if inspect.isawaitable(maybe) else maybe
                if allowed is not True:
                    return LegacySubscribeOutcome(
                        ok=False,
                        refusal=RpcRefusal(
                            code=-32602, message="Resource not found", data={"uri": uri}
                        ),
                    )
            except Exception as exc:
                self._report(exc)
                return LegacySubscribeOutcome(
                    ok=False,
                    refusal=RpcRefusal(
                        code=-32602, message="Resource not found", data={"uri": uri}
                    ),
                )

        with self._lock:
            if self._disposed or conn.closed:
                return LegacySubscribeOutcome(
                    ok=False, refusal=RpcRefusal(code=-32603, message="Connection is closed")
                )

            # Step 3: idempotent re-subscribe BEFORE max_subscriptions check (RS2).
            if uri in conn.uris:
                conn.uris[uri] = caller
                return LegacySubscribeOutcome(ok=True)

            # Step 4: capacity check (1 slot per distinct legacy stdio URI).
            if self._open_slots >= self.config.max_subscriptions:
                return LegacySubscribeOutcome(
                    ok=False, refusal=RpcRefusal(code=-32603, message="Subscription limit reached")
                )
            conn.uris[uri] = caller
            conn.next_generation += 1
            conn.uri_generations[uri] = conn.next_generation
            self._open_slots += 1

            existing = self._legacy_connections.get(id(conn))
            if existing is None:
                sub = _ActiveSubscriber(
                    kind="legacy-stdio",
                    uris={uri},
                    caller=caller,
                    legacy_uri_callers=conn.uris,
                    sink=conn.sink,
                    release=lambda: self.close_legacy_stdio_connection(conn),
                )
                self._legacy_connections[id(conn)] = (conn, sub)
                self._subscribers.add(sub)
            else:
                existing[1].uris.add(uri)
        return LegacySubscribeOutcome(ok=True)

    def legacy_stdio_unsubscribe(
        self, conn: LegacyStdioConnection, params: Any
    ) -> LegacySubscribeOutcome:
        """Handle legacy ``2025-11-25`` stdio ``resources/unsubscribe`` (RS2)."""
        uri = params.get("uri") if isinstance(params, Mapping) else None
        if not isinstance(uri, str):
            return LegacySubscribeOutcome(
                ok=False,
                refusal=RpcRefusal(code=-32602, message="Invalid params: uri must be a string"),
            )
        should_prune = False
        with self._lock:
            if uri in conn.uris:
                conn.uris.pop(uri, None)
                conn.uri_generations.pop(uri, None)
                existing = self._legacy_connections.get(id(conn))
                if existing is not None:
                    existing[1].uris.discard(uri)
                self._open_slots = max(0, self._open_slots - 1)
                should_prune = True
        if should_prune:
            prune = getattr(conn.sink, "prune_uri", None)
            if callable(prune):
                try:
                    prune(uri)
                except Exception as exc:
                    self._report(exc)
        return LegacySubscribeOutcome(ok=True)

    def close_all(self) -> None:
        """Gracefully complete every active stream and release all slots (reusable)."""
        with self._lock:
            snapshot = list(self._subscribers)
        for sub in snapshot:
            sub.release()
            try:
                sub.sink.terminate(graceful=True)
            except Exception as exc:
                self._report(exc)
        with self._lock:
            self._subscribers.clear()
            self._legacy_connections.clear()
            self._principal_slots.clear()
            self._open_slots = 0

    def dispose(self) -> None:
        """Permanently shut down the hub: unsubscribe from any custom bus and close all streams."""
        if self._disposed:
            return
        self._disposed = True
        for unsub in self._bus_unsubscribers:
            try:
                unsub()
            except Exception as exc:
                self._report(exc)
        self._bus_unsubscribers.clear()
        self.close_all()

    def is_token_expired(self, credentials: Credentials | None) -> bool:
        """True when ``credentials.expires_at`` has elapsed at or before ``clock.now()`` (RS5)."""
        if credentials is None:
            return False
        expires_at = getattr(credentials, "expires_at", None)
        if expires_at is None:
            return False
        return not effective_stream_lifetime_ms(
            self._clock.now(), self.config.max_stream_lifetime_ms, expires_at
        ).admit

    # ── Internal helpers ─────────────────────────────────────────────────────────────────────

    def _resolve_caller_context(
        self,
        meta: Any,
        *,
        trusted_values: Mapping[str, Any] | None,
        trusted_actor: Actor | None,
        credentials: Credentials | None,
    ) -> tuple[ResourceSubscriptionCaller | None, RpcRefusal | None]:
        raw_fields = context_field_values(self._context_fields, meta)
        # Trusted host-supplied context values win over `_meta` (RS3, context-fields.md).
        if trusted_values is not None:
            for declared in self._context_fields:
                if declared.name in trusted_values:
                    raw_fields[declared.name] = trusted_values[declared.name]

        validated_fields: dict[str, Any] = {}
        for declared in self._context_fields:
            value = raw_fields.get(declared.name)
            if value is None:
                if declared.required:
                    return (
                        None,
                        RpcRefusal(
                            code=-32602,
                            message=f"Context field '{declared.name}' ({declared.meta}) is required",
                            data={"field": declared.name, "meta": declared.meta},
                        ),
                    )
                continue
            try:
                validated_fields[declared.name] = declared.validate(value)
            except PydanticValidationError as exc:
                detail = "; ".join(str(issue.get("msg", "Invalid value")) for issue in exc.errors())
                suffix = f": {detail}" if detail else ""
                return (
                    None,
                    RpcRefusal(
                        code=-32602,
                        message=(
                            f"Context field '{declared.name}' ({declared.meta}) is not valid{suffix}"
                        ),
                        data={"field": declared.name, "meta": declared.meta},
                    ),
                )
            except Exception as exc:
                self._report(exc)
                return (
                    None,
                    RpcRefusal(
                        code=-32602,
                        message=f"Context field '{declared.name}' ({declared.meta}) is not valid",
                        data={"field": declared.name, "meta": declared.meta},
                    ),
                )

        actor = (
            copy.copy(trusted_actor)
            if trusted_actor is not None
            else (
                credentials_actor(credentials) if credentials is not None else self._default_actor
            )
        )
        caller = ResourceSubscriptionCaller(
            credentials=credentials,
            actor=actor,
            context_fields=validated_fields if self._context_fields else None,
        )
        return caller, None

    async def _filter_authorized_uris(
        self,
        uris: Sequence[str],
        caller: ResourceSubscriptionCaller,
        is_http: bool,
    ) -> tuple[list[str], RpcRefusal | None]:
        non_skill = [uri for uri in uris if not is_skill_scheme_uri(uri)]
        if not non_skill:
            return [], None

        if self.config.can_subscribe is not None:
            honored: list[str] = []
            for uri in non_skill:
                try:
                    maybe = self.config.can_subscribe(uri, caller)
                    allowed = await maybe if inspect.isawaitable(maybe) else maybe
                    if allowed is True:
                        honored.append(uri)
                except Exception as exc:
                    self._report(exc)
            return honored, None

        # Decision S2: fail closed to provider.list(caller) on HTTP whenever authConfigured || credentials.
        if is_http and (self._auth_configured or caller.credentials is not None):
            try:
                resource_caller = ResourceCaller(credentials=caller.credentials)
                entries = _call_list(self._provider, resource_caller)
                check_entries(entries)
                listed_uris = {entry.uri for entry in entries}
            except Exception as exc:
                self._report(exc)
                return (
                    [],
                    RpcRefusal(
                        code=-32603,
                        message=str(exc) if self._dev_mode else "Internal error",
                    ),
                )
            return [uri for uri in non_skill if uri in listed_uris], None

        # Unauthenticated HTTP or stdio without can_subscribe: all valid non-skill URIs admitted.
        return non_skill, None

    def _matches_selector(
        self,
        sub: _ActiveSubscriber,
        selector: ResourceAudienceSelector | None,
        uri: str | None = None,
    ) -> bool:
        if selector is None:
            return True
        caller = (
            sub.legacy_uri_callers.get(uri, sub.caller)
            if uri is not None and sub.legacy_uri_callers is not None
            else sub.caller
        )
        if callable(selector):
            try:
                return selector(caller) is True
            except Exception as exc:
                self._report(exc)
                return False
        if isinstance(selector, ResourceUpdateAudienceDescriptor):
            return matches_audience_descriptor(selector, caller.credentials)
        return matches_audience_descriptor(
            validate_audience_descriptor(selector), caller.credentials
        )

    def _dispatch_update(self, uri: str, selector: ResourceAudienceSelector | None) -> None:
        with self._lock:
            snapshot = list(self._subscribers)
        for sub in snapshot:
            with self._lock:
                if sub.closed or uri not in sub.uris:
                    continue
            if not self._matches_selector(sub, selector, uri):
                continue
            # Post-expiry guard: never emit after credentials.expires_at even before timer fires (RS5).
            if sub.kind == "modern-http" and self.is_token_expired(sub.caller.credentials):
                sub.release()
                try:
                    sub.sink.terminate(graceful=True)
                except Exception as exc:
                    self._report(exc)
                continue
            try:
                sub.sink.send_update(uri)
            except Exception as exc:
                self._report(exc)

    def _apply_revocation(self, selector: ResourceAudienceSelector) -> None:
        with self._lock:
            snapshot = list(self._subscribers)
        for sub in snapshot:
            with self._lock:
                if sub.closed or sub.kind != "modern-http":
                    continue
            if not self._matches_selector(sub, selector):
                continue
            sub.release()
            try:
                sub.sink.terminate(graceful=True)
            except Exception as exc:
                self._report(exc)


def build_server_subscriptions(
    config: Any,
    resource_service: Any,
) -> ResourceSubscriptionHub | None:
    """Validate and construct the :class:`ResourceSubscriptionHub` for an :class:`MCPServer`."""
    provider_subs = (
        getattr(resource_service.provider, "subscriptions", None)
        if resource_service is not None and resource_service.provider is not None
        else None
    )
    if config.resource_subscriptions is not None and provider_subs is not None:
        raise ValueError(
            "resource_subscriptions cannot be set on both create_server() and the ResourceProvider"
        )
    raw_sub_config = (
        config.resource_subscriptions
        if config.resource_subscriptions is not None
        else provider_subs
    )
    normalized = normalize_subscription_config(
        raw_sub_config,
        has_provider=bool(resource_service is not None and resource_service.has_provider),
    )
    if normalized is None or resource_service is None or resource_service.provider is None:
        return None
    return ResourceSubscriptionHub(
        server_name=config.name,
        server_version=config.version,
        config=normalized,
        provider=resource_service.provider,
        context_fields=config.context_fields,
        auth_configured=config.auth is not None,
        authorize=config.authorize,
        actor=config.actor or Actor(kind="agent"),
        clock=config.clock,
        dev_mode=config.dev_mode,
        on_error=config.on_error,
    )


__all__ = [
    "SUBSCRIPTION_ID_META_KEY",
    "AdmittedSubscriptionHandle",
    "HttpAuthRefusal",
    "JsonRpcId",
    "LegacyStdioConnection",
    "LegacySubscribeOutcome",
    "ListenAdmissionOutcome",
    "ResourceSubscriptionHub",
    "RpcRefusal",
    "SubscriptionAdmissionRefusal",
    "SubscriptionSink",
    "build_server_subscriptions",
    "is_valid_jsonrpc_id",
    "mark_listen_prechecked",
]
