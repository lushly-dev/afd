"""Protect the ordinary claim path while a GitHub marker may still be in flight."""

from __future__ import annotations

import secrets
from collections.abc import Iterator
from contextlib import contextmanager
from typing import TYPE_CHECKING, Any

from botcore_factory.gateway import claim_makers, claims, writers
from botcore_factory.gateway.github import GitHubUnavailable

if TYPE_CHECKING:
    from botcore_factory.gateway.service import Gateway

PENDING = "ordinaryPending"


def _identity(
    gw: Gateway, repo: str, numbers: list[int], holder: dict[str, Any], hours: float | None
) -> dict[str, Any]:
    from botcore_factory.gateway.service import _actor

    token = writers.caller_token()
    return {
        "actor": token.actor if token else _actor().get("id"),
        "route": gw.route,
        "tokenId": token.id if token else None,
        "repo": repo,
        "numbers": numbers,
        "holder": holder,
        "hours": hours,
    }


def begin(
    gw: Gateway,
    repo: str,
    numbers: list[int],
    holder: dict[str, Any],
    hours: float | None,
    until: str,
    renewals: list[bool],
) -> str:
    row = _identity(gw, repo, numbers, holder, hours)
    seal = secrets.token_hex(16)
    pending = {**gw.state.get(PENDING, {}), seal: {**row, "until": until, "renewals": renewals}}
    gw.state.put_many(
        {"writes": gw.write_budget("issue-claim", len(set(numbers))), PENDING: pending}
    )
    return seal


@contextmanager
def dispatch(gw: Gateway, first: str | None) -> Iterator[None]:
    """Undo only an ordinary batch with positive evidence that no marker was sent.

    Only the maker records this batch sealed go back: a claim on another issue may have
    recorded its own while this marker was in flight (#5373)."""
    previous = gw.state.get(claim_makers.KEY, {})
    try:
        yield
    except GitHubUnavailable as exc:
        if first is not None and exc.sent is False:
            with gw.state.lock:
                pending = dict(gw.state.get(PENDING, {}))
                del pending[first]
                makers = dict(gw.state.get(claim_makers.KEY, {}))
                for key, rows in list(makers.items()):
                    if any(row.get("seal") == first for row in rows.values()):
                        if key in previous:
                            makers[key] = previous[key]
                        else:
                            del makers[key]
                gw.state.put_many({PENDING: pending, claim_makers.KEY: makers})
        raise


def finish(gw: Gateway, seal: str) -> None:
    from botcore_factory.gateway import claim_commit

    until = claims.parse_time(gw.state.get(PENDING, {})[seal]["until"])
    if until is None or until <= gw.now():
        raise claim_commit.uncertain()
    pending = dict(gw.state.get(PENDING, {}))
    del pending[seal]
    gw.state.put(PENDING, pending)


def reconcile(
    gw: Gateway, repo: str, numbers: list[int], holder: dict[str, Any], hours: float | None
) -> dict[str, Any] | None:
    """Only the original caller may finish an interrupted status swap, never re-post a marker."""
    from botcore_factory.gateway import claim_commit, owner_holds
    from botcore_factory.gateway.intake import read_trust

    pending = gw.state.get(PENDING, {})
    if not pending:
        return None
    target = _identity(gw, repo, numbers, holder, hours)
    for seal, row in pending.items():
        if row["repo"] != repo or set(row["numbers"]).isdisjoint(numbers):
            continue
        if row != {**target, "until": row["until"], "renewals": row["renewals"]}:
            raise claim_commit.uncertain()
        plan = []
        trust = read_trust(gw.github, gw.config, repo)
        for n in dict.fromkeys(numbers):
            issue = gw.issue_or_refuse(repo, n)
            owner_holds.parked_or_refuse(issue)
            owner_holds.outside_or_refuse(issue, trust)
            claim_commit.verify_marker(gw, issue, n, holder, row["until"], seal)
            plan.append((n, issue["labels"]))
        for n, labels in plan:
            gw._swap_status(repo, n, labels, claims.IN_PROGRESS)
        finish(gw, seal)
        return claim_commit.recovered(gw, holder, row)
    return None
