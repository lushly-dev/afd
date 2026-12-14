"""The lane's status, and its dials.

``lane-status`` is the foreman's whole memory: the foreman keeps no state of its own. It
carries the fields the proposal names; those whose machinery later PRs build (``orphans``, the
lane process's own liveness) are left out rather than reported empty.
"""

from __future__ import annotations

import difflib
from typing import Any

from botcore.context import current_call
from botcore.host import is_human_confirmed

from botcore_factory import capacity, dials, experience, foreman, wake
from botcore_factory.cells import (
    cell_plans,
    choose_plan,
    describe_plan,
    disk_short,
    holding_seats,
    no_plan_reason,
    read_plans,
    stale_plans,
    waits_on_owner,
)
from botcore_factory.events import open_events, view
from botcore_factory.factory_order import Opening, unknown
from botcore_factory.fixture_trunk import FixtureTrunk
from botcore_factory.intake import (
    AssignmentSource,
    Backlog,
    Coverage,
    Ranking,
    rank,
    read_backlog,
    read_coverage,
)
from botcore_factory.labels import NEEDS_OWNER, PARKED
from botcore_factory.lane_base import counted_ejections
from botcore_factory.lane_host import read_lane_host
from botcore_factory.runtime import EXTERNAL, Factory, Refusal, call, fix_input, paginate
from botcore_factory.world import Plan, WorldError

CELL_FIELDS = (
    "branch",
    "issues",
    "relatedBecause",
    "state",
    "plan",
    "route",
    "ejections",
    "excused",
    "lastEjection",
    "thread",
    "testChanges",
)


def waiting_handoffs(lane: dict[str, Any]) -> list[dict[str, Any]]:
    """Hand-offs the lane host left in its inbox while reading an issue they close fails, oldest
    first: ``{id, branch, machine, issue, reason, since, lastAt, ticks, event?}`` (#4166)."""
    waiting = lane.get("handoffsWaiting")
    if not isinstance(waiting, dict):
        return []
    rows = [dict(row) for row in waiting.values() if isinstance(row, dict)]
    return sorted(rows, key=lambda row: (str(row.get("since") or ""), str(row.get("id") or "")))


def _cell_view(cell: dict[str, Any]) -> dict[str, Any]:
    view = {key: cell.get(key) for key in CELL_FIELDS if key in cell}
    issues = cell.get("issues") or []
    view["issue"] = issues[0] if issues else None
    view.setdefault("ejections", 0)
    view.setdefault("excused", 0)
    # What counts toward cells.maxEjections: the branch's own failures only.
    view["countedEjections"] = counted_ejections(cell)
    return view


def plans_or_refusal(factory: Factory) -> list[Plan] | Refusal:
    """The plans, or why they cannot be read: one read a status can share."""
    try:
        return read_plans(factory)
    except Refusal as refusal:
        return refusal


def can_start(
    factory: Factory,
    state: dict[str, Any],
    ready: list[int] | Ranking,
    read: list[Plan] | Refusal | None = None,
) -> dict[str, Any]:
    """Whether the foreman may start a cell now: on which plan and issue, or why not. ``read``
    is the plans a caller already read (lane-status shares one read with stalePlans). With a
    ``Ranking`` the answer carries its ``coverage`` explanation, and the non-coverage gates
    still answer first (#5038)."""
    ranking = ready if isinstance(ready, Ranking) else Ranking(list(ready))
    explained = ranking.view()
    answer = _can_start(factory, state, ranking, read)
    if ranking.comparison is not None:
        answer["comparison"] = ranking.comparison
    return answer if explained is None else {**answer, "coverage": explained}


def _can_start(
    factory: Factory,
    state: dict[str, Any],
    ranking: Ranking,
    read: list[Plan] | Refusal | None,
) -> dict[str, Any]:
    ready = ranking.ready
    overrides = state["dials"]
    if state["lane"].get("draining"):
        return {"canStartCell": False, "reason": "The lane is draining to move hosts: no new cells"}
    most = dials.value(overrides, "cells.max")
    if len(holding_seats(state)) >= most:
        return {"canStartCell": False, "reason": f"Every seat is taken (cells.max is {most})"}
    read = plans_or_refusal(factory) if read is None else read
    if isinstance(read, Refusal):
        return {"canStartCell": False, "reason": read.message}
    plans = cell_plans(read, overrides)
    choice = choose_plan(plans, dials.value(overrides, "plans.ceiling"), factory.world.clock.now())
    if choice.plan is None:
        return {
            "canStartCell": False,
            "reason": no_plan_reason(plans, choice, overrides)[1],
            "nextReset": choice.next_reset,
        }
    floor = dials.value(overrides, "host.minFreeGb")
    free = factory.world.machine.free_memory_gb()
    if free < floor:
        return {
            "canStartCell": False,
            "reason": f"The host is loaded: {free:g} GB free, host.minFreeGb is {floor:g}",
        }
    try:
        short = disk_short(factory, overrides)
    except Refusal as refusal:
        return {"canStartCell": False, "reason": refusal.message}
    if short is not None:
        return {"canStartCell": False, "reason": f"The disk is short: {short.message}"}
    if not ready:
        return {"canStartCell": False, "reason": "Nothing is dispatchable: run triage-issues"}
    held = ranking.held_reason()
    if held is not None:  # A covered or unknown head is never skipped for a replacement.
        return {"canStartCell": False, "reason": held}
    # A comparison can veto a recommendation, never replace a mandatory native
    # head or grant admission. All ordinary safety and coverage gates run first.
    comparison = ranking.comparison
    if comparison is not None:
        if comparison["state"] != "verified":
            return {"canStartCell": False, "reason": comparison["reason"]}
        if comparison["localOrder"][0] != ready[0]:
            return {"canStartCell": False, "reason": "Opening differs from native head; no skip"}
    return {
        "canStartCell": True,
        "plan": describe_plan(choice.plan, choice.ceiling, choice.now or factory.world.clock.now()),
        "nextIssue": ready[0],
    }


def stale_plan_list(read: list[Plan] | Refusal) -> list[dict[str, str]]:
    """The plans whose usage cache is out of date; empty when the plans cannot be read, which
    ``reason`` already says."""
    return [] if isinstance(read, Refusal) else stale_plans(read)


def waiting_on_owner(state: dict[str, Any], backlog: Backlog) -> int:
    """Items only the owner can answer: decision and operator issues (a parked cell's issue
    among them), parked cells and ejected cells at ``cells.maxEjections``, and open events
    that need the owner (a sign-in)."""
    issues = {
        issue.number
        for issue in backlog.open_issues()
        if any(label in issue.labels for label in NEEDS_OWNER) and PARKED not in issue.labels
    }
    issues |= {
        n
        for cell in state["cells"]
        if cell.get("state") == "parked" or waits_on_owner(cell, state["dials"])
        for n in cell["issues"]
    }
    return (
        len(issues)
        + sum(1 for event in open_events(state) if event.get("needsOwner"))
        + experience.held_experience_count(state)
    )


def shared_ranking(
    factory: Factory,
    backlog: Backlog,
    coverage: AssignmentSource | None,
    opening: Opening | None = None,
) -> Ranking:
    """The ranking both views share: with ``coverage`` configured, its trusted snapshot of this
    repository judged at the fake-able clock's now; unconfigured, today's dispatch order."""
    if coverage is None:
        return rank(backlog, None, opening=opening)
    try:
        repository = factory.world.github.repository()
    except WorldError as exc:  # A configured read that fails is unknown, never unconfigured.
        return rank(
            backlog,
            Coverage(unknown=f"the repository's name could not be read: {exc}"),
            opening=opening,
        )
    verified = read_coverage(coverage, repository, backlog.now)
    if opening is not None and opening.route.repo != repository:
        return Ranking(rank(backlog, verified).ready, verified, unknown("repository differs"))
    return rank(backlog, verified, opening=opening)


def lane_status(
    factory: Factory,
    limit: int | None,
    cursor: str | None,
    coverage: AssignmentSource | None = None,
    *,
    opening: Opening | None = None,
) -> dict[str, Any]:
    world = factory.world
    state = factory.store.read()
    backlog = read_backlog(factory)
    host_id = world.machine.alias()
    lane_host = read_lane_host(factory)
    is_lane_host = lane_host in world.machine.names()
    lane = state["lane"]
    plans = plans_or_refusal(factory)  # One read, so stalePlans and canStartCell agree.
    lists = {
        "queue": state["queue"],
        "held": state["held"],
        "cells": [_cell_view(cell) for cell in state["cells"] if cell.get("state") != "parked"],
        "openEvents": [view(event) for event in open_events(state)],
    }
    configured_slots = dials.value(state["dials"], "lane.slots")
    effective_slots = capacity.effective_slots(factory, state, lane_host=lane_host)
    slots_view: dict[str, Any] = {
        "total": effective_slots,
        # A validated branch that gave its slot up keeps its validation but no slot.
        "busy": sum(
            1
            for entry in state["queue"]
            if entry.get("state") in ("validating", "validated") and entry.get("slot")
        ),
    }
    if effective_slots < configured_slots:
        slots_view["configured"] = configured_slots
    trunk_view: dict[str, Any] | None = None
    if world.trunk is not None:
        base_ref = f"refs/heads/{factory.config.base_branch}"
        main_sha = world.trunk.tip(base_ref)
        green_sha = world.trunk.green()
        lag_commits = world.trunk.commits_between(green_sha, main_sha)
        green_lag: dict[str, Any] = {"changes": len(lag_commits)}
        if isinstance(world.trunk, FixtureTrunk):
            lag_minutes = world.trunk.fixture_green_lag_minutes()
            if lag_minutes is not None:
                green_lag["minutes"] = lag_minutes
        trunk_view = {
            "main": main_sha,
            "green": green_sha,
            "greenLag": green_lag,
        }
    return {
        "runId": lane.get("runId"),
        "host": {"id": host_id, "isLaneHost": is_lane_host, "laneHost": lane_host},
        "running": bool(lane.get("running")),
        "paused": bool(lane.get("paused")),
        "pauseReason": lane.get("pauseReason"),
        "waitingOnHostLock": lane.get("waitingOnHostLock"),
        "hostLock": world.validation_lock.status() if world.validation_lock is not None else None,
        "foreman": lane.get("foreman"),
        "foremanHeld": foreman.live(lane.get("foreman"), world.clock.now()),
        "webhook": wake.summary(factory, state),
        "draining": bool(lane.get("draining")),
        "handoffsWaiting": waiting_handoffs(lane),
        "slots": slots_view,
        **({"trunk": trunk_view} if trunk_view is not None else {}),
        **paginate(lists, limit, cursor),
        "waitingOnOwner": waiting_on_owner(state, backlog),
        "dials": dials.values(state["dials"]),
        "diskWarnings": world.machine.disk_warnings(),
        "stalePlans": stale_plan_list(plans),
        **can_start(factory, state, shared_ranking(factory, backlog, coverage, opening), plans),
    }


def compact_status(
    factory: Factory, coverage: AssignmentSource | None = None, *, opening: Opening | None = None
) -> dict[str, Any]:
    """What a woken foreman needs first, carried by every event lane-wait returns.

    The queue length always comes from the lane's state; when GitHub cannot be read, the rest
    is replaced by ``unavailable`` rather than withholding the events.
    """
    state = factory.store.read()
    compact = {"queueLength": len(state["queue"]), "held": len(state["held"])}
    try:
        backlog = read_backlog(factory)
    except (Refusal, WorldError) as exc:
        return {**compact, "unavailable": str(exc)}
    try:
        start = can_start(factory, state, shared_ranking(factory, backlog, coverage, opening))
    except (Refusal, WorldError) as exc:  # Delivered events are never lost to a failed read.
        return {**compact, "unavailable": str(exc)}
    return {**compact, **start, "waitingOnOwner": waiting_on_owner(state, backlog)}


def plan_list(factory: Factory) -> dict[str, Any]:
    overrides = factory.store.read()["dials"]
    ceiling = dials.value(overrides, "plans.ceiling")
    plans, now = read_plans(factory), factory.world.clock.now()
    described = [describe_plan(plan, ceiling, now) for plan in plans]
    # Every plan is listed; the next is the one a cell would start on.
    chosen = choose_plan(cell_plans(plans, overrides), ceiling, now).plan
    return {"plans": described, "ceiling": ceiling, "next": chosen.id if chosen else None}


def find_dial(key: str) -> dials.Dial:
    if key in dials.DIALS:
        return dials.DIALS[key]
    close = difflib.get_close_matches(key, list(dials.DIALS), n=3)
    raise Refusal(
        "NOT_FOUND",
        f"No dial named {key}",
        f"Use one of: {', '.join(close)}; dial-get with no key lists every dial"
        if close
        else "dial-get with no key lists every dial",
        recovery=call("dial-get"),
    )


def slots_ceiling(factory: Factory) -> tuple[int, str]:
    """The most validation slots the lane host can carry: its record's suggestedSlots,
    capped by any lower local hostMeasurement on the lane host."""
    return capacity.slots_ceiling(factory)


def dial_get(factory: Factory, key: str | None) -> dict[str, Any]:
    overrides = factory.store.read()["dials"]
    if key is None:
        return {
            "dials": [dial.describe(dials.value(overrides, k)) for k, dial in dials.DIALS.items()]
        }
    dial = find_dial(key)
    return dial.describe(dials.value(overrides, key))


def _owner_authorized_for_dial(session: str | None) -> bool:
    """Whether this call is authorized to change an owner-only dial.

    Permitted only when human-confirmed through AFD's MCP elicitation gate, or when the
    owner calls locally (no foreman ``session``, not over MCP, and not an agent/service actor).
    """
    if is_human_confirmed():
        return True
    if session is not None:
        return False
    active = current_call()
    if active is None:
        return True
    extra = getattr(active, "extra", None)
    if isinstance(extra, dict) and extra.get("interface") == "mcp":
        return False
    actor = getattr(active, "actor", None)
    return actor is None or getattr(actor, "kind", None) == "human"


def dial_set(factory: Factory, key: str, value: Any, session: str | None = None) -> dict[str, Any]:
    dial = find_dial(key)
    if dial.owner_only and not _owner_authorized_for_dial(session):
        raise Refusal(
            "CONFIRMATION_REQUIRED",
            f"{key} is the owner's dial: setting it needs a person's confirmation",
            "Confirm through an MCP client with elicitation, or have the owner set it directly",
            recovery=EXTERNAL,
        )
    foreman.hold(factory, session, "dial-set", owner_may=True)
    maximum, note = None, ""
    if key == "lane.slots":
        maximum, host = slots_ceiling(factory)
        note = f" ({host}'s suggestedSlots is {maximum})"
    problem = dials.check(dial, value, maximum)
    if problem:
        raise Refusal(
            "DIAL_OUT_OF_RANGE",
            problem + note,
            "Pass a value in range; dial-get shows the current value and default",
            recovery=fix_input("value"),
        )
    value = dials.normalize(dial, value)
    with factory.store.update(f"dial-set {key}") as state:
        foreman.check(state, session, "dial-set", factory.world.clock.now(), owner_may=True)
        previous = dials.value(state["dials"], key)
        state["dials"][key] = value
        factory.store.log({"kind": "dial-set", "key": key, "value": value, "previous": previous})
    return {**dial.describe(value), "previous": previous}
