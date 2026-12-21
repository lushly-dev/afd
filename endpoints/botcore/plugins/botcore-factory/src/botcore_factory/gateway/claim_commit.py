"""Serialize ordinary claims and reserved transitions on the gateway's shared write lock.

Only independent, pre-enrolled attempts may convert a reservation. There is deliberately
no command to mint grants. A closed or interrupted attempt never permits another write.
"""

from __future__ import annotations

import hashlib
import json
import secrets
from datetime import datetime
from typing import TYPE_CHECKING, Any

from botcore_factory.gateway import claims, ordinary_claim, reservations
from botcore_factory.gateway.admission import (
    epoch_ns,
    parse_time_ns,
    receipt_digest,
    valid_membership,
)

if TYPE_CHECKING:
    from botcore_factory.gateway.service import Gateway, Refusal

JOURNAL = "claimTransitions"
GRANTS = "claimGrants"


def _blocked(code: str = "RESERVATION_CONFLICT") -> Refusal:
    from botcore_factory.gateway.service import refuse

    return refuse(
        code,
        "Issue ownership is reserved or unresolved",
        "Reconcile the exact holder and attempt before making another change",
    )


def _digest(value: Any) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    ).hexdigest()


def _members(record: dict[str, Any]) -> set[int]:
    number = record["number"]
    members = record.get("membership", str(number))
    if not valid_membership(members, number):
        raise _blocked()
    return {int(n) for n in members.split(",")}


def uncertain() -> Refusal:
    return _blocked("CLAIM_UNCERTAIN")


def check_age(gw: Gateway, evidence: list[tuple[dict[str, Any], datetime, int]]) -> None:
    now = gw.now()
    for issue, start, limit in evidence:
        errors: list[dict[str, Any]] = []
        reservations._check_freshness(issue, start, now, limit, errors, strict_clock=True)
        if errors:
            raise _blocked("OWNERSHIP_EVIDENCE_STALE")


def clear_pending(gw: Gateway, repo: str, numbers: set[int]) -> None:
    """An expiry, release or missing remote marker cannot resolve an interrupted write."""
    for pending in gw.state.get(ordinary_claim.PENDING, {}).values():
        if pending["repo"] == repo and numbers.intersection(pending["numbers"]):
            raise uncertain()
    for row in gw.state.get(JOURNAL, {}).values():
        if (
            row["repo"] == repo
            and row["state"] != "committed"
            and numbers.intersection(row["numbers"])
        ):
            raise _blocked("CLAIM_UNCERTAIN")


def _overlap(gw: Gateway, repo: str, numbers: set[int]) -> list[dict[str, Any]]:
    clear_pending(gw, repo, numbers)
    return reserved(gw, repo, numbers)


def reserved(gw: Gateway, repo: str, numbers: set[int]) -> list[dict[str, Any]]:
    """The live reservations covering any of ``numbers``; refuse one that cannot be read."""
    result = []
    now = epoch_ns(gw.now())
    for key, slot in gw.state.get(reservations.STATE_KEY, {}).items():
        if not key.startswith(repo + "#") or slot.get("active") is None:
            continue
        record = slot["active"]
        if record.get("repo") != repo or key != reservations._issue_key(repo, record["number"]):
            raise _blocked()
        if not numbers.intersection(_members(record)):
            continue
        expires = parse_time_ns(record.get("expiresAt"))
        if expires is None:
            raise _blocked()
        if expires > now:
            result.append(record)
    return result


def reserve_members(
    gw: Gateway,
    repo: str,
    number: int,
    membership: str | None,
    evidence: list[tuple[dict[str, Any], datetime, int]],
) -> dict[str, Any]:
    """Check the reverse order too, including members outside the selected issue."""
    members = {number} if not membership else {int(n) for n in membership.split(",")}
    if any(r["number"] != number for r in _overlap(gw, repo, members)):
        raise _blocked()
    return {str(i): _clear_ownership(gw, repo, i, evidence) for i in sorted(members - {number})}


def _clear_ownership(
    gw: Gateway,
    repo: str,
    number: int,
    evidence: list[tuple[dict[str, Any], datetime, int]],
    snapshot: dict[str, Any] | None = None,
) -> dict[str, Any]:
    ownership, issue, trust, marker, start, limit = reservations._inspect_ownership(
        gw, repo, number
    )
    evidence.append((issue, start, limit))
    reservations._enforce_ownership(
        ownership,
        issue,
        trust,
        number=number,
        done="claimed" if snapshot is not None else "reserved",
        claim_marker=marker,
        snapshot=snapshot,
    )
    return {
        "state": ownership["issueState"],
        "assignees": ownership["assignees"],
        "statusLabels": ownership["statusLabels"],
        "claimMarker": marker,
        "lastClosedAt": issue.get("lastClosedAt"),
    }


def binding(
    gw: Gateway,
    repo: str,
    numbers: list[int],
    holder: dict[str, Any],
    hours: float | None,
    attempt: str,
    receipt: dict[str, Any],
) -> dict[str, Any]:
    return {
        "attempt": attempt,
        "caller": reservations._authenticated_holder(gw),
        "repo": repo,
        "numbers": numbers,
        "holder": holder,
        "hours": hours,
        "receiptDigest": receipt_digest(receipt),
    }


def _authorize(gw: Gateway, ticket: dict[str, Any], receipt: dict[str, Any]) -> None:
    # A signed reservation proves ownership, never authorization for this attempt.
    grant = gw.state.get(GRANTS, {}).get(ticket["attempt"])
    if not isinstance(grant, dict) or grant.get("binding") != ticket:
        raise _blocked("CLAIM_NOT_AUTHORIZED")
    deadline = parse_time_ns(grant.get("validUntil"))
    if deadline is None or deadline <= epoch_ns(gw.now()):
        raise _blocked("CLAIM_NOT_AUTHORIZED")
    if receipt["holder"] != ticket["caller"] or not ticket["caller"].get("tokenId"):
        raise _blocked("CLAIM_NOT_AUTHORIZED")
    reservations._verify_holder_token_active(gw, receipt["holder"])
    reservations._validate_active_slot(gw, ticket["repo"], receipt["number"], receipt, gw.now())


def begin(
    gw: Gateway,
    repo: str,
    numbers: list[int],
    holder: dict[str, Any],
    hours: float | None,
    attempt: str | None,
    receipt: dict[str, Any] | None,
    lease: tuple[str, list[bool]],
) -> str:
    """Called on the ordinary write path after planning, before the first external effect."""
    until, renewals = lease
    if (parse_time_ns(until) or 0) <= epoch_ns(gw.now()):
        raise _blocked("CLAIM_EXPIRED")
    occupied = _overlap(gw, repo, set(numbers))
    if attempt is None and receipt is None:
        if occupied:
            raise _blocked()
        return ordinary_claim.begin(gw, repo, numbers, holder, hours, until, renewals)
    if not attempt or not receipt or len(occupied) != 1:
        raise _blocked()
    record = occupied[0]
    if (
        not record.get("revision")
        or not record.get("membership")
        or numbers != sorted(_members(record))
        or receipt["number"] != record["number"]
    ):
        raise _blocked()
    ticket = binding(gw, repo, numbers, holder, hours, attempt, receipt)
    _authorize(gw, ticket, receipt)
    evidence: list[tuple[dict[str, Any], datetime, int]] = []
    for n in numbers:
        if n != record["number"]:
            baseline = record.get("memberOwnership", {}).get(str(n))
            if not baseline:
                raise _blocked()
            _clear_ownership(gw, repo, n, evidence, baseline)
    reservations.issue_reservation_verify(
        gw,
        repo,
        record["number"],
        record["scope"],
        receipt,
        revision=record["revision"],
        membership=record["membership"],
    )
    _authorize(gw, ticket, receipt)
    journal = gw.state.get(JOURNAL, {})
    if attempt in journal:
        raise _blocked("CLAIM_REPLAY")
    seal = secrets.token_hex(16)
    row = {
        "repo": repo,
        "numbers": numbers,
        "branch": holder["branch"],
        "digest": _digest(ticket),
        "state": "pending",
        "seal": seal,
        "until": until,
        "renewals": renewals,
        "slot": record["id"],
        "generation": record["generation"],
        "number": record["number"],
    }
    writes = gw.write_budget("issue-claim", len(numbers))
    _authorize(gw, ticket, receipt)
    check_age(gw, evidence)
    if (parse_time_ns(until) or 0) <= epoch_ns(gw.now()):
        raise _blocked("CLAIM_EXPIRED")
    gw.state.put_many({"writes": writes, JOURNAL: {**journal, attempt: row}})
    return seal


def finish(gw: Gateway, attempt: str) -> None:
    """Clear only this reservation in the same durable replacement as the terminal receipt."""
    journal = gw.state.get(JOURNAL, {})
    row = journal[attempt]
    slots = gw.state.get(reservations.STATE_KEY, {})
    key = reservations._issue_key(row["repo"], row["number"])
    slot = slots[key]
    active = slot.get("active") or {}
    if (
        row["state"] != "pending"
        or active.get("id") != row["slot"]
        or slot.get("generation") != row["generation"]
    ):
        raise _blocked("CLAIM_UNCERTAIN")
    gw.state.put_many(
        {
            JOURNAL: {**journal, attempt: {**row, "state": "committed"}},
            reservations.STATE_KEY: {**slots, key: {**slot, "active": None}},
        }
    )


def reconcile(
    gw: Gateway,
    repo: str,
    numbers: list[int],
    holder: dict[str, Any],
    hours: float | None,
    attempt: str | None,
    receipt: dict[str, Any] | None,
) -> dict[str, Any] | None:
    """Only positive proof for every member can settle a lost reply. Never reissue effects."""
    if not attempt:
        return (
            None
            if receipt is not None
            else ordinary_claim.reconcile(gw, repo, numbers, holder, hours)
        )
    row = gw.state.get(JOURNAL, {}).get(attempt)
    if row is None:
        return None
    if not receipt or row["digest"] != _digest(
        binding(gw, repo, numbers, holder, hours, attempt, receipt)
    ):
        raise _blocked("CLAIM_NOT_AUTHORIZED")
    if row["state"] == "committed":
        raise _blocked("CLAIM_REPLAY")
    reservations._verify_holder_token_active(gw, receipt["holder"])
    evidence = []
    for n in numbers:
        ownership, issue, _, _, start, limit = reservations._inspect_ownership(gw, repo, n)
        evidence.append((issue, start, limit))
        if (
            not ownership["authoritative"]
            or ownership["statusLabels"] != ["status:in-progress"]
            or ownership["assignees"]
            or ownership["openLinkedPrs"]
            or ownership["mergedLinkedPrs"]
        ):
            raise _blocked("CLAIM_UNCERTAIN")
        verify_marker(gw, issue, n, holder, row["until"], row["seal"])
    check_age(gw, evidence)
    if (parse_time_ns(row["until"]) or 0) <= epoch_ns(gw.now()):
        raise uncertain()
    finish(gw, attempt)
    return {**recovered(gw, holder, row), "attempt": attempt}


def recovered(gw: Gateway, holder: dict[str, Any], row: dict[str, Any]) -> dict[str, Any]:
    return {
        "reconciled": True,
        "record": {"label": claims.IN_PROGRESS, "commentAuthor": gw.config.bot},
        "claims": [
            {"number": n, "leaseUntil": row["until"], "holder": holder, "renewed": live}
            for n, live in zip(dict.fromkeys(row["numbers"]), row["renewals"], strict=True)
        ],
    }


def verify_marker(
    gw: Gateway, issue: dict[str, Any], n: int, holder: dict[str, Any], until: str, seal: str
) -> None:
    if (
        issue.get("state") != "open"
        or issue.get("commentsTruncated")
        or not isinstance(issue.get("comments"), list)
    ):
        raise uncertain()
    standing, _, _ = claims.read_claims(
        n,
        issue["comments"],
        gw.config,
        gw.now(),
        closed_at=claims.reopened_close_at(issue),
        void=claims.void(gw.state),
    )
    if (
        len(standing) != 1
        or standing[0].holder() != holder
        or standing[0].stale(gw.now())
        or claims.iso(standing[0].lease_until) != until
        or standing[0].commit_id != seal
    ):
        raise uncertain()
