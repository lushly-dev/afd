"""The operator's recovery of an ordinary claim GitHub left unanswered (#5501, #5504).

``ordinary_claim`` keeps an attempt pending when GitHub's answer to its claim comment was lost.
A marker that landed is finished by the original caller's own retry, as before. One that never
landed leaves nothing for that retry to match, so the attempt would hold its issues forever.
``issue-claim-recover``, served on the owner route only, settles that case, and a claim GitHub
recorded whole whose lease ended before its caller's retry.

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

A claim GitHub did record is told apart by its marker, read on every member before anything is
decided. The end of its lease never counts alone. When each member shows exactly the one comment
that was sent and the lease is over, the claim was made and has ended: the same two steps, with
every check above, settle it as ``lapsed``. That drops the pending attempt only. The marker stays
history and the maker stays recorded, as for any claim that ran out, and nobody gets a lease.
While the lease runs, the caller's own retry finishes it. What GitHub cannot show plainly stays
held: a batch recorded in part, a marker that is not the one sent or names no author, one that
changed since the opening, and an issue where a comment of the App's was deleted or edited.
"""

from __future__ import annotations

from dataclasses import dataclass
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
#: How a recovery ends: GitHub never recorded the claim, or recorded it and its lease ended.
_SETTLED = ("resolved", "lapsed")
_DECISION = ("state", "applied", "openedAt", "openedBy", "resolvedAt", "resolvedBy", "evidence")

Evidence = list[tuple[dict[str, Any], datetime, int]]
#: Comments that hold an attempt's marker: each one's id, author and marker.
Sent = list[tuple[str, str | None, dict[str, Any]]]
#: The claim comment's id on each issue of a claim that GitHub recorded whole.
Applied = dict[str, str]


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
        if row["state"] in _SETTLED and row["repo"] == repo and number in row["numbers"]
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


def _author(row: dict[str, Any]) -> str | None:
    """Who wrote a comment, or None when GitHub names nobody: a removed account's comment has no
    author in GraphQL and the reserved login ``ghost`` in REST."""
    author = row.get("by") or row.get("author")
    return None if author == "ghost" else author


def _sent(rows: list[dict[str, Any]], bot: str, attempt: str) -> Sent:
    """The comments that are this attempt's claim, not the App's that quote its id nor another
    account's copy. One whose author GitHub does not name may be the App's, so it is kept."""
    return [
        (str(row.get("id")), author, value)
        for row in rows
        if (author := _author(row)) in (bot, None)
        for kind, value in claims.markers(row.get("body", ""))
        if kind == claims.CLAIM and value.get("commitId") == attempt
    ]


def _ids(rows: Any) -> list[str] | None:
    """The comments' ids in order, or None when the listing cannot be trusted to be whole."""
    if not isinstance(rows, list) or any(not isinstance(r, dict) or not r.get("id") for r in rows):
        return None
    ids = sorted(str(row["id"]) for row in rows)
    return ids if len(set(ids)) == len(ids) else None


def _applied(recorded: list[int], **details: Any) -> Refusal:
    if details.pop("unlisted"):
        message = (
            "GitHub's repository feed shows a claim comment of this attempt that its issue lacks"
        )
        suggestion = "Call again once the issue's own comments show it too"
    elif details["missing"]:
        message = (
            f"GitHub shows this claim's comment on {_list(recorded)} but not on "
            f"{_list(details['missing'])}, so the claim was made in part"
        )
        suggestion = (
            "Keep every issue of the claim held and report it: neither its caller's retry nor "
            "this command settles part of a claim"
        )
    elif details["altered"]:
        message = (
            f"This attempt's comment on {_list(details['altered'])} is not the single one the "
            "gateway sent"
        )
        suggestion = "Keep every issue of the claim held and report it: calling again cannot help"
    else:
        message = "GitHub shows this attempt's claim comment, so the claim was made"
        suggestion = (
            "Have the original caller repeat its issue-claim unchanged while the lease runs, "
            "which finishes the claim without a second comment; if that still answers "
            "CLAIM_UNCERTAIN, call again once the lease has ended"
        )
    if recorded:
        details["number"] = recorded[0]
    return _refuse("CLAIM_APPLIED", message, suggestion, recorded=recorded, **details)


def _list(numbers: list[int]) -> str:
    return ", ".join(f"#{n}" for n in numbers)


def _deleted(number: int, what: str) -> Refusal:
    return _refuse(
        "CLAIM_EVIDENCE_DELETED",
        what,
        "Keep the issues held and report it: calling again cannot clear this",
        number=number,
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


@dataclass(frozen=True)
class _Member:
    """One issue of the claim, read whole and fresh, twice."""

    own: dict[str, Any]
    issue: dict[str, Any]
    listed: list[dict[str, Any]]
    #: This attempt's comments, the same in both reads.
    sent: Sent

    def unclear(self, bot: str) -> bool:
        """Whether a comment that may have been a claim's was deleted, or edited, which leaves no
        trace of what it said. The App never edits one."""
        gone = self.issue["deletedComments"]
        return (
            bot in gone
            or None in gone
            or any(
                _author(row) in (bot, None) and row.get("updated", row["at"]) != row["at"]
                for row in self.listed
            )
        )


def _read(gw: Gateway, repo: str, number: int, attempt: str, evidence: Evidence) -> _Member:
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
    sent, again = (_sent(rows, gw.config.bot, attempt) for rows in (issue["comments"], listed))
    if sent != again:
        raise _unsure(number, own)
    return _Member(own, issue, listed, sent)


def _recorded(gw: Gateway, members: dict[int, _Member], row: dict[str, Any], fed: Sent) -> Applied:
    """The comment on each issue, when GitHub recorded the whole claim and its lease is over;
    nothing when it recorded none. Refuse anything between, naming what each member shows."""
    recorded = [n for n, member in members.items() if member.sent]
    if not recorded and not fed:
        return {}
    listed = [found for member in members.values() for found in member.sent]
    as_sent = {**row["holder"], "leaseUntil": row["until"]}
    until = claims.parse_time(row["until"])
    ended = until is not None and until <= gw.now()
    unlisted = any(found not in listed for found in fed)
    missing = [n for n in members if n not in recorded]
    altered = [
        n
        for n in recorded
        if [(by, {key: value.get(key) for key in as_sent}) for _, by, value in members[n].sent]
        != [(gw.config.bot, as_sent)]
    ]
    if unlisted or missing or altered or not ended:
        raise _applied(
            recorded,
            unlisted=unlisted,
            missing=missing,
            altered=altered,
            unclear=[n for n, member in members.items() if member.unclear(gw.config.bot)],
            leaseUntil=row["until"],
            leaseEnded=ended,
        )
    return {str(n): member.sent[0][0] for n, member in members.items()}


def _uncontested(
    gw: Gateway, repo: str, number: int, member: _Member, row: dict[str, Any], lapsed: bool
) -> tuple[Claim | None, dict[str, Any]]:
    """Refuse one issue unless its comments tell the whole story and nobody competes.

    Returns the holder's own earlier claim, which only a renewal GitHub never recorded may have,
    and what was seen."""
    own, issue, listed = member.own, member.issue, member.listed
    if member.unclear(gw.config.bot):
        raise _deleted(
            number,
            f"A comment that the App wrote, or whose author GitHub does not name, was deleted "
            f"from issue {number} or edited there, and may have been a claim's",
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
        (
            c
            for c in standing
            if renewal and not lapsed and c.held_by(holder["branch"], holder["machine"])
        ),
        None,
    )
    competing = [c.describe() for c in standing if c is not earlier and not c.stale(now)]
    competing += [f"assignee {login}" for login in own["assignees"]]
    competing += [
        f"pull request {n}"
        for n in own["openLinkedPrs"]
        if gw.pull_or_refuse(repo, n).get("branch") != holder["branch"]
    ]
    if IN_PROGRESS in own["statusLabels"] and not standing:
        # This attempt sets the label only after its comment, so without one somebody else did. A
        # lapsed claim leaves it behind, and may be taken over with it, as issue-claim does. Once
        # the issue was closed and reopened no claim accounts for it, so a person must look.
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
        "comments": len(listed),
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
    if recovery is not None and recovery["state"] in _SETTLED and _same(recovery, given):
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
    fed = _sent(feed, gw.config.bot, attempt)
    # Every member is read before any is judged: a part never stands for the whole claim.
    members = {n: _read(gw, repo, n, attempt, evidence) for n in dict.fromkeys(numbers)}
    applied = _recorded(gw, members, row, fed)
    if recovery is not None and recovery.get("applied", applied) != applied:
        raise _deleted(
            numbers[0], "GitHub no longer shows the claim comments its recovery was opened on"
        )
    earlier: dict[int, Claim | None] = {}
    seen: dict[str, Any] = {}
    for n, member in members.items():
        earlier[n], seen[str(n)] = _uncontested(gw, repo, n, member, row, bool(applied))

    by = reservations._authenticated_holder(gw)
    # A claim that landed after its recovery was opened was still on its way: settle afresh.
    if recovery is None or (applied and "applied" not in recovery):
        _in_time(gw, evidence)
        # Rounded up, so the interval never starts before the attempt was known to be quiet.
        recovery = {
            **row,
            "state": "settling",
            **({"applied": applied} if applied else {}),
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
    makers, removed = ({}, {}) if applied else _makers(gw, row, attempt, earlier)
    _in_time(gw, evidence)
    pending = dict(gw.state.get(ordinary_claim.PENDING, {}))
    del pending[attempt]
    settled = {
        **recovery,
        "state": "lapsed" if applied else "resolved",
        "resolvedAt": iso(gw.now()),
        "resolvedBy": by,
        "evidence": {"witness": witness, "issues": seen},
        "makers": removed,
    }
    gw.state.put_many(
        {
            ordinary_claim.PENDING: pending,
            # A claim that was made keeps its maker, as any other that ran out does.
            **({} if applied else {claim_makers.KEY: makers}),
            RECOVERIES: {**recoveries, attempt: settled},
        }
    )
    why = f"recorded it and its lease ended {row['until']}" if applied else "never recorded it"
    return success(
        {**_public(attempt, row, settled), "changed": True},
        reasoning=f"Recovered {', '.join(str(n) for n in earlier)}: GitHub {why}, so it is free to "
        "claim",
    )
