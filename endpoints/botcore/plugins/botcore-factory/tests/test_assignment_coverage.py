"""Active batch assignments in both native status views (lushly-dev/afd#5038).

A separately assigned batch can cover the first dispatchable issue while its executor works on
another member. lane_status and compact_status (lane-wait's) read one trusted, read-only
assignment snapshot and rank the same way: only verified active coverage excludes an issue,
the rest keep their order, and the next uncovered issue is shown as hypothetical only. Every
issue number, assignment and executor here is synthetic.
"""

from __future__ import annotations

import copy
from typing import Any

import pytest

from botcore_factory.status import compact_status, lane_status
from botcore_factory.world import WorldError

NOW = "2030-01-05T12:00:00Z"
REPOSITORY = "example-org/example-repo"
#: The synthetic first, second and later dispatchable issues.
FIRST, SECOND, LATER = 3471, 3803, 9101
BATCH = [5010, 5016, 5019, 4365, FIRST]


def _issue(number: int, created: str, status: str = "status:planned") -> dict[str, Any]:
    return {
        "number": number,
        "labels": [status, "execution:bounded", "area:core"],
        "assignees": [],
        "openPrs": [],
        "createdAt": created,
    }


def _world(**overrides: Any) -> dict[str, Any]:
    """Capacity gates satisfied, eligible order [FIRST, SECOND, LATER], the batch's other
    members not dispatchable and only 5016 claimed."""
    world: dict[str, Any] = {
        "now": NOW,
        "issues": [
            _issue(FIRST, "2030-01-01T09:00:00Z"),
            _issue(SECOND, "2030-01-01T10:00:00Z"),
            _issue(LATER, "2030-01-01T11:00:00Z"),
            _issue(5010, "2029-12-30T09:00:00Z", "status:blocked"),
            _issue(5016, "2029-12-30T10:00:00Z", "status:in-progress"),
            _issue(5019, "2029-12-30T11:00:00Z", "status:blocked"),
            _issue(4365, "2029-12-30T12:00:00Z", "status:blocked"),
        ],
        "claims": [
            {
                "number": 5016,
                "branch": "batch/synthetic",
                "machine": "workstation",
                "leaseUntil": "2030-01-06T00:00:00Z",
            }
        ],
    }
    world.update(overrides)
    return world


def _assignment(
    ident: str = "asg-1", issues: list[int] | None = None, **fields: Any
) -> dict[str, Any]:
    return {
        "id": ident,
        "repository": REPOSITORY,
        "executor": "executor-synthetic",
        "scopeRevision": 2,
        "scopeGeneration": 5,
        "issues": list(BATCH if issues is None else issues),
        "state": "active",
        **fields,
    }


def _snapshot(*assignments: dict[str, Any], **fields: Any) -> dict[str, Any]:
    return {
        "repository": REPOSITORY,
        "authority": "staffing-coordinator",
        "generation": 7,
        "sourceRevision": "rev-7",
        "observedAt": "2030-01-05T11:00:00Z",
        "validUntil": "2030-01-05T13:00:00Z",
        "complete": True,
        "assignments": list(assignments) if assignments else [_assignment()],
        **fields,
    }


class Source:
    """A trusted, read-only assignment snapshot: synthetic, never a live read."""

    def __init__(
        self,
        snapshot: Any,
        head: Any = None,
        *,
        fails: str | None = None,
    ) -> None:
        self._snapshot = snapshot
        self._head = head
        self.fails = fails

    def snapshot(self) -> Any:
        if self.fails:
            raise WorldError(self.fails)
        return copy.deepcopy(self._snapshot)

    def head(self) -> Any:
        if self._head is not None:
            return copy.deepcopy(self._head)
        return {
            "generation": self._snapshot["generation"],
            "sourceRevision": self._snapshot["sourceRevision"],
        }


def _views(run, source) -> tuple[dict[str, Any], dict[str, Any]]:
    factory = run.factory()
    return (
        lane_status(factory, None, None, coverage=source),
        compact_status(factory, coverage=source),
    )


def _start(view: dict[str, Any]) -> tuple[Any, ...]:
    return (view["canStartCell"], view.get("nextIssue"), view.get("reason"), view.get("coverage"))


# The first offline proof


def test_unconfigured_views_rank_the_covered_issue_first(make_run):
    """Without an assignment source both views keep today's answer: the apparent first issue."""
    run = make_run(**_world())
    factory = run.factory()
    for view in (lane_status(factory, None, None), compact_status(factory)):
        assert view["canStartCell"] is True and view["nextIssue"] == FIRST
        assert "coverage" not in view


def test_both_views_exclude_the_assigned_first_issue(make_run):
    lane, compact = _views(make_run(**_world()), Source(_snapshot()))
    for view in (lane, compact):
        assert view["canStartCell"] is False, view
        assert "nextIssue" not in view
        coverage = view["coverage"]
        assert coverage["state"] == "verified"
        assert coverage["covered"] == [
            {
                "number": FIRST,
                "assignment": "asg-1",
                "executor": "executor-synthetic",
                "scopeRevision": 2,
            }
        ]
        assert coverage["order"] == [SECOND, LATER]
        assert coverage["hypotheticalNext"] == SECOND
        assert f"#{FIRST}" in view["reason"] and "asg-1" in view["reason"]
        assert "hypothetical" in view["reason"]
    assert _start(lane) == _start(compact)


@pytest.mark.parametrize("state", ["released", "superseded"])
def test_explicit_end_restores_the_first_issue(make_run, state):
    ended = _assignment(state=state, endedGeneration=7)
    others = [_assignment("asg-2", BATCH[:-1], scopeGeneration=7)]
    if state == "superseded":
        ended["supersededBy"] = "asg-2"
    lane, compact = _views(make_run(**_world()), Source(_snapshot(ended, *others)))
    for view in (lane, compact):
        assert view["canStartCell"] is True and view["nextIssue"] == FIRST
        assert view["coverage"]["covered"] == []
        assert view["coverage"]["order"] == [FIRST, SECOND, LATER]


def test_ended_coverage_restores_the_first_issue_only_while_eligible(make_run):
    world = _world()
    world["issues"][0]["openPrs"] = [7001]  # FIRST is no longer dispatchable.
    released = _assignment(state="released", endedGeneration=7)
    lane, compact = _views(make_run(**world), Source(_snapshot(released)))
    for view in (lane, compact):
        assert view["canStartCell"] is True and view["nextIssue"] == SECOND


def test_supersession_that_keeps_the_issue_keeps_it_covered(make_run):
    ended = _assignment(state="superseded", endedGeneration=7, supersededBy="asg-2")
    successor = _assignment("asg-2", BATCH, scopeRevision=3, scopeGeneration=7)
    lane, compact = _views(make_run(**_world()), Source(_snapshot(ended, successor)))
    for view in (lane, compact):
        assert view["canStartCell"] is False
        assert [c["assignment"] for c in view["coverage"]["covered"]] == ["asg-2"]


def test_an_expired_claim_or_idle_member_does_not_release(make_run):
    world = _world()
    world["claims"][0]["leaseUntil"] = "2030-01-02T00:00:00Z"  # 5016's claim has lapsed.
    lane, compact = _views(make_run(**world), Source(_snapshot()))
    for view in (lane, compact):
        assert view["canStartCell"] is False
        assert view["coverage"]["hypotheticalNext"] == SECOND


def test_every_candidate_covered_names_no_next(make_run):
    batch = _assignment(issues=[*BATCH, SECOND, LATER])
    lane, compact = _views(make_run(**_world()), Source(_snapshot(batch)))
    for view in (lane, compact):
        assert view["canStartCell"] is False and "nextIssue" not in view
        assert view["coverage"]["order"] == []
        assert view["coverage"]["hypotheticalNext"] is None
        assert "every dispatchable issue" in view["reason"]


def test_coverage_of_a_later_issue_keeps_the_head(make_run):
    batch = _assignment(issues=[LATER])
    lane, compact = _views(make_run(**_world()), Source(_snapshot(batch)))
    for view in (lane, compact):
        assert view["canStartCell"] is True and view["nextIssue"] == FIRST
        assert view["coverage"]["order"] == [FIRST, SECOND]


# Fail closed: an explained unknown, never a skip or a startable replacement


def _expired_at_equality() -> Source:
    return Source(_snapshot(validUntil=NOW))


UNKNOWN = {
    "expiry at equality": (_expired_at_equality, "expired"),
    "observed in the future": (
        lambda: Source(_snapshot(observedAt="2030-01-05T12:00:01Z")),
        "future",
    ),
    "newer change": (
        lambda: Source(_snapshot(), {"generation": 8, "sourceRevision": "rev-8"}),
        "newer",
    ),
    "revision moved": (
        lambda: Source(_snapshot(), {"generation": 7, "sourceRevision": "rev-7b"}),
        "revision",
    ),
    "snapshot ahead of its authority": (
        lambda: Source(_snapshot(), {"generation": 6, "sourceRevision": "rev-6"}),
        "ahead",
    ),
    "another repository's snapshot": (
        lambda: Source(_snapshot(repository="example-org/other")),
        "example-org/other",
    ),
    "a mismatched assignment": (
        lambda: Source(_snapshot(_assignment(repository="example-org/other"))),
        "example-org/other",
    ),
    "partial": (lambda: Source(_snapshot(complete=False)), "complete"),
    "conflicting": (
        lambda: Source(
            _snapshot(_assignment(), _assignment("asg-2", [FIRST], executor="executor-b"))
        ),
        "conflict",
    ),
    "duplicate assignment": (lambda: Source(_snapshot(_assignment(), _assignment())), "twice"),
    "release without a newer revision": (
        lambda: Source(_snapshot(_assignment(state="released", endedGeneration=5))),
        "endedGeneration",
    ),
    "supersession by no assignment": (
        lambda: Source(
            _snapshot(_assignment(state="superseded", endedGeneration=7, supersededBy="asg-9"))
        ),
        "asg-9",
    ),
    "supersession cycle": (
        lambda: Source(
            _snapshot(
                _assignment(state="superseded", endedGeneration=7, supersededBy="asg-2"),
                _assignment(
                    "asg-2", [5010], state="superseded", endedGeneration=7, supersededBy="asg-1"
                ),
            )
        ),
        "not newer",
    ),
    "supersession by an older assignment": (
        lambda: Source(
            _snapshot(
                _assignment(state="superseded", endedGeneration=7, supersededBy="asg-2"),
                _assignment("asg-2", [5010], scopeGeneration=4),
            )
        ),
        "not newer",
    ),
    "active yet ended": (lambda: Source(_snapshot(_assignment(endedGeneration=7))), "active"),
    "released yet superseded": (
        lambda: Source(
            _snapshot(_assignment(state="released", endedGeneration=7, supersededBy="gone"))
        ),
        "released",
    ),
    "blank executor": (lambda: Source(_snapshot(_assignment(executor="  "))), "executor"),
    "negative generation": (
        lambda: Source(_snapshot(generation=-1), {"generation": -1, "sourceRevision": "rev-7"}),
        "generation",
    ),
    "unknown state": (lambda: Source(_snapshot(_assignment(state="idle"))), "idle"),
    "unhashable state": (lambda: Source(_snapshot(_assignment(state=["active"]))), "state"),
    "unhashable successor": (
        lambda: Source(
            _snapshot(_assignment(state="superseded", endedGeneration=7, supersededBy={}))
        ),
        "superseded",
    ),
    "malformed": (lambda: Source({"repository": REPOSITORY}), "generation"),
    "failed read": (lambda: Source(_snapshot(), fails="authority unreachable"), "unreachable"),
}


@pytest.mark.parametrize("case", list(UNKNOWN))
def test_untrustworthy_coverage_is_an_explained_unknown(make_run, case):
    source, why = UNKNOWN[case]
    lane, compact = _views(make_run(**_world()), source())
    for view in (lane, compact):
        assert view["canStartCell"] is False and "nextIssue" not in view
        coverage = view["coverage"]
        assert coverage["state"] == "unknown"
        assert coverage["hypotheticalNext"] is None and coverage["order"] is None
        assert why in coverage["reason"], coverage["reason"]
        assert "unknown" in view["reason"]
    assert _start(lane) == _start(compact)


def test_non_coverage_gates_still_answer_first(make_run):
    run = make_run(**_world(), lane={"draining": True})
    lane, compact = _views(run, Source(_snapshot()))
    for view in (lane, compact):
        assert view["canStartCell"] is False and "draining" in view["reason"]
        assert view["coverage"]["hypotheticalNext"] == SECOND


def test_compact_status_still_delivers_on_unavailable_evidence(make_run):
    run = make_run(**_world())
    compact = compact_status(run.factory(), coverage=Source(_snapshot(), fails="timed out"))
    assert compact["queueLength"] == 0 and "unavailable" not in compact
    assert compact["coverage"]["state"] == "unknown"
    assert "waitingOnOwner" in compact
