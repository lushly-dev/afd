"""The operator's recovery of an ordinary claim GitHub never recorded (#5501).

``ordinary_claim`` keeps an attempt pending when GitHub's answer to its claim comment was lost.
A marker that landed is finished by the original caller's own retry, as before. One that never
landed leaves nothing for that retry to match, so the attempt would hold its issues forever.
``issue-claim-recover``, served on the owner route only, settles that case and no other.

Neither a missing marker nor elapsed time proves that GitHub did not record a comment. The
evidence is causal, in two steps, each run alone under the gateway's write lock:

1. *Open.* Holding the exclusive lock proves that this gateway is not sending the attempt, and
   nothing sends one twice, so ``openedAt`` follows its last request.
2. *Resolve*, after ``SETTLE``. A request GitHub had not yet accepted carried an installation
   token made before ``openedAt``. Such a token lives at most an hour, and GitHub ends any request
   within seconds, so nothing can record the comment by then. Then GitHub must show, in fresh
   reads, a *witness*: a comment by the App on the same repository created after ``SETTLE``.
   Its later writes are landing and visible while two complete listings of each issue's
   comments lack this attempt's marker, and no comment of the App's was deleted from one.
   Without a witness nothing is resolved, however long ago the attempt was.

Every other sign must agree too: no reservation, no other unresolved attempt, no competing claim,
status, assignee or pull request. The recovery never writes to GitHub. Its one durable write
drops the pending attempt and its maker record and keeps the decision for good, because
``claims.void`` reads it: should the marker appear after all, it grants nothing. No caller was
ever told that claim succeeded.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any

from afd import CommandResult, success

from botcore_factory.gateway import claim_commit, claim_makers, claims, ordinary_claim, reservations
from botcore_factory.gateway.claims import IN_PROGRESS, RECOVERIES, Claim, iso
from botcore_factory.gateway.retained_scope import require_writable

if TYPE_CHECKING:
    from botcore_factory.gateway.service import Gateway, Refusal

#: The hour an installation token can live, and half as much again for clocks and replicas.
SETTLE = timedelta(minutes=90)
_CALLER = ("actor", "route", "tokenId")
_DECISION = ("state", "openedAt", "openedBy", "resolvedAt", "resolvedBy", "evidence")

Evidence = list[tuple[dict[str, Any], datetime, int]]


def _refuse(code: str, message: str, suggestion: str, **details: Any) -> Refusal:
    from botcore_factory.gateway.service import refuse

    return refuse(code, f"{message}; nothing was recovered", suggestion, **details)


def _owner_only(gw: Gateway) -> None:
    if gw.route != "owner":
        raise _refuse(
            "FORBIDDEN",
            f"Only the owner route recovers a claim, not {gw.route}",
            "Ask the gateway operator, who follows the runbook's claim recovery",
        )


def _public(
    attempt: str, row: dict[str, Any], recovery: dict[str, Any] | None = None
) -> dict[str, Any]:
    """An attempt as the operator names it: exactly what ``issue-claim-recover`` must be given,
    and where its recovery stands."""
    shown = {
        "attempt": attempt,
        "numbers": row["numbers"],
        "holder": row["holder"],
        "caller": {key: row[key] for key in _CALLER if row.get(key) is not None},
        "leaseUntil": row["until"],
        "state": "pending",
    }
    if recovery is not None:
        shown["settlesAt"] = iso(_settles(recovery))
        shown.update({key: recovery[key] for key in _DECISION if key in recovery})
    return shown


def _settles(recovery: dict[str, Any]) -> datetime:
    opened = claims.parse_time(recovery["openedAt"])
    assert opened is not None
    return opened + SETTLE


def issue_claim_pending(gw: Gateway, repo: str, number: int) -> CommandResult[Any]:
    _owner_only(gw)
    gw.repo(repo)
    recoveries = gw.state.get(RECOVERIES, {})
    pending = [
        _public(attempt, row, recoveries.get(attempt))
        for attempt, row in gw.state.get(ordinary_claim.PENDING, {}).items()
        if row["repo"] == repo and number in row["numbers"]
    ]
    recovered = [
        _public(attempt, row, row)
        for attempt, row in recoveries.items()
        if row["state"] == "resolved" and row["repo"] == repo and number in row["numbers"]
    ]
    return success(
        {"pending": pending, "recovered": recovered},
        reasoning=f"{len(pending)} unresolved ordinary claims on issue {number}, "
        f"{len(recovered)} recovered",
    )


def _same(row: dict[str, Any], given: dict[str, Any]) -> bool:
    return all(row.get(key) == value for key, value in given.items())


def _exact(gw: Gateway, attempt: str, given: dict[str, Any]) -> dict[str, Any]:
    """The pending attempt, only when every part of its identity is the one given."""
    row = gw.state.get(ordinary_claim.PENDING, {}).get(attempt)
    if not isinstance(row, dict) or not _same(row, given):
        raise _refuse(
            "CLAIM_RECOVERY_MISMATCH",
            "No unresolved ordinary claim has exactly this repository, issues, holder, caller "
            "and attempt",
            "Read them again with issue-claim-pending and pass every field as it answers; "
            "a reserved claim is never recovered here",
        )
    return row


def _no_other_hold(gw: Gateway, repo: str, numbers: set[int], attempt: str) -> None:
    """Refuse a reservation, or another unresolved attempt, on any of the issues."""
    others = {
        seal: row
        for seal, row in gw.state.get(ordinary_claim.PENDING, {}).items()
        if seal != attempt
    }
    others.update(
        {
            k: r
            for k, r in gw.state.get(claim_commit.JOURNAL, {}).items()
            if r["state"] != "committed"
        }
    )
    if any(r["repo"] == repo and numbers.intersection(r["numbers"]) for r in others.values()):
        raise claim_commit.uncertain()
    if claim_commit.reserved(gw, repo, numbers):
        raise _refuse(
            "RESERVATION_CONFLICT",
            "An issue of this claim is reserved",
            "Resolve the reservation with its holder first",
        )


def _marked(rows: list[dict[str, Any]], bot: str, attempt: str) -> bool:
    """Whether one of the App's comments is this attempt's claim, not one that quotes its id."""
    return any(
        kind == claims.CLAIM and value.get("commitId") == attempt
        for row in rows
        if bot in (row.get("author"), row.get("by"))
        for kind, value in claims.markers(row.get("body", ""))
    )


def _ids(rows: Any) -> list[str] | None:
    """The comments' ids in order, or None when the listing cannot be trusted to be whole."""
    if not isinstance(rows, list) or any(not isinstance(r, dict) or not r.get("id") for r in rows):
        return None
    ids = sorted(str(row["id"]) for row in rows)
    return ids if len(set(ids)) == len(ids) else None


def _applied(number: int | None = None) -> Refusal:
    return _refuse(
        "CLAIM_APPLIED",
        "GitHub shows this attempt's claim comment, so the claim was made",
        "While its lease runs, have the original caller repeat its issue-claim unchanged, which "
        "finishes the claim without a second comment; after that keep the issues held and "
        "report it, since nothing here settles a lapsed one",
        **({"number": number} if number else {}),
    )


def _unsure(number: int, own: dict[str, Any]) -> Refusal:
    return _refuse(
        "OWNERSHIP_UNCERTAIN",
        f"GitHub's reads of issue {number} are incomplete or disagree",
        "Call again once GitHub answers both reads whole",
        number=number,
        uncertainties=own["uncertainties"],
    )


def _stale(what: str, **details: Any) -> Refusal:
    return _refuse(
        "OWNERSHIP_EVIDENCE_STALE", f"{what} stale", "Call again for a fresh read", **details
    )


def _in_time(gw: Gateway, evidence: Evidence) -> None:
    from botcore_factory.gateway.service import Refusal

    try:
        claim_commit.check_age(gw, evidence)
    except Refusal as refusal:
        raise _stale("The reads took too long, so the first is") from refusal


def _unapplied(
    gw: Gateway, repo: str, number: int, row: dict[str, Any], attempt: str, evidence: Evidence
) -> tuple[Claim | None, dict[str, Any]]:
    """Read one issue whole and fresh. Refuse unless it lacks the marker and nobody competes.

    Returns the holder's own earlier claim, which only a renewal may have, and what was seen."""
    own, issue, _, _, start, limit = reservations._inspect_ownership(
        gw, repo, number, strict_clock=True
    )
    evidence.append((issue, start, limit))
    if any(u["kind"] == "stale-evidence" for u in own["uncertainties"]):
        raise _stale(f"The read of issue {number} is", uncertainties=own["uncertainties"])
    seen = _ids(issue.get("comments"))
    listed = gw.github.comments(repo, number)
    if (
        not own["authoritative"]
        or seen is None
        or seen != _ids(listed)
        or "deletedComments" not in issue
    ):
        raise _unsure(number, own)
    if _marked([*issue["comments"], *listed], gw.config.bot, attempt):
        raise _applied(number)
    if gw.config.bot in issue["deletedComments"] or None in issue["deletedComments"]:
        raise _refuse(
            "CLAIM_EVIDENCE_DELETED",
            f"A comment that the App wrote, or whose author GitHub does not name, was deleted "
            f"from issue {number}, and may have been this claim's",
            "Keep the issues held and report it: calling again cannot clear this",
            number=number,
        )
    holder = row["holder"]
    now = gw.now()
    standing, again = (
        claims.read_claims(
            number,
            comments,
            gw.config,
            now,
            closed_at=claims.reopened_close_at(issue),
            void=claims.void(gw.state),
        )[0]
        for comments in (issue["comments"], listed)
    )
    if standing != again:
        raise _unsure(number, own)
    renewal = dict(zip(dict.fromkeys(row["numbers"]), row["renewals"], strict=True))[number]
    earlier = next(
        (c for c in standing if renewal and c.held_by(holder["branch"], holder["machine"])), None
    )
    competing = [c.describe() for c in standing if c is not earlier and not c.stale(now)]
    competing += [f"assignee {login}" for login in own["assignees"]]
    competing += [
        f"pull request {n}"
        for n in own["openLinkedPrs"]
        if gw.pull_or_refuse(repo, n).get("branch") != holder["branch"]
    ]
    if IN_PROGRESS in own["statusLabels"] and not standing:
        # This attempt sets the label only after its comment, so somebody else did. A lapsed
        # claim leaves it behind, and may be taken over with it, as issue-claim does.
        competing.append(f"{IN_PROGRESS} with no claim behind it")
    if competing:
        raise _refuse(
            "OWNERSHIP_CONFLICT",
            f"Issue {number} has other current ownership ({', '.join(competing)})",
            "Settle that ownership with its holder first",
            number=number,
        )
    return earlier, {
        "observedAt": own["observedAt"],
        "comments": len(seen),
        "statusLabels": own["statusLabels"],
    }


def _witness(gw: Gateway, feed: list[dict[str, Any]], after: datetime) -> dict[str, Any]:
    """A comment by the App that GitHub recorded after the attempt could no longer land."""
    latest = gw.now() + timedelta(seconds=reservations.MAX_CLOCK_SKEW_SECONDS)
    found = [
        (at, row)
        for row in feed
        if row.get("by") == gw.config.bot
        and (at := claims.parse_time(row.get("at"))) is not None
        and after <= at <= latest
    ]
    if not found:
        raise _refuse(
            "CLAIM_EVIDENCE_MISSING",
            f"GitHub shows no comment by {gw.config.bot} on this repository since {iso(after)}, "
            "and a missing marker or elapsed time proves nothing alone",
            "Call again after the gateway's next comment on any issue here, such as another claim",
            after=iso(after),
        )
    at, row = max(found, key=lambda item: item[0])
    return {"comment": row.get("id"), "target": row.get("target"), "at": iso(at)}


def _makers(
    gw: Gateway, row: dict[str, Any], attempt: str, earlier: dict[int, Claim | None]
) -> tuple[dict[str, Any], dict[str, Any]]:
    """The maker records without this attempt's, and the ones taken out. A renewal's returns to
    the holder's earlier claim, which it still protects."""
    makers = dict(gw.state.get(claim_makers.KEY, {}))
    removed: dict[str, Any] = {}
    key = claim_makers._holder_key(row["holder"]["branch"], row["holder"]["machine"])
    for number, claim in earlier.items():
        issue_key = claim_makers._issue_key(row["repo"], number)
        rows = dict(makers.get(issue_key, {}))
        found = rows.get(key)
        # A record from before makers kept the seal (#5088) is told by its exact lease.
        if (
            not found
            or found.get("seal", attempt) != attempt
            or found["leaseUntil"] != row["until"]
        ):
            continue  # The attempt stopped before it recorded a maker for this issue.
        removed[issue_key] = found
        del rows[key]
        if claim is not None:
            kept = claim_makers._unsealed(found)
            rows[key] = {**kept, "leaseUntil": iso(claim.lease_until)}
        if rows:
            makers[issue_key] = rows
        else:
            del makers[issue_key]
    return makers, removed


def issue_claim_recover(
    gw: Gateway,
    repo: str,
    numbers: list[int],
    holder: dict[str, Any],
    caller: dict[str, Any],
    attempt: str,
) -> CommandResult[Any]:
    """Called alone under the write lock: no claim, release or reservation runs beside it."""
    _owner_only(gw)
    gw.repo(repo)
    given = {
        "repo": repo,
        "numbers": numbers,
        "holder": holder,
        **{key: caller.get(key) for key in _CALLER},
    }
    recoveries = gw.state.get(RECOVERIES, {})
    recovery = recoveries.get(attempt)
    if recovery is not None and recovery["state"] == "resolved" and _same(recovery, given):
        return success(
            {**_public(attempt, recovery, recovery), "changed": False},
            reasoning="This attempt was already recovered; nothing changed",
        )
    row = _exact(gw, attempt, given)
    require_writable(gw.state, repo, holder["branch"], issues=numbers)
    _no_other_hold(gw, repo, set(numbers), attempt)

    evidence: Evidence = [({}, gw.now(), gw.config.reservations.max_evidence_age_seconds)]
    # The witness is read first: each issue is then read later than the proof it is held to.
    feed = gw.github.comment_feed(repo)
    if _marked(feed, gw.config.bot, attempt):
        raise _applied()
    earlier: dict[int, Claim | None] = {}
    seen: dict[str, Any] = {}
    for number in dict.fromkeys(numbers):
        earlier[number], seen[str(number)] = _unapplied(gw, repo, number, row, attempt, evidence)

    by = reservations._authenticated_holder(gw)
    if recovery is None:
        _in_time(gw, evidence)
        # Rounded up, so the interval never starts before the attempt was known to be quiet.
        recovery = {
            **row,
            "state": "settling",
            "openedAt": iso(gw.now() + timedelta(seconds=1)),
            "openedBy": by,
        }
        gw.state.put(RECOVERIES, {**recoveries, attempt: recovery})
    settles = _settles(recovery)
    if gw.now() < settles:
        return success(
            _public(attempt, row, recovery),
            reasoning=f"Nothing contradicts recovering this attempt; call again after "
            f"{iso(settles)}, once GitHub shows a later comment by the gateway",
        )
    witness = _witness(gw, feed, settles)
    makers, removed = _makers(gw, row, attempt, earlier)
    _in_time(gw, evidence)
    pending = dict(gw.state.get(ordinary_claim.PENDING, {}))
    del pending[attempt]
    resolved = {
        **recovery,
        "state": "resolved",
        "resolvedAt": iso(gw.now()),
        "resolvedBy": by,
        "evidence": {"witness": witness, "issues": seen},
        "makers": removed,
    }
    gw.state.put_many(
        {
            ordinary_claim.PENDING: pending,
            claim_makers.KEY: makers,
            RECOVERIES: {**recoveries, attempt: resolved},
        }
    )
    return success(
        {**_public(attempt, row, resolved), "changed": True},
        reasoning=f"Recovered {', '.join(str(n) for n in earlier)}: GitHub never recorded the "
        "claim, so it is free to claim",
    )
