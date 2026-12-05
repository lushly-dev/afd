"""Token rules that need no key and no network (``spec/authorization.md``, M3 rules 2,
3 and 5 to 10, M3.2 and M4), shared by AFD's JWT verifier and a host's introspection verifier.

Each rule is checked here explicitly, in the specification's order: no library default is
relied on. Also holds the request-scoped verification brand for :class:`Credentials`.
"""

from __future__ import annotations

import json
import math
import re
import time
import types
import unicodedata
import weakref
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Generic, Literal, TypeGuard, TypeVar

from afd.server.auth_resource import (
    assert_https_url,
    audience_accepts,
    check_scope_qualifier,
    is_scope_token,
)

AuthRuleCode = Literal[
    "no-token",
    "token-location",
    "token-malformed",
    "unknown-issuer",
    "typ",
    "alg",
    "kid",
    "crit",
    "key-reference",
    "key",
    "signature",
    "issuer",
    "audience",
    "claims",
    "expired",
    "not-yet-valid",
    "lifetime",
    "scope-malformed",
    "scopes-too-many",
    "dpop-unsupported",
    "binding",
    "inactive",
    "unavailable",
]
"""The rule a refused token or request broke (``spec/authorization.md``, M5). Logged, never sent."""

AUTH_RULE_CODES: tuple[AuthRuleCode, ...] = (
    "no-token",
    "token-location",
    "token-malformed",
    "unknown-issuer",
    "typ",
    "alg",
    "kid",
    "crit",
    "key-reference",
    "key",
    "signature",
    "issuer",
    "audience",
    "claims",
    "expired",
    "not-yet-valid",
    "lifetime",
    "scope-malformed",
    "scopes-too-many",
    "dpop-unsupported",
    "binding",
    "inactive",
    "unavailable",
)
"""Every rule code, in the specification's order."""

SigningAlgorithm = Literal[
    "RS256",
    "RS384",
    "RS512",
    "PS256",
    "PS384",
    "PS512",
    "ES256",
    "ES384",
    "EdDSA",
]
"""The JWS algorithms AFD's verifier can check. ``none`` and ``HS*`` are always refused."""

SIGNING_ALGORITHMS: tuple[SigningAlgorithm, ...] = (
    "RS256",
    "RS384",
    "RS512",
    "PS256",
    "PS384",
    "PS512",
    "ES256",
    "ES384",
    "EdDSA",
)
"""Every :data:`SigningAlgorithm`."""

MAX_CLOCK_SKEW_S = 300
"""The largest clock skew a verifier may allow, in seconds."""

DEFAULT_CLOCK_SKEW_S = 60
"""The default clock skew, in seconds."""

DEFAULT_MAX_TOKEN_LIFETIME_S = 3600
"""The default longest token lifetime (``exp - iat``), in seconds."""

DEFAULT_SCOPE_LIMIT = 64
"""The default scope limit."""

MAX_CLAIM_CHARS = 255
"""The most Unicode code points a ``jti``, ``sub``, ``client_id`` or ``acr`` may hold, and the
most characters of a claim profile's ``audience`` or a scope qualifier."""

_MAX_SAFE_INT = 2**53 - 1
_ABSENT = object()

T = TypeVar("T")


@dataclass(frozen=True)
class Credentials:
    """The verified claims of one request's access token (``spec/authorization.md``, M4):
    what a command sees as ``context.credentials`` on a call the server verified. Never the token.

    ``repr`` and ``str`` print ``[redacted]`` for every field except ``issuer`` and ``expires_at``.
    """

    issuer: str
    subject: str
    client_id: str
    scopes: tuple[str, ...]
    resource: str
    expires_at: int
    issued_at: int
    auth_time: int | None = None
    acr: str | None = None
    cnf: Mapping[str, str] | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.scopes, tuple):
            object.__setattr__(self, "scopes", tuple(self.scopes))
        if self.cnf is not None and not isinstance(self.cnf, types.MappingProxyType):
            object.__setattr__(self, "cnf", types.MappingProxyType(dict(self.cnf)))

    def __repr__(self) -> str:
        parts = [
            f"issuer={self.issuer!r}",
            "subject='[redacted]'",
            "client_id='[redacted]'",
            "scopes='[redacted]'",
            "resource='[redacted]'",
            f"expires_at={self.expires_at!r}",
            "issued_at='[redacted]'",
        ]
        if self.auth_time is not None:
            parts.append("auth_time='[redacted]'")
        if self.acr is not None:
            parts.append("acr='[redacted]'")
        if self.cnf is not None:
            parts.append("cnf='[redacted]'")
        return f"Credentials({', '.join(parts)})"

    __str__ = __repr__

    def to_wire(self) -> dict[str, Any]:
        """The credentials as camelCase JSON matching ``spec/vectors/authorization.json``."""
        data: dict[str, Any] = {
            "issuer": self.issuer,
            "subject": self.subject,
            "clientId": self.client_id,
            "scopes": list(self.scopes),
            "resource": self.resource,
            "expiresAt": self.expires_at,
            "issuedAt": self.issued_at,
        }
        if self.auth_time is not None:
            data["authTime"] = self.auth_time
        if self.acr is not None:
            data["acr"] = self.acr
        if self.cnf is not None:
            data["cnf"] = dict(self.cnf)
        return data


# Identity-keyed brand registry: keyed by ``id(credentials)`` with a ``weakref.ref`` and an
# identity check (``ref() is credentials``), never value equality, so a forged ``Credentials``
# instance with equal fields or a shallow copy never passes ``is_verified_credentials``.
_VERIFIED_BRANDS: dict[int, tuple[weakref.ref[Credentials], int | float]] = {}


def _copy_credentials(credentials: Credentials) -> Credentials:
    """Internal: return an unbranded shallow value copy of ``credentials``."""
    return Credentials(
        issuer=credentials.issuer,
        subject=credentials.subject,
        client_id=credentials.client_id,
        scopes=tuple(credentials.scopes),
        resource=credentials.resource,
        expires_at=credentials.expires_at,
        issued_at=credentials.issued_at,
        auth_time=credentials.auth_time,
        acr=credentials.acr,
        cnf=dict(credentials.cnf) if credentials.cnf is not None else None,
    )


def _brand_verified_credentials(credentials: Credentials, skew_s: int = 0) -> Credentials:
    """Internal: mark ``credentials`` as verified by AFD's auth layer until unbranded or expired."""
    expires_at = credentials.expires_at
    if (
        isinstance(expires_at, int)
        and not isinstance(expires_at, bool)
        and isinstance(skew_s, int)
        and not isinstance(skew_s, bool)
        and skew_s >= 0
    ):
        deadline_ms: int | float = (expires_at + skew_s) * 1000
    else:
        deadline_ms = math.nan
    obj_id = id(credentials)

    def _cleanup(_ref: weakref.ref[Credentials], *, key: int = obj_id) -> None:
        entry = _VERIFIED_BRANDS.get(key)
        if entry is not None and entry[0] is _ref:
            _VERIFIED_BRANDS.pop(key, None)

    _VERIFIED_BRANDS[obj_id] = (weakref.ref(credentials, _cleanup), deadline_ms)
    return credentials


def _unbrand_verified_credentials(credentials: Credentials) -> None:
    """Internal: remove the verification brand when the request or task ends."""
    obj_id = id(credentials)
    entry = _VERIFIED_BRANDS.get(obj_id)
    if entry is not None and entry[0]() is credentials:
        _VERIFIED_BRANDS.pop(obj_id, None)


def _is_branded_credentials(credentials: Any) -> bool:
    """Internal: whether ``credentials`` currently holds an active (unrevoked) brand."""
    if not isinstance(credentials, Credentials):
        return False
    entry = _VERIFIED_BRANDS.get(id(credentials))
    return entry is not None and entry[0]() is credentials


def _clone_verified_credentials(credentials: Credentials) -> Credentials | None:
    """Internal: clone branded credentials with the same deadline (for background tasks)."""
    entry = _VERIFIED_BRANDS.get(id(credentials))
    if entry is None or entry[0]() is not credentials:
        return None
    deadline_ms = entry[1]
    cloned = _copy_credentials(credentials)
    obj_id = id(cloned)

    def _cleanup(_ref: weakref.ref[Credentials], *, key: int = obj_id) -> None:
        current = _VERIFIED_BRANDS.get(key)
        if current is not None and current[0] is _ref:
            _VERIFIED_BRANDS.pop(key, None)

    _VERIFIED_BRANDS[obj_id] = (weakref.ref(cloned, _cleanup), deadline_ms)
    return cloned


def is_verified_credentials(credentials: Any, now_ms: float | None = None) -> bool:
    """Whether ``credentials`` is the exact object AFD's auth layer put on a call after
    verifying its token, and its admitted expiry (``expires_at`` plus any admission clock
    skew, M4) is still after ``now_ms`` (default: current wall time in epoch milliseconds).

    A copy, a freshly constructed ``Credentials`` with identical fields, and credentials whose
    request has ended all return ``False``.
    """
    if not isinstance(credentials, Credentials):
        return False
    entry = _VERIFIED_BRANDS.get(id(credentials))
    if entry is None or entry[0]() is not credentials:
        return False
    deadline_ms = entry[1]
    if isinstance(deadline_ms, float) and not math.isfinite(deadline_ms):
        return False
    now = time.time() * 1000.0 if now_ms is None else now_ms
    if isinstance(now, float) and not math.isfinite(now):
        return False
    return deadline_ms > now


@dataclass(frozen=True)
class TokenRules:
    """The rules a verified token's claims must pass (M3 rules 6 to 10), checked and frozen."""

    resource: str
    clock_skew_s: int = DEFAULT_CLOCK_SKEW_S
    max_token_lifetime_s: int = DEFAULT_MAX_TOKEN_LIFETIME_S
    scope_prefix: str | None = None
    scope_limit: int = DEFAULT_SCOPE_LIMIT
    require_bound_tokens: bool = False
    scope_qualifier: str | None = None
    """Stripped from the start of each scope token before repeats are removed and the limit
    counted (M3.2); the protected resource publishes scopes with the same qualifier."""

    def __post_init__(self) -> None:
        check_scope_qualifier(self.scope_qualifier)


def _whole_number(what: str, value: Any, minimum: int, maximum: int = _MAX_SAFE_INT) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum or value > maximum:
        raise ValueError(f"[AFD] {what} must be a whole number from {minimum} to {maximum}")
    return value


def create_token_rules(
    resource: str,
    *,
    clock_skew_s: int = DEFAULT_CLOCK_SKEW_S,
    max_token_lifetime_s: int = DEFAULT_MAX_TOKEN_LIFETIME_S,
    scope_prefix: str | None = None,
    scope_limit: int = DEFAULT_SCOPE_LIMIT,
    require_bound_tokens: bool = False,
    scope_qualifier: str | None = None,
) -> TokenRules:
    """Create and validate claim rules for tokens whose audience is ``resource``.

    ``scope_qualifier`` is stripped from the start of each scope token (M3.2): a token equal to
    it alone is dropped, and bare tokens are read as they are. Default: none.

    Raises:
        ValueError: When ``resource`` is not an absolute ``https`` URL without userinfo, query
            or fragment, ``clock_skew_s`` is outside ``0..300``, ``max_token_lifetime_s`` or
            ``scope_limit`` is under 1, ``scope_prefix`` is not a scope token, or
            ``scope_qualifier`` is not 1 to 255 scope token characters.
    """
    assert_https_url("resource", resource)
    if scope_prefix is not None and not is_scope_token(scope_prefix):
        raise ValueError(f"[AFD] scope prefix {scope_prefix!r} is not an OAuth scope token")
    if not isinstance(require_bound_tokens, bool):
        raise ValueError("[AFD] require_bound_tokens must be a bool")
    qualifier = check_scope_qualifier(scope_qualifier)
    return TokenRules(
        resource=resource,
        clock_skew_s=_whole_number("clock_skew_s", clock_skew_s, 0, MAX_CLOCK_SKEW_S),
        max_token_lifetime_s=_whole_number("max_token_lifetime_s", max_token_lifetime_s, 1),
        scope_prefix=scope_prefix,
        scope_limit=_whole_number("scope_limit", scope_limit, 1),
        require_bound_tokens=require_bound_tokens,
        scope_qualifier=qualifier,
    )


TokenType = Literal["at+jwt", "JWT"]
"""A JWS header ``typ`` family a :class:`ClaimProfile` admits (M3 rule 2)."""
TokenIdClaim = Literal["jti", "uti"]
"""The claim holding an access token's id (M3 rule 7)."""
ClientIdClaim = Literal["client_id", "azp", "appid"]
"""The claim holding the OAuth client's id (M3 rule 7, M4 ``client_id``)."""
ScopeClaim = Literal["scope", "scp", "roles"]
"""A claim holding granted scopes (M3 rule 9, M3.2): ``scope`` and ``scp`` strings, ``roles`` an
array."""

_TOKEN_TYPES: tuple[TokenType, ...] = ("at+jwt", "JWT")
_TOKEN_ID_CLAIMS: tuple[TokenIdClaim, ...] = ("jti", "uti")
_CLIENT_ID_CLAIMS: tuple[ClientIdClaim, ...] = ("client_id", "azp", "appid")
_SCOPE_CLAIMS: tuple[ScopeClaim, ...] = ("scope", "scp", "roles")
_PROFILE_AUDIENCE = re.compile(r"\A[\x21-\x7E]{1,255}\Z", re.ASCII)


def _listed(allowed: Sequence[str]) -> str:
    return ", ".join(json.dumps(name) for name in allowed)


def _shown(value: Any) -> str:
    return json.dumps(value) if isinstance(value, (str, int, float, bool)) else repr(value)


def _profile_set(setting: str, value: Any, allowed: Sequence[str]) -> tuple[Any, ...]:
    """A non-empty set of ``allowed`` values, in the order given, or an error naming ``setting``."""
    if isinstance(value, (str, bytes)) or not isinstance(value, Sequence) or len(value) == 0:
        raise ValueError(f"[AFD] claim profile {setting} must be a non-empty sequence")
    kept: list[Any] = []
    for entry in value:
        if entry not in allowed:
            raise ValueError(
                f"[AFD] claim profile {setting} lists {_shown(entry)}; "
                f"expected one of {_listed(allowed)}"
            )
        if entry in kept:
            raise ValueError(f"[AFD] claim profile {setting} lists {_shown(entry)} more than once")
        kept.append(entry)
    return tuple(kept)


def _profile_claim(setting: str, value: Any, allowed: Sequence[str]) -> None:
    """Refuse ``value`` unless it is one of ``allowed``, naming ``setting``."""
    if not isinstance(value, str) or value not in allowed:
        raise ValueError(
            f"[AFD] claim profile {setting} is {_shown(value)}; expected one of {_listed(allowed)}"
        )


@dataclass(frozen=True)
class ClaimProfile:
    """The claim rules of one JWT issuer (``spec/authorization.md``, M3.3), checked and frozen:
    what replaces RFC 9068's ``typ``, audience, token id, client id and scope claim rules for its
    tokens. Every setting left out is RFC 9068's rule, so ``ClaimProfile()`` verifies exactly as
    an issuer without a profile. Introspection takes none.

    ``audience`` is the one ``aud`` accepted, compared byte for byte (no URL comparison), instead
    of the resource by M3.1; ``credentials.resource`` stays the resource. ``scope_claims`` are
    read and joined in their order.

    Raises:
        ValueError: Naming the setting, for an empty set, a value not listed, a repeat, or an
            ``audience`` that is not 1 to 255 characters in ``%x21-7E``.
    """

    token_types: Sequence[TokenType] = ("at+jwt",)
    audience: str | None = None
    token_id_claim: TokenIdClaim = "jti"
    client_id_claim: ClientIdClaim = "client_id"
    scope_claims: Sequence[ScopeClaim] = ("scope",)

    def __post_init__(self) -> None:
        object.__setattr__(
            self, "token_types", _profile_set("token_types", self.token_types, _TOKEN_TYPES)
        )
        if self.audience is not None and (
            not isinstance(self.audience, str) or _PROFILE_AUDIENCE.match(self.audience) is None
        ):
            raise ValueError(
                f"[AFD] claim profile audience {_shown(self.audience)} must be 1 to "
                f"{MAX_CLAIM_CHARS} visible ASCII characters"
            )
        _profile_claim("token_id_claim", self.token_id_claim, _TOKEN_ID_CLAIMS)
        _profile_claim("client_id_claim", self.client_id_claim, _CLIENT_ID_CLAIMS)
        object.__setattr__(
            self, "scope_claims", _profile_set("scope_claims", self.scope_claims, _SCOPE_CLAIMS)
        )


DEFAULT_CLAIM_PROFILE = ClaimProfile()
"""RFC 9068's rules: the profile of an issuer configured without one."""


def _claim_profile(profile: Any) -> ClaimProfile:
    if profile is None:
        return DEFAULT_CLAIM_PROFILE
    if not isinstance(profile, ClaimProfile):
        raise ValueError("[AFD] profile must be a ClaimProfile")
    return profile


@dataclass(frozen=True)
class RuleOk(Generic[T]):
    """A passing rule outcome."""

    value: T

    @property
    def ok(self) -> Literal[True]:
        return True


@dataclass(frozen=True)
class RuleRefusal:
    """A failing rule outcome with the M5 rule code."""

    rule: AuthRuleCode

    @property
    def ok(self) -> Literal[False]:
        return False


RuleResult = RuleOk[T] | RuleRefusal


class _Scopes:
    """Scopes read so far, in order, each kept once at its first place."""

    def __init__(self) -> None:
        self.held: list[str] = []
        self._seen: set[str] = set()

    def add(self, token: str, qualifier: str | None) -> None:
        """Add one scope token (M3.2): ``qualifier`` stripped from its start when it has one, a
        token equal to ``qualifier`` alone dropped, and a repeat kept once at its first place."""
        bare = (
            token[len(qualifier) :]
            if qualifier is not None and token.startswith(qualifier)
            else token
        )
        if bare != "" and bare not in self._seen:
            self._seen.add(bare)
            self.held.append(bare)


def _read_scope_claim(
    claim: ScopeClaim, value: Any, qualifier: str | None, scopes: _Scopes
) -> bool:
    """Read one scope claim into ``scopes`` (M3.2; ``_ABSENT`` when absent): ``scope`` and ``scp``
    are scope tokens separated by single spaces, ``roles`` a list of scope tokens. Whether the
    claim was well formed."""
    if value is _ABSENT:
        return True
    tokens: Sequence[Any]
    if claim == "roles":
        if not isinstance(value, list):
            return False
        tokens = value
    else:
        if not isinstance(value, str):
            return False
        tokens = [] if value == "" else value.split(" ")
    for token in tokens:
        if not is_scope_token(token):
            return False
        scopes.add(token, qualifier)
    return True


def _within_limit(scopes: list[str], prefix: str | None, limit: int) -> RuleResult[list[str]]:
    """``scopes`` unless more than ``limit`` of them (those under ``<prefix>:``, when given) are
    held."""
    if prefix is None:
        counted = len(scopes)
    else:
        wanted = f"{prefix}:"
        counted = sum(1 for held in scopes if held.startswith(wanted))
    if counted > limit:
        return RuleRefusal("scopes-too-many")
    return RuleOk(scopes)


def parse_scope_claim(
    scope: Any = _ABSENT,
    prefix: str | None = None,
    limit: int = DEFAULT_SCOPE_LIMIT,
    qualifier: str | None = None,
) -> RuleResult[list[str]]:
    """Parse a ``scope`` claim (``spec/authorization.md``, M3.2): scope tokens separated by
    single spaces, each kept once at its first place. With a ``qualifier``, a token starting with
    it is read as the rest and a token equal to it alone is dropped. Only scopes starting with
    ``<prefix>:`` count against ``limit`` when a prefix is given, after the qualifier is stripped
    and repeats removed.

    Pass no ``scope`` argument (or omit the key) when the claim is absent; passing ``None``
    represents JSON ``null``, which is refused with ``scope-malformed``.
    """
    scopes = _Scopes()
    if not _read_scope_claim("scope", scope, qualifier, scopes):
        return RuleRefusal("scope-malformed")
    return _within_limit(scopes.held, prefix, limit)


_TYP: dict[TokenType, frozenset[str]] = {
    "at+jwt": frozenset({"at+jwt", "application/at+jwt"}),
    "JWT": frozenset({"jwt"}),
}
_ASCII_UPPER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")
_KEY_REFERENCES = ("jku", "x5u", "x5c", "jwk")


def check_jws_header(
    header: Any, algorithms: Sequence[str], profile: ClaimProfile | None = None
) -> RuleResult[None]:
    """Rule 2 on a decoded JWS header, against the issuer's algorithm list and claim profile
    (default RFC 9068's): ``typ`` admitted by the profile's ``token_types`` (ignoring ASCII case),
    then ``alg``, ``kid``, ``crit`` and key references. ``none`` and ``HS*`` are always refused.

    Raises:
        ValueError: When ``profile`` is not a :class:`ClaimProfile`.
    """
    token_types = _claim_profile(profile).token_types
    if not isinstance(header, Mapping):
        return RuleRefusal("typ")
    typ = header.get("typ")
    if not isinstance(typ, str):
        return RuleRefusal("typ")
    folded = typ.translate(_ASCII_UPPER)
    if not any(folded in _TYP[token_type] for token_type in token_types):
        return RuleRefusal("typ")
    alg = header.get("alg")
    if not isinstance(alg, str) or alg == "none" or alg.startswith("HS") or alg not in algorithms:
        return RuleRefusal("alg")
    kid = header.get("kid")
    if not isinstance(kid, str) or kid == "":
        return RuleRefusal("kid")
    if "crit" in header:
        return RuleRefusal("crit")
    if any(member in header for member in _KEY_REFERENCES):
        return RuleRefusal("key-reference")
    return RuleOk(None)


def _key_fits(alg: str, kty: Any, crv: Any) -> bool:
    """The ``kty``, and ``crv`` when it matters, each algorithm needs (RFC 7518 3.4, RFC 8037 3.1)."""
    if alg in ("RS256", "RS384", "RS512", "PS256", "PS384", "PS512"):
        return bool(kty == "RSA")
    if alg == "ES256":
        return bool(kty == "EC" and crv == "P-256")
    if alg == "ES384":
        return bool(kty == "EC" and crv == "P-384")
    if alg == "ES512":
        return bool(kty == "EC" and crv == "P-521")
    if alg == "EdDSA":
        return bool(kty == "OKP" and crv in ("Ed25519", "Ed448"))
    return False


def check_key_fit(header: Any, key: Any) -> RuleResult[None]:
    """Rule 3 on a header that passed rule 2 and the issuer's key with its ``kid`` (``None``
    for none)."""
    if not isinstance(header, Mapping) or not isinstance(key, Mapping):
        return RuleRefusal("key")
    alg = header.get("alg")
    kid = header.get("kid")
    if not isinstance(alg, str) or not isinstance(kid, str) or key.get("kid") != kid:
        return RuleRefusal("key")
    if not _key_fits(alg, key.get("kty"), key.get("crv")):
        return RuleRefusal("key")
    if "alg" in key and key["alg"] != alg:
        return RuleRefusal("key")
    if "use" in key and key["use"] != "sig":
        return RuleRefusal("key")
    if "key_ops" in key:
        ops = key["key_ops"]
        if not isinstance(ops, (list, tuple)) or "verify" not in ops:
            return RuleRefusal("key")
    return RuleOk(None)


def _claim_text(value: Any) -> TypeGuard[str]:
    """A string claim of rule 7: non-empty, at most 255 Unicode code points, no Cc character."""
    if not isinstance(value, str) or value == "" or len(value) > MAX_CLAIM_CHARS:
        return False
    return not any(unicodedata.category(ch) == "Cc" for ch in value)


def _is_time(value: Any) -> TypeGuard[int | float]:
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        try:
            return math.isfinite(float(value))
        except OverflowError:
            return False
    return isinstance(value, float) and math.isfinite(value)


def _profile_audience_accepts(aud: Any, audience: str) -> bool:
    """Whether ``aud`` is ``audience``, or a list of exactly that one string, byte for byte
    (M3.3)."""
    if isinstance(aud, str):
        return aud == audience
    return isinstance(aud, list) and len(aud) == 1 and aud[0] == audience


_ID_TOKEN_CLAIMS = ("nonce", "at_hash", "c_hash")
"""Claims an OpenID Connect ID token may carry and an access token never does (M3 rule 7)."""


def check_claims(
    claims: Mapping[str, Any],
    issuer: str,
    rules: TokenRules,
    now: int | float,
    certificate: str | None = None,
    profile: ClaimProfile | None = None,
) -> RuleResult[Credentials]:
    """Rules 5 to 10 on a token's claims after its signature (or on an introspection response),
    at ``now`` (seconds since the epoch), for ``issuer`` under ``rules`` and the issuer's claim
    ``profile`` (default RFC 9068's).

    ``certificate`` is the SHA-256 thumbprint (unpadded base64url) of the request's TLS client
    certificate, or ``None``.

    A profile's ``audience`` replaces M3.1's comparison with the resource by a byte-equal one,
    while ``credentials.resource`` stays ``rules.resource``. Its ``token_id_claim`` and
    ``client_id_claim`` are required in place of ``jti`` and ``client_id``, and its
    ``scope_claims`` read in order. When its ``token_types`` admit ``JWT``, rule 7 also needs one
    of the scope claims present and refuses ``nonce``, ``at_hash`` and ``c_hash``.

    Raises:
        ValueError: When ``profile`` is not a :class:`ClaimProfile`.
    """
    claim_profile = _claim_profile(profile)
    # 5. Issuer.
    if claims.get("iss") != issuer:
        return RuleRefusal("issuer")
    # 6. Audience: never optional.
    audience = claim_profile.audience
    if audience is None:
        if not audience_accepts(claims.get("aud"), rules.resource):
            return RuleRefusal("audience")
    elif not _profile_audience_accepts(claims.get("aud"), audience):
        return RuleRefusal("audience")
    # 7. Required claims.
    exp = claims.get("exp")
    iat = claims.get("iat")
    token_id = claims.get(claim_profile.token_id_claim)
    sub = claims.get("sub")
    client_id = claims.get(claim_profile.client_id_claim)
    if not _is_time(exp) or not _is_time(iat):
        return RuleRefusal("claims")
    if not _claim_text(token_id) or not _claim_text(sub) or not _claim_text(client_id):
        return RuleRefusal("claims")
    nbf_present = "nbf" in claims
    nbf_val: int | float | None = None
    if nbf_present:
        raw_nbf = claims.get("nbf")
        if not _is_time(raw_nbf):
            return RuleRefusal("claims")
        nbf_val = raw_nbf
    auth_time_present = "auth_time" in claims
    auth_time_val: int | float | None = None
    if auth_time_present:
        raw_auth_time = claims.get("auth_time")
        if not _is_time(raw_auth_time):
            return RuleRefusal("claims")
        auth_time_val = raw_auth_time
    acr_present = "acr" in claims
    acr_val: str | None = None
    if acr_present:
        raw_acr = claims.get("acr")
        if not _claim_text(raw_acr):
            return RuleRefusal("claims")
        acr_val = raw_acr
    if "JWT" in claim_profile.token_types:
        # A token typed `JWT` may be an OpenID Connect ID token: an access token names its scopes
        # and carries none of an ID token's login claims.
        if not any(claim in claims for claim in claim_profile.scope_claims):
            return RuleRefusal("claims")
        if any(claim in claims for claim in _ID_TOKEN_CLAIMS):
            return RuleRefusal("claims")

    # 8. Time.
    skew = rules.clock_skew_s
    if now >= exp + skew:
        return RuleRefusal("expired")
    if iat > now + skew or (nbf_val is not None and nbf_val > now + skew):
        return RuleRefusal("not-yet-valid")
    if exp < iat or exp - iat > rules.max_token_lifetime_s:
        return RuleRefusal("lifetime")

    # 9. Scopes, from each scope claim in the profile's order.
    held = _Scopes()
    for claim in claim_profile.scope_claims:
        if not _read_scope_claim(claim, claims.get(claim, _ABSENT), rules.scope_qualifier, held):
            return RuleRefusal("scope-malformed")
    scopes_result = _within_limit(held.held, rules.scope_prefix, rules.scope_limit)
    if not scopes_result.ok:
        return scopes_result

    # 10. Binding.
    thumbprint: str | None = None
    if "cnf" in claims:
        cnf = claims["cnf"]
        if not isinstance(cnf, Mapping):
            return RuleRefusal("binding")
        if "jkt" in cnf:
            return RuleRefusal("dpop-unsupported")
        if any(method != "x5t#S256" for method in cnf):
            return RuleRefusal("binding")
        if "x5t#S256" in cnf:
            bound = cnf["x5t#S256"]
            if not isinstance(bound, str) or certificate is None or bound != certificate:
                return RuleRefusal("binding")
            thumbprint = bound
    if thumbprint is None and rules.require_bound_tokens:
        return RuleRefusal("binding")

    return RuleOk(
        Credentials(
            issuer=issuer,
            subject=sub,
            client_id=client_id,
            scopes=tuple(scopes_result.value),
            resource=rules.resource,
            expires_at=math.floor(exp),
            issued_at=math.floor(iat),
            auth_time=math.floor(auth_time_val) if auth_time_val is not None else None,
            acr=acr_val,
            cnf={"x5t#S256": thumbprint} if thumbprint is not None else None,
        )
    )


_INTROSPECTION_REQUIRED = ("exp", "iat", "iss", "aud", "sub", "client_id")


def check_introspection(
    response: Any,
    issuer: str,
    rules: TokenRules,
    now: int | float,
    certificate: str | None = None,
) -> RuleResult[Credentials]:
    """An RFC 7662 introspection response for the one issuer configured for introspection
    (``spec/authorization.md``, M3, "Introspection"): ``active`` must be ``True`` (else
    ``inactive``), and ``exp``, ``iat``, ``iss``, ``aud``, ``sub`` and ``client_id`` must be
    present (else ``claims``); rules 5 to 10 (:func:`check_claims`) then apply.
    """
    if not isinstance(response, Mapping) or response.get("active") is not True:
        return RuleRefusal("inactive")
    if any(field not in response for field in _INTROSPECTION_REQUIRED):
        return RuleRefusal("claims")
    return check_claims(response, issuer, rules, now, certificate)


__all__ = [
    "AUTH_RULE_CODES",
    "AuthRuleCode",
    "ClaimProfile",
    "ClientIdClaim",
    "Credentials",
    "DEFAULT_CLAIM_PROFILE",
    "DEFAULT_CLOCK_SKEW_S",
    "DEFAULT_MAX_TOKEN_LIFETIME_S",
    "DEFAULT_SCOPE_LIMIT",
    "MAX_CLAIM_CHARS",
    "MAX_CLOCK_SKEW_S",
    "RuleOk",
    "RuleRefusal",
    "RuleResult",
    "SIGNING_ALGORITHMS",
    "ScopeClaim",
    "SigningAlgorithm",
    "TokenIdClaim",
    "TokenRules",
    "TokenType",
    "check_claims",
    "check_introspection",
    "check_jws_header",
    "check_key_fit",
    "create_token_rules",
    "is_verified_credentials",
    "parse_scope_claim",
]
