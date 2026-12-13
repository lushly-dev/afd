"""Request-bound authenticated reservation admission proofs and offline verifier (#5019).

``issue-reserve`` issues an HMAC-SHA256 authenticated receipt proving that the gateway created a
reservation for a repository, issue, scope (and optional selection ``revision`` / ``membership``),
holder, generation and expiry. A receipt alone is reusable across verification calls and does not
authenticate a specific verification request or the live GitHub ownership decision made for it.

When a caller passes a fresh unpredictable ``challenge`` to ``issue-reservation-verify``, the
gateway returns an additive, versioned ``admissionProof`` (``version: 1``,
``kind: "reservation-admission-proof"``) signed with domain-separated HMAC-SHA256 under the
gateway's persistent service-private key (``<data_dir>/reservation.key``). The signature covers:

- protocol metadata (``kind``, ``version``, ``algorithm``, ``keyId``);
- the caller's one-use ``challenge``;
- exact lossless decision timestamps (``checkedAt``, ``checkedAtNs``);
- exact verification inputs (repository, issue number, scope, optional ``revision`` and
  ``membership``, receipt identity, version, complete canonical ``receiptDigest``, generation,
  receipt bindings, expected holder, requested evidence age ceiling);
- the authenticated caller and authenticated reservation holder (``None`` on refusals before the
  receipt authenticator is verified); and
- the complete admission result (``admitted``, ``refusalCode``, current reservation record,
  live ``ownership`` observation and effective evidence age ceiling).

How a verifier establishes trust
--------------------------------
A verifier MUST NEVER trust unsigned responses, legacy receipt-only responses, or caller-asserted
``authenticated`` flags. Trust is established exclusively through an ``AdmissionTrustAnchor``
constructed from out-of-band provisioned signing key material (at least 32 bytes, e.g. loaded via
``AdmissionTrustAnchor.from_key_file`` with owner-only private-file checks, or synthetic offline
key bytes in tests). Each key is identified by a domain-separated 16-hex-char ``keyId``
fingerprint (never the raw key).

Security boundary of symmetric HMAC trust: because ``AdmissionTrustAnchor`` uses the gateway's
symmetric HMAC signing key (``reservation.key``), any process provisioned with that key possesses
the cryptographic capability to sign both reservation receipts and admission proofs. Every HMAC
verifier MUST therefore be trusted at the gateway-issuer trust level; consumers requiring
verification-only authority without signing capability should be provisioned with an asymmetric
public verification key rather than ``reservation.key``.

``ReservationAdmissionVerifier`` issues a fresh 256-bit unpredictable challenge per verification
attempt, tracks outstanding challenges under a lock, atomically consumes each challenge on first
use (rejecting replay even at identical timestamps and generations, including concurrent reuse),
and independently enforces exact selection (including ``revision``, ``purpose``, and
``membership``), live ownership, lossless nanosecond expiry and request-interval bounds (zero
rounding, zero time grace), and refusal-proof non-authorization.
"""

from __future__ import annotations

import copy
import hashlib
import hmac
import json
import re
import secrets
import threading
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, TypeGuard

ADMISSION_PROOF_KIND = "reservation-admission-proof"
ADMISSION_PROOF_VERSION = 1
ADMISSION_PROOF_ALGORITHM = "hmac-sha256"
MIN_KEY_BYTES = 32

_KEY_ID_DOMAIN = b"botcore-factory:reservation-key-id:v1:"
_PROOF_MAC_DOMAIN = b"botcore-factory:reservation-admission-proof:v1:"
_RECEIPT_DIGEST_DOMAIN = b"botcore-factory:reservation-receipt-digest:v1:"
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)

CHALLENGE_PATTERN = re.compile(r"^[A-Za-z0-9_-]{32,128}$")
SIGNATURE_PATTERN = re.compile(r"^[0-9a-f]{64}$")
KEY_ID_PATTERN = re.compile(r"^[0-9a-f]{16}$")
REPO_PATTERN = re.compile(r"^[\w.-]+/[\w.-]+$")
SCOPE_PATTERN = re.compile(r"^[a-z][a-z0-9:_-]{0,63}$")
_RFC3339_PATTERN = re.compile(
    r"^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})"
    r"(?:\.([0-9]{1,9}))?(Z|[+-][0-9]{2}:[0-9]{2})$",
    re.ASCII,
)
MAX_MEMBERSHIP_LEN = 512
_CANONICAL_UINT_PATTERN = re.compile(r"^(?:0|[1-9][0-9]{0,29})$", re.ASCII)
_VALID_PURPOSES = frozenset({"proposal", "implementation"})
_VALID_ROUTES = frozenset({"foreman", "session", "owner", "lane", "cell"})

_PROOF_KEYS = frozenset(
    {
        "kind",
        "version",
        "algorithm",
        "keyId",
        "challenge",
        "checkedAt",
        "checkedAtNs",
        "inputs",
        "caller",
        "holder",
        "result",
        "signature",
    }
)
_INPUT_KEYS = frozenset(
    {
        "repo",
        "number",
        "scope",
        "revision",
        "membership",
        "receiptVersion",
        "receiptId",
        "receiptDigest",
        "generation",
        "receiptRepo",
        "receiptNumber",
        "receiptScope",
        "receiptRevision",
        "receiptMembership",
        "receiptHolder",
        "receiptIssuedAt",
        "receiptExpiresAt",
        "expectedHolder",
        "maxEvidenceAgeSeconds",
    }
)
_RESULT_KEYS = frozenset(
    {
        "admitted",
        "refusalCode",
        "reservation",
        "ownership",
        "effectiveMaxEvidenceAgeSeconds",
    }
)


def is_strict_int(value: Any) -> TypeGuard[int]:
    return type(value) is int


def strict_equal(left: Any, right: Any) -> bool:
    """Recursive JSON-safe equality that never equates bool with int or int with float."""
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        if len(left) != len(right) or left.keys() != right.keys():
            return False
        return all(strict_equal(left[k], right[k]) for k in left)
    if isinstance(left, list):
        if len(left) != len(right):
            return False
        return all(strict_equal(a, b) for a, b in zip(left, right, strict=True))
    return bool(left == right)


def iso_lossless(value: datetime) -> str:
    """Format a timezone-aware datetime in UTC without discarding sub-second precision."""
    if value.tzinfo is None:
        raise ValueError("timestamp must be timezone-aware")
    utc = value.astimezone(UTC)
    if utc.microsecond:
        return utc.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    return utc.strftime("%Y-%m-%dT%H:%M:%SZ")


def epoch_ns(value: datetime) -> int:
    """Exact integer nanoseconds since the Unix epoch (zero floating-point rounding)."""
    if value.tzinfo is None:
        raise ValueError("timestamp must be timezone-aware")
    delta = value.astimezone(UTC) - _EPOCH
    return ((delta.days * 86_400 + delta.seconds) * 1_000_000 + delta.microseconds) * 1_000


def parse_time_ns(raw: Any) -> int | None:
    """Parse an anchored RFC3339 timestamp with up to nanosecond precision into exact integer
    nanoseconds since the Unix epoch. Rejects non-RFC3339 forms, naive timestamps, and fractional
    precision beyond 9 digits (never silently truncating)."""
    if not isinstance(raw, str) or not raw:
        return None
    match = _RFC3339_PATTERN.fullmatch(raw)
    if match is None:
        return None
    year_s, month_s, day_s, hour_s, minute_s, second_s, frac_s, tz_s = match.groups()
    if tz_s == "Z":
        tz = UTC
    else:
        sign = 1 if tz_s[0] == "+" else -1
        tz_h = int(tz_s[1:3])
        tz_m = int(tz_s[4:6])
        if tz_h > 23 or tz_m > 59:
            return None
        tz = timezone(timedelta(minutes=sign * (tz_h * 60 + tz_m)))
    try:
        whole = datetime(
            int(year_s),
            int(month_s),
            int(day_s),
            int(hour_s),
            int(minute_s),
            int(second_s),
            tzinfo=tz,
        )
        base_ns = epoch_ns(whole)
    except (ValueError, OverflowError):
        return None
    sub_ns = int(frac_s.ljust(9, "0")) if frac_s is not None else 0
    return base_ns + sub_ns


def parse_time_strict(raw: Any) -> datetime | None:
    """Parse an anchored RFC3339 timestamp with up to microsecond precision into UTC datetime."""
    if not isinstance(raw, str) or not raw:
        return None
    match = _RFC3339_PATTERN.fullmatch(raw)
    if match is None:
        return None
    frac_s = match.group(7)
    if frac_s is not None and len(frac_s) > 6:
        return None
    ns = parse_time_ns(raw)
    if ns is None:
        return None
    sec, rem_ns = divmod(ns, 1_000_000_000)
    return _EPOCH + timedelta(seconds=sec, microseconds=rem_ns // 1_000)


def validate_challenge(challenge: Any) -> str | None:
    """Return ``challenge`` when it is a valid unpredictable caller challenge, else None."""
    if not isinstance(challenge, str) or not CHALLENGE_PATTERN.fullmatch(challenge):
        return None
    return challenge


def valid_membership(membership: Any, number: int) -> bool:
    """Validate canonical strictly-increasing ASCII positive integer CSV containing ``number``."""
    if (
        not isinstance(membership, str)
        or not membership
        or len(membership) > MAX_MEMBERSHIP_LEN
        or membership.strip() != membership
    ):
        return False
    if not is_strict_int(number) or number < 1:
        return False
    parts = membership.split(",")
    nums: list[int] = []
    for part in parts:
        if not (part.isascii() and part.isdigit()):
            return False
        val = int(part)
        if val <= 0 or str(val) != part:
            return False
        if nums and val <= nums[-1]:
            return False
        nums.append(val)
    return number in nums and ",".join(str(n) for n in nums) == membership


def key_id_for(key: bytes) -> str:
    """Domain-separated public fingerprint for a signing key (never the key itself)."""
    return hashlib.sha256(_KEY_ID_DOMAIN + key).hexdigest()[:16]


def receipt_digest(receipt: dict[str, Any]) -> str:
    """Canonical domain-separated SHA-256 hex digest of a complete versioned receipt."""
    body = json.dumps(receipt, sort_keys=True, separators=(",", ":"), allow_nan=False).encode(
        "utf-8"
    )
    return hashlib.sha256(_RECEIPT_DIGEST_DOMAIN + body).hexdigest()


def sign_admission_payload(key: bytes, payload: dict[str, Any]) -> str:
    """Domain-separated canonical HMAC-SHA256 hex signature over a JSON payload."""
    body = json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False).encode(
        "utf-8"
    )
    return hmac.new(key, _PROOF_MAC_DOMAIN + body, hashlib.sha256).hexdigest()


def build_admission_proof(  # noqa: PLR0913 - complete signed admission envelope fields
    key: bytes,
    *,
    challenge: str,
    decision_now: datetime,
    repo: str,
    number: int,
    scope: str,
    revision: str | None,
    membership: str | None,
    receipt: dict[str, Any],
    expected_holder: dict[str, Any] | None,
    requested_max_evidence_age_seconds: int | None,
    effective_max_evidence_age_seconds: int,
    caller: dict[str, Any],
    holder: dict[str, Any] | None,
    admitted: bool,
    refusal_code: str | None,
    reservation: dict[str, Any] | None,
    ownership: dict[str, Any] | None,
) -> dict[str, Any]:
    """Construct and sign a versioned request-bound ``admissionProof`` envelope."""
    payload: dict[str, Any] = {
        "kind": ADMISSION_PROOF_KIND,
        "version": ADMISSION_PROOF_VERSION,
        "algorithm": ADMISSION_PROOF_ALGORITHM,
        "keyId": key_id_for(key),
        "challenge": challenge,
        "checkedAt": iso_lossless(decision_now),
        "checkedAtNs": str(epoch_ns(decision_now)),
        "inputs": {
            "repo": repo,
            "number": number,
            "scope": scope,
            "revision": revision,
            "membership": membership,
            "receiptVersion": receipt["version"],
            "receiptId": receipt["id"],
            "receiptDigest": receipt_digest(receipt),
            "generation": receipt["generation"],
            "receiptRepo": receipt["repo"],
            "receiptNumber": receipt["number"],
            "receiptScope": receipt["scope"],
            "receiptRevision": receipt.get("revision"),
            "receiptMembership": receipt.get("membership"),
            "receiptHolder": copy.deepcopy(receipt["holder"]),
            "receiptIssuedAt": receipt["issuedAt"],
            "receiptExpiresAt": receipt["expiresAt"],
            "expectedHolder": copy.deepcopy(expected_holder)
            if expected_holder is not None
            else None,
            "maxEvidenceAgeSeconds": requested_max_evidence_age_seconds,
        },
        "caller": copy.deepcopy(caller),
        "holder": copy.deepcopy(holder) if holder is not None else None,
        "result": {
            "admitted": bool(admitted),
            "refusalCode": refusal_code,
            "reservation": copy.deepcopy(reservation) if reservation is not None else None,
            "ownership": copy.deepcopy(ownership) if ownership is not None else None,
            "effectiveMaxEvidenceAgeSeconds": effective_max_evidence_age_seconds,
        },
    }
    return {**payload, "signature": sign_admission_payload(key, payload)}


def _normalize_holder(holder: Any) -> dict[str, Any] | None:
    if not isinstance(holder, dict):
        return None
    allowed = {"actor", "route", "tokenId"}
    if not set(holder.keys()).issubset(allowed):
        return None
    actor = holder.get("actor")
    route = holder.get("route")
    if not isinstance(actor, str) or not actor or actor.strip() != actor:
        return None
    if not isinstance(route, str) or route not in _VALID_ROUTES:
        return None
    normalized: dict[str, Any] = {"actor": actor, "route": route}
    token_id = holder.get("tokenId")
    if token_id is not None:
        if not isinstance(token_id, str) or not token_id or token_id.strip() != token_id:
            return None
        normalized["tokenId"] = token_id
    return normalized


def _normalize_verifier_receipt(receipt: Any) -> dict[str, Any] | None:
    """Validate and normalize the complete versioned receipt bound to a verification ticket."""
    if not isinstance(receipt, dict):
        return None
    required = {
        "version",
        "id",
        "repo",
        "number",
        "scope",
        "holder",
        "generation",
        "issuedAt",
        "expiresAt",
        "signature",
    }
    optional = {"revision", "membership"}
    keys = set(receipt.keys())
    if not required.issubset(keys) or not keys.issubset(required | optional):
        return None
    if not is_strict_int(receipt["version"]) or receipt["version"] != 1:
        return None
    if (
        not isinstance(receipt["id"], str)
        or not receipt["id"]
        or receipt["id"].strip() != receipt["id"]
    ):
        return None
    if not isinstance(receipt["repo"], str) or not REPO_PATTERN.fullmatch(receipt["repo"]):
        return None
    if not is_strict_int(receipt["number"]) or receipt["number"] < 1:
        return None
    if not isinstance(receipt["scope"], str) or not SCOPE_PATTERN.fullmatch(receipt["scope"]):
        return None
    holder = _normalize_holder(receipt["holder"])
    if holder is None:
        return None
    if not is_strict_int(receipt["generation"]) or receipt["generation"] < 1:
        return None
    if parse_time_ns(receipt["issuedAt"]) is None or parse_time_ns(receipt["expiresAt"]) is None:
        return None
    if not isinstance(receipt["signature"], str) or not SIGNATURE_PATTERN.fullmatch(
        receipt["signature"]
    ):
        return None
    normalized: dict[str, Any] = {
        "version": 1,
        "id": receipt["id"],
        "repo": receipt["repo"],
        "number": receipt["number"],
        "scope": receipt["scope"],
        "holder": holder,
        "generation": receipt["generation"],
        "issuedAt": receipt["issuedAt"],
        "expiresAt": receipt["expiresAt"],
        "signature": receipt["signature"],
    }
    if receipt.get("revision") is not None:
        rev = receipt["revision"]
        if not isinstance(rev, str) or not rev or rev.strip() != rev:
            return None
        normalized["revision"] = rev
    if receipt.get("membership") is not None:
        mem = receipt["membership"]
        if not valid_membership(mem, receipt["number"]):
            return None
        normalized["membership"] = mem
    return normalized


class AdmissionTrustAnchor:
    """Out-of-band cryptographic trust anchor for verifying gateway ``admissionProof`` envelopes.

    Because symmetric HMAC verification uses ``reservation.key``, any holder of this trust anchor
    shares signing capability with the gateway and must be trusted as an issuer.
    """

    def __init__(
        self,
        keys: Sequence[bytes] = (),
        *,
        pinned_key_id: str | None = None,
    ) -> None:
        by_id: dict[str, bytes] = {}
        for raw in keys:
            if not isinstance(raw, bytes) or len(raw) < MIN_KEY_BYTES:
                raise ValueError(f"Trust anchor keys must be at least {MIN_KEY_BYTES} bytes")
            by_id[key_id_for(raw)] = raw
        if pinned_key_id is not None and not KEY_ID_PATTERN.fullmatch(pinned_key_id):
            raise ValueError("pinned_key_id must be a 16-character lowercase hex key identifier")
        self._keys = by_id
        self._pinned_key_id = pinned_key_id

    @classmethod
    def from_key_bytes(
        cls, key: bytes, *, pinned_key_id: str | None = None
    ) -> AdmissionTrustAnchor:
        return cls([key], pinned_key_id=pinned_key_id)

    @classmethod
    def from_keys(
        cls, keys: Sequence[bytes], *, pinned_key_id: str | None = None
    ) -> AdmissionTrustAnchor:
        return cls(keys, pinned_key_id=pinned_key_id)

    @classmethod
    def from_key_file(cls, path: Path, *, pinned_key_id: str | None = None) -> AdmissionTrustAnchor:
        """Load a gateway signing key from a private regular file (refusing symlinks and shared
        ACLs)."""
        from botcore_factory.gateway.reservations import _read_private_key_bytes

        raw = _read_private_key_bytes(path)
        if raw is None:
            raise FileNotFoundError(f"Reservation trust key file does not exist: {path}")
        return cls([raw], pinned_key_id=pinned_key_id)

    def has_keys(self) -> bool:
        return bool(self._keys)

    def key_ids(self) -> tuple[str, ...]:
        return tuple(sorted(self._keys))

    def verify_signature(self, proof: dict[str, Any]) -> tuple[bool, str]:
        """Verify ``proof``'s domain-separated HMAC-SHA256 signature against this trust anchor."""
        if not self._keys:
            return False, "MISSING_TRUST"
        presented_key_id = proof.get("keyId")
        if not isinstance(presented_key_id, str) or not KEY_ID_PATTERN.fullmatch(presented_key_id):
            return False, "MALFORMED_PROOF"
        if self._pinned_key_id is not None and not hmac.compare_digest(
            presented_key_id, self._pinned_key_id
        ):
            return False, "UNTRUSTED_KEY"
        key = self._keys.get(presented_key_id)
        if key is None:
            return False, "UNTRUSTED_KEY"
        presented_sig = proof.get("signature")
        if not isinstance(presented_sig, str) or not SIGNATURE_PATTERN.fullmatch(presented_sig):
            return False, "INVALID_SIGNATURE"
        payload = {k: v for k, v in proof.items() if k != "signature"}
        try:
            expected_sig = sign_admission_payload(key, payload)
        except (TypeError, ValueError):
            return False, "MALFORMED_PROOF"
        if not hmac.compare_digest(expected_sig, presented_sig):
            return False, "INVALID_SIGNATURE"
        return True, "OK"

    def __repr__(self) -> str:
        return f"AdmissionTrustAnchor(key_ids={self.key_ids()!r})"


@dataclass(frozen=True)
class AdmissionSelection:
    """Caller's independent exact target selection for pre-start reservation admission."""

    repo: str
    number: int
    scope: str
    holder: dict[str, Any]
    revision: str | None = None
    purpose: str | None = None
    membership: str | None = None


@dataclass(frozen=True)
class AdmissionChallengeTicket:
    """Opaque handle representing one outstanding single-use verification challenge."""

    challenge: str
    started_at: datetime
    started_ns: int


@dataclass(frozen=True)
class AdmissionVerdict:
    """Result of verifying a request-bound reservation admission proof.

    Never echoes signatures, secrets, holder credentials, or reusable receipt material.
    """

    authorized: bool
    code: str
    message: str
    details: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class _OutstandingChallenge:
    challenge: str
    selection: AdmissionSelection
    raw_receipt: Any
    normalized_receipt: dict[str, Any] | None
    expected_holder: dict[str, Any] | None
    expected_holder_supplied: bool
    requested_expected_holder: dict[str, Any] | None
    max_evidence_age_supplied: bool
    max_evidence_age_seconds: int | None
    started_at: datetime
    started_ns: int | None


def _reject(code: str, message: str, **details: Any) -> AdmissionVerdict:
    return AdmissionVerdict(authorized=False, code=code, message=message, details=details)


def _validate_selection_and_receipt(
    outstanding: _OutstandingChallenge,
) -> AdmissionVerdict | None:
    selection = outstanding.selection
    if not isinstance(selection.repo, str) or not REPO_PATTERN.fullmatch(selection.repo):
        return _reject("SELECTION_INVALID", "Selection repo is malformed")
    if not is_strict_int(selection.number) or selection.number < 1:
        return _reject("SELECTION_INVALID", "Selection issue number must be a positive integer")
    if not isinstance(selection.scope, str) or not SCOPE_PATTERN.fullmatch(selection.scope):
        return _reject("SELECTION_INVALID", "Selection scope is malformed")
    if selection.revision is not None and (
        not isinstance(selection.revision, str)
        or not selection.revision
        or selection.revision.strip() != selection.revision
    ):
        return _reject("SELECTION_INVALID", "Selection revision must be a non-empty trimmed string")
    if selection.purpose is not None:
        if selection.purpose not in _VALID_PURPOSES:
            return _reject("SCOPE_MISMATCH", "Selection purpose must be proposal or implementation")
        if selection.scope != selection.purpose:
            return _reject("SCOPE_MISMATCH", "Selection scope does not match selection purpose")
    if selection.membership is not None and not valid_membership(
        selection.membership, selection.number
    ):
        return _reject(
            "MEMBERSHIP_MISMATCH",
            "Selection membership must be a canonical ascending issue list containing this issue",
        )
    if outstanding.expected_holder is None:
        return _reject("HOLDER_INVALID", "Selection holder is missing or malformed")
    if outstanding.expected_holder_supplied:
        if outstanding.requested_expected_holder is None:
            return _reject("HOLDER_INVALID", "Explicit expected_holder is malformed")
        if not strict_equal(outstanding.requested_expected_holder, outstanding.expected_holder):
            return _reject(
                "HOLDER_MISMATCH",
                "Explicit expected_holder does not match selection holder",
            )
    if outstanding.max_evidence_age_supplied and outstanding.max_evidence_age_seconds is None:
        return _reject(
            "MALFORMED_INPUT",
            "max_evidence_age_seconds must be a positive integer",
        )
    receipt = outstanding.normalized_receipt
    if receipt is None:
        return _reject("MALFORMED_INPUT", "Receipt is missing required or valid versioned fields")
    if receipt["repo"] != selection.repo or receipt["number"] != selection.number:
        return _reject("ISSUE_MISMATCH", "Receipt does not match selected repository and issue")
    if receipt["scope"] != selection.scope:
        return _reject("SCOPE_MISMATCH", "Receipt scope does not match selected scope")
    if receipt.get("revision") != selection.revision:
        return _reject("SELECTION_MISMATCH", "Receipt revision does not match selected revision")
    if receipt.get("membership") != selection.membership:
        return _reject(
            "MEMBERSHIP_MISMATCH",
            "Receipt membership does not match selected membership",
        )
    if not strict_equal(receipt["holder"], outstanding.expected_holder):
        return _reject("HOLDER_MISMATCH", "Receipt holder does not match selected holder")
    return None


def _extract_proof(
    response: Any,
) -> tuple[dict[str, Any] | None, bool, str | None, AdmissionVerdict | None]:
    """Extract ``admissionProof`` from a full CommandResult or a raw proof dict.

    Returns ``(proof, is_command_result, outer_error_code, early_error)``.
    Bare partial wrappers (such as a raw ``data`` dict carrying extra keys alongside
    ``admissionProof``) are rejected so outer fields can never bypass consistency checks.
    """
    if not isinstance(response, dict):
        return None, False, None, _reject("MALFORMED_PROOF", "Admission response must be a mapping")

    # Case 1: Full AFD CommandResult wrapper.
    if "success" in response:
        success_flag = response.get("success")
        if type(success_flag) is not bool:
            return (
                None,
                True,
                None,
                _reject("MALFORMED_PROOF", "CommandResult success must be a boolean"),
            )
        if not success_flag:
            raw_err = response.get("error")
            err_code = raw_err.get("code") if isinstance(raw_err, dict) else None
            outer_code = err_code if isinstance(err_code, str) else None
            details = raw_err.get("details") if isinstance(raw_err, dict) else None
            proof = details.get("admissionProof") if isinstance(details, dict) else None
            return (
                proof if isinstance(proof, dict) else None,
                True,
                outer_code,
                _reject(
                    "ADMISSION_REFUSED",
                    "Gateway refused reservation admission; a refusal cannot authorize action",
                    refusalCode=outer_code,
                    proofAuthenticated=False,
                ),
            )
        data = response.get("data")
        if not isinstance(data, dict):
            return (
                None,
                True,
                None,
                _reject("MALFORMED_PROOF", "CommandResult data must be a mapping"),
            )
        if "admissionProof" not in data or data["admissionProof"] is None:
            return (
                None,
                True,
                None,
                _reject(
                    "LEGACY_EVIDENCE_REJECTED",
                    "Response carries no request-bound admissionProof; legacy receipt-only "
                    "verification cannot authorize admission",
                ),
            )
        proof = data["admissionProof"]
        if not isinstance(proof, dict):
            return None, True, None, _reject("MALFORMED_PROOF", "admissionProof must be a mapping")
        return proof, True, None, None

    # Case 2: Reject bare data envelopes carrying admissionProof without CommandResult semantics.
    if "admissionProof" in response:
        return (
            None,
            False,
            None,
            _reject(
                "MALFORMED_PROOF",
                "Pass either the full CommandResult or the raw signed admissionProof envelope",
            ),
        )

    # Case 3: Legacy receipt-only or unauthenticated local-correlation evidence.
    if "kind" not in response and "challenge" not in response:
        return (
            None,
            False,
            None,
            _reject(
                "LEGACY_EVIDENCE_REJECTED",
                "Legacy receipt-only or unauthenticated admission evidence is rejected",
            ),
        )

    return response, False, None, None


def _validate_proof_structure(proof: dict[str, Any]) -> AdmissionVerdict | None:
    if "version" not in proof:
        return _reject("UNSUPPORTED_VERSION", "admissionProof is missing version")
    version = proof["version"]
    if not is_strict_int(version) or version != ADMISSION_PROOF_VERSION:
        return _reject(
            "UNSUPPORTED_VERSION",
            f"Unsupported admissionProof version: {version!r}",
            version=version,
        )
    if proof.get("kind") != ADMISSION_PROOF_KIND:
        return _reject("MALFORMED_PROOF", "admissionProof kind is missing or invalid")
    if proof.get("algorithm") != ADMISSION_PROOF_ALGORITHM:
        return _reject("UNSUPPORTED_ALGORITHM", "admissionProof algorithm is unsupported")
    if set(proof.keys()) != _PROOF_KEYS:
        return _reject("MALFORMED_PROOF", "admissionProof has missing or unexpected fields")
    inputs = proof.get("inputs")
    result = proof.get("result")
    if not isinstance(inputs, dict) or set(inputs.keys()) != _INPUT_KEYS:
        return _reject("MALFORMED_PROOF", "admissionProof inputs are malformed")
    if not isinstance(result, dict) or set(result.keys()) != _RESULT_KEYS:
        return _reject("MALFORMED_PROOF", "admissionProof result is malformed")
    return None


def _check_ownership_clear(
    ownership: Any,
    checked_ns: int,
    finished_ns: int,
    max_age_limits: list[int],
) -> AdmissionVerdict | None:
    if not isinstance(ownership, dict):
        return _reject("OWNERSHIP_UNCERTAIN", "Ownership observation is missing from proof")
    if ownership.get("authoritative") is not True:
        return _reject("OWNERSHIP_UNCERTAIN", "Ownership observation is not authoritative")
    if ownership.get("uncertainties") != []:
        return _reject("OWNERSHIP_UNCERTAIN", "Ownership observation reports uncertainties")
    if ownership.get("issueState") != "open":
        return _reject("OWNERSHIP_CONFLICT", "Issue is not open in ownership observation")
    if ownership.get("parked") is not False:
        return _reject("OWNERSHIP_CONFLICT", "Issue is parked in ownership observation")
    if ownership.get("unacceptedOutside") is not False:
        return _reject("OWNERSHIP_CONFLICT", "Issue is unaccepted outside work")
    if ownership.get("outsideReason") is not None:
        return _reject("OWNERSHIP_CONFLICT", "Ownership observation reports an outsideReason")
    for list_field in ("conflicts", "liveClaims", "openLinkedPrs", "mergedLinkedPrs", "assignees"):
        if ownership.get(list_field) != []:
            return _reject(
                "OWNERSHIP_CONFLICT",
                f"Ownership observation reports non-empty {list_field}",
                field=list_field,
            )
    labels = ownership.get("labels")
    if not isinstance(labels, list) or not all(isinstance(lbl, str) for lbl in labels):
        return _reject("OWNERSHIP_UNCERTAIN", "Ownership labels are malformed")
    status_labels = ownership.get("statusLabels")
    expected_status = [lbl for lbl in labels if lbl.startswith("status:")]
    if (
        not isinstance(status_labels, list)
        or not all(isinstance(lbl, str) for lbl in status_labels)
        or status_labels != expected_status
    ):
        return _reject(
            "OWNERSHIP_UNCERTAIN",
            "Ownership statusLabels are missing or inconsistent with labels",
        )
    if (
        "status:in-progress" in labels
        or "status:parked" in labels
        or "status:in-progress" in status_labels
        or "status:parked" in status_labels
    ):
        return _reject("OWNERSHIP_CONFLICT", "Issue carries blocking ownership label")
    if ownership.get("clear") is not True:
        return _reject("OWNERSHIP_CONFLICT", "Ownership observation is not clear")
    observed_ns = parse_time_ns(ownership.get("observedAt"))
    if observed_ns is None:
        return _reject("OWNERSHIP_UNCERTAIN", "Ownership observedAt is missing or invalid")
    if observed_ns > checked_ns:
        return _reject(
            "STALE_OWNERSHIP",
            "Ownership observedAt is in the future relative to checkedAt (zero clock grace)",
        )
    if max_age_limits:
        ceiling_ns = min(max_age_limits) * 1_000_000_000
        if checked_ns - observed_ns > ceiling_ns or finished_ns - observed_ns > ceiling_ns:
            return _reject(
                "STALE_OWNERSHIP",
                "Ownership observation exceeds freshness ceiling",
            )
    return None


class ReservationAdmissionVerifier:
    """Single-use challenge issuer and offline verifier for request-bound admission proofs."""

    def __init__(
        self,
        trust: AdmissionTrustAnchor | None,
        *,
        max_evidence_age_seconds: int | None = None,
    ) -> None:
        if max_evidence_age_seconds is not None and (
            not is_strict_int(max_evidence_age_seconds) or max_evidence_age_seconds < 1
        ):
            raise ValueError("max_evidence_age_seconds must be a positive integer")
        self._trust = trust
        self._max_evidence_age_seconds = max_evidence_age_seconds
        self._lock = threading.Lock()
        self._outstanding: dict[str, _OutstandingChallenge] = {}

    def outstanding_count(self) -> int:
        with self._lock:
            return len(self._outstanding)

    def begin(
        self,
        selection: AdmissionSelection,
        *,
        receipt: dict[str, Any],
        started_at: datetime,
        expected_holder: dict[str, Any] | None = None,
        max_evidence_age_seconds: int | None = None,
    ) -> AdmissionChallengeTicket:
        """Issue one fresh unpredictable challenge bound to an exact verification request."""
        started_ns: int | None = None
        if isinstance(started_at, datetime) and started_at.tzinfo is not None:
            try:
                started_ns = epoch_ns(started_at)
            except (ValueError, OverflowError):
                started_ns = None
        normalized_holder = _normalize_holder(selection.holder)
        expected_holder_supplied = expected_holder is not None
        req_expected = _normalize_holder(expected_holder) if expected_holder_supplied else None
        max_age_supplied = max_evidence_age_seconds is not None
        valid_max_age: int | None = (
            max_evidence_age_seconds
            if max_age_supplied
            and is_strict_int(max_evidence_age_seconds)
            and max_evidence_age_seconds >= 1
            else None
        )
        raw_receipt = copy.deepcopy(receipt)
        normalized_receipt = _normalize_verifier_receipt(raw_receipt)
        with self._lock:
            challenge = secrets.token_urlsafe(32)
            while challenge in self._outstanding:
                challenge = secrets.token_urlsafe(32)
            self._outstanding[challenge] = _OutstandingChallenge(
                challenge=challenge,
                selection=copy.deepcopy(selection),
                raw_receipt=raw_receipt,
                normalized_receipt=normalized_receipt,
                expected_holder=normalized_holder,
                expected_holder_supplied=expected_holder_supplied,
                requested_expected_holder=req_expected,
                max_evidence_age_supplied=max_age_supplied,
                max_evidence_age_seconds=valid_max_age,
                started_at=started_at,
                started_ns=started_ns,
            )
        return AdmissionChallengeTicket(
            challenge=challenge,
            started_at=started_at,
            started_ns=started_ns if started_ns is not None else -1,
        )

    def verify(
        self,
        ticket: AdmissionChallengeTicket | str,
        response: Any,
        *,
        finished_at: datetime,
    ) -> AdmissionVerdict:
        """Consume the outstanding challenge atomically and verify the gateway's signed proof."""
        challenge = ticket.challenge if isinstance(ticket, AdmissionChallengeTicket) else ticket
        if validate_challenge(challenge) is None:
            return _reject("CHALLENGE_INVALID", "Challenge token is malformed")

        # Atomically consume the challenge once so replays and concurrent races always fail.
        with self._lock:
            outstanding = self._outstanding.pop(challenge, None)
        if outstanding is None:
            return _reject(
                "CHALLENGE_REPLAY_OR_UNKNOWN",
                "Challenge is unknown or was already consumed; issue a fresh challenge",
            )

        if self._trust is None or not self._trust.has_keys():
            return _reject(
                "MISSING_TRUST",
                "Verifier has no configured trust anchor; unauthenticated responses cannot be "
                "trusted",
            )

        proof, is_wrapper, outer_err_code, extract_err = _extract_proof(response)
        if extract_err is not None:
            if proof is not None and extract_err.code == "ADMISSION_REFUSED":
                return self._attribute_refusal_proof(
                    proof,
                    outstanding,
                    finished_at,
                    is_wrapper=is_wrapper,
                    outer_err_code=outer_err_code,
                )
            return extract_err

        assert proof is not None
        struct_err = _validate_proof_structure(proof)
        if struct_err is not None:
            return struct_err

        sig_ok, sig_code = self._trust.verify_signature(proof)
        if not sig_ok:
            return _reject(
                sig_code,
                "admissionProof failed cryptographic authentication against trust anchor",
            )

        if not isinstance(proof["challenge"], str) or not hmac.compare_digest(
            proof["challenge"], outstanding.challenge
        ):
            return _reject(
                "CHALLENGE_MISMATCH",
                "admissionProof challenge does not match the outstanding request challenge",
            )

        result = proof["result"]
        if result["admitted"] is not True or result["refusalCode"] is not None:
            return self._attribute_refusal_proof(
                proof,
                outstanding,
                finished_at,
                is_wrapper=False,
                outer_err_code=None,
            )

        if is_wrapper:
            data = response["data"]
            if (
                data.get("admitted") is not True
                or not strict_equal(data.get("reservation"), result["reservation"])
                or not strict_equal(data.get("ownership"), result["ownership"])
                or ("checkedAt" in data and not strict_equal(data["checkedAt"], proof["checkedAt"]))
            ):
                return _reject(
                    "RESPONSE_MISMATCH",
                    "Outer response fields disagree with the signed admissionProof",
                )

        sel_err = _validate_selection_and_receipt(outstanding)
        if sel_err is not None:
            return sel_err

        inputs_err = self._check_inputs_and_bindings(proof, outstanding)
        if inputs_err is not None:
            return inputs_err

        time_err = self._check_times_and_ownership(proof, outstanding, finished_at)
        if time_err is not None:
            return time_err

        return AdmissionVerdict(
            authorized=True,
            code="ADMITTED",
            message="Verified authentic single-use request-bound reservation admission proof",
            details={
                "keyId": proof["keyId"],
                "checkedAt": proof["checkedAt"],
                "generation": result["reservation"]["generation"],
            },
        )

    def _attribute_refusal_proof(
        self,
        proof: dict[str, Any],
        outstanding: _OutstandingChallenge,
        finished_at: datetime,
        *,
        is_wrapper: bool,
        outer_err_code: str | None,
    ) -> AdmissionVerdict:
        """Never authorize a refusal; set ``proofAuthenticated=True`` ONLY when signature,
        challenge, request inputs, lossless interval, and outer error code all match."""
        assert self._trust is not None
        unauth = _reject(
            "ADMISSION_REFUSED",
            "Gateway refused reservation admission; refusal proof did not match this request",
            refusalCode=outer_err_code,
            proofAuthenticated=False,
        )
        if _validate_proof_structure(proof) is not None:
            return unauth
        if self._trust.verify_signature(proof) != (True, "OK"):
            return unauth
        if not isinstance(proof["challenge"], str) or not hmac.compare_digest(
            proof["challenge"], outstanding.challenge
        ):
            return unauth
        result = proof["result"]
        refusal_code = result.get("refusalCode")
        if (
            result.get("admitted") is not False
            or not isinstance(refusal_code, str)
            or not refusal_code
        ):
            return unauth
        if is_wrapper and (not isinstance(outer_err_code, str) or refusal_code != outer_err_code):
            return unauth
        if self._check_request_inputs(proof["inputs"], outstanding) is not None:
            return unauth
        if self._check_interval(proof, outstanding, finished_at) is None:
            return _reject(
                "ADMISSION_REFUSED",
                "Authentic gateway proof of refusal cannot authorize action",
                refusalCode=refusal_code,
                proofAuthenticated=True,
            )
        return unauth

    def _check_request_inputs(
        self, inputs: dict[str, Any], outstanding: _OutstandingChallenge
    ) -> AdmissionVerdict | None:
        sel = outstanding.selection
        receipt = outstanding.normalized_receipt
        if receipt is None or outstanding.expected_holder is None:
            return _reject("MALFORMED_INPUT", "Ticket receipt or holder is invalid")
        if outstanding.expected_holder_supplied and outstanding.requested_expected_holder is None:
            return _reject("HOLDER_INVALID", "Explicit expected_holder is malformed")
        if outstanding.max_evidence_age_supplied and outstanding.max_evidence_age_seconds is None:
            return _reject("MALFORMED_INPUT", "max_evidence_age_seconds must be a positive integer")

        # Compare request fields to selection and receipt fields to the ticket receipt
        # independently so genuine RECEIPT_MISMATCH refusals attribute cleanly.
        if inputs["repo"] != sel.repo or inputs["receiptRepo"] != receipt["repo"]:
            return _reject("INPUT_MISMATCH", "Proof repository does not match request")
        if (
            not is_strict_int(sel.number)
            or not strict_equal(inputs["number"], sel.number)
            or not is_strict_int(inputs["receiptNumber"])
            or not strict_equal(inputs["receiptNumber"], receipt["number"])
        ):
            return _reject("INPUT_MISMATCH", "Proof issue number does not match request")
        if inputs["scope"] != sel.scope or inputs["receiptScope"] != receipt["scope"]:
            return _reject("SCOPE_MISMATCH", "Proof scope does not match request")
        if inputs["revision"] != sel.revision or inputs["receiptRevision"] != receipt.get(
            "revision"
        ):
            return _reject("SELECTION_MISMATCH", "Proof revision does not match request")
        if inputs["membership"] != sel.membership or inputs["receiptMembership"] != receipt.get(
            "membership"
        ):
            return _reject("MEMBERSHIP_MISMATCH", "Proof membership does not match request")
        if (
            not is_strict_int(inputs["receiptVersion"])
            or inputs["receiptVersion"] != receipt["version"]
        ):
            return _reject("INPUT_MISMATCH", "Proof receiptVersion does not match request")
        if inputs["receiptId"] != receipt["id"]:
            return _reject("INPUT_MISMATCH", "Proof receiptId does not match request")
        expected_digest = receipt_digest(receipt)
        if not isinstance(inputs["receiptDigest"], str) or not hmac.compare_digest(
            inputs["receiptDigest"], expected_digest
        ):
            return _reject("INPUT_MISMATCH", "Proof receiptDigest does not match request receipt")
        if not is_strict_int(inputs["generation"]) or inputs["generation"] != receipt["generation"]:
            return _reject("GENERATION_MISMATCH", "Proof generation does not match request")
        if (
            inputs["receiptIssuedAt"] != receipt["issuedAt"]
            or inputs["receiptExpiresAt"] != receipt["expiresAt"]
        ):
            return _reject("EXPIRY_MISMATCH", "Proof receipt timestamps do not match request")
        if not strict_equal(inputs["receiptHolder"], receipt["holder"]):
            return _reject("HOLDER_MISMATCH", "Proof receiptHolder does not match ticket receipt")
        if not strict_equal(inputs["expectedHolder"], outstanding.requested_expected_holder):
            return _reject("INPUT_MISMATCH", "Proof expectedHolder does not match request")
        proof_max_age = inputs["maxEvidenceAgeSeconds"]
        if outstanding.max_evidence_age_seconds is None:
            if proof_max_age is not None:
                return _reject(
                    "INPUT_MISMATCH", "Proof maxEvidenceAgeSeconds does not match request"
                )
        elif (
            not is_strict_int(proof_max_age)
            or proof_max_age != outstanding.max_evidence_age_seconds
        ):
            return _reject("INPUT_MISMATCH", "Proof maxEvidenceAgeSeconds does not match request")
        return None

    def _check_inputs_and_bindings(
        self, proof: dict[str, Any], outstanding: _OutstandingChallenge
    ) -> AdmissionVerdict | None:
        req_err = self._check_request_inputs(proof["inputs"], outstanding)
        if req_err is not None:
            return req_err

        sel = outstanding.selection
        receipt = outstanding.normalized_receipt
        expected_holder = outstanding.expected_holder
        assert receipt is not None and expected_holder is not None

        proof_holder = _normalize_holder(proof["holder"])
        if proof_holder is None or not strict_equal(proof_holder, expected_holder):
            return _reject("HOLDER_MISMATCH", "Proof holder does not match expected holder")
        proof_caller = _normalize_holder(proof["caller"])
        if proof_caller is None:
            return _reject("MALFORMED_PROOF", "Proof caller identity is malformed")
        if outstanding.requested_expected_holder is None:
            if not strict_equal(proof_caller, expected_holder):
                return _reject(
                    "HOLDER_MISMATCH",
                    "Non-delegated proof caller does not match expected holder",
                )
        elif proof_caller["route"] not in ("lane", "owner") and not strict_equal(
            proof_caller, expected_holder
        ):
            return _reject(
                "HOLDER_MISMATCH",
                "Delegated verification caller is neither lane/owner nor holder",
            )

        reservation = proof["result"]["reservation"]
        if not isinstance(reservation, dict):
            return _reject("MALFORMED_PROOF", "Proof reservation record is missing")
        if reservation.get("active") is not True:
            return _reject("INACTIVE_RESERVATION", "Proof reservation record is not active")
        res_holder = _normalize_holder(reservation.get("holder"))
        if (
            reservation.get("id") != receipt["id"]
            or reservation.get("repo") != sel.repo
            or not is_strict_int(reservation.get("number"))
            or reservation.get("number") != sel.number
            or reservation.get("scope") != sel.scope
            or reservation.get("revision") != sel.revision
            or reservation.get("membership") != sel.membership
            or res_holder is None
            or not strict_equal(res_holder, expected_holder)
            or not is_strict_int(reservation.get("generation"))
            or reservation.get("generation") != receipt["generation"]
            or reservation.get("issuedAt") != receipt["issuedAt"]
            or reservation.get("expiresAt") != receipt["expiresAt"]
        ):
            return _reject(
                "RESERVATION_MISMATCH",
                "Proof reservation record does not match receipt and selection",
            )
        return None

    def _check_interval(
        self,
        proof: dict[str, Any],
        outstanding: _OutstandingChallenge,
        finished_at: datetime,
    ) -> AdmissionVerdict | None:
        if (
            outstanding.started_ns is None
            or not isinstance(finished_at, datetime)
            or finished_at.tzinfo is None
        ):
            return _reject(
                "INVALID_REQUEST_INTERVAL",
                "Request interval bounds must be timezone-aware timestamps",
            )
        try:
            finished_ns = epoch_ns(finished_at)
        except (ValueError, OverflowError):
            return _reject(
                "INVALID_REQUEST_INTERVAL",
                "Request finished_at is outside representable UTC bounds",
            )
        if finished_ns < outstanding.started_ns:
            return _reject(
                "INVALID_REQUEST_INTERVAL",
                "Request finished_at precedes started_at",
            )
        checked_ns = parse_time_ns(proof["checkedAt"])
        claimed_ns = proof["checkedAtNs"]
        if (
            checked_ns is None
            or not isinstance(claimed_ns, str)
            or not _CANONICAL_UINT_PATTERN.fullmatch(claimed_ns)
            or int(claimed_ns) != checked_ns
        ):
            return _reject(
                "MALFORMED_TIMESTAMP",
                "Proof checkedAt and checkedAtNs are missing or inconsistent",
            )
        # Lossless request-interval check: zero rounding, zero time grace.
        if checked_ns < outstanding.started_ns or checked_ns > finished_ns:
            return _reject(
                "STALE_OWNERSHIP",
                "Proof checkedAt falls outside the lossless verification request interval",
            )
        return None

    def _check_times_and_ownership(
        self,
        proof: dict[str, Any],
        outstanding: _OutstandingChallenge,
        finished_at: datetime,
    ) -> AdmissionVerdict | None:
        interval_err = self._check_interval(proof, outstanding, finished_at)
        if interval_err is not None:
            return interval_err

        finished_ns = epoch_ns(finished_at)
        checked_ns = int(proof["checkedAtNs"])

        reservation = proof["result"]["reservation"]
        expires_ns = parse_time_ns(reservation.get("expiresAt"))
        if expires_ns is None:
            return _reject("MALFORMED_TIMESTAMP", "Proof expiresAt is invalid")
        # Lossless expiry check: expiresAt - 1ns is active; expiresAt is expired (zero grace).
        if checked_ns >= expires_ns or finished_ns >= expires_ns:
            return _reject(
                "RESERVATION_EXPIRED",
                "Reservation has reached or passed its exact expiry instant",
            )

        eff_age = proof["result"]["effectiveMaxEvidenceAgeSeconds"]
        if not is_strict_int(eff_age) or eff_age < 1:
            return _reject(
                "MALFORMED_PROOF",
                "Proof effectiveMaxEvidenceAgeSeconds must be a positive integer",
            )
        limits = [eff_age]
        if self._max_evidence_age_seconds is not None:
            limits.append(self._max_evidence_age_seconds)
        if outstanding.max_evidence_age_seconds is not None:
            limits.append(outstanding.max_evidence_age_seconds)
        return _check_ownership_clear(proof["result"]["ownership"], checked_ns, finished_ns, limits)
