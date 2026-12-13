"""Offline, trusted-side correlation for one reservation verification.

The injected reader is an independent authenticated issuer boundary. It must
return a complete, schema-validated, currently authorized {binding, reserved}
snapshot for this acquisition, or None on withdrawal, ambiguity or missing
coverage. Never implement it by echoing the request or gateway response.
No reader, key, transport or permission to execute is installed here.
"""

from __future__ import annotations

import json
import threading
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from .admission import (
    AdmissionChallengeTicket,
    AdmissionSelection,
    AdmissionTrustAnchor,
    AdmissionVerdict,
    ReservationAdmissionVerifier,
    _check_ownership_clear,
    epoch_ns,
    is_strict_int,
    parse_time_ns,
    strict_equal,
    valid_membership,
)

Snapshot = dict[str, Any]
Current = Callable[[], Snapshot | None]


def _freeze(value: Any) -> bytes:
    raw = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    if not strict_equal(json.loads(raw), value):
        raise ValueError("Non-JSON enrollment or response")
    return raw


def _current(pin: Snapshot, now: int) -> bool:
    """Check cross-record links and half-open deadlines in the verified issuer view."""
    binding, review = pin["binding"], pin["reserved"]
    grant, selected = binding["grant"], binding["selected"]
    selection, coverage = review["selection"], review["coverage"]
    fence = selection["fence"]
    members = {selected["number"]}
    if selected.get("membership") is not None:
        if not valid_membership(selected["membership"], selected["number"]):
            return False
        members = {int(n) for n in selected["membership"].split(",")}
    issued = parse_time_ns(binding["receipt"]["issuedAt"])
    expires = parse_time_ns(binding["receipt"]["expiresAt"])
    return (
        set(pin) == {"binding", "reserved"}
        and grant["authority"] == "execute-exact-step"
        and grant["deferred"] is False
        and bool(grant["deliverable"])
        and issued is not None
        and expires is not None
        and grant["issuedNs"] <= issued <= now < min(grant["validUntilNs"], expires)
        and selected["purpose"] == selected["scope"] in ("proposal", "implementation")
        and all(
            strict_equal(selected.get(k), binding["receipt"].get(k))
            for k in ("repo", "number", "scope", "holder", "revision", "membership")
        )
        and all(
            is_strict_int(g) and g > 0
            for g in (
                selection["generation"],
                review["generation"],
                coverage["generation"],
                review["coverageGeneration"],
                fence["coverageGeneration"],
            )
        )
        and review["state"] == "reserved"
        and review["beginAccepted"] is False
        and review["repo"] == selected["repo"] == coverage["watermark"]["repo"]
        and review["lane"] == selection["lane"]
        and selection["issuer"] == coverage["issuer"] != fence["registrar"]
        and selection["id"] == grant["id"]
        and selection["revision"] == selected["revision"]
        and strict_equal(selection["issue"], selected["number"])
        and selection["generation"] <= review["generation"]
        and fence["begun"] is False
        and bool(fence["attempt"])
        and all(
            strict_equal(fence[k], selection[k])
            for k in ("id", "issue", "generation", "revision", "action", "run")
        )
        and coverage["complete"] is True
        and coverage["includesDirect"] is True
        and not any(members.intersection(a["issues"]) for a in coverage["active"])
        and coverage["generation"] == review["coverageGeneration"] == fence["coverageGeneration"]
        and all(
            v["observedAt"] * 1_000_000 <= now < v["validUntil"] * 1_000_000
            for v in (selection, coverage)
        )
    )


def _refusal_matches(error: Snapshot, proof: Snapshot) -> bool:
    """Unsigned diagnostics must not contradict the authenticated refusal."""
    if set(error) - {"code", "message", "suggestion", "details"}:
        return False
    inputs, result = proof["inputs"], proof["result"]
    ownership = result["ownership"] or {}
    mirrors = {
        "admissionProof": proof,
        "number": inputs["number"],
        "receiptGeneration": inputs["generation"],
        "actor": proof["holder"]["actor"],
        "tokenId": proof["holder"].get("tokenId"),
    }
    for key in ("conflicts", "uncertainties"):
        if key in ownership:
            mirrors[key] = ownership[key]
    return all(
        key in mirrors and strict_equal(value, mirrors[key])
        for key, value in error["details"].items()
    )


@dataclass(frozen=True, repr=False)
class VerifiedPair:
    """Server-only evidence. Only verdict is suitable for ordinary callers."""

    verdict: AdmissionVerdict
    challenge: str
    proof_signature: str
    enrollment: bytes = field(repr=False)


class EnrolledVerification:
    """An isolated one-shot adapter. A refusal can be attributable but never authorizes."""

    def __init__(
        self,
        trust: AdmissionTrustAnchor,
        binding: Snapshot,
        *,
        current: Current,
        clock: Callable[[], datetime],
    ) -> None:
        self._current = current
        self._clock = clock
        requested = _freeze(binding)
        self._pin = _freeze(current())
        pin = json.loads(self._pin)
        started = clock()
        if not pin or _freeze(pin["binding"]) != requested or not _current(pin, epoch_ns(started)):
            raise ValueError("No matching current enrollment")
        bound = pin["binding"]
        selected = AdmissionSelection(**bound["selected"])
        delegated = not strict_equal(bound["caller"], selected.holder)
        age = bound["maxEvidenceAgeSeconds"]
        if not is_strict_int(age) or not 1 <= age <= 300:
            raise ValueError("Invalid evidence age")
        verifier = ReservationAdmissionVerifier(trust)
        self._ticket = verifier.begin(
            selected,
            receipt=bound["receipt"],
            started_at=started,
            expected_holder=selected.holder if delegated else None,
            max_evidence_age_seconds=age,
        )
        self._once: ReservationAdmissionVerifier | None = verifier
        self._lock = threading.Lock()

    @property
    def ticket(self) -> AdmissionChallengeTicket:
        return self._ticket

    def verify(self, ticket: AdmissionChallengeTicket, response: Snapshot) -> VerifiedPair | None:
        """Take this attempt exactly once, including on a malformed or withdrawn reply."""
        with self._lock:
            verifier, self._once = self._once, None
        if verifier is None or ticket is not self._ticket:
            return None
        try:
            frozen = _freeze(response)
            reply = json.loads(frozen)
            if not isinstance(reply, dict) or ("data" in reply) == ("error" in reply):
                return None
            finished = self._clock()
            verdict = verifier.verify(self._ticket, reply, finished_at=finished)
            if verdict.authorized and reply["success"] is True:
                if set(reply) - {"success", "data", "reasoning"} or set(reply["data"]) != {
                    "admissionProof",
                    "checkedAt",
                    "admitted",
                    "reservation",
                    "ownership",
                }:
                    return None
                proof = reply["data"]["admissionProof"]
                if reply["data"]["checkedAt"] != proof["checkedAt"]:
                    return None
            elif (
                verdict.code == "ADMISSION_REFUSED"
                and verdict.details.get("proofAuthenticated") is True
                and reply["success"] is False
            ):
                proof = reply["error"]["details"]["admissionProof"]
                if set(reply) != {"success", "error"} or not _refusal_matches(
                    reply["error"], proof
                ):
                    return None
            else:
                return None
            pin = json.loads(self._pin)
            bound = pin["binding"]
            if not strict_equal(proof["caller"], bound["caller"]) or not strict_equal(
                proof["holder"], bound["selected"]["holder"]
            ):
                return None
            if _freeze(self._current()) != self._pin or _freeze(response) != frozen:
                return None
            now = epoch_ns(self._clock())
            if now < epoch_ns(finished) or not _current(pin, now):
                return None
            if verdict.authorized:
                result = proof["result"]
                limits = [bound["maxEvidenceAgeSeconds"], result["effectiveMaxEvidenceAgeSeconds"]]
                if _check_ownership_clear(
                    result["ownership"], int(proof["checkedAtNs"]), now, limits
                ):
                    return None
            return VerifiedPair(verdict, self._ticket.challenge, proof["signature"], self._pin)
        except (KeyError, TypeError, ValueError, OverflowError, RecursionError, OSError):
            return None
