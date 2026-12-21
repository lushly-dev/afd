"""Read an authorized reserved claim outcome without reconciling or replaying effects.

Only an independently enrolled reader can enable this comparison. It authenticates the
original request and current read permission independently of the write grant, the
reservation's lifetime, the journal and any GitHub observations.
"""

from __future__ import annotations

import re
from collections.abc import Awaitable, Callable
from copy import deepcopy
from typing import Annotated, Any

from afd import CommandResult, success
from pydantic import Field

from botcore_factory.gateway import claim_commit, claim_makers, claims, ordinary_claim, reservations
from botcore_factory.gateway.admission import (
    epoch_ns,
    parse_time_ns,
    strict_equal,
    valid_membership,
)
from botcore_factory.gateway.commands import (
    Holder,
    Name,
    Repo,
    ReservationReceipt,
    StrictPositiveInt,
    _run,
)
from botcore_factory.gateway.service import Gateway, Refusal, refuse

# (authenticated caller, repository, attempt) -> current permission and original
# claim_commit.binding. The reader is a trusted host dependency, never a request field.
Reader = Callable[[dict[str, Any], str, str], dict[str, Any] | None]
MS = 1_000_000


def _deny() -> Refusal:
    return refuse(
        "CLAIM_READ_REFUSED",
        "No matching read authority",
        "Check the original request and current read permission",
    )


def _permission(gw: Gateway, reader: Reader, ticket: dict[str, Any]) -> dict[str, Any]:
    caller = ticket["caller"]
    if not caller.get("tokenId"):
        raise _deny()
    grant = deepcopy(reader(dict(caller), ticket["repo"], ticket["attempt"]))
    reservations._verify_holder_token_active(gw, caller)
    if not isinstance(grant, dict) or not strict_equal(grant.get("binding"), ticket):
        raise _deny()
    if (parse_time_ns(grant.get("validUntil")) or 0) <= epoch_ns(gw.now()):
        raise _deny()
    return grant


def _row(gw: Gateway, ticket: dict[str, Any], receipt: dict[str, Any]) -> dict[str, Any] | None:
    row = gw.state.get(claim_commit.JOURNAL, {}).get(ticket["attempt"])
    if not isinstance(row, dict):
        return None
    expected = {
        "digest": claim_commit._digest(ticket),
        "repo": ticket["repo"],
        "numbers": ticket["numbers"],
        "number": receipt["number"],
        "generation": receipt["generation"],
        "slot": receipt["id"],
    }
    if not strict_equal(expected, {key: row.get(key) for key in expected}):
        return None
    until = parse_time_ns(row.get("until"))
    issued = parse_time_ns(receipt["issuedAt"])
    flags = row.get("renewals")
    if (
        row.get("state") not in ("committed", "pending")
        or not isinstance(row.get("seal"), str)
        or not re.fullmatch("[0-9a-f]{32}", row["seal"])
        or not isinstance(flags, list)
        or len(flags) != len(ticket["numbers"])
        or not all(type(flag) is bool for flag in flags)
        or until is None
        or issued is None
        or until <= issued
    ):
        return None
    # The commit and removal of this reservation share one durable replacement.
    # A later generation is fine. Never require the old reservation to be live.
    key = reservations._issue_key(ticket["repo"], receipt["number"])
    slot = gw.state.get(reservations.STATE_KEY, {}).get(key, {})
    generation = slot.get("generation")
    if type(generation) is not int or generation < row["generation"] or "active" not in slot:
        return None
    if row["state"] == "pending":
        if generation != row["generation"] or not strict_equal(
            reservations._receipt_payload(slot["active"]),
            reservations._receipt_payload(receipt),
        ):
            return None
    elif generation == row["generation"] and slot["active"] is not None:
        return None
    return deepcopy(row)


def _no_competition(gw: Gateway, ticket: dict[str, Any], row: dict[str, Any], n: int) -> bool:
    """An old GitHub marker can outlive a release or an indeterminate renewal."""
    repo = ticket["repo"]
    if row["state"] == "committed":
        claim_commit.clear_pending(gw, repo, {n})
    else:
        # The one matching intent is expected while its finish is unresolved.
        for pending in gw.state.get(ordinary_claim.PENDING, {}).values():
            if pending["repo"] == repo and n in pending["numbers"]:
                return False
        for attempt, other in gw.state.get(claim_commit.JOURNAL, {}).items():
            if (
                attempt != ticket["attempt"]
                and other["repo"] == repo
                and other["state"] != "committed"
                and n in other["numbers"]
            ):
                return False
    return True


def _maker_matches(gw: Gateway, ticket: dict[str, Any], row: dict[str, Any], n: int) -> bool:
    """A release removes the recorded maker even if GitHub still shows the old marker."""
    repo = ticket["repo"]
    holder = ticket["holder"]
    maker = claim_makers.maker(gw, repo, n, holder["branch"], holder["machine"])
    caller = ticket["caller"]
    return strict_equal(
        maker,
        {
            "actor": caller["actor"],
            "route": caller["route"],
            "leaseUntil": row["until"],
            "seal": row["seal"],
        },
    )


def _member(
    gw: Gateway, n: int, ticket: dict[str, Any], row: dict[str, Any], expires: int
) -> dict[str, Any] | None:
    own, issue, _, _, start, limit = reservations._inspect_ownership(
        gw, ticket["repo"], n, strict_clock=True
    )
    observed = parse_time_ns(own["observedAt"])
    if (
        not own["authoritative"]
        or observed is None
        or observed < epoch_ns(start)
        or not isinstance(issue.get("comments"), list)
        or not isinstance(issue.get("labels"), list)
        or not isinstance(issue.get("assignees"), list)
    ):
        return None
    now = gw.now()
    standing, _, _ = claims.read_claims(
        n,
        issue["comments"],
        gw.config,
        now,
        closed_at=claims.reopened_close_at(issue),
        void=claims.void(gw.state),
    )
    holder = ticket["holder"]
    live = [c for c in standing if not c.stale(now)]
    until = parse_time_ns(row["until"])
    assert until is not None
    deadline = min(expires, epoch_ns(start) + limit * 1_000_000_000)
    state = "changed-rival"
    if own["issueState"] == "open" and until > epoch_ns(now):
        if len(live) > 1 or not _no_competition(gw, ticket, row, n):
            return None
        if not live:
            # Without the exact marker, an old release or lagging issue snapshot
            # cannot establish what happened to this particular attempt.
            if not any(
                kind == claims.CLAIM
                and body.get("commitId") == row["seal"]
                and body.get("leaseUntil") == row["until"]
                and all(body.get(k) == v for k, v in holder.items())
                for comment in issue["comments"]
                if comment.get("author") == gw.config.bot
                for kind, body in claims._markers(comment.get("body", ""))
            ):
                return None
        elif live[0].commit_id == row["seal"]:
            if live[0].holder() != holder or claims.iso(live[0].lease_until) != row["until"]:
                return None
            if own["openLinkedPrs"] or own["mergedLinkedPrs"] or own["unacceptedOutside"]:
                return None
            if not _maker_matches(gw, ticket, row, n):
                return None
            if own["statusLabels"] == [claims.IN_PROGRESS] and not own["assignees"]:
                state = "matching"
                deadline = min(deadline, until)
            elif row["state"] == "pending":
                return None
    return {"issue": n, "state": state, "observedAt": observed // MS, "validUntil": deadline // MS}


def _observe(
    gw: Gateway, ticket: dict[str, Any], row: dict[str, Any], expires: int
) -> list[dict[str, Any]]:
    observations = []
    try:
        for n in ticket["numbers"]:
            item = _member(gw, n, ticket, row, expires)
            if item is None:
                return []
            observations.append(item)
    except Exception:
        # Remote failures and malformed evidence cannot erase durable history.
        return []
    return observations


def compare(
    gw: Gateway,
    reader: Reader,
    repo: str,
    numbers: list[int],
    holder: dict[str, Any],
    hours: float | None,
    attempt: str,
    receipt: dict[str, Any],
) -> CommandResult[Any]:
    """Host holds GatewayState.lock throughout. No write grant or active slot is consumed."""
    try:
        gw.repo(repo)
        ticket = claim_commit.binding(gw, repo, numbers, holder, hours, attempt, receipt)
        if (
            not valid_membership(receipt.get("membership"), receipt["number"])
            or receipt["membership"] != ",".join(str(n) for n in numbers)
            or not receipt.get("revision")
            or receipt["repo"] != repo
            or not strict_equal(receipt["holder"], ticket["caller"])
        ):
            raise _deny()
        grant = _permission(gw, reader, ticket)
        reservations._verify_receipt_signature(gw, receipt)
    except Exception:
        raise _deny() from None
    unknown = {"history": "unknown", "ownership": []}
    started = epoch_ns(gw.now())
    try:
        row = _row(gw, ticket, receipt)
    except Exception:
        row = None
    observations = _observe(gw, ticket, row, parse_time_ns(grant["validUntil"]) or 0) if row else []
    try:
        if not strict_equal(grant, _permission(gw, reader, ticket)):
            raise _deny()
    except Exception:
        raise _deny() from None
    try:
        if not row or not strict_equal(row, _row(gw, ticket, receipt)):
            return success(unknown)
    except Exception:
        return success(unknown)
    now = epoch_ns(gw.now())
    if now < started or now >= (parse_time_ns(grant["validUntil"]) or 0):
        raise _deny()
    if any(not item["observedAt"] <= now // MS < item["validUntil"] for item in observations):
        observations = []
    history = "confirmed" if row["state"] == "committed" else "pending-partial"
    return success({"history": history, "ownership": observations})


def outcome_handler(gw: Gateway, reader: Reader) -> Callable[..., Awaitable[CommandResult[Any]]]:
    async def issue_claim_outcome(
        repo: Repo,
        numbers: Annotated[list[StrictPositiveInt], Field(min_length=1, max_length=20)],
        holder: Holder,
        attempt: Name,
        reservation: ReservationReceipt,
        lease_hours: Annotated[float, Field(strict=True, gt=0, le=168)] | None = None,
    ) -> CommandResult[Any]:
        """Compare a reserved claim's historical outcome and fresh ownership without retrying.

        Args:
            repo: Original repository.
            numbers: Exact ordered members of the original claim.
            holder: Original branch and machine.
            attempt: Independently enrolled attempt.
            reservation: Signed receipt including explicit membership.
            lease_hours: Original lease duration if specified.
        """

        def inspect() -> CommandResult[Any]:
            with gw.state.lock:
                return compare(
                    gw,
                    reader,
                    repo,
                    numbers,
                    holder.model_dump(),
                    lease_hours,
                    attempt,
                    reservation.model_dump(by_alias=True, exclude_none=True),
                )

        return await _run(inspect)

    return issue_claim_outcome
