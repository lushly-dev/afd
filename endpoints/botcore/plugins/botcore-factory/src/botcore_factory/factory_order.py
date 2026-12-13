"""Offline comparison of an already eligible queue with a verified #220 opening.

The adapter supplies one authenticated snapshot and the independent local route and
mandatory head. No issue, label, repository name or CLI flag supplies authority.
Keep this projection in step with scripts/issue-labels.mjs (test_factory_order.py).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

Key = Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._:/%-]{0,511}$")]
Positive = Annotated[int, Field(gt=0, le=2**53 - 1)]


class Route(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)
    repo: str = Field(pattern=r"^[a-z0-9][a-z0-9_.-]*/[a-z0-9][a-z0-9_.-]*$")
    lane: Key
    run: Key


class Candidate(Route):
    issue: Positive
    revision: Key
    action: Key
    outcome: Literal["restore", "factory", "product"]
    status: Literal["eligible", "held", "covered", "incompatible", "behind-head"]
    unblocks: int = Field(ge=0, le=2**53 - 1)
    readySince: Positive

    def local(self, route: Route) -> bool:
        return (self.repo, self.lane, self.run) == (route.repo, route.lane, route.run)


class Snapshot(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    observedAt: Positive
    validUntil: Positive
    complete: bool
    fillFailure: bool
    candidates: list[Candidate]

    def priority(self, c: Candidate) -> tuple[int, int, int]:
        # Stable ties preserve the supplied product rotation and upstream tie order.
        if c.outcome == "product":
            return (2, 0, 0)
        tier = 0 if self.fillFailure and c.outcome == "restore" else 1
        return (tier, -c.unblocks, c.readySince)


@dataclass(frozen=True)
class Opening:
    """Trusted offline inputs. None as snapshot means a configured but failed read."""

    route: Route
    mandatory_head: int | None
    snapshot: object


def unknown(reason: str) -> dict[str, Any]:
    return {"state": "unknown", "reason": reason, "order": None, "localOrder": None, "excluded": []}


def compare(
    opening: Opening, ready: list[int], covered: set[int] | None, now: int
) -> dict[str, Any]:
    head = opening.mandatory_head
    if (
        type(now) is not int
        or not 0 < now < 2**53
        or (head is not None and (type(head) is not int or not 0 < head < 2**53))
    ):
        return unknown("invalid opening")
    try:
        snapshot = Snapshot.model_validate(opening.snapshot)
    except ValidationError:
        return unknown("invalid opening")
    if not snapshot.complete or not snapshot.observedAt <= now < snapshot.validUntil:
        return unknown("incomplete or stale opening")
    if covered is None:
        return unknown("assignment coverage unavailable")
    seen = set()
    local = set()
    eligible = []
    excluded = []
    for c in snapshot.candidates:
        identity = (c.repo, c.lane, c.run, c.issue)
        if identity in seen or c.readySince > snapshot.observedAt:
            return unknown("duplicate or future candidate")
        seen.add(identity)
        if c.local(opening.route):
            local.add(c.issue)
        if c.repo == opening.route.repo:
            if c.status == "eligible" and c.issue not in ready:
                return unknown("local eligibility disagrees")
            if (c.issue in covered) != (c.status == "covered"):
                return unknown("assignment coverage disagrees")
        if c.status == "eligible":
            eligible.append(c)
        else:
            excluded.append(c.model_dump())
    if not local.issuperset(ready):
        return unknown("missing local candidate")
    eligible.sort(key=snapshot.priority)
    order = [c.issue for c in eligible if c.local(opening.route)]
    reason = None
    if head is not None and (not ready or head != ready[0] or order[:1] != [head]):
        reason = "mandatory head differs"
    elif not eligible:
        reason = "no eligible candidate"
    elif not eligible[0].local(opening.route):
        reason = "another route ranks first"
    return {
        "state": "held" if reason else "verified",
        "reason": reason,
        "order": [c.model_dump() for c in eligible],
        "localOrder": order,
        "excluded": excluded,
    }
