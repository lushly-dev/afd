"""Types, defaults, and pure specification rules for the ``resource-subscriptions`` 1.0 profile
(``spec/resource-subscriptions.md``, RS1 to RS5).
"""

from __future__ import annotations

import math
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any, Literal, Protocol, TypeAlias, runtime_checkable

from afd.core.actor import Actor
from afd.server.auth_resource import is_scope_token
from afd.server.auth_rules import Credentials
from afd.server.resources import ResourceCaller, _scheme_of

# ── Spec defaults (RS1) ──────────────────────────────────────────────────────────────────────

DEFAULT_MAX_SUBSCRIPTIONS = 256
"""Maximum concurrent open subscription slots on a server by default (RS1)."""

DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL = 16
"""Maximum concurrent open HTTP subscription slots per authenticated principal by default (RS1)."""

DEFAULT_MAX_URIS_PER_SUBSCRIPTION = 64
"""Maximum URIs accepted in one ``subscriptions/listen`` request by default (RS1)."""

DEFAULT_MAX_STREAM_LIFETIME_MS = 900_000
"""Maximum lifetime of one HTTP ``subscriptions/listen`` stream in ms by default (15 min, RS1)."""

DEFAULT_MAX_PENDING_EVENTS = 64
"""Maximum pending notifications buffered per open stream before closing a slow reader (RS1)."""


# ── Host authorizer hook (RS3, RS5) ──────────────────────────────────────────────────────────


@dataclass(frozen=True)
class ResourceAuthAllowed:
    """Allow verdict returned by a :data:`ResourceAuthorizer` hook (RS3, RS5)."""

    ok: Literal[True] = True


@dataclass(frozen=True)
class ResourceAuthRefused:
    """Refusal verdict returned by a :data:`ResourceAuthorizer` hook (RS3, RS5)."""

    code: str
    message: str
    ok: Literal[False] = False


ResourceAuthorization: TypeAlias = ResourceAuthAllowed | ResourceAuthRefused | Mapping[str, Any]
"""Verdict accepted from a host :data:`ResourceAuthorizer` hook."""

ResourceAuthorizer: TypeAlias = Callable[
    [Credentials], ResourceAuthorization | Awaitable[ResourceAuthorization]
]
"""Optional per-request host authorizer hook on protected HTTP (RS3, RS5).

Evaluated with verified :class:`~afd.server.auth_rules.Credentials` at ``subscriptions/listen``
admission and re-checked before delivering each matching update on an open stream.
"""


# ── Caller, audience descriptors, bus, and config types ──────────────────────────────────────


@dataclass(frozen=True)
class ResourceSubscriptionCaller(ResourceCaller):
    """Caller metadata passed to ``can_subscribe`` and audience predicates (RS3).

    Attributes:
        credentials: Verified :class:`~afd.server.auth_rules.Credentials` on protected/credentialed
            HTTP, or ``None`` on unauthenticated HTTP and stdio.
        actor: Actor mapped from ``context_hook`` or M4's default actor mapping, when available.
        context_fields: Validated declared context fields read from ``params._meta``
            (``spec/context-fields.md``), with trusted host values winning over ``_meta``.
    """

    actor: Actor | None = None
    context_fields: Mapping[str, Any] | None = None

    def __post_init__(self) -> None:
        if self.context_fields is not None and not isinstance(
            self.context_fields, MappingProxyType
        ):
            object.__setattr__(self, "context_fields", MappingProxyType(dict(self.context_fields)))


@dataclass(frozen=True)
class ResourceAudiencePrincipal:
    """Issuer-bound principal selector (RS4; RFC 7519 §4.1.2).

    ``issuer`` is required; at least one of ``subject`` or ``client_id`` must be non-empty.
    """

    issuer: str
    subject: str | None = None
    client_id: str | None = None

    def to_wire(self) -> dict[str, str]:
        out: dict[str, str] = {"issuer": self.issuer}
        if self.subject is not None:
            out["subject"] = self.subject
        if self.client_id is not None:
            out["clientId"] = self.client_id
        return out


@dataclass(frozen=True)
class ResourceUpdateAudienceDescriptor:
    """Serializable audience filter safe across multi-process event buses (RS4).

    Validation fails closed on empty objects, empty sequences, unknown keys, or invalid entries.
    """

    principals: tuple[ResourceAudiencePrincipal, ...] | None = None
    scopes: tuple[str, ...] | None = None

    def to_wire(self) -> dict[str, Any]:
        out: dict[str, Any] = {}
        if self.principals is not None:
            out["principals"] = [entry.to_wire() for entry in self.principals]
        if self.scopes is not None:
            out["scopes"] = list(self.scopes)
        return out


ResourceAudiencePredicate: TypeAlias = Callable[[ResourceSubscriptionCaller], bool]
"""In-process audience predicate permitted only with the default in-process event bus (RS4)."""

ResourceAudienceSelector: TypeAlias = (
    ResourceUpdateAudienceDescriptor | Mapping[str, Any] | ResourceAudiencePredicate
)
"""Audience selector accepted by ``notify_resource_updated`` and ``revoke_resource_subscriptions``."""


@dataclass(frozen=True)
class ResourceSubscriptionBusEvent:
    """Internal event envelope carried by a multi-process :class:`ResourceSubscriptionBus` (RS4)."""

    uri: str
    audience: ResourceUpdateAudienceDescriptor | None = None


@runtime_checkable
class ResourceSubscriptionBus(Protocol):
    """Optional shared event bus for multi-process HTTP deployments (RS4–RS5).

    ``audience`` stays strictly internal and is stripped before wire emission.
    ``publish`` MUST deliver to this process's own ``subscribe`` listener as well as peers
    (loopback delivery). Deployments calling ``revoke_resource_subscriptions`` MUST supply
    ``publish_revocation`` and ``subscribe_revocations`` together.
    """

    def publish(self, event: ResourceSubscriptionBusEvent) -> None: ...

    def subscribe(
        self, listener: Callable[[ResourceSubscriptionBusEvent], None]
    ) -> Callable[[], None]: ...


CanSubscribeFn: TypeAlias = Callable[[str, ResourceSubscriptionCaller], bool | Awaitable[bool]]


@dataclass(frozen=True)
class ResourceSubscriptionConfig:
    """Opt-in resource subscription configuration (``spec/resource-subscriptions.md``, RS1)."""

    enabled: Literal[True] = True
    can_subscribe: CanSubscribeFn | None = None
    max_subscriptions: int | None = None
    max_subscriptions_per_principal: int | None = None
    max_uris_per_subscription: int | None = None
    max_stream_lifetime_ms: int | None = None
    max_pending_events: int | None = None
    bus: ResourceSubscriptionBus | None = None


@dataclass(frozen=True)
class NormalizedSubscriptionConfig:
    """Validated, normalized subscription bounds and hooks."""

    can_subscribe: CanSubscribeFn | None
    max_subscriptions: int
    max_subscriptions_per_principal: int
    max_uris_per_subscription: int
    max_stream_lifetime_ms: int
    max_pending_events: int
    bus: Any | None


@dataclass(frozen=True)
class NotificationUriCheck:
    """Outcome of validating a URI for ``notify_resource_updated`` (RS4)."""

    ok: bool
    reason: Literal["invalid-uri", "skill-uri-forbidden"] | None = None


@dataclass(frozen=True)
class StreamLifetimeResult:
    """Effective HTTP stream lifetime computed from ``now_ms``, cap, and ``expires_at`` (RS5)."""

    admit: bool
    effective_lifetime_ms: float | int


# ── Pure specification helpers ───────────────────────────────────────────────────────────────


def resource_uri_scheme(uri: str) -> str | None:
    """Return the RFC 3986 scheme of ``uri`` under R2 syntax, or ``None`` if invalid."""
    if not isinstance(uri, str):
        return None
    return _scheme_of(uri)


def is_skill_scheme_uri(uri: str) -> bool:
    """Return True when ``uri`` uses the ``skill://`` scheme (ASCII case-insensitive, RFC 3986 §3.1)."""
    scheme = resource_uri_scheme(uri)
    return scheme is not None and scheme.lower() == "skill"


def validate_notification_uri(uri: Any) -> NotificationUriCheck:
    """Validate a URI for ``notify_resource_updated`` (RS4): R2 syntax + case-insensitive ``skill://`` refusal."""
    if not isinstance(uri, str):
        return NotificationUriCheck(ok=False, reason="invalid-uri")
    scheme = _scheme_of(uri)
    if scheme is None:
        return NotificationUriCheck(ok=False, reason="invalid-uri")
    if scheme.lower() == "skill":
        return NotificationUriCheck(ok=False, reason="skill-uri-forbidden")
    return NotificationUriCheck(ok=True)


def assert_valid_notification_uri(uri: Any) -> None:
    """Fail-fast synchronous URI validation for ``notify_resource_updated`` (RS4)."""
    check = validate_notification_uri(uri)
    if not check.ok:
        if check.reason == "skill-uri-forbidden":
            raise ValueError(f'notify_resource_updated: skill:// URI "{uri}" is not subscribable')
        raise ValueError(f'notify_resource_updated: "{uri}" is not a valid absolute resource URI')


def _check_positive_int(name: str, value: Any, fallback: int) -> int:
    if value is None:
        return fallback
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError(f"resource_subscriptions.{name} must be a positive integer")
    return value


_CONFIG_KEY_ALIASES: Mapping[str, str] = MappingProxyType(
    {
        "enabled": "enabled",
        "can_subscribe": "can_subscribe",
        "canSubscribe": "can_subscribe",
        "max_subscriptions": "max_subscriptions",
        "maxSubscriptions": "max_subscriptions",
        "max_subscriptions_per_principal": "max_subscriptions_per_principal",
        "maxSubscriptionsPerPrincipal": "max_subscriptions_per_principal",
        "max_uris_per_subscription": "max_uris_per_subscription",
        "maxUrisPerSubscription": "max_uris_per_subscription",
        "max_stream_lifetime_ms": "max_stream_lifetime_ms",
        "maxStreamLifetimeMs": "max_stream_lifetime_ms",
        "max_pending_events": "max_pending_events",
        "maxPendingEvents": "max_pending_events",
        "bus": "bus",
    }
)


def normalize_subscription_config(
    config: ResourceSubscriptionConfig | Mapping[str, Any] | None,
    *,
    has_provider: bool,
) -> NormalizedSubscriptionConfig | None:
    """Validate subscription configuration at server construction (RS1).

    Raises:
        TypeError / ValueError: When subscriptions are enabled without a ``ResourceProvider``
            or any configuration option or bound is invalid.
    """
    if config is None:
        return None
    if isinstance(config, ResourceSubscriptionConfig):
        enabled: Any = config.enabled
        can_subscribe: Any = config.can_subscribe
        max_subscriptions: Any = config.max_subscriptions
        max_per_principal: Any = config.max_subscriptions_per_principal
        max_uris: Any = config.max_uris_per_subscription
        max_lifetime: Any = config.max_stream_lifetime_ms
        max_pending: Any = config.max_pending_events
        bus: Any = config.bus
    elif isinstance(config, Mapping):
        mapped: dict[str, Any] = {}
        for raw_key, val in config.items():
            if not isinstance(raw_key, str) or raw_key not in _CONFIG_KEY_ALIASES:
                raise TypeError(f"resource_subscriptions contains unrecognized key {raw_key!r}")
            canonical = _CONFIG_KEY_ALIASES[raw_key]
            if canonical in mapped:
                raise TypeError(f"resource_subscriptions specifies {canonical!r} more than once")
            mapped[canonical] = val
        enabled = mapped.get("enabled")
        can_subscribe = mapped.get("can_subscribe")
        max_subscriptions = mapped.get("max_subscriptions")
        max_per_principal = mapped.get("max_subscriptions_per_principal")
        max_uris = mapped.get("max_uris_per_subscription")
        max_lifetime = mapped.get("max_stream_lifetime_ms")
        max_pending = mapped.get("max_pending_events")
        bus = mapped.get("bus")
    else:
        raise TypeError(
            "resource_subscriptions must be a ResourceSubscriptionConfig or mapping with enabled=True"
        )

    if enabled is not True:
        raise ValueError("resource_subscriptions.enabled must be True when configured")
    if not has_provider:
        raise ValueError(
            "resource_subscriptions requires a ResourceProvider "
            "(skills-only servers cannot enable subscriptions)"
        )
    if can_subscribe is not None and not callable(can_subscribe):
        raise TypeError("resource_subscriptions.can_subscribe must be callable")
    if bus is not None:
        if not callable(getattr(bus, "publish", None)) or not callable(
            getattr(bus, "subscribe", None)
        ):
            raise TypeError("resource_subscriptions.bus must provide publish() and subscribe()")
        pub_rev = getattr(bus, "publish_revocation", None)
        sub_rev = getattr(bus, "subscribe_revocations", None)
        if (pub_rev is not None) != (sub_rev is not None):
            raise TypeError(
                "resource_subscriptions.bus must provide publish_revocation() and "
                "subscribe_revocations() together"
            )
        if pub_rev is not None and (not callable(pub_rev) or not callable(sub_rev)):
            raise TypeError(
                "resource_subscriptions.bus.publish_revocation and subscribe_revocations "
                "must be callable"
            )

    return NormalizedSubscriptionConfig(
        can_subscribe=can_subscribe,
        max_subscriptions=_check_positive_int(
            "max_subscriptions", max_subscriptions, DEFAULT_MAX_SUBSCRIPTIONS
        ),
        max_subscriptions_per_principal=_check_positive_int(
            "max_subscriptions_per_principal",
            max_per_principal,
            DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL,
        ),
        max_uris_per_subscription=_check_positive_int(
            "max_uris_per_subscription", max_uris, DEFAULT_MAX_URIS_PER_SUBSCRIPTION
        ),
        max_stream_lifetime_ms=_check_positive_int(
            "max_stream_lifetime_ms", max_lifetime, DEFAULT_MAX_STREAM_LIFETIME_MS
        ),
        max_pending_events=_check_positive_int(
            "max_pending_events", max_pending, DEFAULT_MAX_PENDING_EVENTS
        ),
        bus=bus,
    )


_ALLOWED_DESCRIPTOR_KEYS = frozenset({"principals", "scopes"})
_ALLOWED_PRINCIPAL_KEYS = frozenset({"issuer", "subject", "clientId"})


def _validate_principal_entry(entry: Any, index: int) -> ResourceAudiencePrincipal:
    if isinstance(entry, ResourceAudiencePrincipal):
        issuer: Any = entry.issuer
        has_subject = entry.subject is not None
        subject: Any = entry.subject
        has_client_id = entry.client_id is not None
        client_id: Any = entry.client_id
    elif isinstance(entry, Mapping):
        for key in entry:
            if not isinstance(key, str) or key not in _ALLOWED_PRINCIPAL_KEYS:
                raise ValueError(f'audience.principals[{index}] contains unrecognized key "{key}"')
        issuer = entry.get("issuer")
        has_subject = "subject" in entry and entry["subject"] is not None
        if "subject" in entry and entry["subject"] is None:
            raise ValueError(f"audience.principals[{index}].subject must be a non-empty string")
        subject = entry.get("subject")
        has_client_id = "clientId" in entry and entry["clientId"] is not None
        if "clientId" in entry and entry["clientId"] is None:
            raise ValueError(f"audience.principals[{index}].clientId must be a non-empty string")
        client_id = entry.get("clientId")
    else:
        raise TypeError(
            f"audience.principals[{index}] must be a ResourceAudiencePrincipal or plain mapping"
        )

    if not isinstance(issuer, str) or len(issuer) == 0:
        raise ValueError(f"audience.principals[{index}].issuer must be a non-empty string")
    if not has_subject and not has_client_id:
        raise ValueError(f"audience.principals[{index}] must specify subject, clientId, or both")
    if has_subject and (not isinstance(subject, str) or len(subject) == 0):
        raise ValueError(f"audience.principals[{index}].subject must be a non-empty string")
    if has_client_id and (not isinstance(client_id, str) or len(client_id) == 0):
        raise ValueError(f"audience.principals[{index}].clientId must be a non-empty string")

    return ResourceAudiencePrincipal(
        issuer=issuer,
        subject=subject if has_subject else None,
        client_id=client_id if has_client_id else None,
    )


def validate_audience_descriptor(descriptor: Any) -> ResourceUpdateAudienceDescriptor:
    """Strictly validate a :class:`ResourceUpdateAudienceDescriptor` or wire dict (RS4).

    Fails closed on non-objects, empty objects, unrecognized keys (such as ``scope`` or
    ``client_id`` in wire dicts), invalid principals, or invalid scopes.
    """
    if isinstance(descriptor, ResourceUpdateAudienceDescriptor):
        has_principals = descriptor.principals is not None
        raw_principals: Any = descriptor.principals
        has_scopes = descriptor.scopes is not None
        raw_scopes: Any = descriptor.scopes
    elif isinstance(descriptor, Mapping):
        for key in descriptor:
            if not isinstance(key, str) or key not in _ALLOWED_DESCRIPTOR_KEYS:
                raise ValueError(f'audience descriptor contains unrecognized key "{key}"')
        if "principals" in descriptor and descriptor["principals"] is None:
            raise ValueError("audience.principals must be a non-empty sequence")
        if "scopes" in descriptor and descriptor["scopes"] is None:
            raise ValueError("audience.scopes must be a non-empty sequence")
        has_principals = "principals" in descriptor
        raw_principals = descriptor.get("principals")
        has_scopes = "scopes" in descriptor
        raw_scopes = descriptor.get("scopes")
    else:
        raise TypeError(
            "audience descriptor must be a ResourceUpdateAudienceDescriptor or plain mapping"
        )

    if not has_principals and not has_scopes:
        raise ValueError("audience descriptor must specify principals, scopes, or both")

    principals: tuple[ResourceAudiencePrincipal, ...] | None = None
    if has_principals:
        if (
            not isinstance(raw_principals, Sequence)
            or isinstance(raw_principals, (str, bytes, bytearray))
            or len(raw_principals) == 0
        ):
            raise ValueError("audience.principals must be a non-empty sequence")
        principals = tuple(
            _validate_principal_entry(entry, idx) for idx, entry in enumerate(raw_principals)
        )

    scopes: tuple[str, ...] | None = None
    if has_scopes:
        if (
            not isinstance(raw_scopes, Sequence)
            or isinstance(raw_scopes, (str, bytes, bytearray))
            or len(raw_scopes) == 0
        ):
            raise ValueError("audience.scopes must be a non-empty sequence")
        validated_scopes: list[str] = []
        for idx, scope in enumerate(raw_scopes):
            if not isinstance(scope, str) or not is_scope_token(scope):
                raise ValueError(f"audience.scopes[{idx}] must be a valid OAuth scope token")
            validated_scopes.append(scope)
        scopes = tuple(validated_scopes)

    return ResourceUpdateAudienceDescriptor(principals=principals, scopes=scopes)


def matches_audience_descriptor(
    descriptor: ResourceUpdateAudienceDescriptor,
    credentials: Credentials | None,
) -> bool:
    """Evaluate whether verified ``credentials`` match ``descriptor`` (RS4).

    Unauthenticated callers (``credentials is None``) NEVER match.
    """
    if credentials is None:
        return False
    if descriptor.principals is not None:
        matched_principal = any(
            entry.issuer == credentials.issuer
            and (entry.subject is None or entry.subject == credentials.subject)
            and (entry.client_id is None or entry.client_id == credentials.client_id)
            for entry in descriptor.principals
        )
        if not matched_principal:
            return False
    if descriptor.scopes is not None:
        held = set(credentials.scopes)
        if not all(scope in held for scope in descriptor.scopes):
            return False
    return True


def effective_stream_lifetime_ms(
    now_ms: float | int,
    max_stream_lifetime_ms: int,
    expires_at_sec: int | float | None,
) -> StreamLifetimeResult:
    """Compute effective HTTP stream lifetime in ms from ``now_ms``, cap, and ``expires_at_sec`` (RS5)."""
    if expires_at_sec is None:
        return StreamLifetimeResult(admit=True, effective_lifetime_ms=max_stream_lifetime_ms)
    if (
        isinstance(expires_at_sec, bool)
        or not isinstance(expires_at_sec, (int, float))
        or not math.isfinite(expires_at_sec)
    ):
        return StreamLifetimeResult(admit=False, effective_lifetime_ms=0)
    remaining = expires_at_sec * 1000 - now_ms
    if remaining <= 0:
        return StreamLifetimeResult(admit=False, effective_lifetime_ms=0)
    return StreamLifetimeResult(
        admit=True,
        effective_lifetime_ms=min(max_stream_lifetime_ms, remaining),
    )


def principal_quota_key(credentials: Credentials) -> tuple[str, str, str] | None:
    """Exact ``(issuer, subject, client_id)`` quota tuple on protected/credentialed HTTP (RS5).

    Returns ``None`` when credentials are unbindable (missing non-empty issuer, subject, or client_id).
    """
    issuer = getattr(credentials, "issuer", None)
    subject = getattr(credentials, "subject", None)
    client_id = getattr(credentials, "client_id", None)
    if (
        not isinstance(issuer, str)
        or len(issuer) == 0
        or not isinstance(subject, str)
        or len(subject) == 0
        or not isinstance(client_id, str)
        or len(client_id) == 0
    ):
        return None
    return (issuer, subject, client_id)


__all__ = [
    "DEFAULT_MAX_PENDING_EVENTS",
    "DEFAULT_MAX_STREAM_LIFETIME_MS",
    "DEFAULT_MAX_SUBSCRIPTIONS",
    "DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL",
    "DEFAULT_MAX_URIS_PER_SUBSCRIPTION",
    "CanSubscribeFn",
    "NormalizedSubscriptionConfig",
    "NotificationUriCheck",
    "ResourceAudiencePredicate",
    "ResourceAudiencePrincipal",
    "ResourceAudienceSelector",
    "ResourceAuthAllowed",
    "ResourceAuthRefused",
    "ResourceAuthorization",
    "ResourceAuthorizer",
    "ResourceSubscriptionBus",
    "ResourceSubscriptionBusEvent",
    "ResourceSubscriptionCaller",
    "ResourceSubscriptionConfig",
    "ResourceUpdateAudienceDescriptor",
    "StreamLifetimeResult",
    "assert_valid_notification_uri",
    "effective_stream_lifetime_ms",
    "is_skill_scheme_uri",
    "matches_audience_descriptor",
    "normalize_subscription_config",
    "principal_quota_key",
    "resource_uri_scheme",
    "validate_audience_descriptor",
    "validate_notification_uri",
]
