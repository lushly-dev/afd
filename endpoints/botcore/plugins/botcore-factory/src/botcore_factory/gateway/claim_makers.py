"""Who made each claim: the token's actor and route, kept in the gateway's private state (#4080).

A claim's public comment names only its holder (branch and machine), which any caller can read
with ``claim-list`` and pass back. So the gateway also keeps, in ``state.json`` under
``claimMakers``, the actor whose token made the claim, and the commands that act as a holder
(``issue-claim``'s renewal, ``issue-release`` and ``evidence-publish``) refuse a caller whose
actor differs. Never written to GitHub.

Exceptions, each for a caller that acts for the holder rather than as it:

- the owner route acts for anyone (its own claims are recorded, so only it, or the lane for a
  queued branch, acts on them);
- the lane route acts for every queued entry: on a claim whose branch has a
  ``refs/factory/queue/<branch>`` ref, which it renews and releases at drop (#4634), and in
  ``pr-open``, ``pr-merge`` and its release at merge, which check only that a claim has not
  moved to another branch. On any other claim it is checked like any caller, so it cannot
  renew or release a session's claim on an issue outside the queue. The ref's existence is the
  whole test: a cell or session may push a queue ref for any branch, which opens that branch's
  claims to the lane only (the lane acts on the entries its own state holds), never to the
  pusher;
- a cell acts on the claim its foreman (or the lane) made at ``cell-register``: all cells on a
  host share one token today, so a cell is bound only to its foreman's machine, and only when
  both actors name the same one (``cell@<machine>``, ``foreman@<machine>``);
- a writer token (#4365) acts as the token that issued it, so a cell's writer acts on its
  foreman's claim and a session's writer on its session's.

A renewal keeps the claim's maker. A claim with no record (made before this check) keeps
working, unbound, until its lease runs out; renewing it records nothing.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any

from botcore.context import current_call

from botcore_factory.gateway.claims import Claim, iso, parse_time

if TYPE_CHECKING:
    from botcore_factory.gateway.service import Gateway

KEY = "claimMakers"
#: How long a record outlives its lease before the next claim's write drops it.
KEEP_DAYS = 7


def _caller(gw: Gateway | None = None) -> str | None:
    """The caller's actor; for a writer token, its issuer's, which a writer acts as (#4365)."""
    if gw is not None:
        from botcore_factory.gateway import writers

        scope = writers.writer_scope()
        if scope is not None:
            return writers.issuer_actor(gw, scope)
    call = current_call()
    actor = getattr(call, "actor", None) if call is not None else None
    return getattr(actor, "id", None)


def _machine(actor: str | None) -> str | None:
    head, at, machine = (actor or "").rpartition("@")
    return machine if head and at and machine else None


def _issue_key(repo: str, number: int) -> str:
    return f"{repo}#{number}"


def _holder_key(branch: str, machine: str) -> str:
    return f"{branch}\n{machine}"


def maker(gw: Gateway, repo: str, number: int, branch: str, machine: str) -> dict[str, Any] | None:
    """The recorded maker of the holder's claim on ``number``, or None (a legacy claim)."""
    found = gw.state.get(KEY, {}).get(_issue_key(repo, number), {})
    row = found.get(_holder_key(branch, machine))
    return row if isinstance(row, dict) else None


def record(
    gw: Gateway,
    repo: str,
    number: int,
    holder: dict[str, Any],
    lease_until: datetime,
    *,
    seal: str,
    renewal: bool = False,
) -> None:
    """Keep the caller as the maker of a new claim; on a renewal, keep the maker it had.

    Called before the claim's comment is written, so a claim whose comment reached GitHub always
    has its record. A renewal never changes the maker (the check before it let through only the
    maker or a route that acts for it), and a renewed claim with no record (made before this
    check) stays unrecorded, so no token can take over such a claim by renewing it.
    """
    makers = _pruned(gw.state.get(KEY, {}), gw.now())
    issue = dict(makers.get(_issue_key(repo, number), {}))
    key = _holder_key(holder["branch"], holder["machine"])
    existing = issue.get(key)
    if renewal:
        if not isinstance(existing, dict):
            gw.state.put(KEY, makers)
            return
        row = {**existing, "leaseUntil": iso(lease_until)}
    else:
        row = {"actor": _caller() or gw.route, "route": gw.route, "leaseUntil": iso(lease_until)}
    # Changing any member's claim supersedes every older positive observation of it.
    # Keep maker authorization independent of the seal used only for readback.
    issue = {k: _unsealed(v) for k, v in issue.items()}
    issue[key] = {**row, "seal": seal}
    makers[_issue_key(repo, number)] = issue
    gw.state.put(KEY, makers)


def _unsealed(row: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in row.items() if k != "seal"}


def releasing(gw: Gateway, repo: str, number: int) -> None:
    """Invalidate current evidence before a release can escape, even if its reply is lost."""
    with gw.state.lock:
        makers = dict(gw.state.get(KEY, {}))
        key = _issue_key(repo, number)
        existing = makers.get(key, {})
        if any("seal" in row for row in existing.values()):
            makers[key] = {k: _unsealed(row) for k, row in existing.items()}
            gw.state.put(KEY, makers)


def forget(gw: Gateway, repo: str, number: int, holder: dict[str, Any]) -> None:
    """Drop the record of a released claim."""
    with gw.state.lock:
        makers = dict(gw.state.get(KEY, {}))
        issue = dict(makers.get(_issue_key(repo, number), {}))
        if issue.pop(_holder_key(holder["branch"], holder["machine"]), None) is None:
            return
        if issue:
            makers[_issue_key(repo, number)] = issue
        else:
            makers.pop(_issue_key(repo, number), None)
        gw.state.put(KEY, makers)


def _pruned(makers: dict[str, Any], now: datetime) -> dict[str, Any]:
    cutoff = now - timedelta(days=KEEP_DAYS)
    kept: dict[str, Any] = {}
    for issue_key, rows in makers.items():
        live = {
            holder_key: row
            for holder_key, row in rows.items()
            if (until := parse_time(row.get("leaseUntil"))) is not None and until > cutoff
        }
        if live:
            kept[issue_key] = live
    return kept


def _queued(gw: Gateway, repo: str, branch: str) -> bool:
    """Whether ``branch`` is a queued entry's: its ``refs/factory/queue/<branch>`` exists."""
    from botcore_factory.gateway.service import QUEUE_PREFIX

    return gw.github.ref(repo, f"{QUEUE_PREFIX}{branch}") is not None


def allowed(gw: Gateway, repo: str, branch: str, row: dict[str, Any] | None) -> bool:
    """Whether the caller may act as the holder on ``branch`` whose claim ``row`` records."""
    if row is None or gw.route == "owner":
        return True
    caller = _caller(gw) or gw.route
    if caller == row.get("actor"):
        return True
    if gw.route == "lane" and _queued(gw, repo, branch):
        return True
    if gw.route == "cell" and row.get("route") in ("foreman", "lane"):
        # Both tokens must name the machine, and the same one: a token named only `cell-3`
        # could otherwise act for a foreman on any machine
        mine, theirs = _machine(caller), _machine(row.get("actor"))
        return mine is not None and mine == theirs
    return False


def check(gw: Gateway, repo: str, claim: Claim, done: str) -> None:
    """Refuse a caller acting as ``claim``'s holder with another token than the one that made
    it; ``done`` says what was not done (``nothing was released``)."""
    from botcore_factory.gateway.service import refuse

    row = maker(gw, repo, claim.number, claim.branch, claim.machine)
    if allowed(gw, repo, claim.branch, row):
        return
    raise refuse(
        "CLAIM_NOT_YOURS",
        f"Issue {claim.number} is held by {claim.branch} on {claim.machine}, but another "
        f"token made that claim; {done}",
        "Call with the token that made the claim: a session its own, a cell the cell token of "
        "the machine whose foreman made it, issued with an actor that names that machine "
        "(cell@<machine>); the lane acts only for a branch with a queue ref. Otherwise claim a "
        "free issue, wait for this lease to run out, or ask the owner, whose route acts for "
        "any holder",
        number=claim.number,
        holder=claim.holder(),
    )
