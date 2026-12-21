"""Claims, read back from GitHub: the bot's claim and release comments, and during the cutover
the owner's older claims, by their own liveness rules.

GitHub is the record. A claim is the ``status:in-progress`` label plus the latest
``botcore-factory:claim`` comment the App wrote; a ``botcore-factory:release`` comment the App
wrote after it ends it. A comment anyone else writes in either marker is ignored, apart from
the cutover rule: the owner's account's claims written before ``cutover.from``, honoured while
live until ``cutover.legacyUntil``.
"""

from __future__ import annotations

import json
import re
from collections.abc import Collection
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from botcore_factory.gateway.config import GatewayConfig

CLAIM = "botcore-factory:claim"
RELEASE = "botcore-factory:release"
LUSHLY = "lushly-issue-claim"
IN_PROGRESS = "status:in-progress"
PLANNED = "status:planned"
TRIAGE = "status:triage"
#: Recoveries of ordinary claims (``claim_recovery``), in the gateway's private state.
RECOVERIES = "ordinaryRecoveries"
_MARKER = re.compile(r"<!--\s*([\w:.-]+)\s+(\{.*?\})\s*-->", re.DOTALL)
_VALID_PRIOR_STATUS = re.compile(r"^status:[a-z-]{1,40}$")


def valid_prior_status(value: Any) -> str | None:
    if isinstance(value, str) and value != IN_PROGRESS and _VALID_PRIOR_STATUS.match(value):
        return value
    return None


def void(state: Any) -> frozenset[str]:
    """The attempts an operator proved GitHub never recorded (#5501). A marker of one that turns
    up later is no claim: its caller was never told it succeeded, and another may hold the issue."""
    rows = state.get(RECOVERIES, {})
    return frozenset(seal for seal, row in rows.items() if row["state"] == "resolved")


def parse_time(value: str | datetime | None) -> datetime | None:
    if value is None or isinstance(value, datetime):
        return value
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def reopened_close_at(issue: dict[str, Any] | None) -> datetime | None:
    """Return ``lastClosedAt`` only when the issue is currently open (reopened), so closing ends
    pre-close leases on reopen while still letting ``issue-release`` clean up an unreleased claim
    on a closed issue."""
    if not issue or issue.get("state") != "open":
        return None
    return parse_time(issue.get("lastClosedAt"))


def iso(value: datetime) -> str:
    return value.strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass(frozen=True)
class Claim:
    number: int
    branch: str
    machine: str
    lease_until: datetime
    at: datetime
    legacy: bool = False
    order: int = 0
    prior_status: str | None = None
    commit_id: str | None = None

    def holder(self) -> dict[str, Any]:
        return {"branch": self.branch, "machine": self.machine}

    def held_by(self, branch: str, machine: str | None = None) -> bool:
        return self.branch == branch and (machine is None or self.machine == machine)

    def stale(self, now: datetime) -> bool:
        return self.lease_until <= now

    def describe(self) -> str:
        return f"{self.branch} on {self.machine} until {iso(self.lease_until)}"


@dataclass(frozen=True)
class Release:
    number: int
    branch: str
    machine: str
    at: datetime
    order: int = 0
    prior_status: str | None = None
    reason: str | None = None


def _markers(body: str) -> list[tuple[str, dict[str, Any]]]:
    found = []
    for kind, payload in _MARKER.findall(body or ""):
        try:
            value = json.loads(payload)
        except ValueError:
            continue
        if isinstance(value, dict):
            found.append((kind, value))
    return found


def markers(body: str) -> list[tuple[str, dict[str, Any]]]:
    """The ``(kind, payload)`` markers a comment body holds, in order."""
    return _markers(body)


def _legacy(
    number: int,
    kind: str,
    value: dict[str, Any],
    at: datetime,
    config: GatewayConfig,
    active: datetime,
) -> Claim | None:
    cutover = config.cutover
    if cutover is None:
        return None
    if kind == CLAIM and {"branch", "machine", "leaseUntil"} <= set(value):
        until = parse_time(value["leaseUntil"])
        if until is None:
            return None
        return Claim(
            number,
            value["branch"],
            value["machine"],
            until,
            at,
            legacy=True,
            prior_status=valid_prior_status(value.get("status")),
        )
    if kind == LUSHLY and {"branch", "host", "startedAt"} <= set(value):
        # Lushly's rule: live until four hours pass without activity on the issue by its
        # holder's account (the lease's start, or a later comment from that account).
        started = parse_time(value["startedAt"])
        if started is None:
            return None
        last = max(started, active)
        until = last + timedelta(hours=cutover.lushly_stale_hours)
        return Claim(number, value["branch"], value["host"], until, at, legacy=True)
    return None


def _filter_after_close(
    by_branch: dict[str, Claim],
    releases_by_holder: dict[tuple[str, str], Release],
    last_release: Release | None,
    closed_at: datetime | None,
) -> tuple[list[Claim], dict[tuple[str, str], Release], Release | None]:
    if closed_at is None:
        return list(by_branch.values()), releases_by_holder, last_release
    claims = [c for c in by_branch.values() if c.at > closed_at]
    releases = {k: r for k, r in releases_by_holder.items() if r.at > closed_at}
    latest = last_release if last_release is not None and last_release.at > closed_at else None
    return claims, releases, latest


def read_claims(
    number: int,
    comments: list[dict[str, Any]],
    config: GatewayConfig,
    now: datetime,
    *,
    void: Collection[str],
    closed_at: datetime | None = None,
) -> tuple[list[Claim], dict[tuple[str, str], Release], Release | None]:
    """Every standing claim on ``number`` (by branch), the latest bot ``Release`` per holder
    ``(branch, machine)``, and the latest overall bot ``Release``.

    A comment by ``config.bot`` writes a claim for its branch or releases only that branch.
    During a cutover (``now < cutover.legacy_until``), ``cutover.legacy_author``'s claims and
    releases written strictly before ``cutover.start`` are honoured; after ``cutover.start``, the
    shared legacy account has no claim or release authority. Any claim recorded at or before
    ``closed_at`` (GitHub's authoritative ``ClosedEvent`` timestamp) is ended by the close so
    reopening an issue never revives a pre-close lease. A bot claim whose attempt is in ``void``
    never counts.
    """
    cutover = config.cutover

    def _comment_order(item: tuple[int, dict[str, Any]]) -> tuple[str, int, int]:
        idx, c = item
        raw_id = c.get("id")
        if isinstance(raw_id, int) and not isinstance(raw_id, bool):
            return (c.get("at") or "", raw_id, idx)
        if isinstance(raw_id, str) and raw_id.isascii() and raw_id.isdigit():
            return (c.get("at") or "", int(raw_id), idx)
        return (c.get("at") or "", idx, idx)

    ordered = [c for _, c in sorted(enumerate(comments), key=_comment_order)]
    legacy_times: list[datetime] = []
    if cutover is not None:
        for c in ordered:
            # Only before the cutover: after it, agents share the account until G5, so an
            # unrelated comment must not keep an old lease alive.
            if c.get("at") and c.get("author") == cutover.legacy_author:
                parsed_at = parse_time(c["at"])
                if parsed_at is not None and parsed_at < cutover.start:
                    legacy_times.append(parsed_at)
    active = max(legacy_times, default=datetime.min.replace(tzinfo=now.tzinfo))
    by_branch: dict[str, Claim] = {}
    releases_by_holder: dict[tuple[str, str], Release] = {}
    last_release: Release | None = None
    seq = 0
    for comment in ordered:
        at = parse_time(comment.get("at")) or now
        author = comment.get("author")
        for kind, value in _markers(comment.get("body", "")):
            seq += 1
            if author == config.bot:
                if kind == CLAIM and str(value.get("commitId")) in void:
                    continue
                if kind == CLAIM and {"branch", "machine", "leaseUntil"} <= set(value):
                    until = parse_time(value["leaseUntil"])
                    if until is not None:
                        branch, machine = str(value["branch"]), str(value["machine"])
                        prior = valid_prior_status(value.get("status"))
                        # Preserve any other branch's live claim (legacy or renewed) while
                        # dropping expired claims and replacing this branch's prior entry.
                        by_branch = {
                            b: c for b, c in by_branch.items() if not c.stale(now) and b != branch
                        }
                        by_branch[branch] = Claim(
                            number,
                            branch,
                            machine,
                            until,
                            at,
                            order=seq,
                            prior_status=prior,
                            commit_id=value.get("commitId"),
                        )
                        releases_by_holder.pop((branch, machine), None)
                elif kind == RELEASE and {"branch", "machine"} <= set(value):
                    branch, machine = str(value["branch"]), str(value["machine"])
                    by_branch.pop(branch, None)
                    rel = Release(
                        number,
                        branch,
                        machine,
                        at,
                        order=seq,
                        prior_status=valid_prior_status(value.get("status")),
                        reason=str(value["reason"])
                        if isinstance(value.get("reason"), str)
                        else None,
                    )
                    releases_by_holder[(branch, machine)] = rel
                    last_release = rel
            elif (
                cutover is not None
                and author == cutover.legacy_author
                and at < cutover.start
                and now < cutover.legacy_until
            ):
                if kind == RELEASE:
                    rel_branch = value.get("branch")
                    if rel_branch is None:
                        by_branch.clear()
                    else:
                        by_branch.pop(str(rel_branch), None)
                elif kind in cutover.legacy_markers:
                    legacy = _legacy(number, kind, value, at, config, active)
                    if legacy is not None and not legacy.stale(now):
                        by_branch[legacy.branch] = Claim(
                            legacy.number,
                            legacy.branch,
                            legacy.machine,
                            legacy.lease_until,
                            legacy.at,
                            legacy=True,
                            order=seq,
                            prior_status=legacy.prior_status,
                        )
                        releases_by_holder.pop((legacy.branch, legacy.machine), None)
    return _filter_after_close(by_branch, releases_by_holder, last_release, closed_at)


def read_claim(
    number: int,
    comments: list[dict[str, Any]],
    config: GatewayConfig,
    now: datetime,
    *,
    void: Collection[str],
    closed_at: datetime | None = None,
) -> Claim | Release | None:
    """The issue's current record: a live standing ``Claim`` (preferring live over stale), else
    a stale standing ``Claim``, else the latest ``Release``, or ``None``.

    A legacy claim the cutover no longer honours, or one already lapsed, is not a claim.
    """
    standing, _, last_release = read_claims(
        number, comments, config, now, closed_at=closed_at, void=void
    )
    live = [c for c in standing if not c.stale(now)]
    if live:
        return live[-1]
    if standing:
        return standing[-1]
    return last_release


def claim_body(
    holder: dict[str, Any],
    lease_until: datetime,
    *,
    status: str | None = None,
    commit_id: str | None = None,
) -> str:
    payload: dict[str, Any] = {**holder, "leaseUntil": iso(lease_until)}
    if commit_id is not None:
        payload["commitId"] = commit_id
    prior = valid_prior_status(status)
    if prior is not None:
        payload["status"] = prior
    return (
        f"Claimed by the factory gateway for `{holder['branch']}`.\n\n{marker_text(CLAIM, payload)}"
    )


def release_body(holder: dict[str, Any], reason: str, *, status: str | None = None) -> str:
    payload: dict[str, Any] = {**holder, "reason": reason}
    prior = valid_prior_status(status)
    if prior is not None:
        payload["status"] = prior
    return f"Released by the factory gateway: {reason}\n\n{marker_text(RELEASE, payload)}"


def marker_text(kind: str, payload: dict[str, Any]) -> str:
    return f"<!-- {kind} {json.dumps(payload, sort_keys=True)} -->"
